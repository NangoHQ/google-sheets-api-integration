/**
 * YourApp — product agent (the "brain").
 *
 * A server-side Claude tool-use loop. It turns a chat message into tool calls,
 * executes them through Nango's hosted MCP server (https://api.nango.dev/mcp)
 * scoped to the logged-in user's connection, and returns the tool steps + a
 * final reply. Secrets (Anthropic key, Nango secret key) never leave the server.
 *
 * The Nango part (the "hands") is everything behind the MCP server: the deployed
 * google-sheet action functions (list-rows, append-row, update-row, find-replace)
 * and Nango-managed Google OAuth. This file knows none of those details — it just
 * discovers the tools and calls them.
 */

const AnthropicMod = require('@anthropic-ai/sdk');
const Anthropic = AnthropicMod.Anthropic || AnthropicMod.default || AnthropicMod;

const NANGO_MCP_URL = process.env.NANGO_MCP_URL || 'https://api.nango.dev/mcp';
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-opus-4-6';
const MAX_STEPS = 6;

// The only tools we let the agent see, by Nango action name. The Nango MCP server
// also exposes unrelated tools (calendar, gmail, …) for this environment; we
// filter to just these so the agent has a clean, predictable toolbox.
const SHEET_TOOLS = ['list-rows', 'append-row', 'update-row', 'find-replace'];
const WRITE_TOOLS = new Set(['append-row', 'update-row', 'find-replace']);

// spreadsheetId / sheetTitle are resolved from the connection server-side, so we
// hide them from the model and inject them at call time.
const INJECTED_FIELDS = ['spreadsheetId', 'sheetTitle'];

const normalize = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const WANTED = new Set(SHEET_TOOLS.map(normalize));
const WRITE_WANTED = new Set([...WRITE_TOOLS].map(normalize));

let mcpModulesPromise = null;
function loadMcpModules() {
  if (!mcpModulesPromise) {
    mcpModulesPromise = (async () => {
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      return { Client, StreamableHTTPClientTransport };
    })();
  }
  return mcpModulesPromise;
}

async function connectNangoMcp({ secretKey, connectionId, providerConfigKey }) {
  const { Client, StreamableHTTPClientTransport } = await loadMcpModules();
  const transport = new StreamableHTTPClientTransport(new URL(NANGO_MCP_URL), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'connection-id': connectionId,
        'provider-config-key': providerConfigKey,
      },
    },
  });
  const client = new Client({ name: 'yourapp-agent', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

// Strip server-injected fields from a tool's JSON schema so the model never sets them.
function cleanSchema(inputSchema) {
  const schema = JSON.parse(JSON.stringify(inputSchema || { type: 'object', properties: {} }));
  schema.type = schema.type || 'object';
  if (schema.properties) {
    for (const field of INJECTED_FIELDS) delete schema.properties[field];
  }
  if (Array.isArray(schema.required)) {
    schema.required = schema.required.filter((key) => !INJECTED_FIELDS.includes(key));
  }
  return schema;
}

function toolResultText(result) {
  if (!result) return '';
  const content = result.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text ?? JSON.stringify(part))).join('\n');
  }
  return JSON.stringify(result);
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function buildSystemPrompt({ sheetName, columns, today }) {
  const cols = columns && columns.length ? columns.join(', ') : 'unknown — call list-rows first to discover them';
  return [
    'You are the assistant inside "YourApp", a tool that tracks data from a connected Google Sheet.',
    `You act ONLY on the user's connected sheet${sheetName ? ` ("${sheetName}")` : ''} using the provided tools.`,
    `Today's date is ${today}.`,
    `The sheet's columns, in order, are: ${cols}.`,
    '',
    'How to choose a tool:',
    '- Add a row: call append-row with "values" as an array of strings in the exact column order above. Infer sensible values from the request; only ask a clarifying question if it is genuinely ambiguous.',
    '- Bulk change (e.g. "replace all X with Y"): call find-replace with find and replacement.',
    '- Edit one specific row: call list-rows to find its rowNumber, then update-row.',
    '- Read, count, or answer questions about the data: call list-rows.',
    '',
    'Rules:',
    '- Never ask for or mention spreadsheet IDs or sheet tab names; those are handled for you.',
    '- After acting, reply in one or two short, concrete sentences (e.g. how many rows changed).',
  ].join('\n');
}

/**
 * Run one agent turn.
 * Returns { steps: [{ tool, input, status, result }], reply, didWrite }.
 */
async function runAgent({ message, apiKey, secretKey, connectionId, providerConfigKey, spreadsheetId, sheetName, columns, today }) {
  const anthropic = new Anthropic({ apiKey });
  const client = await connectNangoMcp({ secretKey, connectionId, providerConfigKey });

  try {
    const listed = await client.listTools();
    const tools = (listed.tools || [])
      .filter((tool) => WANTED.has(normalize(tool.name)))
      .map((tool) => ({
        name: tool.name,
        description: tool.description || '',
        input_schema: cleanSchema(tool.inputSchema),
      }));

    if (tools.length === 0) {
      throw new Error('No google-sheet tools were found on the Nango MCP server. Are the actions deployed and enabled?');
    }

    const system = buildSystemPrompt({ sheetName, columns, today });
    const messages = [{ role: 'user', content: message }];
    const steps = [];
    let reply = '';
    let didWrite = false;

    for (let step = 0; step < MAX_STEPS; step++) {
      const response = await anthropic.messages.create({
        model: ANTHROPIC_MODEL,
        max_tokens: 2048,
        system,
        tools,
        messages,
      });

      const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
      if (text) reply = text;

      const toolUses = response.content.filter((b) => b.type === 'tool_use');
      if (response.stop_reason !== 'tool_use' || toolUses.length === 0) break;

      messages.push({ role: 'assistant', content: response.content });

      const toolResults = [];
      for (const toolUse of toolUses) {
        const args = { ...(toolUse.input || {}), spreadsheetId };
        let resultText;
        let isError = false;

        try {
          const result = await client.callTool({ name: toolUse.name, arguments: args });
          isError = Boolean(result.isError);
          resultText = toolResultText(result);
        } catch (ex) {
          isError = true;
          resultText = JSON.stringify({ error: ex.message });
        }

        if (!isError && WRITE_WANTED.has(normalize(toolUse.name))) didWrite = true;

        steps.push({
          tool: toolUse.name,
          input: toolUse.input || {},
          status: isError ? 'error' : 'done',
          result: safeParse(resultText),
        });
        toolResults.push({ type: 'tool_result', tool_use_id: toolUse.id, content: resultText, is_error: isError });
      }

      messages.push({ role: 'user', content: toolResults });
    }

    if (!reply) reply = didWrite ? 'Done.' : "I couldn't complete that — try rephrasing the request.";
    return { steps, reply, didWrite };
  } finally {
    try {
      await client.close();
    } catch {
      /* ignore close errors */
    }
  }
}

module.exports = { runAgent };
