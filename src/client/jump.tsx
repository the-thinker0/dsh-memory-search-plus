/**
 * memory-search-plus — precise message location & highlight.
 *
 * Clicking a hit must bring the original chat row into view in the live
 * conversation surface:
 *   1. open the target session and wait for its binding (frame-polled);
 *   2. page older messages until the anchor key is present in the chat
 *      snapshot (or the log is exhausted — the message was compacted);
 *   3. wait (frame-polled, ≤8 frames) for the anchored row to be rendered
 *      inside a visible `[data-conversation-scroll]` scrollport;
 *   4. scroll the row into view, flash the row (`data-mhsp-target`, CSS
 *      animation) and wrap in-text occurrences of the query in transient
 *      `<mark class="msp-textmark">` nodes, restored ~2.5 s later (or on
 *      unmount).
 *
 * The mechanics mirror dsh-conversation-landmarks' proven walk; the
 * additional pieces are the session-open wait and the text-level marks.
 */

export interface JumpContext {
  /**
   * Resolve the live session face for an id, or undefined while the
   * session is not bound yet (wired to `ctx.sessions.binding(...)?.session`).
   */
  readonly bindingSession: (sessionId: string) => SessionFaceLike | undefined
  /** Select a session as current; may throw for unknown ids. */
  readonly openSession: (sessionId: string) => void
}

export interface SessionFaceLike {
  getSnapshot(): SnapshotLike
  loadOlder(): Promise<void>
}

export interface SnapshotLike {
  readonly chat: { readonly nodes: { get(key: string): unknown }; readonly order: readonly string[] }
  readonly hasMore: boolean
  readonly loadingOlder: boolean
}

export type JumpOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'no-binding' | 'compacted' | 'not-rendered' | 'error' }

const TARGET_FLASH_MS = 1_200
const TEXT_MARK_MS = 2_500
const FRAME_WAITS = 8
const BINDING_WAITS = 60

function waitFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve())
  })
}

/** First scrollport that actually has visible size (supports collapsed/off-screen columns). */
function visibleScrollport(): HTMLElement | null {
  for (const candidate of document.querySelectorAll<HTMLElement>('[data-conversation-scroll]')) {
    const rect = candidate.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return candidate
  }
  return null
}

function findAnchor(scrollport: HTMLElement, key: string): HTMLElement | null {
  for (const element of scrollport.querySelectorAll<HTMLElement>('[data-chat-anchor-key]')) {
    if (element.dataset.chatAnchorKey === key) return element
  }
  return null
}

/** Wait up to `FRAME_WAITS` frames for the anchor row to appear in a live scrollport. */
async function renderedAnchor(key: string): Promise<{ anchor: HTMLElement; scrollport: HTMLElement } | null> {
  for (let attempt = 0; attempt < FRAME_WAITS; attempt += 1) {
    const scrollport = visibleScrollport()
    const anchor = scrollport === null ? null : findAnchor(scrollport, key)
    if (scrollport !== null && anchor !== null) return { anchor, scrollport }
    await waitFrame()
  }
  return null
}

/** Wait until the session is bound after `openSession`, so its snapshot is live. */
async function waitForSession(
  sessionId: string,
  context: JumpContext,
): Promise<SessionFaceLike | null> {
  for (let attempt = 0; attempt < BINDING_WAITS; attempt += 1) {
    const session = context.bindingSession(sessionId)
    if (session !== undefined) return session
    await waitFrame()
  }
  return null
}

export interface TextMarkSession {
  restore(): void
}

let activeMarks: HTMLSpanElement[] = []
let restoreTimer: number | undefined

/** Remove every transient text mark (unload-safe; does not touch row flash). */
export function restoreTextMarks(): void {
  if (restoreTimer !== undefined) {
    window.clearTimeout(restoreTimer)
    restoreTimer = undefined
  }
  for (const mark of activeMarks) {
    const parent = mark.parentNode
    if (parent === null) continue
    parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark)
  }
  activeMarks = []
}

