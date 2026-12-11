import {
  DEFAULT_MEDIA_PATHS, type MediaApiConfig, type MediaApiPaths, type MediaImageInput, type MediaModelDefinition,
  type MediaOutput, type MediaProgress, type MediaRequestBase, type MediaRole,
} from './types.ts';

/** HTTP client for image/video generation on OpenAI-style and Venice-style APIs. */

export interface MediaEndpoint {
  baseUrl: string;
  apiKey: string;
  api: MediaApiConfig;
  fetchImpl?: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 5 * 60_000;
const VIDEO_TIMEOUT_MS = 30 * 60_000;
const VIDEO_POLL_MS = 5_000;
const MAX_MEDIA_BYTES = 512 * 1024 * 1024;

type Json = Record<string, unknown>;

function object(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

function path(ep: MediaEndpoint, key: keyof MediaApiPaths, vars: Record<string, string> = {}): string {
  const raw = ep.api.paths?.[key] || DEFAULT_MEDIA_PATHS[ep.api.style][key];
  const filled = raw.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(vars[name] ?? ''));
  if (/^https?:\/\//i.test(filled)) return filled;
  return `${ep.baseUrl.replace(/\/+$/, '')}/${filled.replace(/^\/+/, '')}`;
}

/** Detect the file type from its first bytes (providers often send octet-stream). */
export function sniffMimeType(bytes: Uint8Array, fallback = 'application/octet-stream'): string {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!);
    return brand.startsWith('qt') ? 'video/quicktime' : 'video/mp4';
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return fallback;
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function dataUrl(image: MediaImageInput): string {
  return `data:${image.mimeType};base64,${base64(image.bytes)}`;
}

async function call(ep: MediaEndpoint, url: string, init: RequestInit, signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${ep.apiKey}`);
  const res = await (ep.fetchImpl ?? fetch)(url, { ...init, headers, signal: combined });
  if (!res.ok) throw new Error(await describeError(res));
  return res;
}

async function describeError(res: Response): Promise<string> {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const json = object(JSON.parse(text));
      const err = json?.error;
      detail = typeof err === 'string' ? err
        : typeof object(err)?.message === 'string' ? String(object(err)!.message)
        : typeof json?.message === 'string' ? json.message
        : typeof json?.detail === 'string' ? json.detail
        : text;
      if (json?.needs_consent) detail = `${detail} (this model requires provider consent: ${JSON.stringify(json.needs_consent).slice(0, 400)})`;
    } catch {
      detail = text;
    }
  } catch { /* no body */ }
  return `Provider returned HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 1_000)}` : ''}`;
}

async function readBytes(res: Response): Promise<Uint8Array> {
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > MAX_MEDIA_BYTES) throw new Error(`Media is too large (${length} bytes).`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_MEDIA_BYTES) throw new Error(`Media is too large (${bytes.byteLength} bytes).`);
  return bytes;
}

function isBinary(res: Response): boolean {
  const type = res.headers.get('content-type') ?? '';
  return /^(image|video)\//.test(type) || type.startsWith('application/octet-stream');
}

