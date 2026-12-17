import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  WORKERS_DEFAULTS,
  addProfile,
  createWorker,
  saveProfile,
  saveTeam,
  updateWorker,
  validateTeam,
  type TeamWorkersConfig,
} from '../index.ts';
import type { LlmConnection } from '../../config/llm-connections.ts';

let root: string;
let outside: string;
const TEAM = 'alpha';
const teamDir = () => join(root, 'teams', TEAM);

const connections: LlmConnection[] = [
  {
    slug: 'claude', name: 'Claude', providerType: 'anthropic', authType: 'api_key', createdAt: 0,
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], defaultModel: 'claude-opus-5-5',
  } as LlmConnection,
  {
    slug: 'local', name: 'Local', providerType: 'pi_compat', authType: 'none', createdAt: 0,
    models: ['my-local-model'], defaultModel: 'my-local-model',
  } as unknown as LlmConnection,
];
const opts = { connections, defaultConnection: 'claude' };

const enabled = (over: Partial<TeamWorkersConfig> = {}): TeamWorkersConfig => ({ ...WORKERS_DEFAULTS, enabled: true, ...over });
const owner = (note = 'created') => ({ by: 'owner' as const, note });

function setup(workers?: TeamWorkersConfig) {
  saveTeam(root, TEAM, { name: 'Alpha', description: 'Test team', lead: 'lead', charter: 'Charter', ...(workers ? { workers } : {}) });
  addProfile(root, TEAM, { id: 'lead', name: 'Lead', role: 'Lead', description: 'd', instructions: 'Lead', llmConnection: 'claude', model: 'claude-opus-5-5' });
  addProfile(root, TEAM, { id: 'ann', name: 'Ann', role: 'Analyst', description: 'd', instructions: 'Analyse', llmConnection: 'claude', model: 'claude-opus-5-5', sources: ['github'] });
}

const mk = (member: string, name: string, scope = `Scope of ${name} work items`, extra: { sources?: string[] } = {}) =>
  createWorker(root, TEAM, member, { name, scope, instructions: 'Do it.', change: owner(), ...extra });

const validate = () => validateTeam(root, TEAM, opts);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'workers-validation-'));
  outside = mkdtempSync(join(tmpdir(), 'workers-validation-out-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('validateWorkers: nothing to check', () => {
  it('a team without a workers block or folder gets no worker findings', () => {
    setup();
    const r = validate();
    expect(r.errors).toEqual([]);
    expect(r.warnings.filter(w => /worker/i.test(w))).toEqual([]);
  });

  it('an enabled team with a valid worker is clean (member Opus, auto → fast)', () => {
    setup(enabled());
    mk('ann', 'Changelog formatter', 'Reformat raw commit lists', { sources: ['github'] });
    const r = validate();
    expect(r.errors).toEqual([]);
    expect(r.warnings.filter(w => /worker/i.test(w) && !w.includes('source "github" does not exist'))).toEqual([]);
  });
});

