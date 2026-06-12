import { createSync } from 'nango';
import * as z from 'zod';

const SHEETS_API_BASE_URL = 'https://sheets.googleapis.com';
const BATCH_SIZE = 500;

const MetadataSchema = z.object({
    spreadsheetId: z.string().min(1).describe('Google spreadsheet ID, for example 1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'),
    sheetTitle: z.string().optional().describe('Optional sheet tab title to import, for example Leads'),
    range: z.string().optional().describe("Optional A1 range to import, for example 'Leads'!A:Z"),
    headerRow: z.number().int().positive().optional().describe('One-based header row number, for example 1')
});

const LeadSchema = z.object({
    id: z.string().describe('Stable row-position ID, for example spreadsheetId:sheetId:2'),
    spreadsheet_id: z.string().describe('Google spreadsheet ID'),
    sheet_id: z.number().int().describe('Numeric Google Sheets tab ID'),
    sheet_title: z.string().describe('Google Sheets tab title'),
    row_number: z.number().int().positive().describe('One-based row number in the sheet'),
    values: z.array(z.string()).describe('Raw row values in column order'),
    data: z.record(z.string(), z.string()).describe('Row values keyed by the header row'),
    name: z.string().optional().describe('Lead name mapped from a Name-like column'),
    email: z.string().optional().describe('Lead email mapped from an Email-like column'),
    company: z.string().optional().describe('Company mapped from a Company-like column'),
    status: z.string().optional().describe('Status mapped from a Status-like column'),
    added: z.string().optional().describe('Added date mapped from an Added/Created-like column')
});

type Metadata = z.infer<typeof MetadataSchema>;
type Lead = z.infer<typeof LeadSchema>;

type SpreadsheetResponse = {
    properties?: {
        title?: string;
    };
    sheets?: Array<{
        properties?: {
            sheetId?: number;
            title?: string;
            index?: number;
        };
    }>;
};

type ValueRangeResponse = {
    values?: Array<Array<string | number | boolean>>;
};

const sync = createSync({
    description: 'Imports rows from the connected Google Sheet and refreshes them every hour.',
    version: '1.0.0',
    frequency: 'every hour',
    autoStart: false,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    metadata: MetadataSchema,
    models: {
        Lead: LeadSchema
    },

    exec: async (nango) => {
        const metadata = await nango.getMetadata<Metadata>();
        if (!metadata?.spreadsheetId) {
            throw new Error('spreadsheetId is required in connection metadata before fetch-spreadsheet-rows can run.');
        }

        // Blocker: the Google Sheets Values API returns current range values only;
        // it has no row-level changed-since filter, cursor, or deleted-row feed.
        await refreshSpreadsheetRows(nango, metadata);
    }
});

export type NangoSyncLocal = Parameters<(typeof sync)['exec']>[0];
export default sync;

async function refreshSpreadsheetRows(nango: NangoSyncLocal, metadata: Metadata): Promise<void> {
    await nango.trackDeletesStart('Lead');

    const sheet = await getSelectedSheet(nango, metadata);
    const range = metadata.range ?? `${quoteSheetTitle(sheet.title)}!A:Z`;
    const startRow = getRangeStartRow(range);
    const headerRow = metadata.headerRow ?? startRow;
    const headerIndex = Math.max(0, headerRow - startRow);

    const valuesResponse = await nango.get<ValueRangeResponse>({
        // https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/get
        endpoint: `/v4/spreadsheets/${encodeURIComponent(metadata.spreadsheetId)}/values/${encodeURIComponent(range)}`,
        baseUrlOverride: SHEETS_API_BASE_URL,
        params: {
            majorDimension: 'ROWS',
            valueRenderOption: 'FORMATTED_VALUE'
        },
        retries: 3
    });

    const rows = valuesResponse.data.values ?? [];
    const headers = (rows[headerIndex] ?? []).map((value, index) => normalizeHeaderValue(value, index));
    const leads = rows
        .slice(headerIndex + 1)
        .map((values, index) => mapRowToLead(metadata.spreadsheetId, sheet, headers, values, headerRow + index + 1))
        .filter((lead) => lead.values.some((value) => value.trim() !== ''));

    for (const batch of chunk(leads, BATCH_SIZE)) {
        await nango.batchSave(batch, 'Lead');
    }

    await nango.trackDeletesEnd('Lead');
}

