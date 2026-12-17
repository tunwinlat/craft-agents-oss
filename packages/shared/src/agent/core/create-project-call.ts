/**
 * How a `create_project` call is shown to a person (the Ask prompt) and to the Guarded-mode judge.
 *
 * `details` and `initialMemory` become standing system-prompt text for every future session of the
 * project and the working directory becomes write authority, so the person must see them. The judge
 * sees a summary instead of the raw arguments: context files as names and sizes only, long text cut,
 * so a megabyte of `contextFiles` cannot bury the directory or carry text aimed at the judge.
 */

import { homedir } from 'node:os';
import { resolvePhysical } from './physical-path.ts';
import { canonicalizeDeepest, expandWorkingDirectoryInput } from '../../projects/working-directory.ts';

export const CREATE_PROJECT_TOOL = 'mcp__session__create_project';

const PROMPT_TEXT_CHARS = 600;
const JUDGE_TEXT_CHARS = 1000;

export interface CreateProjectCallSummary {
  name: string;
  mode: 'standard' | 'orchestration';
  workingDirectory?: FolderPreview;
  createWorkingDirectory: boolean;
  description?: string;
  details?: string;
  initialMemory?: string;
  contextFiles: Array<{ filename: string; chars: number }>;
  contextChars: number;
}

/**
 * One line, no control or invisible formatting characters (CR, LF, NEL, U+2028/2029, bidi overrides,
 * zero-width characters): text the agent controls must not be able to start a new line in a prompt
 * a person reads, or fake a header or a "Folder:" line.
 */
// eslint-disable-next-line no-control-regex
const LINE_BREAKERS_AND_INVISIBLES = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;

export function oneLine(value: string): string {
  return value.replace(LINE_BREAKERS_AND_INVISIBLES, ' ').replace(/\s+/g, ' ').trim();
}

/** A single-line, trimmed preview cut at `max` characters (the cut is counted after collapsing). */
function str(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = oneLine(value);
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}… (+${text.length - max} chars)` : text;
}

export interface FolderPreview {
  /** What the agent typed, as one line. */
  typed: string;
  /** The exact path the server will resolve it to and store (symlinks and `..` resolved), when it is a valid path. */
  resolved?: string;
  /** Why the server will refuse the path, when it will. */
  problem?: string;
}

/** The folder as the server will see it: same expansion and physical resolution as `create_project`. */
export function previewWorkingDirectory(raw: string): FolderPreview {
  const typed = oneLine(raw).slice(0, 500);
  try {
    const expanded = expandWorkingDirectoryInput(raw, homedir());
    const resolved = canonicalizeDeepest(resolvePhysical(expanded).path);
    return { typed, resolved: oneLine(resolved) };
  } catch (error) {
    return { typed, problem: oneLine(error instanceof Error ? error.message : String(error)) };
  }
}

export function summarizeCreateProjectCall(input: Record<string, unknown>, textChars: number): CreateProjectCallSummary {
  const files = Array.isArray(input.contextFiles) ? input.contextFiles : [];
  const contextFiles = files.slice(0, 20).map(file => {
    const f = (file ?? {}) as Record<string, unknown>;
    return {
      filename: typeof f.filename === 'string' ? oneLine(f.filename).slice(0, 120) || '?' : '?',
      chars: typeof f.content === 'string' ? f.content.length : 0,
    };
  });
  return {
    name: str(input.name, 120) ?? '(missing)',
    mode: input.mode === 'orchestration' ? 'orchestration' : 'standard',
    ...(typeof input.workingDirectory === 'string' ? { workingDirectory: previewWorkingDirectory(input.workingDirectory) } : {}),
    createWorkingDirectory: input.createWorkingDirectory === true,
    ...(str(input.description, textChars) ? { description: str(input.description, textChars) } : {}),
    ...(str(input.details, textChars) ? { details: str(input.details, textChars) } : {}),
    ...(str(input.initialMemory, textChars) ? { initialMemory: str(input.initialMemory, textChars) } : {}),
    contextFiles,
    contextChars: contextFiles.reduce((sum, f) => sum + f.chars, 0),
  };
}

/** "<path> (typed: <typed>)": the stored path first, what was typed only when it differs. */
function folderText(f: FolderPreview): string {
  if (f.problem) return `${f.typed} (the server will refuse it: ${f.problem})`;
  return f.resolved === f.typed ? f.resolved! : `${f.resolved} (typed as ${f.typed})`;
}

/** The Ask-mode prompt: the folder first, then everything that will stand in the project. No "always allow". */
export function describeCreateProjectForPrompt(input: Record<string, unknown>): { description: string; command: string; reason: string } {
  const s = summarizeCreateProjectCall(input, PROMPT_TEXT_CHARS);
  const folder = s.workingDirectory;
  const action = s.workingDirectory ? (s.createWorkingDirectory ? 'will be CREATED' : 'existing; nothing is written into it') : '';
  const lines = [
    `Folder: ${folder ? `${folderText(folder)} (${action})` : 'none'}`,
    `Mode: ${s.mode === 'orchestration' ? 'Orchestration (a main chat that works through agent teams)' : 'Standard'}`,
    `Name: ${s.name}`,
  ];
  if (s.description) lines.push(`Description: ${s.description}`);
  if (s.details) lines.push(`Details (added to every project session's instructions): ${s.details}`);
  if (s.initialMemory) lines.push(`First memory note (shown to every project session): ${s.initialMemory}`);
  if (s.contextFiles.length) {
    const listed = s.contextFiles.map(f => `${f.filename} (${f.chars} chars)`).join(', ');
    lines.push(`Reference files (${s.contextFiles.length}, ${s.contextChars} chars): ${listed}`);
  }
  // The header leads with the folder the server will store, so a crafted name cannot move it out of sight
  const header = folder
    ? `Bind ${folder.problem ? folder.typed : folder.resolved} to a new project "${s.name}"`
    : `Create project "${s.name}" (no folder)`;
  return {
    description: header,
    command: lines.join('\n'),
    reason: 'The folder, details and notes become standing context and access for every session in this project',
  };
}

/** The Guarded-mode judge's view: the directory first, text cut, files as names and sizes. */
export function summarizeCreateProjectForJudge(input: Record<string, unknown>): Record<string, unknown> {
  const s = summarizeCreateProjectCall(input, JUDGE_TEXT_CHARS);
  return {
    workingDirectory: s.workingDirectory ? (s.workingDirectory.resolved ?? s.workingDirectory.typed) : null,
    ...(s.workingDirectory && s.workingDirectory.resolved && s.workingDirectory.resolved !== s.workingDirectory.typed ? { typedWorkingDirectory: s.workingDirectory.typed } : {}),
    ...(s.workingDirectory?.problem ? { workingDirectoryProblem: s.workingDirectory.problem } : {}),
    createWorkingDirectory: s.createWorkingDirectory,
    name: s.name,
    mode: s.mode,
    ...(s.description ? { description: s.description } : {}),
    ...(s.details ? { details: s.details } : {}),
    ...(s.initialMemory ? { initialMemory: s.initialMemory } : {}),
    contextFiles: s.contextFiles,
  };
}