describe('validateWorkers: errors', () => {
  it('unparseable frontmatter, missing fields, owner mismatch, invalid mode', () => {
    setup(enabled());
    mkdirSync(join(teamDir(), 'workers', 'ann'), { recursive: true });
    const w = (id: string, text: string) => writeFileSync(join(teamDir(), 'workers', 'ann', `${id}.md`), text);
    w('broken', '---\nname: [oops\n---\nbody\n');
    w('no-name', '---\nowner: ann\nscope: s\n---\nbody\n');
    w('no-scope', '---\nname: N\nowner: ann\n---\nbody\n');
    w('no-body', '---\nname: N\nowner: ann\nscope: s\n---\n');
    w('wrong-owner', '---\nname: N\nowner: lead\nscope: s\n---\nbody\n');
    w('bad-mode', '---\nname: N\nowner: ann\nscope: s\npermissionMode: god\n---\nbody\n');
    const r = validate();
    expect(r.valid).toBe(false);
    for (const id of ['broken', 'no-name', 'no-scope', 'no-body', 'wrong-owner', 'bad-mode']) {
      expect(r.errors.some(e => e.includes(`${id}.md`))).toBe(true);
    }
  });

  it('a symlinked worker file is an error and its content never appears in the result', () => {
    setup(enabled());
    writeFileSync(join(outside, 'secret.md'), '---\nname: S\nowner: ann\nscope: s\n---\nTOP-SECRET\n');
    mkdirSync(join(teamDir(), 'workers', 'ann'), { recursive: true });
    symlinkSync(join(outside, 'secret.md'), join(teamDir(), 'workers', 'ann', 'stolen.md'));
    const r = validate();
    expect(r.errors.some(e => e.includes('stolen.md') && e.includes('symlink'))).toBe(true);
    expect(JSON.stringify(r)).not.toContain('TOP-SECRET');
  });

  it('active workers owned by the lead or by a non-member', () => {
    setup(enabled());
    mk('lead', 'Lead helper');
    mk('ghost', 'Ghost helper');
    const r = validate();
    expect(r.errors.some(e => e.includes('workers/lead') && e.includes('lead cannot own'))).toBe(true);
    expect(r.errors.some(e => e.includes('workers/ghost') && e.includes('not a member'))).toBe(true);
  });

  it('assigned model with an unknown connection', () => {
    setup(enabled({ model: { mode: 'assigned', connection: 'gone', model: 'claude-haiku-5-5' } }));
    const r = validate();
    expect(r.errors.some(e => e.includes('workers.model') && e.includes('"gone"'))).toBe(true);
  });

  it('non-integer caps and a broken block are errors (fail closed: disabled)', () => {
    setup();
    writeFileSync(join(teamDir(), 'TEAM.md'), '---\nname: Alpha\ndescription: d\nlead: lead\nworkers:\n  enabled: true\n  maxPerMember: 2.5\n---\nCharter\n');
    expect(validate().errors.some(e => e.includes('maxPerMember') && e.includes('whole number'))).toBe(true);
    writeFileSync(join(teamDir(), 'TEAM.md'), '---\nname: Alpha\ndescription: d\nlead: lead\nworkers: maybe\n---\nCharter\n');
    expect(validate().errors.some(e => e.includes('workers') && e.includes('disabled'))).toBe(true);
  });
});

