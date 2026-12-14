import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { sniffMimeType } from './client.ts';
import { discardMediaOutput, PARTIAL_PREFIX } from './safe-fetch.ts';
import type { MediaAsset, MediaImageInput, MediaOutput } from './types.ts';

const INDEX = 'index.json';
const MAX_INPUT_IMAGE_BYTES = 25 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
};

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
};

/** Move a streamed temp file into place: rename, or copy + delete across filesystems (EXDEV). */
function moveInto(from: string, to: string): void {
  try {
    renameSync(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      rmSync(from, { force: true });
      throw error;
    }
  }
  try {
    copyFileSync(from, to, constants.COPYFILE_EXCL);
  } catch (error) {
    rmSync(to, { force: true });
    throw error;
  } finally {
    rmSync(from, { force: true });
  }
}

export { discardMediaOutput } from './safe-fetch.ts';

/** `.partial-*` files older than this are leftovers of a crashed job and are swept by `save`. */
const STALE_PARTIAL_MS = 24 * 60 * 60_000;

/** Best effort: remove abandoned `.partial-*` files (a live job's file is at most ~1 h old). */
function sweepStalePartials(dir: string, now = Date.now()): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(PARTIAL_PREFIX)) continue;
      const file = join(dir, name);
      try { if (now - statSync(file).mtimeMs > STALE_PARTIAL_MS) rmSync(file, { force: true }); } catch { /* raced */ }
    }
  } catch { /* unreadable dir: nothing to sweep */ }
}

/** Generated media for one session, kept in `<session>/data/media` with a small index. */
export class MediaStore {
  readonly dir: string;

  constructor(dataFolderPath: string) {
    this.dir = join(dataFolderPath, 'media');
  }

  list(): MediaAsset[] {
    try {
      const parsed = JSON.parse(readFileSync(join(this.dir, INDEX), 'utf8'));
      return Array.isArray(parsed) ? parsed.filter(a => a && typeof a.path === 'string') : [];
    } catch {
      return [];
    }
  }

  /** The most recent generated image that still exists. */
  lastImage(): MediaAsset | undefined {
    return this.list().filter(a => a.kind === 'image' && existsSync(a.path)).at(-1);
  }

  /** Save an output (taking ownership of its temp file, which is moved or removed). */
  save(output: MediaOutput, meta: Omit<MediaAsset, 'path' | 'kind' | 'mimeType' | 'createdAt'>): MediaAsset {
    try {
      // A session deleted while its job ran must stay deleted: create `media` only inside a session
      // folder that still exists (`data` itself may be missing in an older session), never the folder chain (#29).
      const sessionDir = dirname(dirname(this.dir));
      if (!existsSync(sessionDir)) throw new Error('This session no longer exists; the result was not saved.');
      mkdirSync(this.dir, { recursive: true });
    } catch (error) {
      discardMediaOutput(output);
      throw error;
    }
    sweepStalePartials(this.dir);
    const kind: MediaAsset['kind'] = output.mimeType.startsWith('video/') ? 'video' : 'image';
    const ext = EXTENSIONS[output.mimeType] ?? (kind === 'video' ? 'mp4' : 'png');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
    const slug = meta.prompt.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || kind;
    let file = join(this.dir, `${kind}-${stamp}-${slug}.${ext}`);
    for (let i = 2; existsSync(file); i++) file = join(this.dir, `${kind}-${stamp}-${slug}-${i}.${ext}`);
    if (output.filePath) moveInto(output.filePath, file);
    else if (output.bytes) writeFileSync(file, output.bytes);
    else throw new Error('The provider returned no media.');
    const asset: MediaAsset = { ...meta, path: file, kind, mimeType: output.mimeType, createdAt: Date.now() };
    writeFileSync(join(this.dir, INDEX), JSON.stringify([...this.list(), asset], null, 2));
    return asset;
  }

  /**
   * Load an input image: an absolute path (a generated image, an attachment, any local image),
   * or "last"/omitted for the most recent generated image.
   */
  readImage(pathOrLast: string | undefined, baseDir?: string): { image: MediaImageInput; path: string } {
    let path = pathOrLast?.trim();
    if (!path || path === 'last') {
      const last = this.lastImage();
      if (!last) throw new Error('No image to use yet. Generate one first, or pass the path of an image.');
      path = last.path;
    }
    if (path.startsWith('~/')) path = join(process.env.HOME ?? '', path.slice(2));
    if (!isAbsolute(path)) path = resolve(baseDir ?? this.dir, path);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`Image not found: ${path}`);
    if (statSync(path).size > MAX_INPUT_IMAGE_BYTES) throw new Error(`Image is larger than 25 MB: ${path}`);
    const bytes = new Uint8Array(readFileSync(path));
    const mimeType = sniffMimeType(bytes, MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream');
    if (!mimeType.startsWith('image/')) throw new Error(`Not an image: ${path}`);
    return { image: { bytes, mimeType }, path };
  }
}
