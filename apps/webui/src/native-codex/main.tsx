import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft } from 'lucide-react'
import { initReactI18next } from 'react-i18next'
import { setupI18n } from '@craft-agent/shared/i18n'
import { CraftAgentsSymbol } from '@/components/icons/CraftAgentsSymbol'
import { Button } from '@/components/ui/button'
import { ThemeProvider } from '@/context/ThemeContext'
import { installViewportRoot } from '../viewport'
import { Chat } from './Chat'
import { Connection } from './Connection'
import type { Account } from './api'
import '../index.css'

setupI18n([initReactI18next])

function NativeCodex() {
  const [account, setAccount] = useState<Account | null>()
  const [chatBusy, setChatBusy] = useState(false)
  return (
    <div className="flex h-full min-h-0 flex-col bg-navigator text-foreground">
      <header className="border-b border-subtle">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-3 py-2 sm:px-6">
          <div className="flex items-center gap-2 text-label font-semibold">
            <CraftAgentsSymbol className="size-5 text-accent" /> Muskeg Hub
          </div>
          <Button asChild variant="ghost" size="sm"><a href="/"><ArrowLeft aria-hidden="true" /> Back to Muskeg Hub</a></Button>
        </div>
      </header>
      <main aria-labelledby="native-codex-title" className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex h-full max-w-5xl flex-col gap-4 px-3 py-4 sm:px-6 sm:py-6">
          <div className="shrink-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 id="native-codex-title" className="text-2xl font-semibold tracking-tight">Native Codex</h1>
              <span className="rounded-full bg-accent-tint px-2 py-0.5 text-caption font-semibold text-accent">Beta</span>
            </div>
            <p className="mt-1 text-label text-secondary">Connect ChatGPT and try a test chat, separate from your existing Pi connection.</p>
          </div>
          <Connection account={account} onAccount={setAccount} chatBusy={chatBusy} />
          <Chat key={account ? 'connected' : 'disconnected'} connected={!!account} onBusy={setChatBusy} />
        </div>
      </main>
    </div>
  )
}

const root = document.getElementById('root')!
const cleanupViewport = installViewportRoot(root)
if (import.meta.hot) import.meta.hot.dispose(cleanupViewport)

createRoot(root).render(
  <StrictMode>
    <ThemeProvider>
      <NativeCodex />
    </ThemeProvider>
  </StrictMode>,
)
