import { createAction } from 'nango';
import * as z from 'zod';

const SHEETS_API_BASE_URL = 'https://sheets.googleapis.com';

const InputSchema = z.object({
    spreadsheetId: z.string().min(1).optional().describe('Google spreadsheet ID. Defaults to the connection metadata spreadsheetId when omitted.'),
    sheetTitle: z.string().optional().describe('Sheet tab title to search, for example Sheet1. Defaults to the first tab.'),
    find: z.string().min(1).describe('Text to search for, for example Widget Pro'),
    replacement: z.string().describe('Text to replace each match with, for example Nango pro'),
    matchCase: z.boolean().optional().describe('Whether the search is case-sensitive. Default true.'),
    matchEntireCell: z.boolean().optional().describe('Whether the whole cell must equal find. Default false (substring match).')
});

const OutputSchema = z.object({
    spreadsheetId: z.string().describe('Google spreadsheet ID'),
    sheetTitle: z.string().describe('Sheet tab that was searched'),
    occurrencesChanged: z.number().int().describe('Number of occurrences replaced'),
    valuesChanged: z.number().int().describe('Number of cells whose value changed'),
    rowsChanged: z.number().int().describe('Number of rows with at least one changed cell')
});

type SpreadsheetResponse = {
    sheets?: Array<{
        properties?: {
            sheetId?: number;
            title?: string;
            index?: number;
        };
    }>;
};

type BatchUpdateResponse = {
    replies?: Array<{
        findReplace?: {
            valuesChanged?: number;
            rowsChanged?: number;
            occurrencesChanged?: number;
        };
    }>;
};

const action = createAction({
    description: 'Finds and replaces text across a sheet tab in the connected Google Sheet.',
    version: '1.0.0',
    endpoint: {
        method: 'POST',
        path: '/find-replace',
        group: 'Spreadsheets'
    },
    input: InputSchema,
    output: OutputSchema,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],

    exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
        const spreadsheetId = await resolveSpreadsheetId(nango, input.spreadsheetId);
        const sheet = await getSelectedSheet(nango, spreadsheetId, input.sheetTitle);

        const response = await nango.post<BatchUpdateResponse>({
            // https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/batchUpdate
            endpoint: `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
            baseUrlOverride: SHEETS_API_BASE_URL,
            data: {
                requests: [
                    {
                        findReplace: {
                            find: input.find,
                            replacement: input.replacement,
                            matchCase: input.matchCase ?? true,
                            matchEntireCell: input.matchEntireCell ?? false,
                            sheetId: sheet.id
                        }
                    }
                ]
            },
            // A single batchUpdate write; do not retry to avoid surprising re-application.
            retries: 0
        });

        const result = response.data.replies?.[0]?.findReplace ?? {};

        return {
            spreadsheetId,
            sheetTitle: sheet.title,
            occurrencesChanged: result.occurrencesChanged ?? 0,
            valuesChanged: result.valuesChanged ?? 0,
            rowsChanged: result.rowsChanged ?? 0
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

async function getSelectedSheet(nango: NangoActionLocal, spreadsheetId: string, requestedTitle?: string): Promise<{ id: number; title: string }> {
    const response = await nango.get<SpreadsheetResponse>({
        // https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/get
        endpoint: `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}`,
        baseUrlOverride: SHEETS_API_BASE_URL,
        params: {
            includeGridData: 'false',
            fields: 'sheets/properties(sheetId,title,index)'
        },
        retries: 3
    });

    const sheets = [...(response.data.sheets ?? [])].sort((left, right) => (left.properties?.index ?? 0) - (right.properties?.index ?? 0));
    const selected = requestedTitle ? sheets.find((sheet) => sheet.properties?.title === requestedTitle) : sheets[0];
    const sheetId = selected?.properties?.sheetId;
    const title = selected?.properties?.title;

    if (sheetId === undefined || !title) {
        throw new nango.ActionError({
            type: 'no_sheet',
            message: requestedTitle ? `No sheet tab named "${requestedTitle}" was found.` : 'No readable sheet tab was found in the spreadsheet.'
        });
    }

    return { id: sheetId, title };
}