describe('validateWorkers: warnings', () => {
  it('caps above the ceiling are warnings (clamped), not errors', () => {
    setup();
    writeFileSync(join(teamDir(), 'TEAM.md'), '---\nname: Alpha\ndescription: d\nlead: lead\nworkers:\n  enabled: true\n  maxPerMember: 500\n---\nCharter\n');
    const r = validate();
    expect(r.errors.filter(e => e.includes('maxPerMember'))).toEqual([]);
    expect(r.warnings.some(w => w.includes('maxPerMember') && w.includes('ceiling'))).toBe(true);
  });

  it('assigned model not listed on its connection', () => {
    setup(enabled({ model: { mode: 'assigned', connection: 'claude', model: 'claude-haiku-4-5' } }));
    const r = validate();
    expect(r.errors).toEqual([]);
    expect(r.warnings.some(w => w.includes('"claude-haiku-4-5"') && w.includes('not listed'))).toBe(true);
  });

  it('a member whose model is not strictly above the worker model gets a warning (tier rule)', () => {
    setup(enabled({ model: { mode: 'assigned', connection: 'claude', model: 'claude-sonnet-5-5' } }));
    addProfile(root, TEAM, { id: 'sam', name: 'Sam', role: 'R', description: 'd', instructions: 'i', llmConnection: 'claude', model: 'claude-sonnet-5-5' });
    addProfile(root, TEAM, { id: 'hal', name: 'Hal', role: 'R', description: 'd', instructions: 'i', llmConnection: 'claude', model: 'claude-haiku-5-5' });
    const r = validate();
    expect(r.warnings.some(w => w.startsWith('profiles/sam.md') && w.includes('cannot use workers'))).toBe(true);
    expect(r.warnings.some(w => w.startsWith('profiles/hal.md') && w.includes('cannot use workers'))).toBe(true);
    expect(r.warnings.some(w => w.startsWith('profiles/ann.md') && w.includes('cannot use workers'))).toBe(false);
    expect(r.warnings.some(w => w.startsWith('profiles/lead.md'))).toBe(false); // the lead has no workers
    expect(r.errors).toEqual([]);
  });

  it('auto mode: haiku member (nothing below) and unknown-model member are warned', () => {
    setup(enabled());
    addProfile(root, TEAM, { id: 'hal', name: 'Hal', role: 'R', description: 'd', instructions: 'i', llmConnection: 'claude', model: 'claude-haiku-5-5' });
    addProfile(root, TEAM, { id: 'lou', name: 'Lou', role: 'R', description: 'd', instructions: 'i', llmConnection: 'local', model: 'my-local-model' });
    const r = validate();
    expect(r.warnings.some(w => w.startsWith('profiles/hal.md') && w.includes('fast-tier'))).toBe(true);
    expect(r.warnings.some(w => w.startsWith('profiles/lou.md') && w.includes("isn't known"))).toBe(true);
  });

  it('tier warnings are only given while workers are enabled', () => {
    setup(enabled({ enabled: false }));
    addProfile(root, TEAM, { id: 'hal', name: 'Hal', role: 'R', description: 'd', instructions: 'i', llmConnection: 'claude', model: 'claude-haiku-5-5' });
    expect(validate().warnings.some(w => w.includes('cannot use workers'))).toBe(false);
  });

  it('worker files on a team that is off, or has no block', () => {
    setup();
    mk('ann', 'Orphan helper');
    expect(validate().warnings.some(w => w.includes('not enabled'))).toBe(true);
    saveTeam(root, TEAM, { workers: enabled({ enabled: false }) });
    expect(validate().warnings.some(w => w.includes('disabled'))).toBe(true);
  });

  it('more active workers than maxPerMember', () => {
    setup(enabled({ maxPerMember: 1 }));
    mk('ann', 'First helper', 'Format changelog entries');
    mk('ann', 'Second helper', 'Count unrelated zebras');
    expect(validate().warnings.some(w => w.includes('workers/ann') && w.includes('above maxPerMember (1)'))).toBe(true);
  });

  it('archived worker whose owner is gone; archived ones do not count against the cap', () => {
    setup(enabled({ maxPerMember: 1 }));
    const w = mk('ghost', 'Old helper');
    updateWorker(root, TEAM, 'ghost', w.id, w.revision, { status: 'archived' }, { by: 'user', note: 'owner removed' });
    const r = validate();
    expect(r.errors).toEqual([]);
    expect(r.warnings.some(x => x.includes('workers/ghost') && x.includes('no longer exists'))).toBe(true);
    const a = mk('ann', 'One');
    updateWorker(root, TEAM, 'ann', a.id, a.revision, { status: 'archived' }, { by: 'user', note: 'x' });
    mk('ann', 'Two helper');
    expect(validate().warnings.some(x => x.includes('above maxPerMember'))).toBe(false);
  });

  it('worker sources outside the owner\'s sources or the workspace', () => {
    setup(enabled());
    mk('ann', 'Source user', 'Query things', { sources: ['github', 'linear'] });
    const r = validate();
    expect(r.warnings.some(w => w.includes('"linear"') && w.includes("Ann's sources"))).toBe(true);
    expect(r.warnings.some(w => w.includes('"github"') && w.includes("Ann's sources"))).toBe(false);
  });

  it('two active workers with nearly the same scope', () => {
    setup(enabled());
    mk('ann', 'Changelog formatter', 'Reformat raw commit lists into the changelog template');
    mk('ann', 'Changelog formatter two', 'Reformat raw commit lists into the changelog template');
    expect(validate().warnings.some(w => w.includes('nearly the same scope'))).toBe(true);
  });

  it('a corrupt or symlinked .stats.json', () => {
    setup(enabled());
    mk('ann', 'Helper');
    writeFileSync(join(teamDir(), 'workers', 'ann', '.stats.json'), '{nope');
    expect(validate().warnings.some(w => w.includes('.stats.json'))).toBe(true);
    rmSync(join(teamDir(), 'workers', 'ann', '.stats.json'));
    writeFileSync(join(outside, 's.json'), '{}');
    symlinkSync(join(outside, 's.json'), join(teamDir(), 'workers', 'ann', '.stats.json'));
    expect(validate().warnings.some(w => w.includes('.stats.json'))).toBe(true);
  });

  it('a profile change picks up in the next validation (live model is not consulted)', () => {
    setup(enabled());
    expect(validate().warnings.some(w => w.startsWith('profiles/ann.md') && w.includes('cannot use workers'))).toBe(false);
    saveProfile(root, TEAM, 'ann', { model: 'claude-haiku-5-5' });
    expect(validate().warnings.some(w => w.startsWith('profiles/ann.md') && w.includes('cannot use workers'))).toBe(true);
  });
});
