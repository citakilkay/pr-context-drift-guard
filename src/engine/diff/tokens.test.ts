import { expect, it } from 'vitest';
import { isIdentifierShaped, tokenize } from './tokens.ts';

it.each([
  ['DecisionService', true], ['judgeBucket', true], ['CLOB_MAX_RETRIES', true], ['max-proposals', true], ['app.settings', true],
  ['v2Client', true], ['order', false], ['Order', false], ['config', false], ['this', false], ['JSON', false], ['TODO', false], ['abc', false],
])('isIdentifierShaped(%s) is %s', (token, want) => expect(isIdentifierShaped(token)).toBe(want));

it('keeps dotted names whole and adds their parts', () => {
  expect(tokenize('cfg.maxProposals = getX(a_b)')).toEqual(['cfg.maxProposals', 'cfg', 'maxProposals', 'getX', 'a_b']);
});