/** Remove any leftover `data-mhsp-target` row-flash attributes. */
export function clearTargetFlash(): void {
  for (const element of document.querySelectorAll('[data-mhsp-target]')) {
    element.removeAttribute('data-mhsp-target')
  }
}

/** Wrap case-insensitive occurrences of `needle` in text nodes under `root`. */
function highlightText(root: HTMLElement, needle: string): void {
  restoreTextMarks()
  const trimmed = needle.trim()
  if (trimmed === '') return
  const lowerNeedle = trimmed.toLowerCase()
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const targets: Text[] = []
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text
    if ((text.nodeValue ?? '').toLowerCase().indexOf(lowerNeedle) >= 0) targets.push(text)
  }
  const marks: HTMLSpanElement[] = []
  for (const node of targets) {
    const hay = node.nodeValue ?? ''
    const lowerHay = hay.toLowerCase()
    const fragment = document.createDocumentFragment()
    let cursor = 0
    let index = lowerHay.indexOf(lowerNeedle, cursor)
    while (index >= 0) {
      if (index > cursor) fragment.appendChild(document.createTextNode(hay.slice(cursor, index)))
      const mark = document.createElement('mark')
      mark.className = 'msp-textmark'
      mark.textContent = hay.slice(index, index + trimmed.length)
      fragment.appendChild(mark)
      marks.push(mark)
      cursor = index + trimmed.length
      index = lowerHay.indexOf(lowerNeedle, cursor)
    }
    if (cursor < hay.length) fragment.appendChild(document.createTextNode(hay.slice(cursor)))
    node.parentNode?.replaceChild(fragment, node)
  }
  activeMarks = marks
  restoreTimer = window.setTimeout(() => restoreTextMarks(), TEXT_MARK_MS)
}

/** Page the session until the anchor is in the snapshot or the log ends. */
async function pageToAnchor(session: SessionFaceLike, anchorKey: string): Promise<boolean> {
  let snapshot = session.getSnapshot()
  let rounds = 0
  while (snapshot.chat.nodes.get(anchorKey) === undefined && snapshot.hasMore) {
    const firstKey = snapshot.chat.order[0]
    await session.loadOlder()
    snapshot = session.getSnapshot()
    if (snapshot.chat.nodes.get(anchorKey) !== undefined || !snapshot.hasMore) break
    // No progress (page boundary unchanged and load settled) — bail out.
    if (snapshot.chat.order[0] === firstKey && snapshot.loadingOlder !== true) break
    rounds += 1
    if (rounds > 200) break
  }
  return snapshot.chat.nodes.get(anchorKey) !== undefined
}

/**
 * Locate a search hit in the live conversation: open the session, page to
 * the row, scroll it into view and flash it. Returns the outcome for the
 * caller to toast; the text marks restore themselves after ~2.5 s.
 */
export async function jumpToAnchor(
  sessionId: string,
  anchorKey: string,
  query: string,
  context: JumpContext,
): Promise<JumpOutcome> {
  if (sessionId === '' || anchorKey === '') return { ok: false, reason: 'error' }
  try {
    context.openSession(sessionId)
  } catch {
    return { ok: false, reason: 'no-binding' }
  }
  const session = await waitForSession(sessionId, context)
  if (session === null) return { ok: false, reason: 'no-binding' }
  const present = await pageToAnchor(session, anchorKey)
  if (!present) return { ok: false, reason: 'compacted' }
  const rendered = await renderedAnchor(anchorKey)
  if (rendered === null) return { ok: false, reason: 'not-rendered' }
  const { anchor, scrollport } = rendered
  scrollport.scrollTop += anchor.getBoundingClientRect().top - scrollport.getBoundingClientRect().top
  anchor.setAttribute('data-mhsp-target', '')
  window.setTimeout(() => anchor.removeAttribute('data-mhsp-target'), TARGET_FLASH_MS)
  highlightText(anchor, query)
  return { ok: true }
}
