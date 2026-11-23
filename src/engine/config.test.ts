import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig } from './config.ts';

describe('loadConfig', () => {
  it('returns the defaults when there is no file', () => {
    const { config, warnings } = loadConfig(null);
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(config.maxProposals).toBe(10);
    expect(config.skipDrafts).toBe(true);
    expect(config.commentLanguages).toEqual(['typescript', 'javascript']);
    expect(config.model).toEqual({ verify: null, missing: null, conflicts: null, effort: 'medium' });
    expect(warnings).toEqual([]);
  });
  it('leaves step models to the run by default, and reads model.conflicts', () => {
    expect(DEFAULT_CONFIG.model).toEqual({ verify: null, missing: null, conflicts: null, effort: 'medium' });
    expect(loadConfig('model:\n  conflicts: gpt-6.1-sol\n').config.model.conflicts).toBe('gpt-6.1-sol');
  });
  it('reads the documented keys', () => {
    const { config } = loadConfig([
      'context:', '  include: ["prompts/**/*.txt"]', '  exclude: ["vendor/**"]', '  read-only: ["mynotes*.md"]',
      '  key-docs: ["AGENTS.md"]', 'comments:', '  languages: [typescript]', 'max-proposals: 5', 'skip-drafts: false',
      'model:', '  verify: claude-haiku-5-5', '  effort: low',
    ].join('\n'));
    expect(config).toMatchObject({
      include: ['prompts/**/*.txt'], exclude: ['vendor/**'], readOnly: ['mynotes*.md'], keyDocs: ['AGENTS.md'],
      commentLanguages: ['typescript'], maxProposals: 5, skipDrafts: false,
      model: { verify: 'claude-haiku-5-5', missing: null, effort: 'low' },
    });
  });
  it('keeps defaults and warns on bad YAML, bad values and unknown keys', () => {
    expect(loadConfig('max-proposals: [').warnings[0]).toMatch(/could not be parsed/);
    const r = loadConfig('max-proposals: -1\nunknown-key: 1');
    expect(r.config.maxProposals).toBe(10);
    expect(r.warnings).toEqual(['max-proposals: must be an integer from 1 to 50; using the default', 'unknown key unknown-key']);
  });
  it('warns when a section or the whole file is not a mapping, and accepts an empty section', () => {
    expect(loadConfig('context: 5\nmodel: [a]')).toEqual({ config: DEFAULT_CONFIG,
      warnings: ['context: must be a mapping; using the default', 'model: must be a mapping; using the default'] });
    expect(loadConfig('- a\n- b')).toEqual({ config: DEFAULT_CONFIG, warnings: ['config could not be parsed: the top level must be a mapping; using defaults'] });
    expect(loadConfig('context:\nmax-proposals: 3')).toEqual({ config: { ...DEFAULT_CONFIG, maxProposals: 3 }, warnings: [] });
  });
  it('reads a hierarchy list, none, and max-conflicts', () => {
    const { config, warnings } = loadConfig(`hierarchy:
  - tier: Concept
    paths: ["docs/CONCEPT.md"]
  - tier: Overview
    paths: ["docs/plan/*/00-OVERVIEW.md"]
    block: true
    binds: ["apps/weather/**"]
max-conflicts: 3
context:
  key-docs: ["AGENTS.md"]
`);
    expect(warnings).toEqual([]);
    expect(config.hierarchy).toEqual([
      { tier: 'Concept', paths: ['docs/CONCEPT.md'], block: false, draftPlanChanges: null, binds: null },
      { tier: 'Overview', paths: ['docs/plan/*/00-OVERVIEW.md'], block: true, draftPlanChanges: null, binds: ['apps/weather/**'] }]);
    expect([config.maxConflicts, config.keyDocs]).toEqual([3, ['AGENTS.md']]);
    expect(loadConfig('hierarchy: none\n').config.hierarchy).toBe('none');
    expect(loadConfig(null).config.hierarchy).toBeNull();
  });
  it('warns about a bad hierarchy and falls back to inferring one', () => {
    const r = loadConfig('hierarchy:\n  - tier: ""\n    paths: []\n');
    expect(r.config.hierarchy).toBeNull();
    expect(r.warnings).toEqual(['hierarchy: must be none or a list of tiers, each with a name and paths; inferring one instead']);
  });
  it('treats the old concept-docs key as unknown', () => {
    expect(loadConfig('context:\n  concept-docs: ["A.md"]\n').warnings).toEqual(['unknown key context.concept-docs']);
  });
});
