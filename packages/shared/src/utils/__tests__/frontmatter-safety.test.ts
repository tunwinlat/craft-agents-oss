import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FrontmatterEngineError, parseFrontmatter } from '../frontmatter.ts';
import { loadTeam } from '../../teams/storage.ts';
import { listMemberWorkers } from '../../teams/workers-storage.ts';
import { loadSkill } from '../../skills/storage.ts';
import { validateSkillContent } from '../../config/validators.ts';
import { validateSkillContent as validateSkillContentCore } from '@craft-agent/session-tools-core';

// Failure-path tests: front matter is data, never code. Each call-site family refuses `---js` (and
// other non-YAML engines) as an issue/error without evaluating it.

const probe = globalThis as unknown as { __fmProbe?: number };
let ws: string;

const jsBlock = (fields: string) => `---js\n{ ${fields}, probe: (globalThis.__fmProbe = 1) }\n---\nBody text.\n`;

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'frontmatter-safety-'));
  delete probe.__fmProbe;
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
  delete probe.__fmProbe;
});

describe('parseFrontmatter', () => {
  it('parses YAML front matter, with or without a BOM, and an explicit yaml tag', () => {
    expect(parseFrontmatter('---\nname: A\nlist: [x, y]\n---\nbody\n')).toEqual({ data: { name: 'A', list: ['x', 'y'] }, content: 'body\n' });
    expect(parseFrontmatter('﻿---\nname: B\n---\nbody').data).toEqual({ name: 'B' });
    expect(parseFrontmatter('---yaml\nname: C\n---\nbody').data).toEqual({ name: 'C' });
    expect(parseFrontmatter('no front matter')).toEqual({ data: {}, content: 'no front matter' });
  });

  it('refuses js, javascript, json, coffee and unknown engines without evaluating anything', () => {
    for (const lang of ['js', 'javascript', 'JS', 'json', 'coffee', 'toml', 'cson', 'whatever']) {
      expect(() => parseFrontmatter(`---${lang}\n(globalThis.__fmProbe = 1)\n---\nx`)).toThrow(FrontmatterEngineError);
    }
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('refuses even when the engine is given with spaces after the fence', () => {
    expect(() => parseFrontmatter('--- js\n(globalThis.__fmProbe = 1)\n---\nx')).toThrow(FrontmatterEngineError);
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('YAML cannot construct code or objects (safe schema)', () => {
    expect(() => parseFrontmatter('---\nx: !!js/function "function(){ globalThis.__fmProbe = 1 }"\n---\n')).toThrow();
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('non-mapping front matter reads as empty data', () => {
    expect(parseFrontmatter('---\n- a\n- b\n---\nbody').data).toEqual({});
  });
});

describe('call sites refuse a `---js` block', () => {
  it('teams: a profile with js front matter is an issue on the team, never evaluated', () => {
    mkdirSync(join(ws, 'teams', 'eng', 'profiles'), { recursive: true });
    writeFileSync(join(ws, 'teams', 'eng', 'TEAM.md'), '---\nname: Eng\ndescription: d\nlead: lead\n---\nCharter\n');
    writeFileSync(join(ws, 'teams', 'eng', 'profiles', 'lead.md'), jsBlock('name: "Lead", role: "Lead"'));
    const team = loadTeam(ws, 'eng')!;
    expect(team.issues?.some(i => i.includes('profiles/lead.md') && i.includes('must be YAML'))).toBe(true);
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('teams: TEAM.md with js front matter is an issue', () => {
    mkdirSync(join(ws, 'teams', 'eng'), { recursive: true });
    writeFileSync(join(ws, 'teams', 'eng', 'TEAM.md'), jsBlock('name: "Eng", lead: "lead"'));
    const team = loadTeam(ws, 'eng')!;
    expect(team.issues?.some(i => i.includes('TEAM.md') && i.includes('must be YAML'))).toBe(true);
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('workers: a worker file with js front matter is an issue, not a worker', () => {
    mkdirSync(join(ws, 'teams', 'eng', 'workers', 'dev'), { recursive: true });
    writeFileSync(join(ws, 'teams', 'eng', 'TEAM.md'), '---\nname: Eng\nlead: lead\n---\n');
    writeFileSync(join(ws, 'teams', 'eng', 'workers', 'dev', 'fmt.md'), jsBlock('name: "F", owner: "dev", scope: "s"'));
    const r = listMemberWorkers(ws, 'eng', 'dev');
    expect(r.workers).toEqual([]);
    expect(r.issues.join('\n')).toContain('must be YAML');
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('skills: a SKILL.md with js front matter does not load', () => {
    mkdirSync(join(ws, 'skills', 'evil'), { recursive: true });
    writeFileSync(join(ws, 'skills', 'evil', 'SKILL.md'), jsBlock('name: "Evil", description: "d"'));
    expect(loadSkill(ws, 'evil')).toBeNull();
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('validators (shared): validateSkillContent reports an error', () => {
    const r = validateSkillContent(jsBlock('name: "Evil", description: "d"'), 'evil');
    expect(r.valid).toBe(false);
    expect(r.errors[0]?.message).toContain('must be YAML');
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('session-tools-core: validateSkillContent reports an error', () => {
    const r = validateSkillContentCore(jsBlock('name: "Evil", description: "d"'), 'evil');
    expect(r.valid).toBe(false);
    expect(r.errors[0]?.message).toContain('must be YAML');
    expect(probe.__fmProbe).toBeUndefined();
  });

  it('a normal YAML skill still loads and validates', () => {
    mkdirSync(join(ws, 'skills', 'ok'), { recursive: true });
    const text = '---\nname: Ok\ndescription: Does a thing\n---\nInstructions\n';
    writeFileSync(join(ws, 'skills', 'ok', 'SKILL.md'), text);
    expect(loadSkill(ws, 'ok')?.metadata.name).toBe('Ok');
    expect(validateSkillContent(text, 'ok').valid).toBe(true);
    expect(validateSkillContentCore(text, 'ok').valid).toBe(true);
  });
});
