/** Retry a transient lock failure while the same relock is pending. */
export function retryPrivateLock({
  lock,
  isPending,
  onAcknowledged,
  onFailure,
  delayMs = 1_000,
}: {
  lock: () => Promise<void>
  isPending: () => boolean
  onAcknowledged: () => void
  onFailure: (error: unknown) => void
  delayMs?: number
}): () => void {
  let stopped = false
  let reported = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const active = () => !stopped && isPending()

  const attempt = async () => {
    if (!active()) return
    try {
      await lock()
    } catch (error) {
      if (!active()) return
      if (!reported) {
        reported = true
        onFailure(error)
      }
      timer = setTimeout(() => { void attempt() }, delayMs)
      return
    }
    if (active()) onAcknowledged()
  }

  void attempt()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