/** Bytes from an image API response: raw bytes, { data: [{ b64_json | url }] }, or { images: [b64] }. */
async function imageFromResponse(ep: MediaEndpoint, res: Response, signal?: AbortSignal): Promise<MediaOutput> {
  if (isBinary(res)) {
    const bytes = await readBytes(res);
    return { bytes, mimeType: sniffMimeType(bytes, res.headers.get('content-type') ?? 'image/png') };
  }
  const json = object(await res.json());
  const first = object(Array.isArray(json?.data) ? json.data[0] : undefined);
  const b64 = typeof first?.b64_json === 'string' ? first.b64_json
    : Array.isArray(json?.images) && typeof json.images[0] === 'string' ? json.images[0] as string
    : undefined;
  if (b64) {
    const bytes = new Uint8Array(Buffer.from(b64.replace(/^data:[^;]+;base64,/, ''), 'base64'));
    return { bytes, mimeType: sniffMimeType(bytes, 'image/png') };
  }
  if (typeof first?.url === 'string') {
    const download = await (ep.fetchImpl ?? fetch)(first.url, { signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!download.ok) throw new Error(`Could not download the generated image (HTTP ${download.status}).`);
    const bytes = await readBytes(download);
    return { bytes, mimeType: sniffMimeType(bytes, download.headers.get('content-type') ?? 'image/png') };
  }
  throw new Error(`The provider returned no image: ${JSON.stringify(json).slice(0, 300)}`);
}

function body(model: MediaModelDefinition, req: MediaRequestBase): Json {
  return { ...(model.defaults ?? {}), ...(req.options ?? {}), model: model.id, prompt: req.prompt };
}

export async function generateImage(ep: MediaEndpoint, model: MediaModelDefinition, req: MediaRequestBase, signal?: AbortSignal): Promise<MediaOutput> {
  const payload = { n: 1, response_format: 'b64_json', ...body(model, req) };
  const res = await call(ep, path(ep, 'imageGeneration'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }, signal);
  return imageFromResponse(ep, res, signal);
}

export async function editImage(
  ep: MediaEndpoint, model: MediaModelDefinition, req: MediaRequestBase, image: MediaImageInput, signal?: AbortSignal,
): Promise<MediaOutput> {
  if (ep.api.style === 'openai') {
    const form = new FormData();
    for (const [key, value] of Object.entries(body(model, req))) {
      if (value !== undefined && value !== null) form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
    const ext = image.mimeType.split('/')[1] ?? 'png';
    form.append('image', new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), `image.${ext}`);
    const res = await call(ep, path(ep, 'imageEdit'), { method: 'POST', body: form }, signal);
    return imageFromResponse(ep, res, signal);
  }
  const res = await call(ep, path(ep, 'imageEdit'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body(model, req), image: base64(image.bytes) }),
  }, signal);
  return imageFromResponse(ep, res, signal);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Cancelled.')); }, { once: true });
  });
}

export async function generateVideo(
  ep: MediaEndpoint, model: MediaModelDefinition, req: MediaRequestBase, image: MediaImageInput | undefined,
  onProgress?: MediaProgress, signal?: AbortSignal, timeoutMs = VIDEO_TIMEOUT_MS,
): Promise<MediaOutput> {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  const elapsed = () => `${Math.round((Date.now() - started) / 1000)}s`;

  if (ep.api.style === 'openai') {
    const form = new FormData();
    for (const [key, value] of Object.entries(body(model, req))) {
      if (value !== undefined && value !== null) form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
    if (image) form.append('input_reference', new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), `reference.${image.mimeType.split('/')[1] ?? 'png'}`);
    const job = object(await (await call(ep, path(ep, 'videoCreate'), { method: 'POST', body: form }, signal)).json());
    const id = typeof job?.id === 'string' ? job.id : undefined;
    if (!id) throw new Error(`The provider did not return a video job: ${JSON.stringify(job).slice(0, 300)}`);
    onProgress?.(`Video job ${id} queued`);
    while (Date.now() < deadline) {
      await sleep(VIDEO_POLL_MS, signal);
      const status = object(await (await call(ep, path(ep, 'videoRetrieve', { id }), { method: 'GET' }, signal)).json());
      const state = String(status?.status ?? '');
      if (state === 'completed') {
        const res = await call(ep, `${path(ep, 'videoRetrieve', { id })}/content`, { method: 'GET' }, signal);
        const bytes = await readBytes(res);
        return { bytes, mimeType: sniffMimeType(bytes, 'video/mp4') };
      }
      if (state === 'failed' || state === 'cancelled') {
        throw new Error(`Video generation ${state}: ${JSON.stringify(status?.error ?? status).slice(0, 400)}`);
      }
      onProgress?.(`Generating video (${typeof status?.progress === 'number' ? `${status.progress}%, ` : ''}${elapsed()})`);
    }
    throw new Error('Video generation timed out.');
  }

  // Venice style: queue, then poll /video/retrieve until it returns the file (or a download URL).
  const queued = object(await (await call(ep, path(ep, 'videoCreate'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body(model, req), ...(image && { image_url: dataUrl(image) }) }),
  }, signal)).json());
  if (queued?.needs_consent) {
    throw new Error(`This video model needs provider consent before use: ${JSON.stringify(queued.needs_consent).slice(0, 500)}`);
  }
  const queueId = typeof queued?.queue_id === 'string' ? queued.queue_id : undefined;
  if (!queueId) throw new Error(`The provider did not return a queue ID: ${JSON.stringify(queued).slice(0, 300)}`);
  const downloadUrl = typeof queued?.download_url === 'string' ? queued.download_url : undefined;
  onProgress?.(`Video queued (${queueId})`);

  while (Date.now() < deadline) {
    await sleep(VIDEO_POLL_MS, signal);
    const res = await call(ep, path(ep, 'videoRetrieve'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model.id, queue_id: queueId }),
    }, signal);
    if (isBinary(res)) {
      const bytes = await readBytes(res);
      return { bytes, mimeType: sniffMimeType(bytes, 'video/mp4') };
    }
    const status = object(await res.json());
    const state = String(status?.status ?? '').toUpperCase();
    if (state === 'COMPLETED' && downloadUrl) {
      const download = await (ep.fetchImpl ?? fetch)(downloadUrl, { signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!download.ok) throw new Error(`Could not download the generated video (HTTP ${download.status}).`);
      const bytes = await readBytes(download);
      return { bytes, mimeType: sniffMimeType(bytes, 'video/mp4') };
    }
    if (status?.error || state === 'FAILED') {
      throw new Error(`Video generation failed: ${JSON.stringify(status?.error ?? status).slice(0, 500)}`);
    }
    const avg = typeof status?.average_execution_time === 'number' ? status.average_execution_time : undefined;
    const done = typeof status?.execution_duration === 'number' ? status.execution_duration : undefined;
    const pct = avg && done ? ` ~${Math.min(99, Math.round((done / avg) * 100))}%` : '';
    onProgress?.(`Generating video${pct} (${elapsed()})`);
  }
  throw new Error('Video generation timed out.');
}

