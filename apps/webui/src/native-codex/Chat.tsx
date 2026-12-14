import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Bot, Check, ChevronRight, GitFork, LoaderCircle, MessageSquarePlus, Square, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PilotError, pilotMessage, poll, request, type ChatTurn, type TurnStatus } from './api'
import { appendEvents, emptyTranscript, type Activity, type Transcript } from './transcript'

const FIXTURE_PROMPT = 'Use two native subagents to review the synthetic fixtures. Ask one to summarize release-notes.txt and the other to summarize support-notes.txt. Wait for both and report their findings together. Read only those two fixtures; do not edit files or access the network.'

type Turn = { id: string; prompt: string; transcript: Transcript; status: TurnStatus }

function ActivityRow({ item, parent, turnStatus }: { item: Activity; parent?: Activity; turnStatus: TurnStatus }) {
  const running = item.status === 'running' && turnStatus === 'running'
  const result = typeof item.result === 'string' ? item.result : JSON.stringify(item.result, null, 2)
  const label = item.status === 'completed' ? 'Completed' : item.status === 'failed' ? 'Failed' : running ? 'Running' : 'Not completed'
  return (
    <li className={`rounded-md ${parent ? 'ml-4 border-l border-subtle pl-2' : ''}`}>
      <details className="group rounded-md border border-subtle bg-paper">
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-2.5 py-1.5 text-label-sm hover:bg-fill-hover [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-tertiary group-open:rotate-90" />
          <span className="min-w-0 flex-1 break-words">{item.name || 'Codex subagent'}{parent && <span className="text-tertiary"> · child of {parent.name || 'Codex subagent'}</span>}</span>
          {running ? <LoaderCircle aria-hidden="true" className="size-3 shrink-0 text-accent motion-safe:animate-spin" />
            : item.status === 'completed' ? <Check aria-hidden="true" className="size-3 shrink-0 text-success" />
            : <TriangleAlert aria-hidden="true" className="size-3 shrink-0 text-secondary" />}
          <span className="text-caption text-secondary">{label}</span>
        </summary>
        <div className="max-h-52 overflow-auto border-t border-subtle px-3 py-2 text-label-sm break-words whitespace-pre-wrap text-secondary select-text">{result || (running ? 'Waiting for this subagent…' : 'No details returned.')}</div>
      </details>
    </li>
  )
}

function ChatTurnView({ turn }: { turn: Turn }) {
  const { activity, answers, partial } = turn.transcript
  const parents = new Map(activity.map(item => [item.id, item]))
  return (
    <article className="space-y-3" aria-label="Chat turn">
      <div className="ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-md bg-fill-bubble px-3.5 py-2 text-label-lg break-words whitespace-pre-wrap select-text">
        <span className="sr-only">You: </span>{turn.prompt}
      </div>
      <div className="space-y-2.5">
        <div className="flex items-center gap-1.5 text-label-sm font-medium text-secondary"><Bot aria-hidden="true" className="size-4 text-accent" /> Native Codex</div>
        {activity.length > 0 && (
          <div className="rounded-lg bg-sunken p-2.5">
            <div className="mb-2 flex items-center gap-1.5 text-caption font-semibold text-secondary"><GitFork aria-hidden="true" className="size-3.5" /> Native subagent activity · {activity.length}</div>
            <ul className="space-y-1">
              {activity.map(item => <ActivityRow key={item.id} item={item} parent={item.parentId && item.parentId !== item.id ? parents.get(item.parentId) : undefined} turnStatus={turn.status} />)}
            </ul>
          </div>
        )}
        {answers.map((text, index) => <p key={index} className="text-copy break-words whitespace-pre-wrap select-text">{text}</p>)}
        {partial && <p className="text-copy break-words whitespace-pre-wrap select-text">{partial}</p>}
        {turn.status === 'completed' && !partial && !answers.length && <p className="text-label text-secondary">Codex completed the turn without a text reply.</p>}
        {turn.status === 'failed' && <p className="text-label text-destructive">Native Codex could not complete this turn.</p>}
        {turn.status === 'interrupted' && <p className="text-label text-secondary">Turn interrupted.</p>}
      </div>
    </article>
  )
}

export function Chat({ connected, onBusy }: { connected: boolean; onBusy: (busy: boolean) => void }) {
  const [draft, setDraft] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const [active, setActive] = useState<ChatTurn>()
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [stopAccepted, setStopAccepted] = useState(false)
  const [actionError, setActionError] = useState('')
  const [pollError, setPollError] = useState<{ message: string; retrying: boolean; missing: boolean }>()
  const [pollVersion, setPollVersion] = useState(0)
  const cursor = useRef(0)
  const session = useRef<string>()
  const stopRequest = useRef<AbortController>()
  const input = useRef<HTMLTextAreaElement>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const busy = starting || !!active || stopping

  useEffect(() => { onBusy(busy) }, [busy, onBusy])

  useEffect(() => {
    if (!active) return
    return poll(600, async signal => {
      const after = cursor.current
      const result = await request('chat-poll', { ...active, after }, signal)
      if (signal.aborted) return true
      if (result.next < after || (result.events.length && result.next === after)) {
        throw new PilotError('Native Codex returned an invalid chat cursor. Retry polling.')
      }
      cursor.current = result.next
      setPollError(undefined)
      setTurns(values => values.map(turn => turn.id === active.turnId ? {
        ...turn,
        status: result.status,
        transcript: result.events.length ? appendEvents(turn.transcript, result.events) : turn.transcript,
      } : turn))
      if (result.status === 'running') return false
      stopRequest.current?.abort()
      setActive(undefined)
      setStopAccepted(false)
      setActionError('')
      return true
    }, (message, retrying, error) => setPollError({
      message,
      retrying,
      missing: error instanceof PilotError && error.status === 404,
    }))
  }, [active, pollVersion])

  useLayoutEffect(() => {
    const node = transcript.current
    if (node && followLatest.current) node.scrollTop = node.scrollHeight
  }, [turns, busy, pollError])

  function resetChat() {
    session.current = undefined
    cursor.current = 0
    setActive(undefined)
    setTurns([])
    setDraft('')
    setPollError(undefined)
    setActionError('')
    setStopAccepted(false)
    input.current?.focus()
  }

  async function send() {
    const text = draft.trim()
    if (!connected || !text || busy) return
    setActionError('')
    setStarting(true)
    followLatest.current = true
    try {
      const started = await request('chat-start', { text, sessionId: session.current })
      cursor.current = 0
      session.current = started.sessionId
      setTurns(values => [...values, { id: started.turnId, prompt: text, transcript: emptyTranscript, status: 'running' }])
      setDraft('')
      setActive(started)
    } catch (error) {
      setActionError(pilotMessage(error))
    } finally {
      setStarting(false)
    }
  }

  async function stop() {
    if (!active || stopping || stopAccepted) return
    const controller = new AbortController()
    stopRequest.current = controller
    setStopping(true)
    setActionError('')
    try {
      const result = await request('chat-stop', active, controller.signal)
      if (controller.signal.aborted) return
      setStopAccepted(result.accepted)
      if (!result.accepted) setActionError('The stop was not accepted. Check the turn status and try again if it is still running.')
    } catch (error) {
      if (!controller.signal.aborted) setActionError(pilotMessage(error))
    } finally {
      stopRequest.current = undefined
      setStopping(false)
    }
  }

  return (
    <section aria-labelledby="chat-title" className="flex min-h-80 flex-1 flex-col overflow-hidden rounded-xl border border-subtle bg-paper">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-subtle px-4 py-3">
        <div>
          <h2 id="chat-title" className="text-label-lg font-semibold">Test chat</h2>
          <p className="text-caption text-secondary">Native subagents appear here, not in the Muskeg Hub sidebar.</p>
        </div>
        {turns.length > 0 && <Button type="button" variant="secondary" size="sm" onClick={resetChat} disabled={busy && (!pollError?.missing || stopping)}><MessageSquarePlus aria-hidden="true" /> New chat</Button>}
      </header>
      <div ref={transcript} role="region" aria-label="Transcript" tabIndex={0} className="min-h-0 flex-1 overflow-y-auto" onScroll={event => {
        const node = event.currentTarget
        followLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
      }}>
        {turns.length === 0 ? (
          <div className="flex min-h-full flex-col items-center justify-center gap-2 px-4 py-6 text-center">
            <span className="grid size-10 place-items-center rounded-xl bg-accent-tint text-accent"><Bot aria-hidden="true" className="size-5" /></span>
            <h3 className="text-label-lg font-semibold">Try Native Codex</h3>
            <p className="max-w-sm text-label text-secondary">{connected ? 'Ask a question or try a safe test that runs two subagents on synthetic data.' : 'Connect ChatGPT above to send a message.'}</p>
            <Button type="button" variant="secondary" size="sm" className="mt-1" disabled={!connected || busy} onClick={() => { setDraft(FIXTURE_PROMPT); input.current?.focus() }}><GitFork aria-hidden="true" /> Use two-subagent example</Button>
          </div>
        ) : <div className="mx-auto max-w-3xl space-y-6 px-4 py-4 sm:px-5">{turns.map(turn => <ChatTurnView key={turn.id} turn={turn} />)}</div>}
      </div>
      <div className="border-t border-subtle px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-center gap-2 text-caption text-secondary has-[p:not(:empty)]:mb-2">
          <p role="status" className="empty:sr-only">
            {pollError ? `${pollError.message}${pollError.retrying ? ' Reconnecting…' : ''}`
              : starting ? 'Starting turn…' : stopAccepted && active ? 'Waiting for Codex to stop…' : active ? 'Native Codex is working…' : ''}
          </p>
          {pollError && !pollError.retrying && <Button variant="secondary" size="sm" type="button" onClick={() => { setPollError(undefined); setPollVersion(x => x + 1) }}>Retry polling</Button>}
        </div>
        {actionError && <p role="alert" className="mb-2 text-label-sm text-destructive">{actionError}</p>}
        <form className="flex items-end gap-2 rounded-xl border border-control bg-input-surface p-2 focus-within:border-strong" onSubmit={event => { event.preventDefault(); void send() }}>
          <textarea ref={input} className="min-h-control w-full min-w-0 flex-1 resize-none px-1 pt-1 text-copy outline-none placeholder:text-tertiary" value={draft} aria-label="Message Native Codex" placeholder={connected ? 'Message Native Codex…' : 'Connect to start chatting'} rows={2} disabled={!connected || starting} onChange={event => setDraft(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void send()
            }
          }} />
          {active ? <Button type="button" variant="secondary" disabled={stopping || stopAccepted} onClick={() => void stop()}><Square aria-hidden="true" /> {stopping || stopAccepted ? 'Stopping…' : 'Stop'}</Button>
            : <Button type="submit" disabled={!connected || !draft.trim() || busy}><ArrowUp aria-hidden="true" /> Send</Button>}
        </form>
      </div>
    </section>
  )
}
