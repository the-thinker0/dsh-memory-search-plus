/**
 * memory-search-plus — Client→Host RPC bridge.
 *
 * `host.call(method, args)` is injected by the harness as a global (the
 * same channel the plugin host half registered the `memory-search/*`
 * methods on). We declare it ambiently and resolve it defensively: a bare
 * global first, then `window.host`, so a renamed/absent bridge degrades to
 * a clear error instead of a ReferenceError.
 */

/** One search hit as returned by `memory-search/search`. */
export interface SearchHit {
  readonly sessionId: string
  readonly sessionTitle: string
  readonly seq: number
  readonly type: string
  readonly role: string
  /** Event time in epoch milliseconds (normalized). */
  readonly time: number
  readonly anchorKey: string
  readonly text: string
  readonly snippet: string
  /** Highlight ranges as [start, end) character offsets INTO `text`. */
  readonly spans: readonly (readonly [number, number])[]
  readonly matchCount: number
}

export interface SearchResult {
  readonly hits: SearchHit[]
  readonly error: string | null
}

export interface IndexStatus {
  readonly phase: 'ready' | 'indexing' | 'error' | 'unknown'
  readonly message: string | null
  readonly indexedSessions: number | null
  readonly indexedMessages: number | null
}

export interface HostBridge {
  call(method: string, args?: unknown): Promise<unknown>
}

declare const host: HostBridge | undefined

/** Resolve the harness-injected host bridge, or null when absent. */
export function hostBridge(): HostBridge | null {
  if (typeof host !== 'undefined' && host != null) return host as HostBridge
  const windowHost = (window as unknown as { host?: HostBridge }).host
  return windowHost ?? null
}

export async function callHost<T>(method: string, args?: unknown): Promise<T> {
  const bridge = hostBridge()
  if (bridge === null) throw new Error('host bridge unavailable')
  return (await bridge.call(method, args)) as T
}

/** Normalize an epoch value that may arrive as seconds, ms, or an ISO string. */
function toEpoch(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function toSpans(value: unknown): readonly (readonly [number, number])[] {
  if (!Array.isArray(value)) return []
  const spans: [number, number][] = []
  for (const item of value) {
    if (!Array.isArray(item) || item.length < 2) continue
    const start = typeof item[0] === 'number' && Number.isFinite(item[0]) ? item[0] : -1
    const end = typeof item[1] === 'number' && Number.isFinite(item[1]) ? item[1] : -1
    if (start >= 0 && end >= start) spans.push([start, end])
  }
  return spans
}

/** Normalize an arbitrary `memory-search/search` payload into a SearchResult. */
export function normalizeSearch(payload: unknown): SearchResult {
  if (payload === null || typeof payload !== 'object') {
    return { hits: [], error: 'search returned no payload' }
  }
  const record = payload as { ok?: unknown; hits?: unknown; error?: unknown; message?: unknown }
  if (record.ok === false) {
    const message = asString(record.error, asString(record.message, 'search failed'))
    return { hits: [], error: message }
  }
  const raw = Array.isArray(record.hits) ? record.hits : []
  const hits: SearchHit[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const h = item as Record<string, unknown>
    const sessionId = asString(h.sessionId, '')
    const anchorKey = asString(h.anchorKey, '')
    if (sessionId === '' || anchorKey === '') continue
    const text = asString(h.text, '')
    hits.push({
      sessionId,
      sessionTitle: asString(h.sessionTitle, ''),
      seq: typeof h.seq === 'number' ? h.seq : 0,
      type: asString(h.type, ''),
      role: asString(h.role, ''),
      time: toEpoch(h.time),
      anchorKey,
      text,
      snippet: asString(h.snippet, text),
      spans: toSpans(h.spans),
      matchCount: typeof h.matchCount === 'number' ? h.matchCount : 1,
    })
  }
  return { hits, error: null }
}

/** Normalize a `memory-search/status` payload into an IndexStatus. */
export function normalizeStatus(payload: unknown): IndexStatus {
  if (payload === null || typeof payload !== 'object') return { phase: 'unknown', message: null, indexedSessions: null, indexedMessages: null }
  const record = payload as { ok?: unknown; phase?: unknown; status?: unknown; message?: unknown; error?: unknown; sessions?: unknown; messages?: unknown; indexedSessions?: unknown; indexedMessages?: unknown }
  if (record.ok === false) {
    return {
      phase: 'error',
      message: asString(record.error, asString(record.message, 'status unavailable')),
      indexedSessions: null,
      indexedMessages: null,
    }
  }
  const rawPhase = asString(record.phase, asString(record.status, 'unknown')).toLowerCase()
  const phase = rawPhase === 'ready' || rawPhase === 'indexing' || rawPhase === 'error' ? rawPhase : 'unknown'
  const sessions = typeof record.indexedSessions === 'number' ? record.indexedSessions
    : typeof record.sessions === 'number' ? record.sessions : null
  const messages = typeof record.indexedMessages === 'number' ? record.indexedMessages
    : typeof record.messages === 'number' ? record.messages : null
  return {
    phase,
    message: record.ok === false ? asString(record.error, null) : asString(record.message, null),
    indexedSessions: sessions,
    indexedMessages: messages,
  }
}
