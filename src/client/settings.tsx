/**
 * memory-search-plus — settings section (settings.section).
 *
 * Shows the live index status (phase, sessions/messages indexed) and offers
 * an explicit reindex action. Both read the same `memory-search/*` RPC
 * methods the panel uses; state is request-local and refreshed on page
 * entry plus a manual refresh button.
 */

import { useCallback, useEffect, useState } from 'react'
import { callRemote, normalizeStatus, type IndexStatus, type RemoteMemorySearch } from './rpc.tsx'

interface SettingsProps {
  /** Bound locale translator for namespace `memorySearch`. */
  readonly t: (key: string, params?: Record<string, string | number>) => string
  /** Injected `ctx.remote.memorySearch` Remote face (static RPC path). */
  readonly remote: RemoteMemorySearch
}

type Phase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'status'; readonly status: IndexStatus }
  | { readonly kind: 'error'; readonly message: string }

interface Notice {
  readonly text: string
  readonly failed: boolean
}

export function SearchSettings({ t, remote }: SettingsProps) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const [rebuilding, setRebuilding] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)

  const refresh = useCallback(async () => {
    setPhase({ kind: 'loading' })
    try {
      const payload = await callRemote(remote, 'status')
      setPhase({ kind: 'status', status: normalizeStatus(payload) })
    } catch (error) {
      setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }, [remote])

  useEffect(() => { void refresh() }, [refresh])

  const rebuild = async (): Promise<void> => {
    setRebuilding(true)
    setNotice(null)
    try {
      const payload = await callRemote(remote, 'reindex')
      const record = payload !== null && typeof payload === 'object'
        ? payload as { ok?: unknown; error?: unknown; message?: unknown; started?: unknown }
        : null
      if (record?.ok === false) {
        const error = record.error
        const message = typeof error === 'string'
          ? error
          : error !== null && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
            ? (error as { message: string }).message
            : 'reindex failed'
        throw new Error(message)
      }
      // Contract: { ok: true, started } — started=false means already running;
      // started=true only launches the background rebuild, so the notice says
      // so (completion is judged by status().building===false via refresh /
      // panel polling — never by this one-shot acknowledgement).
      setNotice({
        text: record?.started === false ? t('settings.reindexRunning') : t('settings.reindexStarted'),
        failed: false,
      })
      await refresh()
    } catch {
      setNotice({ text: t('settings.rebuildFailed'), failed: true })
    } finally {
      setRebuilding(false)
    }
  }

  const statusLine = (): string => {
    if (phase.kind === 'loading') return t('settings.loading')
    if (phase.kind === 'error') return `${t('settings.statusFailed')}: ${phase.message}`
    const status = phase.status
    if (status.phase === 'error') return `${t('settings.statusFailed')}${status.message !== null ? `: ${status.message}` : ''}`
    if (status.phase === 'indexing') return t('panel.indexing')
    if (status.phase === 'degraded') return t('panel.degraded')
    const sessions = status.indexedSessions
    const messages = status.indexedMessages
    if (sessions !== null && messages !== null) return t('settings.statusReady', { sessions, messages })
    if (sessions !== null) return t('settings.statusSessions', { sessions })
    return t('settings.statusReadyNa')
  }

  const phaseClass = phase.kind === 'status' ? phase.status.phase : phase.kind

  return (
    <div className="msp-settings">
      <p className="msp-settings-hint">{t('settings.hint')}</p>
      <div className="msp-settings-row">
        <span className={`msp-settings-status msp-settings-status-${phaseClass}`}>
          {statusLine()}
        </span>
        <button type="button" className="msp-settings-action" disabled={rebuilding} onClick={() => { void rebuild() }}>
          {rebuilding ? t('settings.rebuilding') : t('settings.rebuild')}
        </button>
      </div>
      {notice !== null ? (
        <p className={`msp-settings-notice${notice.failed ? ' msp-settings-notice-failed' : ''}`}>{notice.text}</p>
      ) : null}
    </div>
  )
}
