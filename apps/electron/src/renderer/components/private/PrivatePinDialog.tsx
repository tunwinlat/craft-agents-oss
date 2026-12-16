import * as React from 'react'
import { useSetAtom } from 'jotai'
import { Lock } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useRegisterModal } from '@/context/ModalContext'
import { cn } from '@/lib/utils'
import { setPrivateUnlockAttemptAtom } from '@/atoms/private-sessions'

export type PrivatePinMode = 'unlock' | 'set' | 'change' | 'disable'

interface PrivatePinDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  mode: PrivatePinMode
  /** Called after the server accepted the PIN(s); close the dialog here. */
  onSuccess: (result: { moved?: number; lockGrantId?: string }) => void
}

type Step = 'current' | 'new' | 'confirm'

const COPY: Record<PrivatePinMode, { title: string; steps: Step[] }> = {
  unlock: { title: 'Unlock Private', steps: ['current'] },
  disable: { title: 'Turn off Private sessions', steps: ['current'] },
  set: { title: 'Set a Private PIN', steps: ['new', 'confirm'] },
  change: { title: 'Change Private PIN', steps: ['current', 'new', 'confirm'] },
}

const STEP_PROMPT: Record<Step, string> = {
  current: 'Enter your 6-digit PIN',
  new: 'Choose a 6-digit PIN',
  confirm: 'Enter the same PIN again',
}

function describe(mode: PrivatePinMode): string {
  switch (mode) {
    case 'unlock': return 'Private sessions are hidden until you enter the PIN.'
    case 'disable': return 'Your private sessions will move back to the regular list.'
    case 'set': return 'You will need this PIN to open the Private list. It can\'t be recovered if you forget it.'
    case 'change': return 'Enter your current PIN, then the new one.'
  }
}

/** Six-digit PIN entry for Private sessions (unlock, set, change, turn off). */
export function PrivatePinDialog({ open, onOpenChange, workspaceId, mode, onSuccess }: PrivatePinDialogProps) {
  const setUnlockAttempt = useSetAtom(setPrivateUnlockAttemptAtom)
  const { title, steps } = COPY[mode]
  const [stepIndex, setStepIndex] = React.useState(0)
  const [value, setValue] = React.useState('')
  const [entries, setEntries] = React.useState<Partial<Record<Step, string>>>({})
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const step = steps[stepIndex]!

  useRegisterModal(open, () => onOpenChange(false))

  React.useEffect(() => {
    if (!open) return
    setStepIndex(0)
    setValue('')
    setEntries({})
    setError(null)
    setBusy(false)
  }, [open, mode])

  React.useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => inputRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [open, stepIndex])

  const submit = React.useCallback(async (pin: string) => {
    if (pin.length !== 6 || busy) return
    const next = { ...entries, [step]: pin }
    if (step === 'confirm' && next.new !== pin) {
      setError('The PINs don\'t match. Choose a PIN again.')
      setEntries({ ...entries, new: undefined })
      setStepIndex(steps.indexOf('new'))
      setValue('')
      return
    }
    if (stepIndex < steps.length - 1) {
      setEntries(next)
      setStepIndex(stepIndex + 1)
      setValue('')
      setError(null)
      return
    }
    setBusy(true)
    setError(null)
    const unlockAttempt = mode === 'unlock' ? {} : null
    if (unlockAttempt) setUnlockAttempt(unlockAttempt, true)
    try {
      const api = window.electronAPI
      const result =
        mode === 'unlock' ? await api.unlockPrivateSessions(workspaceId, pin)
        : mode === 'disable' ? await api.disablePrivateSessions(workspaceId, pin)
        : mode === 'set' ? await api.enablePrivateSessions(workspaceId, next.new!)
        : await api.changePrivateSessionsPin(workspaceId, next.current!, next.new!)
      if (result.ok) {
        // The parent closes the dialog (so its cancel handling doesn't run on success)
        onSuccess({
          moved: (result as { moved?: number }).moved,
          lockGrantId: 'lockGrantId' in result && typeof result.lockGrantId === 'string' ? result.lockGrantId : undefined,
        })
        return
      }
      setError(result.retryAfterMs
        ? `${result.error} (${Math.ceil(result.retryAfterMs / 1000)}s)`
        : result.error)
      // A wrong current PIN in the change flow starts over
      setStepIndex(0)
      setEntries({})
      setValue('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setValue('')
    } finally {
      if (unlockAttempt) setUnlockAttempt(unlockAttempt, false)
      setBusy(false)
    }
  }, [busy, entries, step, stepIndex, steps, mode, workspaceId, onSuccess, setUnlockAttempt])

  const onChange = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 6)
    setValue(digits)
    if (digits.length === 6) void submit(digits)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[360px]" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Lock className="size-4" />{title}</DialogTitle>
          <DialogDescription>{describe(mode)}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col items-center gap-3 py-2">
          <label htmlFor="private-pin" className="text-label text-secondary">{STEP_PROMPT[step]}</label>
          {/* One numeric field, masked; the dots show progress. Submits on the 6th digit. */}
          <div className="relative" onClick={() => inputRef.current?.focus()}>
            <input
              id="private-pin"
              ref={inputRef}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void submit(value) }}
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              maxLength={6}
              disabled={busy}
              aria-label={STEP_PROMPT[step]}
              className="absolute inset-0 h-full w-full cursor-text opacity-0"
            />
            <div className="flex gap-2.5" aria-hidden>
              {Array.from({ length: 6 }, (_, i) => (
                <span
                  key={i}
                  className={cn(
                    'flex size-10 items-center justify-center rounded-md border text-lg',
                    i < value.length ? 'border-accent bg-accent-tint' : 'border-border',
                    i === value.length && 'ring-2 ring-accent/40',
                  )}
                >
                  {i < value.length ? '•' : ''}
                </span>
              ))}
            </div>
          </div>
          {error && <p role="alert" className="text-center text-label text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => void submit(value)} disabled={value.length !== 6 || busy}>
            {stepIndex < steps.length - 1 ? 'Next' : mode === 'disable' ? 'Turn off' : mode === 'unlock' ? 'Unlock' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
