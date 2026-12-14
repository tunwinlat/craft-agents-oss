import { getSessionPath } from '../sessions/storage.ts';

// Kept apart from store.ts so the store (and service.ts) stay free of the sessions/config storage graph.

/**
 * The folders an edit_image / generate_video input image may come from (#32):
 * - the session folder (`<workspace>/sessions/<id>`): generated media (`data/media`), files the user
 *   attached (`attachments/`, a sibling of `data/`), files the session's API sources downloaded
 *   (`downloads/`) and its own data output (`data/`). The rest of it (plans, conversation log) is
 *   never an image, and input images must be images by content;
 * - the session working directory, when set: the user chose it as the project to work in. It is
 *   dropped at resolve time when it is a filesystem root, the home folder or a parent of it.
 * The workspace root is NOT included (every other session's files, the workspace config), and
 * neither are the home directory or the temp folder that the renderer's file reads allow.
 */
export function mediaInputAllowedDirs(workspaceRootPath: string, sessionId: string, workingDirectory?: string): string[] {
  return [
    getSessionPath(workspaceRootPath, sessionId),
    ...(workingDirectory?.trim() ? [workingDirectory] : []),
  ];
}

/**
 * What each entry of mediaInputAllowedDirs() is, by index: an "Always allow" for an image from the
 * session folder must not cover an image from the working directory, and the reverse.
 */
export const MEDIA_INPUT_ROOT_CLASSES = ['session', 'workingDirectory'] as const;
export type MediaInputRootClass = (typeof MEDIA_INPUT_ROOT_CLASSES)[number];
