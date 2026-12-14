import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ActivityRow } from '../ActivityRow'
import { TooltipProvider } from '../../../tooltip'
import type { ActivityItem } from '../../TurnCard'
import { getWorkLogPreview } from '../work-log-summary'

const MESSAGE = 'Generating video ~42% (120s)'

function videoActivity(fields: Partial<ActivityItem> = {}): ActivityItem {
  return {
    id: 'tool-msg',
    type: 'tool',
    status: 'running',
    toolName: 'mcp__session__generate_video',
    toolUseId: 'tu-video',
    toolInput: { prompt: 'a cat' },
    intent: 'Make a short clip',
    timestamp: 1,
    progressMessage: MESSAGE,
    ...fields,
  }
}

describe('ActivityRow progress text (#29)', () => {
  it('shows the progress text of a running tool in a polite status region', () => {
    const html = renderToStaticMarkup(<ActivityRow activity={videoActivity()} />)

    expect(html).toContain(MESSAGE)
    expect(html).toMatch(/<span role="status" aria-atomic="true"[^>]*text-secondary[^>]*>Generating video ~42% \(120s\)<\/span>/)
  })

  it('hides the progress text once the tool has completed', () => {
    const html = renderToStaticMarkup(<ActivityRow activity={videoActivity({ status: 'completed', content: 'done' })} />)

    expect(html).not.toContain(MESSAGE)
    expect(html).not.toContain('aria-atomic')
  })

  it('hides the progress text once the tool has failed', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ActivityRow activity={videoActivity({ status: 'error', error: 'boom' })} />
      </TooltipProvider>,
    )

    expect(html).not.toContain(MESSAGE)
  })

  it('renders no progress region for a running tool without progress text', () => {
    const html = renderToStaticMarkup(<ActivityRow activity={videoActivity({ progressMessage: undefined })} />)

    // The running spinner has its own role="status"; the progress region is the aria-atomic one
    expect(html).not.toContain('aria-atomic')
  })
})

describe('collapsed work log preview progress text (#29)', () => {
  it('shows a running tool\'s progress text ahead of the turn intent', () => {
    expect(getWorkLogPreview([videoActivity()], 'Turn intent', true, false, false)).toEqual({ text: MESSAGE })
  })

  it('falls back to the intent once the tool has completed', () => {
    const done = videoActivity({ status: 'completed' })
    expect(getWorkLogPreview([done], 'Turn intent', false, true, true)).toEqual({ text: 'Turn intent' })
  })

  it('falls back to the intent when no running tool has progress text', () => {
    const running = videoActivity({ progressMessage: undefined })
    expect(getWorkLogPreview([running], 'Turn intent', true, false, false)).toEqual({ text: 'Turn intent' })
  })
})