/**
 * Media models the provider reports. Venice's /models labels them (image, inpaint, video with
 * text-to-video / image-to-video); other providers are matched by well-known model names.
 */
export async function discoverMediaModels(ep: MediaEndpoint, signal?: AbortSignal): Promise<MediaModelDefinition[]> {
  const models: MediaModelDefinition[] = [];
  const add = (id: unknown, role: MediaRole, name?: unknown) => {
    if (typeof id === 'string' && id && !models.some(m => m.id === id && m.role === role)) {
      models.push({ id, role, ...(typeof name === 'string' && name && name !== id && { name }) });
    }
  };
  const list = async (query: string) => {
    const res = await call(ep, `${ep.baseUrl.replace(/\/+$/, '')}/models${query}`, { method: 'GET' }, signal, 60_000);
    const json = object(await res.json());
    return (Array.isArray(json?.data) ? json.data : []).map(object).filter((m): m is Json => !!m);
  };
  if (ep.api.style === 'venice') {
    for (const m of await list('?type=image')) add(m.id, 'image', object(m.model_spec)?.name);
    for (const m of await list('?type=inpaint')) add(m.id, 'image-edit', object(m.model_spec)?.name);
    for (const m of await list('?type=video')) {
      const spec = object(m.model_spec);
      const kind = object(spec?.constraints)?.model_type;
      add(m.id, kind === 'image-to-video' ? 'image-to-video' : 'text-to-video', spec?.name);
    }
    return models;
  }
  for (const m of await list('')) {
    const id = String(m.id ?? '');
    if (/^(gpt-image|dall-e|chatgpt-image|imagen|flux|sdxl|stable-diffusion)/i.test(id)) {
      add(id, 'image');
      if (/^(gpt-image|dall-e-2|chatgpt-image)/i.test(id)) add(id, 'image-edit');
    } else if (/^(sora|veo|kling|wan|seedance|runway)/i.test(id)) {
      add(id, 'text-to-video');
      add(id, 'image-to-video');
    }
  }
  return models;
}

/** Venice and OpenAI hosts are recognised; anything else defaults to the OpenAI style. */
export function inferMediaApiStyle(baseUrl: string | undefined): MediaApiConfig['style'] {
  return baseUrl && /(^|\.)venice\.ai$/i.test(safeHost(baseUrl)) ? 'venice' : 'openai';
}

function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}
