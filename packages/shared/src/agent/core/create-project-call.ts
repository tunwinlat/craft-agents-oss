/**
 * How a `create_project` call is shown to a person (the Ask prompt) and to the Guarded-mode judge.
 *
 * `details` and `initialMemory` become standing system-prompt text for every future session of the
 * project and the working directory becomes write authority, so the person must see them. The judge
 * sees a summary instead of the raw arguments: context files as names and sizes only, long text cut,
 * so a megabyte of `contextFiles` cannot bury the directory or carry text aimed at the judge.
 */

export const CREATE_PROJECT_TOOL = 'mcp__session__create_project';

const PROMPT_TEXT_CHARS = 600;
const JUDGE_TEXT_CHARS = 1000;

export interface CreateProjectCallSummary {
  name: string;
  mode: 'standard' | 'orchestration';
  workingDirectory?: string;
  createWorkingDirectory: boolean;
  description?: string;
  details?: string;
  initialMemory?: string;
  contextFiles: Array<{ filename: string; chars: number }>;
  contextChars: number;
}

function str(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const text = value.trim();
  return text.length > max ? `${text.slice(0, max)}… (+${text.length - max} chars)` : text;
}

export function summarizeCreateProjectCall(input: Record<string, unknown>, textChars: number): CreateProjectCallSummary {
  const files = Array.isArray(input.contextFiles) ? input.contextFiles : [];
  const contextFiles = files.slice(0, 20).map(file => {
    const f = (file ?? {}) as Record<string, unknown>;
    return {
      filename: typeof f.filename === 'string' ? f.filename.replace(/[\r\n\0]+/g, ' ').slice(0, 120) : '?',
      chars: typeof f.content === 'string' ? f.content.length : 0,
    };
  });
  return {
    name: str(input.name, 120) ?? '(missing)',
    mode: input.mode === 'orchestration' ? 'orchestration' : 'standard',
    ...(typeof input.workingDirectory === 'string' ? { workingDirectory: input.workingDirectory.slice(0, 500) } : {}),
    createWorkingDirectory: input.createWorkingDirectory === true,
    ...(str(input.description, textChars) ? { description: str(input.description, textChars) } : {}),
    ...(str(input.details, textChars) ? { details: str(input.details, textChars) } : {}),
    ...(str(input.initialMemory, textChars) ? { initialMemory: str(input.initialMemory, textChars) } : {}),
    contextFiles,
    contextChars: contextFiles.reduce((sum, f) => sum + f.chars, 0),
  };
}

/** The Ask-mode prompt: everything that will stand in the project afterwards. No "always allow". */
export function describeCreateProjectForPrompt(input: Record<string, unknown>): { description: string; command: string; reason: string } {
  const s = summarizeCreateProjectCall(input, PROMPT_TEXT_CHARS);
  const lines = [
    `Folder: ${s.workingDirectory ? `${s.workingDirectory}${s.createWorkingDirectory ? ' (will be CREATED)' : ' (existing; nothing is written into it)'}` : 'none'}`,
    `Mode: ${s.mode === 'orchestration' ? 'Orchestration (a main chat that works through agent teams)' : 'Standard'}`,
  ];
  if (s.description) lines.push(`Description: ${s.description}`);
  if (s.details) lines.push(`Details (added to every project session's instructions): ${s.details}`);
  if (s.initialMemory) lines.push(`First memory note (shown to every project session): ${s.initialMemory}`);
  if (s.contextFiles.length) {
    const listed = s.contextFiles.map(f => `${f.filename} (${f.chars} chars)`).join(', ');
    lines.push(`Reference files (${s.contextFiles.length}, ${s.contextChars} chars): ${listed}`);
  }
  return {
    description: `Create project "${s.name}"${s.workingDirectory ? ` in ${s.workingDirectory}` : ''}`,
    command: lines.join('\n'),
    reason: 'The folder, details and notes become standing context and access for every session in this project',
  };
}

/** The Guarded-mode judge's view: the directory first, text cut, files as names and sizes. */
export function summarizeCreateProjectForJudge(input: Record<string, unknown>): Record<string, unknown> {
  const s = summarizeCreateProjectCall(input, JUDGE_TEXT_CHARS);
  return {
    workingDirectory: s.workingDirectory ?? null,
    createWorkingDirectory: s.createWorkingDirectory,
    name: s.name,
    mode: s.mode,
    ...(s.description ? { description: s.description } : {}),
    ...(s.details ? { details: s.details } : {}),
    ...(s.initialMemory ? { initialMemory: s.initialMemory } : {}),
    contextFiles: s.contextFiles,
  };
}