async function getSelectedSheet(nango: NangoSyncLocal, metadata: Metadata): Promise<{ id: number; title: string }> {
    const response = await nango.get<SpreadsheetResponse>({
        // https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/get
        endpoint: `/v4/spreadsheets/${encodeURIComponent(metadata.spreadsheetId)}`,
        baseUrlOverride: SHEETS_API_BASE_URL,
        params: {
            includeGridData: 'false',
            fields: 'properties/title,sheets/properties(sheetId,title,index)'
        },
        retries: 3
    });

    const sheets = [...(response.data.sheets ?? [])].sort((left, right) => (left.properties?.index ?? 0) - (right.properties?.index ?? 0));
    const selected = metadata.sheetTitle ? sheets.find((sheet) => sheet.properties?.title === metadata.sheetTitle) : sheets[0];
    const sheetId = selected?.properties?.sheetId;
    const title = selected?.properties?.title;

    if (sheetId === undefined || !title) {
        const spreadsheetTitle = response.data.properties?.title ?? metadata.spreadsheetId;
        throw new Error(`No readable sheet tab found for ${spreadsheetTitle}.`);
    }

    return { id: sheetId, title };
}

function mapRowToLead(spreadsheetId: string, sheet: { id: number; title: string }, headers: string[], row: Array<string | number | boolean>, rowNumber: number): Lead {
    const values = row.map(cellToString);
    const data = headers.reduce<Record<string, string>>((record, header, index) => {
        record[header] = values[index] ?? '';
        return record;
    }, {});

    return omitEmpty({
        id: `${spreadsheetId}:${sheet.id}:${rowNumber}`,
        spreadsheet_id: spreadsheetId,
        sheet_id: sheet.id,
        sheet_title: sheet.title,
        row_number: rowNumber,
        values,
        data,
        name: pickField(data, ['name', 'lead name', 'full name']),
        email: pickField(data, ['email', 'email address']),
        company: pickField(data, ['company', 'company name', 'account', 'organization']),
        status: pickField(data, ['status', 'stage']),
        added: pickField(data, ['added', 'date added', 'created', 'created date', 'created at'])
    });
}

function pickField(data: Record<string, string>, aliases: string[]): string | undefined {
    const fields = new Map(Object.entries(data).map(([key, value]) => [normalizeKey(key), value]));

    for (const alias of aliases) {
        const value = fields.get(alias);
        if (value?.trim()) {
            return value;
        }
    }

    return undefined;
}

function omitEmpty(lead: Lead): Lead {
    const normalized: Lead = {
        id: lead.id,
        spreadsheet_id: lead.spreadsheet_id,
        sheet_id: lead.sheet_id,
        sheet_title: lead.sheet_title,
        row_number: lead.row_number,
        values: lead.values,
        data: lead.data
    };

    if (lead.name) {
        normalized.name = lead.name;
    }
    if (lead.email) {
        normalized.email = lead.email;
    }
    if (lead.company) {
        normalized.company = lead.company;
    }
    if (lead.status) {
        normalized.status = lead.status;
    }
    if (lead.added) {
        normalized.added = lead.added;
    }

    return normalized;
}

function normalizeHeaderValue(value: string | number | boolean, index: number): string {
    const header = cellToString(value).trim();
    return header || `column_${index + 1}`;
}

function cellToString(value: string | number | boolean | undefined): string {
    if (value === undefined) {
        return '';
    }

    return String(value);
}

function normalizeKey(value: string): string {
    return value.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

function quoteSheetTitle(title: string): string {
    return `'${title.replace(/'/g, "''")}'`;
}

function getRangeStartRow(range: string): number {
    const rangePart = range.includes('!') ? range.slice(range.lastIndexOf('!') + 1) : range;
    const match = /^[A-Z]+(\d+)/i.exec(rangePart);
    return match?.[1] ? Number(match[1]) : 1;
}

function chunk<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];

    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }

    return chunks;
}
