import { createAction } from 'nango';
import * as z from 'zod';

const SHEETS_API_BASE_URL = 'https://sheets.googleapis.com';

const InputSchema = z.object({
    spreadsheetId: z.string().min(1).describe('Google spreadsheet ID, for example 1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'),
    sheetTitle: z.string().optional().describe('Sheet tab title to update, for example Sheet1. Defaults to the first tab.'),
    rowNumber: z.number().int().positive().describe('One-based row number to overwrite, for example 102'),
    values: z.array(z.string()).min(1).describe('Full row values in column order, for example ["ORD-1101","2026-06-12","Widget Pro","West","1500.00"]')
});

const OutputSchema = z.object({
    spreadsheetId: z.string().describe('Google spreadsheet ID'),
    sheetTitle: z.string().describe('Sheet tab the row was updated in'),
    updatedRange: z.string().describe("A1 range that was written, for example 'Sheet1'!A102:E102"),
    updatedCells: z.number().int().describe('Number of cells updated'),
    rowNumber: z.number().int().describe('One-based row number that was updated')
});

type SpreadsheetResponse = {
    sheets?: Array<{
        properties?: {
            title?: string;
            index?: number;
        };
    }>;
};

type UpdateResponse = {
    updatedRange?: string;
    updatedCells?: number;
};

const action = createAction({
    description: 'Overwrites a single row in the connected Google Sheet by row number.',
    version: '1.0.0',
    endpoint: {
        method: 'PUT',
        path: '/update-row',
        group: 'Spreadsheets'
    },
    input: InputSchema,
    output: OutputSchema,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],

    exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
        const sheetTitle = await resolveSheetTitle(nango, input.spreadsheetId, input.sheetTitle);
        const range = `${quoteSheetTitle(sheetTitle)}!A${input.rowNumber}`;

        const response = await nango.put<UpdateResponse>({
            // https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/update
            endpoint: `/v4/spreadsheets/${encodeURIComponent(input.spreadsheetId)}/values/${encodeURIComponent(range)}`,
            baseUrlOverride: SHEETS_API_BASE_URL,
            params: {
                valueInputOption: 'USER_ENTERED'
            },
            data: {
                range,
                majorDimension: 'ROWS',
                values: [input.values]
            },
            // Writing the same values to the same range is idempotent, so retries are safe.
            retries: 3
        });

        return {
            spreadsheetId: input.spreadsheetId,
            sheetTitle,
            updatedRange: response.data.updatedRange ?? range,
            updatedCells: response.data.updatedCells ?? input.values.length,
            rowNumber: input.rowNumber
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
