/**
 * memory-search-plus — precise message location & highlight (DSH 0.2.2).
 *
 * Clicking a hit must bring the original chat row into view in the live
 * conversation surface:
 *   1. open the target session (workspace selection: plain id or subagent
 *      address through `ctx.uiWorkspace.openSession`);
 *   2. wait until its binding appears and the history window hydrates
 *      (`openState === 'open'`) — a cold bind has empty chat + hasMore=false;
 *   3. page older messages (`session.loadOlder()`) until the anchored row is
 *      rendered, or the log is exhausted — the message was compacted;
 *   4. scroll the row into view, flash the row (`data-mhsp-target`, CSS
 *      animation) and wrap in-text occurrences of the query in transient
 *      `<mark class="msp-textmark">` nodes, restored ~2.5 s later (or on
 *      unmount).
 *
 * DSH 0.2.2 changed the client Session snapshot: it no longer carries a
 * `chat.nodes` map (`ISession` exposes lifecycle verbs + projections). Anchor
 * presence is therefore read from the rendered DOM:
 *  - message rows carry `data-chat-anchor-key` (flow key; equals the node key
 *    unless grouped) and `data-chat-node-key` (conversation context key);
 *  - tool rows carry `data-chat-anchor-key="call:<callId>"` and
 *    `data-chat-call-id`; their conversation context key is
 *    `9:tool-call<callId>` (what the host stores).
 *
 * The mechanics mirror dsh-conversation-landmarks' proven walk; the
 * additional pieces are the session-open wait and the text-level marks.
 */

export interface JumpContext {
  /**
   * Select a session as current (workspace view owner):
   * `ctx.uiWorkspace.openSession(target)`.
   */
  readonly openSession: (target: string | { parentSessionId: string; childSessionId: string }) => void
  /**
   * Resolve the live session face for an id, or undefined while the
   * session is not bound yet (wired to `ctx.sessions.binding(...)?.session`).
   */
  readonly bindingSession: (sessionId: string) => SessionFaceLike | undefined
  /**
   * 子代理会话专用地址解析（可选）：`ctx.sessions.subagentAddress(id)`。
   * DSH 0.2.2 的 openSession 直接接受 SubagentAddress，因此命中子代理会话时
   * 传入地址即可，无需单独的 openSubagent 通道。
   */
  readonly resolveSubagent?: ((sessionId: string) => { parentSessionId: string; childSessionId: string } | undefined) | undefined
}

export interface SessionFaceLike {
  getSnapshot(): SnapshotLike
  loadOlder(): Promise<void>
}

/** DSH 0.2.2 SessionSnapshot subset used by the jump walk. */
export interface SnapshotLike {
  readonly hasMore: boolean
  readonly loadingOlder: boolean
  /** dsh Session.openState: cold → loading → open | error. Absent on older faces. */
  readonly openState?: string
}

export type JumpOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'no-binding' | 'compacted' | 'not-rendered' | 'error' }

const TARGET_FLASH_MS = 1_200
const TEXT_MARK_MS = 2_500
const BINDING_WAIT_MS = 8_000
const OPEN_WAIT_MS = 8_000
const PAGE_WAIT_MS = 8_000

function waitFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => resolve())
      return
    }
    setTimeout(resolve, 16)
  })
}

/** Tool-row anchor keys: the host stores `9:tool-call<callId>` (conversation
 * context key) while the tool row advertises `call:<callId>` as its flow key. */
const TOOL_CONTEXT_PREFIX = '9:tool-call'

function matchesAnchor(row: HTMLElement, key: string): boolean {
  if (row.dataset.chatAnchorKey === key) return true
  if (row.dataset.chatNodeKey === key) return true
  if (key.startsWith(TOOL_CONTEXT_PREFIX)) {
    const callId = key.slice(TOOL_CONTEXT_PREFIX.length)
    if (callId.length > 0 && row.dataset.chatCallId === callId) return true
  }
  return false
}

function findAnchor(root: ParentNode, key: string): HTMLElement | null {
  for (const element of root.querySelectorAll<HTMLElement>('[data-chat-anchor-key], [data-chat-node-key], [data-chat-call-id]')) {
    if (matchesAnchor(element, key)) return element
  }
  return null
}

/**
 * Locate the rendered row. Session switches keep the outgoing conversation
 * column mounted, so the first visible scrollport is often the WRONG one.
 */
export function findRenderedAnchor(key: string): { anchor: HTMLElement; scrollport: HTMLElement } | null {
  if (typeof document === 'undefined') return null
  for (const candidate of document.querySelectorAll<HTMLElement>('[data-conversation-scroll]')) {
    const anchor = findAnchor(candidate, key)
    if (anchor === null) continue
    return { anchor, scrollport: candidate }
  }
  const loose = findAnchor(document, key)
  if (loose === null) return null
  const scrollport = loose.closest('[data-conversation-scroll]')
  if (scrollport instanceof HTMLElement) return { anchor: loose, scrollport }
  return null
}

