/**
 * video-preview source policy: a block is untrusted input, so rendering it must not contact a remote
 * host. Local paths go through the platform's validated reader, https waits for a click, everything
 * else is refused.
 */
import { describe, expect, it } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '../../../../../shared/src/i18n/locales/en.json'
import { PlatformProvider } from '../../../context/PlatformContext'
import { MarkdownVideoBlock, RemoteVideoPlaceholder, classifyVideoSrc } from '../MarkdownVideoBlock'

async function i18nFor() {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, interpolation: { escapeValue: false }, resources: { en: { translation: en as Record<string, string> } } })
  return i18n
}

async function render(src: string, extra: Record<string, unknown> = {}, readCalls: string[] = []): Promise<string> {
  const actions = { onReadFileBinary: async (path: string) => { readCalls.push(path); return new Uint8Array() } }
  return renderToStaticMarkup(
    <I18nextProvider i18n={await i18nFor()}>
      <PlatformProvider actions={actions}>
        <MarkdownVideoBlock code={JSON.stringify({ src, ...extra })} />
      </PlatformProvider>
    </I18nextProvider>,
  )
}

describe('classifyVideoSrc', () => {
  it('treats https links as remote and keeps the host', () => {
    expect(classifyVideoSrc('https://cdn.example.com/v.mp4?token=1')).toEqual({
      kind: 'remote', url: 'https://cdn.example.com/v.mp4?token=1', host: 'cdn.example.com',
    })
    expect(classifyVideoSrc('HTTPS://Example.com:8443/a.webm')).toMatchObject({ kind: 'remote', host: 'example.com:8443' })
  })

  it('rejects plain http', () => {
    expect(classifyVideoSrc('http://example.com/v.mp4')).toEqual({ kind: 'rejected', reason: 'insecure' })
    expect(classifyVideoSrc('HTTP://example.com/v.mp4')).toEqual({ kind: 'rejected', reason: 'insecure' })
  })

  it.each([
    'javascript:alert(1)',
    'data:video/mp4;base64,AAAA',
    'blob:https://example.com/1234',
    'file:///etc/passwd',
    'ftp://example.com/v.mp4',
    'ws://example.com/v',
    '//example.com/v.mp4',
    'https://user:pass@example.com/v.mp4',
    'https://',
  ])('rejects %s', (src) => {
    expect(classifyVideoSrc(src)).toMatchObject({ kind: 'rejected' })
  })

  it('accepts local paths, including Windows drives', () => {
    expect(classifyVideoSrc('/home/me/out.mp4')).toEqual({ kind: 'local', path: '/home/me/out.mp4' })
    expect(classifyVideoSrc('relative/out.mp4')).toEqual({ kind: 'local', path: 'relative/out.mp4' })
    expect(classifyVideoSrc('C:\\Users\\me\\out.mp4')).toEqual({ kind: 'local', path: 'C:\\Users\\me\\out.mp4' })
    expect(classifyVideoSrc('d:/clips/out.mp4')).toMatchObject({ kind: 'local' })
  })
})

describe('MarkdownVideoBlock', () => {
  it('shows a load button for https and renders no <video> or src before a click', async () => {
    const reads: string[] = []
    const html = await render('https://tracker.example.com/v.mp4?id=victim', {}, reads)
    expect(html).toContain('Load video from tracker.example.com')
    expect(html).not.toContain('<video')
    expect(html).not.toContain('<source')
    expect(html).not.toMatch(/\ssrc=/)
    expect(reads).toEqual([])
  })

  it('wires the placeholder button to the load handler', () => {
    let loads = 0
    const tree = (RemoteVideoPlaceholder as any)({ loadLabel: 'Load', notice: 'n', onLoad: () => { loads++ } })
    const button = React.Children.toArray(tree.props.children).find((c: any) => c.type === 'button') as React.ReactElement<any>
    button.props.onClick()
    expect(loads).toBe(1)
  })

  it('rejects http with a message and renders no media element', async () => {
    const html = await render('http://example.com/v.mp4')
    expect(html).toContain('plain http')
    expect(html).not.toContain('<video')
    expect(html).not.toContain('Load video')
  })

  it.each(['javascript:alert(1)', 'data:video/mp4;base64,AAAA', 'file:///etc/passwd', 'blob:https://example.com/x'])(
    'rejects %s with a message, no media element and no file read', async (src) => {
      const reads: string[] = []
      const html = await render(src, {}, reads)
      expect(html).toContain('not supported')
      expect(html).not.toContain('<video')
      expect(reads).toEqual([])
    })

  it('shows a loading state for a local path (the file reader runs in an effect, not in render)', async () => {
    const html = await render('/tmp/out.mp4')
    expect(html).toContain('Loading video')
    expect(html).not.toContain('<video')
  })

  it('uses the caption as the accessible name source and falls back to a translated name', async () => {
    const titled = await render('/tmp/out.mp4', { title: 'Sunset' })
    expect(titled).toContain('Sunset — out.mp4</figcaption>')
    expect(titled).toMatch(/<figcaption id="[^"]+"/)
    const untitled = await render('https://example.com/')
    expect(untitled).toContain('>Video</figcaption>')
  })

  it('reports an invalid block', async () => {
    const html = renderToStaticMarkup(<I18nextProvider i18n={await i18nFor()}><MarkdownVideoBlock code="{not json" /></I18nextProvider>)
    expect(html).toContain('Invalid video-preview block')
  })
})
