import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, CheckCircle2, Copy, KeyRound, LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { PilotError, openAiVerificationUrl, pilotMessage, poll, request, type Account, type DeviceFlow } from './api'

type Login =
  | { phase: 'closed' | 'preview' | 'starting' }
  | { phase: 'waiting'; flow: DeviceFlow }
  | { phase: 'failed'; message: string }

type Props = {
  account: Account | null | undefined
  onAccount: (account: Account | null | undefined) => void
  chatBusy: boolean
}

export function Connection({ account, onAccount, chatBusy }: Props) {
  const [accountError, setAccountError] = useState('')
  const [login, setLogin] = useState<Login>({ phase: 'closed' })
  const [canceling, setCanceling] = useState(false)
  const [cancelError, setCancelError] = useState('')
  const [pollError, setPollError] = useState<{ message: string; retrying: boolean }>()
  const [pollVersion, setPollVersion] = useState(0)
  const [copyState, setCopyState] = useState('Copy code')
  const [disconnectOpen, setDisconnectOpen] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [disconnectError, setDisconnectError] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const code = useRef<HTMLElement>(null)
  const verifyLink = useRef<HTMLAnchorElement>(null)

  const loadAccount = useCallback(async (signal?: AbortSignal) => {
    setAccountError('')
    try {
      const result = await request('account', {}, signal)
      if (!signal?.aborted) onAccount(result.account)
    } catch (error) {
      if (!signal?.aborted) setAccountError(pilotMessage(error))
    }
  }, [onAccount])

  useEffect(() => {
    const controller = new AbortController()
    void loadAccount(controller.signal)
    return () => controller.abort()
  }, [loadAccount])

  const flow = login.phase === 'waiting' ? login.flow : undefined
  const verificationUrl = flow ? openAiVerificationUrl(flow.verificationUrl) : null

  useEffect(() => {
    if (!flow || canceling) return
    return poll(1500, async signal => {
      const result = await request('status', { id: flow.id }, signal)
      if (signal.aborted) return true
      setPollError(undefined)
      if (result.status === 'waiting') return false
      if (result.status === 'connected') {
        onAccount(result.account ?? undefined)
        setLogin({ phase: 'closed' })
        if (!result.account) void loadAccount()
      } else if (result.status === 'canceled') {
        setLogin({ phase: 'closed' })
      } else {
        setLogin({ phase: 'failed', message: result.status === 'expired'
          ? 'This code expired. Request a new one.'
          : 'Sign-in did not complete. Check that device-code sign-in is enabled in ChatGPT security settings.' })
      }
      return true
    }, (message, retrying) => setPollError({ message, retrying }))
  }, [flow, canceling, pollVersion, onAccount, loadAccount])

  useEffect(() => { if (verificationUrl) verifyLink.current?.focus() }, [verificationUrl])

  async function startLogin() {
    setCopyState('Copy code')
    setCancelError('')
    setPollError(undefined)
    setLogin({ phase: 'starting' })
    try {
      setLogin({ phase: 'waiting', flow: await request('start', {}) })
    } catch (error) {
      setLogin({ phase: 'failed', message: pilotMessage(error) })
    }
  }

  async function closeLogin() {
    if (login.phase === 'starting' || canceling) return
    if (!flow) {
      setLogin({ phase: 'closed' })
      return
    }
    setCanceling(true)
    setCancelError('')
    try {
      const result = await request('cancel', { id: flow.id })
      if (result.status === 'waiting') throw new PilotError('Sign-in is still waiting. Try canceling again.')
      setLogin({ phase: 'closed' })
      if (result.status === 'connected') {
        onAccount(result.account ?? undefined)
        if (!result.account) void loadAccount()
      }
    } catch (error) {
      if (error instanceof PilotError && error.status === 404) {
        setLogin({ phase: 'closed' })
        onAccount(undefined)
        void loadAccount()
      } else {
        setCancelError(pilotMessage(error))
      }
    } finally {
      setCanceling(false)
    }
  }

  async function copyCode() {
    if (!flow) return
    try {
      await navigator.clipboard.writeText(flow.userCode)
      setCopyState('Copied')
    } catch {
      if (!code.current) return
      const selection = window.getSelection()
      if (!selection) return
      const range = document.createRange()
      range.selectNodeContents(code.current)
      selection.removeAllRanges()
      selection.addRange(range)
      setCopyState('Code selected')
    }
  }

  async function disconnect() {
    setDisconnecting(true)
    setDisconnectError('')
    try {
      const result = await request('disconnect', {})
      setDisconnectOpen(false)
      onAccount(result.account)
    } catch (error) {
      setDisconnectError(pilotMessage(error))
    } finally {
      setDisconnecting(false)
    }
  }

  const preview = login.phase === 'preview'
  const starting = login.phase === 'starting'
  const loading = starting || canceling || preview || (!!flow && (!pollError || pollError.retrying))
  const loginStatus = login.phase === 'failed' ? login.message
    : canceling ? 'Canceling sign-in…'
    : starting ? 'Requesting a device code…'
    : preview ? 'In a real sign-in, Muskeg Hub waits here for OpenAI.'
    : pollError ? `${pollError.message}${pollError.retrying ? ' Retrying…' : ''}`
    : !verificationUrl ? 'OpenAI verification link is unavailable. Cancel and try again.'
    : 'Waiting for you to finish in your browser…'

  function restoreFocus(event: Event) {
    event.preventDefault()
    if (opener.current?.isConnected) opener.current.focus()
    else heading.current?.focus()
  }

  return (
    <section aria-labelledby="connection-title" className="rounded-xl border border-subtle bg-raised p-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-1 basis-64 items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent-tint text-accent"><KeyRound aria-hidden="true" className="size-4" /></span>
          <div className="min-w-0">
            <h2 id="connection-title" ref={heading} tabIndex={-1} className="text-label-lg font-semibold">ChatGPT / Codex (native)</h2>
            <p role="status" className="mt-0.5 flex items-baseline gap-1.5 text-label-sm break-words text-secondary">
              {accountError ? <span className="text-destructive">{accountError}</span>
                : account ? <><CheckCircle2 aria-hidden="true" className="relative top-0.5 size-3.5 shrink-0 text-success" /><span>Connected to ChatGPT{account.plan ? ` (${account.plan})` : ''}{account.workspace ? ` · ${account.workspace}` : ''}</span></>
                : account === null ? 'Not connected' : 'Checking connection…'}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {accountError ? <Button variant="secondary" type="button" onClick={() => void loadAccount()}>Retry connection</Button>
            : account ? <>
              <Button variant="secondary" type="button" onClick={event => { opener.current = event.currentTarget; setLogin({ phase: 'preview' }) }}>Preview sign-in</Button>
              <Button variant="ghost" type="button" disabled={chatBusy} onClick={event => { opener.current = event.currentTarget; setDisconnectError(''); setDisconnectOpen(true) }}>Disconnect</Button>
            </> : account === null && <Button type="button" onClick={event => { opener.current = event.currentTarget; void startLogin() }}>Sign in with ChatGPT</Button>}
        </div>
      </div>

      <Dialog open={login.phase !== 'closed'} onOpenChange={open => { if (!open) void closeLogin() }}>
        <DialogContent showCloseButton={!starting && !canceling} onInteractOutside={event => event.preventDefault()} onCloseAutoFocus={restoreFocus}>
          <DialogHeader className="pr-7 text-left">
            <DialogTitle>Sign in to ChatGPT</DialogTitle>
            <DialogDescription>{preview ? 'Preview only. Your connected ChatGPT account won’t be changed.' : 'Enter the one-time code on OpenAI’s page. Muskeg Hub will finish connecting automatically.'}</DialogDescription>
          </DialogHeader>
          {(flow || preview) && (
            <div className="space-y-2 rounded-lg bg-sunken p-3.5">
              <div id="codex-code-label" className="text-label-sm font-semibold">One-time device code</div>
              <div className="flex flex-wrap items-center gap-2">
                <code aria-labelledby="codex-code-label" tabIndex={0} ref={code} className="rounded-md border border-subtle bg-paper px-2 py-1 font-mono text-lg font-semibold tracking-wider select-all">{preview ? 'DEMO-CODE' : flow?.userCode}</code>
                <Button variant="secondary" type="button" disabled={preview || canceling} onClick={() => void copyCode()}><Copy aria-hidden="true" />{preview ? 'Copy code' : copyState}</Button>
              </div>
            </div>
          )}
          <p role="status" className={`flex min-h-6 items-center gap-2 text-label ${login.phase === 'failed' || pollError ? 'text-destructive' : 'text-secondary'}`}>
            {loading && <LoaderCircle aria-hidden="true" className="size-4 shrink-0 text-accent motion-safe:animate-spin" />}{loginStatus}
          </p>
          {flow && cancelError && <p role="alert" className="text-label text-destructive">{cancelError}</p>}
          <DialogFooter>
            <Button variant="ghost" type="button" disabled={starting || canceling} onClick={() => void closeLogin()}>{preview ? 'Done' : 'Cancel'}</Button>
            {login.phase === 'failed' && <Button type="button" onClick={() => void startLogin()}>Try again</Button>}
            {flow && pollError && !pollError.retrying && <Button variant="secondary" type="button" disabled={canceling} onClick={() => { setPollError(undefined); setPollVersion(x => x + 1) }}>Retry status</Button>}
            {verificationUrl && !canceling && <Button asChild><a ref={verifyLink} href={verificationUrl} target="_blank" rel="noopener noreferrer">Continue to OpenAI <ArrowUpRight aria-hidden="true" /></a></Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={disconnectOpen} onOpenChange={open => { if (!disconnecting) setDisconnectOpen(open) }}>
        <DialogContent showCloseButton={!disconnecting} onCloseAutoFocus={restoreFocus}>
          <DialogHeader>
            <DialogTitle>Disconnect Native Codex?</DialogTitle>
            <DialogDescription>Your existing Pi connection won’t change. The current test chat will be cleared from this page.</DialogDescription>
          </DialogHeader>
          {disconnectError && <p role="alert" className="text-label text-destructive">{disconnectError}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={disconnecting} onClick={() => setDisconnectOpen(false)}>Cancel</Button>
            <Button type="button" variant="danger" disabled={disconnecting} onClick={() => void disconnect()}>{disconnecting ? 'Disconnecting…' : 'Disconnect'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