/** Wait until the session is bound after openSession, so its snapshot is live. */
async function waitForSession(
  sessionId: string,
  context: JumpContext,
): Promise<SessionFaceLike | null> {
  const deadline = Date.now() + BINDING_WAIT_MS
  for (;;) {
    const session = context.bindingSession(sessionId)
    if (session !== undefined) return session
    if (Date.now() >= deadline) return null
    await waitFrame()
  }
}

/**
 * Binding appears immediately, but the history window is still `cold`/`loading`
 * with empty chat and hasMore=false. Paging in that window looks identical to
 * a compacted hit. Wait until dsh flips openState to `open`.
 */
export async function waitForHydratedSession(
  session: SessionFaceLike,
  timeoutMs = OPEN_WAIT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  const started = Date.now()
  for (;;) {
    const snapshot = session.getSnapshot()
    const state = snapshot.openState
    if (state === 'error') return false
    if (state === 'open') return true
    // Faces without openState: give history a short window, then proceed.
    if (state === undefined && Date.now() - started >= 1_000) return true
    if (Date.now() >= deadline) return state === 'open' || state === undefined
    await waitFrame()
  }
}

const HIGHLIGHT_NAME = 'dsh-msp'
const MAX_RANGES = 200

/** Shadowy face of the CSS Custom Highlight registry (guarded — the API is
 * absent in older engines; we never touch DOM text nodes either way). */
interface HighlightRegistryLike {
  set(name: string, highlight: unknown): unknown
  delete(name: string): boolean
}

class HighlightCtorProbe {
  constructor(..._ranges: Range[]) {}
}

function highlightRegistry(): HighlightRegistryLike | null {
  if (typeof CSS === 'undefined') return null
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights
  if (registry === undefined || typeof registry.set !== 'function') return null
  const highlightCtor = (window as unknown as { Highlight?: typeof HighlightCtorProbe }).Highlight
  if (typeof highlightCtor !== 'function') return null
  return registry
}

let restoreTimer: number | undefined

/**
 * Remove the transient CSS text highlight (unload-safe). Never touches the
 * React-owned DOM — the highlight lives in the CSS Highlight registry.
 */
export function restoreTextMarks(): void {
  if (restoreTimer !== undefined) {
    window.clearTimeout(restoreTimer)
    restoreTimer = undefined
  }
  const registry = highlightRegistry()
  if (registry !== null) registry.delete(HIGHLIGHT_NAME)
}

/** Remove any leftover `data-mhsp-target` row-flash attributes. */
export function clearTargetFlash(): void {
  for (const element of document.querySelectorAll('[data-mhsp-target]')) {
    element.removeAttribute('data-mhsp-target')
  }
}

/**
 * Highlight case-insensitive occurrences of `needle` in text nodes under
 * `root` via the CSS Custom Highlight API (ranges over the EXISTING text
 * nodes — no node splitting, no DOM mutation, so React's tree is untouched;
 * same crash class as R1 is therefore impossible). When the API is absent,
 * the row flash (`data-mhsp-target`) is the only highlight and returns.
 * The registered highlight clears itself after ~2.5 s (or on unmount).
 */
function highlightText(root: HTMLElement, needle: string): void {
  restoreTextMarks()
  const trimmed = needle.trim()
  if (trimmed === '') return
  const registry = highlightRegistry()
  if (registry === null) return
  const lowerNeedle = trimmed.toLowerCase()
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const ranges: Range[] = []
  for (let node = walker.nextNode(); node !== null && ranges.length < MAX_RANGES; node = walker.nextNode()) {
    const text = node as Text
    const hay = text.nodeValue ?? ''
    const lowerHay = hay.toLowerCase()
    let index = lowerHay.indexOf(lowerNeedle, 0)
    while (index >= 0 && ranges.length < MAX_RANGES) {
      const range = document.createRange()
      range.setStart(text, index)
      range.setEnd(text, index + trimmed.length)
      ranges.push(range)
      index = lowerHay.indexOf(lowerNeedle, index + trimmed.length)
    }
  }
  if (ranges.length === 0) return
  const HighlightCtor = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
  if (typeof HighlightCtor !== 'function') return
  registry.set(HIGHLIGHT_NAME, new HighlightCtor(...ranges))
  restoreTimer = window.setTimeout(() => restoreTextMarks(), TEXT_MARK_MS)
}

/** Render grace after history is exhausted/open: React publishes the page a
 * few frames after the snapshot says it is there, and a false "compacted"
 * would be far worse than a short wait. */
