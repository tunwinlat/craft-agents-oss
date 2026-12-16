import type { BrowserInstanceInfo } from '@craft-agent/shared/protocol'

/** Coalesce pane invalidations and discard results from a superseded visibility check. */
export function createBrowserPaneRefresh(
  list: () => Promise<BrowserInstanceInfo[]>,
  apply: (items: BrowserInstanceInfo[]) => void,
  onError: (error: unknown) => void,
  mayPublish: () => boolean = () => true,
) {
  let disposed = false
  let loading = false
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const schedule = () => {
    if (disposed || !dirty || loading || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void refresh()
    }, 75)
  }

  async function refresh() {
    if (disposed || loading || !mayPublish()) return
    dirty = false
    loading = true
    try {
      const items = await list()
      if (!disposed && !dirty && mayPublish()) apply(items)
    } catch (error) {
      if (!disposed && !dirty && mayPublish()) onError(error)
    } finally {
      loading = false
      schedule()
    }
  }

  return {
    refresh,
    invalidate() {
      dirty = true
      schedule()
    },
    pending() {
      return loading
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
    },
  }
}
