import { createAction } from 'nango';
import * as z from 'zod';

const SHEETS_API_BASE_URL = 'https://sheets.googleapis.com';

const InputSchema = z.object({
    spreadsheetId: z.string().min(1).describe('Google spreadsheet ID, for example 1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'),
    sheetTitle: z.string().optional().describe('Sheet tab title to append to, for example Sheet1. Defaults to the first tab.'),
    values: z.array(z.string()).min(1).describe('Row values in column order, for example ["ORD-1101","2026-06-12","Widget Pro","East","1234.56"]')
});

const OutputSchema = z.object({
    spreadsheetId: z.string().describe('Google spreadsheet ID'),
    sheetTitle: z.string().describe('Sheet tab the row was appended to'),
    updatedRange: z.string().describe("A1 range that was written, for example 'Sheet1'!A102:E102"),
    updatedRows: z.number().int().describe('Number of rows appended'),
    rowNumber: z.number().int().describe('One-based row number the new row landed on, parsed from updatedRange')
});

type SpreadsheetResponse = {
    sheets?: Array<{
        properties?: {
            title?: string;
            index?: number;
        };
    }>;
};

type AppendResponse = {
    updates?: {
        updatedRange?: string;
        updatedRows?: number;
    };
};

const action = createAction({
    description: 'Appends a single row to the connected Google Sheet.',
    version: '1.0.0',
    endpoint: {
        method: 'POST',
        path: '/append-row',
        group: 'Spreadsheets'
    },
    input: InputSchema,
    output: OutputSchema,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],

    exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
        const sheetTitle = await resolveSheetTitle(nango, input.spreadsheetId, input.sheetTitle);
        const range = quoteSheetTitle(sheetTitle);

        const response = await nango.post<AppendResponse>({
            // https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/append
            endpoint: `/v4/spreadsheets/${encodeURIComponent(input.spreadsheetId)}/values/${encodeURIComponent(range)}:append`,
            baseUrlOverride: SHEETS_API_BASE_URL,
            params: {
                valueInputOption: 'USER_ENTERED',
                insertDataOption: 'INSERT_ROWS'
            },
            data: {
                majorDimension: 'ROWS',
                values: [input.values]
            },
            // Appending is not idempotent; do not retry or we risk duplicate rows.
            retries: 0
        });

        const updatedRange = response.data.updates?.updatedRange ?? '';

        return {
            spreadsheetId: input.spreadsheetId,
            sheetTitle,
            updatedRange,
            updatedRows: response.data.updates?.updatedRows ?? 1,
            rowNumber: parseRowNumber(updatedRange)
        };
    }
});

export type NangoActionLocal = Parameters<(typeof action)['exec']>[0];
export default action;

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

function quoteSheetTitle(title: string): string {
    return `'${title.replace(/'/g, "''")}'`;
}

function parseRowNumber(range: string): number {
    const rangePart = range.includes('!') ? range.slice(range.lastIndexOf('!') + 1) : range;
    const match = /^[A-Z]+(\d+)/i.exec(rangePart);
    return match?.[1] ? Number(match[1]) : 0;
}
