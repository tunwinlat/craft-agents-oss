import { z } from 'zod'

const account = z.object({ plan: z.string().nullable(), workspace: z.string().nullable() })
const deviceStatus = z.object({
  status: z.enum(['waiting', 'connected', 'failed', 'canceled', 'expired']),
  account: account.nullish(),
})
const turnEvent = z.object({
  type: z.enum(['text_delta', 'text_complete', 'tool_start', 'tool_result']),
  text: z.string().optional(),
  toolUseId: z.string().optional(),
  displayName: z.string().optional(),
  result: z.unknown().optional(),
  isError: z.boolean().optional(),
  parentToolUseId: z.string().optional(),
})

const responses = {
  account: z.object({ account: account.nullable() }),
  start: z.object({ id: z.string().min(1), verificationUrl: z.string(), userCode: z.string().min(1) }),
  status: deviceStatus,
  cancel: deviceStatus,
  disconnect: z.object({ account: z.null() }),
  'chat-start': z.object({ sessionId: z.string().min(1), turnId: z.string().min(1) }),
  'chat-poll': z.object({
    events: z.array(turnEvent),
    next: z.number().int().nonnegative(),
    status: z.enum(['running', 'completed', 'failed', 'interrupted']),
  }),
  'chat-stop': z.object({ accepted: z.boolean() }),
}

type NoFields = Record<string, never>

type Actions = {
  account: NoFields,
  start: NoFields,
  status: { id: string },
  cancel: { id: string },
  disconnect: NoFields,
  'chat-start': { text: string; sessionId?: string },
  'chat-poll': { sessionId: string; turnId: string; after?: number },
  'chat-stop': { sessionId: string; turnId: string },
}

export type Account = z.infer<typeof account>
export type DeviceFlow = z.infer<typeof responses.start>
export type ChatTurn = z.infer<typeof responses['chat-start']>
export type TurnStatus = z.infer<typeof responses['chat-poll']>['status']
export type TurnEvent = z.infer<typeof turnEvent>

export class PilotError extends Error {
  constructor(message: string, readonly status?: number, readonly retryable = false) {
    super(message)
  }
}

export function pilotMessage(error: unknown) {
  return error instanceof PilotError ? error.message : 'Could not reach Native Codex. Check your connection and try again.'
}

export async function request<A extends keyof Actions>(action: A, fields: Actions[A], signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000)
  let response: Response
  try {
    response = await fetch('/api/codex-pilot', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ action, ...fields }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch {
    throw new PilotError('Could not reach Native Codex. Check your connection and try again.', undefined, true)
  }
  if (response.status === 401) {
    window.location.assign('/login')
    throw new PilotError('Sign in to Craft Agents to continue.', 401)
  }
  if (!response.ok) {
    const message = response.status === 404
      ? 'The beta or requested activity is no longer available.'
      : response.status === 409
        ? 'Another Native Codex operation is in progress, or the account changed. Try again when it finishes.'
        : 'Native Codex could not complete the request. Try again.'
    throw new PilotError(message, response.status, response.status === 429 || response.status >= 500)
  }
  const parsed = responses[action].safeParse(await response.json().catch(() => undefined))
  if (!parsed.success) throw new PilotError('Native Codex returned an unexpected response. Is the beta enabled on this server?')
  return parsed.data as z.infer<(typeof responses)[A]>
}

export function openAiVerificationUrl(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.origin === 'https://auth.openai.com' && !url.username && !url.password) return url.href
  } catch { /* Unparseable URLs must never become links. */ }
  return null
}

/** One outstanding status request at a time; only retry reads, never mutations. */
export function poll(
  interval: number,
  read: (signal: AbortSignal) => Promise<boolean>,
  onError: (message: string, retrying: boolean, error: unknown) => void,
) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  let failures = 0
  const tick = async () => {
    try {
      const finished = await read(controller.signal)
      if (controller.signal.aborted || finished) return
      failures = 0
      timer = setTimeout(tick, interval)
    } catch (error) {
      if (controller.signal.aborted) return
      const retrying = ++failures <= 3 && error instanceof PilotError && error.retryable
      onError(pilotMessage(error), retrying, error)
      if (retrying) timer = setTimeout(tick, 2000 * 2 ** (failures - 1))
    }
  }
  void tick()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}
