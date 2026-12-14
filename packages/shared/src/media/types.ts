/**
 * Media generation (images, image edits, videos) on a provider connection.
 *
 * A connection's chat models stay in `models`; its media models live in `mediaModels`, each with
 * the role it plays. The media API style decides the request shapes (see client.ts).
 */

export const MEDIA_ROLES = ['image', 'image-edit', 'text-to-video', 'image-to-video'] as const;
export type MediaRole = (typeof MEDIA_ROLES)[number];

export const MEDIA_ROLE_LABELS: Record<MediaRole, string> = {
  image: 'Image generation',
  'image-edit': 'Image edit',
  'text-to-video': 'Text → video',
  'image-to-video': 'Image → video',
};

export interface MediaModelDefinition {
  /** Model ID sent to the provider. */
  id: string;
  /** What the model does. A model can be listed once per role. */
  role: MediaRole;
  /** Display name. */
  name?: string;
  /** Provider-specific defaults merged into every request (e.g. { "resolution": "720p" }). */
  defaults?: Record<string, unknown>;
}

/** A media model picked by the user for one role in a chat: always used for that role. */
export interface MediaModelChoice {
  /** Connection slug. */
  connection: string;
  /** Model ID on that connection. */
  model: string;
}

/** The chat's media picker: per role, the model the user chose (absent = automatic). */
export type MediaSelection = Partial<Record<MediaRole, MediaModelChoice>>;

/** One role in the chat's media picker. */
export interface MediaRoleChoices {
  role: MediaRole;
  label: string;
  options: Array<MediaModelChoice & { connectionName: string; name?: string }>;
  /** The user's choice for this chat, when set and still available. */
  selected?: MediaModelChoice;
  /** What is used when nothing is chosen. */
  automatic?: MediaModelChoice;
}

/**
 * - `venice`: Venice-style API. Images via OpenAI-compatible /images/generations, edits via
 *   JSON /image/edit (binary response), videos via /video/queue + /video/retrieve polling.
 * - `openai`: OpenAI-style API. /images/generations, multipart /images/edits, and
 *   /videos + /videos/{id} + /videos/{id}/content.
 */
export type MediaApiStyle = 'venice' | 'openai';

export interface MediaApiPaths {
  imageGeneration?: string;
  imageEdit?: string;
  videoCreate?: string;
  videoRetrieve?: string;
}

export interface MediaApiConfig {
  style: MediaApiStyle;
  /** Override endpoint paths (relative to the connection's base URL, or absolute URLs). */
  paths?: MediaApiPaths;
}

export const DEFAULT_MEDIA_PATHS: Record<MediaApiStyle, Required<MediaApiPaths>> = {
  venice: {
    imageGeneration: '/images/generations',
    imageEdit: '/image/edit',
    videoCreate: '/video/queue',
    videoRetrieve: '/video/retrieve',
  },
  openai: {
    imageGeneration: '/images/generations',
    imageEdit: '/images/edits',
    videoCreate: '/videos',
    videoRetrieve: '/videos/{id}',
  },
};

/** A generated file saved in the session's data folder. */
export interface MediaAsset {
  path: string;
  kind: 'image' | 'video';
  mimeType: string;
  model: string;
  connection: string;
  prompt: string;
  /** The image this one was made from (edit / image→video). */
  source?: string;
  createdAt: number;
}

export interface MediaRequestBase {
  prompt: string;
  /** Model ID; defaults to the connection's first model with the role. */
  model?: string;
  /** Extra provider parameters (size, aspect_ratio, resolution, duration, negative_prompt, …). */
  options?: Record<string, unknown>;
}

export interface MediaImageInput {
  bytes: Uint8Array;
  mimeType: string;
}

/**
 * A generated file: exactly one of `bytes` (in memory, e.g. images) or `filePath` (a temp file
 * outside the session folder, e.g. streamed videos). `MediaStore.save` moves `filePath` into
 * place; a caller that does not save must call `discardMediaOutput` to remove it.
 */
export interface MediaOutput {
  mimeType: string;
  bytes?: Uint8Array;
  filePath?: string;
}

export type MediaProgress = (message: string) => void;
