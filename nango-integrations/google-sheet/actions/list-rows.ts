import { createAction } from 'nango';
import * as z from 'zod';

const SHEETS_API_BASE_URL = 'https://sheets.googleapis.com';
const DEFAULT_LIMIT = 200;

const InputSchema = z.object({
    spreadsheetId: z.string().min(1).optional().describe('Google spreadsheet ID. Defaults to the connection metadata spreadsheetId when omitted.'),
    sheetTitle: z.string().optional().describe('Sheet tab title to read, for example Sheet1. Defaults to the first tab.'),
    limit: z.number().int().positive().max(1000).optional().describe('Max number of data rows to return. Default 200.')
});

const RowSchema = z.object({
    rowNumber: z.number().int().describe('One-based row number in the sheet'),
    values: z.array(z.string()).describe('Raw cell values in column order'),
    data: z.record(z.string(), z.string()).describe('Cell values keyed by the header row')
});

const OutputSchema = z.object({
    spreadsheetId: z.string().describe('Google spreadsheet ID'),
    sheetTitle: z.string().describe('Sheet tab that was read'),
    columns: z.array(z.string()).describe('Header row column names'),
    rowCount: z.number().int().describe('Total data rows in the sheet (before the limit is applied)'),
    rows: z.array(RowSchema).describe('Data rows, capped to limit')
});

type SpreadsheetResponse = {
    sheets?: Array<{
        properties?: {
            title?: string;
            index?: number;
        };
    }>;
};

type ValueRangeResponse = {
    values?: Array<Array<string | number | boolean>>;
};

const action = createAction({
    description: 'Lists rows with their sheet row numbers from the connected Google Sheet.',
    version: '1.0.0',
    endpoint: {
        method: 'GET',
        path: '/list-rows',
        group: 'Spreadsheets'
    },
    input: InputSchema,
    output: OutputSchema,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],

    exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
        const spreadsheetId = await resolveSpreadsheetId(nango, input.spreadsheetId);
        const sheetTitle = await resolveSheetTitle(nango, spreadsheetId, input.sheetTitle);
        const limit = input.limit ?? DEFAULT_LIMIT;

        const valuesResponse = await nango.get<ValueRangeResponse>({
            // https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/get
            endpoint: `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(quoteSheetTitle(sheetTitle))}!A:Z`,
            baseUrlOverride: SHEETS_API_BASE_URL,
            params: {
                majorDimension: 'ROWS',
                valueRenderOption: 'FORMATTED_VALUE'
            },
            retries: 3
        });

        const grid = valuesResponse.data.values ?? [];
        const headers = (grid[0] ?? []).map((value, index) => normalizeHeader(value, index));
        const dataRows = grid.slice(1);
        const rows = dataRows.slice(0, limit).map((values, index) => mapRow(headers, values, index + 2));

        return {
            spreadsheetId,
            sheetTitle,
            columns: headers,
            rowCount: dataRows.length,
            rows
        };
    }
});

export type NangoActionLocal = Parameters<(typeof action)['exec']>[0];
export default action;

async function resolveSpreadsheetId(nango: NangoActionLocal, provided?: string): Promise<string> {
    if (provided) {
        return provided;
    }

    const metadata = await nango.getMetadata<{ spreadsheetId?: string }>();
    if (metadata?.spreadsheetId) {
        return metadata.spreadsheetId;
    }

    throw new nango.ActionError({
        type: 'missing_spreadsheet',
        message: 'No spreadsheetId provided and none found in connection metadata.'
    });
}

async function resolveSheetTitle(nango: NangoActionLocal, spreadsheetId: string, requested?: string): Promise<string> {
    if (requested) {
        return requested;
    }

    const response = await nango.get<SpreadsheetResponse>({
        // https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/get
        endpoint: `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}`,
        baseUrlOverride: SHEETS_API_BASE_URL,
        params: {
            includeGridData: 'false',
            fields: 'sheets/properties(title,index)'
        },
        retries: 3
    });

    const sheets = [...(response.data.sheets ?? [])].sort((left, right) => (left.properties?.index ?? 0) - (right.properties?.index ?? 0));
    const title = sheets[0]?.properties?.title;

    if (!title) {
        throw new nango.ActionError({
            type: 'no_sheet',
            message: 'No readable sheet tab was found in the spreadsheet.'
        });
    }

    return title;
}

function mapRow(headers: string[], values: Array<string | number | boolean>, rowNumber: number): z.infer<typeof RowSchema> {
    const stringValues = values.map(cellToString);
    const data = headers.reduce<Record<string, string>>((record, header, index) => {
        record[header] = stringValues[index] ?? '';
        return record;
    }, {});

    return {
        rowNumber,
        values: stringValues,
        data
    };
}

function normalizeHeader(value: string | number | boolean, index: number): string {
    const header = cellToString(value).trim();
    return header || `column_${index + 1}`;
}

function cellToString(value: string | number | boolean | undefined): string {
    return value === undefined ? '' : String(value);
}

function quoteSheetTitle(title: string): string {
    return `'${title.replace(/'/g, "''")}'`;
}