const RENDER_GRACE_MS = 800

/**
 * Page the session until the anchored row is RENDERED (DSH 0.2.2 has no
 * client-side node map, so the rendered DOM is the presence oracle), or the
 * log ends. Bounded by PAGE_WAIT_MS plus a no-progress stall guard so a
 * third-party loadOlder bug cannot spin forever.
 */
export async function pageToAnchor(session: SessionFaceLike, anchorKey: string): Promise<boolean> {
  const deadline = Date.now() + PAGE_WAIT_MS
  let stalled = 0
  let exhaustedSince: number | null = null
  for (;;) {
    if (findRenderedAnchor(anchorKey) !== null) return true
    const snapshot = session.getSnapshot()
    if (snapshot.loadingOlder) {
      if (Date.now() >= deadline) return false
      await waitFrame()
      continue
    }
    if (!snapshot.hasMore) {
      // Exhausted: keep a short render grace before declaring compacted.
      if (exhaustedSince === null) exhaustedSince = Date.now()
      if (Date.now() - exhaustedSince >= RENDER_GRACE_MS) return false
      if (Date.now() >= deadline) return false
      await waitFrame()
      continue
    }
    exhaustedSince = null
    const before = snapshot.hasMore
    try {
      await session.loadOlder()
    } catch {
      return false
    }
    // Let React render the newly published page before probing the DOM.
    await waitFrame()
    await waitFrame()
    const after = session.getSnapshot()
    if (findRenderedAnchor(anchorKey) !== null) return true
    if (after.hasMore === before && after.loadingOlder !== true) {
      stalled += 1
      if (stalled > 8) return false
    } else {
      stalled = 0
    }
    if (Date.now() >= deadline) return findRenderedAnchor(anchorKey) !== null
  }
}

/** Wait up to one frame-budget for the anchored row after paging says present. */
async function renderedAnchor(key: string): Promise<{ anchor: HTMLElement; scrollport: HTMLElement } | null> {
  const deadline = Date.now() + 3_000
  for (;;) {
    const found = findRenderedAnchor(key)
    if (found !== null) return found
    if (Date.now() >= deadline) return null
    await waitFrame()
  }
}

/**
 * Locate a search hit in the live conversation: open the session, page to the
 * row, scroll it into view and flash it. Returns the outcome for the caller to
 * toast; the text marks restore themselves after ~2.5 s.
 */
export async function jumpToAnchor(
  sessionId: string,
  anchorKey: string,
  query: string,
  context: JumpContext,
): Promise<JumpOutcome> {
  if (sessionId === '' || anchorKey === '') return { ok: false, reason: 'error' }
  // 子代理会话（AgentTeams 成员等）必须经 SubagentAddress 打开，
  // 否则 binding 不会出现；DSH 0.2.2 的 openSession 同时接受 id 与地址。
  const subagentAddress =
    typeof context.resolveSubagent === 'function' ? context.resolveSubagent(sessionId) : undefined
  try {
    context.openSession(subagentAddress ?? sessionId)
  } catch {
    return { ok: false, reason: 'no-binding' }
  }
  const session = await waitForSession(sessionId, context)
  if (session === null) {
    console.warn(`[memory-search] jump 诊断: 会话 ${sessionId} 打开后 ${BINDING_WAIT_MS}ms 内 binding 未就绪`)
    return { ok: false, reason: 'no-binding' }
  }
  const hydrated = await waitForHydratedSession(session)
  if (!hydrated) {
    console.warn(`[memory-search] jump 诊断: 会话 ${sessionId} 历史窗口未能打开`)
    return { ok: false, reason: 'no-binding' }
  }
  const present = await pageToAnchor(session, anchorKey)
  if (!present) {
    const snapshot = session.getSnapshot()
    console.warn(
      `[memory-search] jump 诊断: 锚点 ${anchorKey} 未在渲染窗口中定位（hasMore=${String(snapshot.hasMore)}，` +
        `openState=${String(snapshot.openState)}）。可能被压缩替换，或锚点公式与 UI 不一致`,
    )
    return { ok: false, reason: 'compacted' }
  }
  const rendered = await renderedAnchor(anchorKey)
  if (rendered === null) {
    console.warn(`[memory-search] jump 诊断: 锚点 ${anchorKey} 已翻页命中但未渲染成 DOM 行`)
    return { ok: false, reason: 'not-rendered' }
  }
  const { anchor, scrollport } = rendered
  scrollport.scrollTop += anchor.getBoundingClientRect().top - scrollport.getBoundingClientRect().top
  anchor.setAttribute('data-mhsp-target', '')
  window.setTimeout(() => anchor.removeAttribute('data-mhsp-target'), TARGET_FLASH_MS)
  highlightText(anchor, query)
  return { ok: true }
}
