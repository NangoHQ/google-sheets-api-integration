import { vi, expect, it, describe } from 'vitest';

import createAction from '../actions/find-replace.js';

describe('google-sheet find-replace tests', () => {
  const nangoMock = new global.vitest.NangoActionMock({ 
      dirname: __dirname,
      name: "find-replace",
      Model: "ActionOutput_google_sheet_findreplace"
  });

  it('should output the action output that is expected', async () => {
      const input = await nangoMock.getInput();
      const response = await createAction.exec(nangoMock, input);
      const output = await nangoMock.getOutput();

      expect(response).toEqual(output);
  });
});
 
