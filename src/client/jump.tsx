/**
 * memory-search-plus — precise message location & highlight (DSH 0.2.2).
 *
 * Clicking a hit must bring the original chat row into view in the live
 * conversation surface. DSH 0.2.2 gives the Client Session a real jump loader,
 * and the design here follows it:
 *
 *   1. open the target session (workspace selection: plain id or subagent
 *      address through `ctx.uiWorkspace.openSession`, when that service exists);
 *   2. wait until its binding appears and the history window hydrates
 *      (`openState === 'open'`);
 *   3. `session.loadThrough(seq)` — the turn-jump loader — until the event
 *      window covers the hit's durable `seq`;
 *   4. verify coverage in DATA (`binding.eventSource.getSnapshot().entries`),
 *      never in the rendered DOM: the chat list is virtualized, so an absent
 *      row says nothing about whether the event still exists. Coverage decides
 *      "compacted" honestly; only then do we try to reveal the row;
 *   5. reveal: the conversation list renders a window around the scroll
 *      position, so a bounded scroll scan (instead of a false DOM oracle)
 *      brings the row into the rendered window; flash it (`data-mhsp-target`,
 *      CSS animation) and wrap in-query occurrences in transient
 *      `<mark class="msp-textmark">` nodes, restored ~2.5 s later (or on unmount).
 *
 * Anchor keys (unchanged from dsh's conversationContextKey):
 *  - message rows carry `data-chat-anchor-key` (flow key; equals the node key
 *    unless grouped) and `data-chat-node-key` (conversation context key);
 *  - tool rows carry `data-chat-anchor-key="call:<callId>"` and
 *    `data-chat-call-id`; their conversation context key is
 *    `9:tool-call<callId>` (what the host stores).
 */

import type { SessionEventSource, SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'

/** Selection target accepted by `ctx.uiWorkspace.openSession`. */
export type SessionTargetLike = string | SubagentAddress

export interface JumpContext {
  /**
   * Select a session as current (workspace view owner):
   * `ctx.uiWorkspace.openSession(target)`. Absent when the deployment has no
   * workspace UI — jumps then report `no-binding` instead of failing load.
   */
  readonly openSession?: ((target: SessionTargetLike) => void) | undefined
  /**
   * Read the live session binding for an id, or undefined while the session is
   * not bound yet (`ctx.sessions.binding(id)`). `eventSource` is the
   * data-level history window the coverage check uses.
   */
  readonly bindingSession: (sessionId: string) => { session: SessionFaceLike; eventSource?: SessionEventSource } | undefined
  /**
   * 子代理会话专用地址解析（可选）：`ctx.sessions.subagentAddress(id)`。
   * DSH 0.2.2 的 openSession 直接接受 SubagentAddress，因此命中子代理会话时
   * 传入地址即可，无需单独的 openSubagent 通道。
   */
  readonly resolveSubagent?: ((sessionId: string) => SubagentAddress | undefined) | undefined
}

/** Structurally narrowed `SessionFace` (ISession & snapshot) used by the walk. */
export type SessionFaceLike = Pick<SessionFace, 'getSnapshot' | 'loadOlder' | 'loadThrough'>

/** The binding slice the panel hands to the jump walk. */
export interface SessionBindingLike {
  readonly session: SessionFaceLike
  readonly eventSource?: SessionEventSource
}

export type JumpOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'no-binding' | 'compacted' | 'not-rendered' | 'error' }

const TARGET_FLASH_MS = 1_200
const TEXT_MARK_MS = 2_500
const BINDING_WAIT_MS = 8_000
const OPEN_WAIT_MS = 8_000
const LOAD_WAIT_MS = 10_000
/** Scroll-scan budget: each step renders about one viewport of virtualized rows. */
const REVEAL_MAX_STEPS = 48
const REVEAL_FRAME_WAIT = 2

function waitFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => resolve())
      return
    }
    setTimeout(resolve, 16)
  })
}

async function waitFrames(count = 1): Promise<void> {
  for (let i = 0; i < count; i += 1) await waitFrame()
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

const ROW_SELECTOR = '[data-chat-anchor-key], [data-chat-node-key], [data-chat-call-id]'

function findAnchor(root: ParentNode, key: string): HTMLElement | null {
  for (const element of root.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    if (matchesAnchor(element, key)) return element
  }
  return null
}

function scrollports(): HTMLElement[] {
  if (typeof document === 'undefined') return []
  return [...document.querySelectorAll<HTMLElement>('[data-conversation-scroll]')]
}

/**
 * Locate the rendered row. Session switches keep the outgoing conversation
 * column mounted, so the first visible scrollport is often the WRONG one.
 */
export function findRenderedAnchor(key: string): { anchor: HTMLElement; scrollport: HTMLElement } | null {
  for (const candidate of scrollports()) {
    const anchor = findAnchor(candidate, key)
    if (anchor === null) continue
    return { anchor, scrollport: candidate }
  }
  if (typeof document === 'undefined') return null
  const loose = findAnchor(document, key)
  if (loose === null) return null
  const scrollport = loose.closest('[data-conversation-scroll]')
  if (scrollport instanceof HTMLElement) return { anchor: loose, scrollport }
  return null
}

/** Wait until the session is bound after openSession, so its snapshot is live. */
async function waitForBinding(
  sessionId: string,
  context: JumpContext,
): Promise<{ session: SessionFaceLike; eventSource?: SessionEventSource } | null> {
  const deadline = Date.now() + BINDING_WAIT_MS
  for (;;) {
    const binding = context.bindingSession(sessionId)
    if (binding !== undefined) return binding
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

/** `SessionEventWindow.entries` → the durable seqs currently loaded. */
function loadedSeqs(eventSource: SessionEventSource | undefined): Set<number> | null {
  if (eventSource === undefined || typeof eventSource.getSnapshot !== 'function') return null
  const window = eventSource.getSnapshot()
  if (window === null || typeof window !== 'object' || !Array.isArray(window.entries)) return null
  const seqs = new Set<number>()
  for (const entry of window.entries) {
    if (entry === null || typeof entry !== 'object') continue
    const event = (entry as { event?: { seq?: unknown } }).event
    if (typeof event?.seq === 'number' && Number.isSafeInteger(event.seq)) seqs.add(event.seq)
  }
  return seqs
}

export type CoverageOutcome = 'covered' | 'compacted' | 'unavailable' | 'error'

/**
 * Ensure the history window COVERS `seq` using dsh's own turn-jump loader, then
 * decide in data whether the event still exists.
 *
 * `loadThrough` resolves for covered, exhausted, superseded, and soft-failed
 * cases; failures land in `snapshot.historyLoadStatus === 'error'` rather than
 * a throw. Without an event source we cannot inspect coverage, so the caller is
 * told `unavailable` and must report "not rendered" instead of "compacted".
 */
export async function ensureCovered(
  session: SessionFaceLike,
  eventSource: SessionEventSource | undefined,
  seq: number,
): Promise<CoverageOutcome> {
  if (!Number.isSafeInteger(seq) || seq < 0) return 'unavailable'
  const initial = loadedSeqs(eventSource)
  if (initial === null) return 'unavailable'
  if (initial.has(seq)) return 'covered'

  if (typeof session.loadThrough !== 'function') return 'unavailable'
  const deadline = Date.now() + LOAD_WAIT_MS
  try {
    await session.loadThrough(seq)
  } catch {
    return 'error'
  }
  // The journal publishes the loaded pages before `loadThrough` resolves; keep
  // a short poll for the last publication to land on the event window.
  for (;;) {
    const snapshot = session.getSnapshot()
    if (snapshot.historyLoadStatus === 'error') return 'error'
    const seqs = loadedSeqs(eventSource)
    if (seqs !== null && seqs.has(seq)) return 'covered'
    if (seqs !== null && snapshot.hasMore === false) {
      // Exhausted history without covering the seq: the event was pruned or
      // replaced (compaction / tool-result pruning) — the one honest case for
      // "compacted".
      return seq === undefined ? 'unavailable' : 'compacted'
    }
    if (Date.now() >= deadline) return 'error'
    await waitFrame()
  }
}

/**
 * Reveal one anchored row inside a virtualized conversation list.
 *
 * The list renders a window around the current scroll offset, so scrolling is
 * the only way to make an off-screen row exist in the DOM. Bounded: we probe
 * the current offset, the top, and then walk downward in viewport-sized steps.
 * Returns null when the budget is exhausted (caller reports "not rendered").
 */
export async function revealAnchor(key: string): Promise<{ anchor: HTMLElement; scrollport: HTMLElement } | null> {
  const immediate = findRenderedAnchor(key)
  if (immediate !== null) return immediate

  const container = scrollports()[0]
  if (container === undefined) return null

  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
  const step = Math.max(1, Math.floor(container.clientHeight * 0.8))
  const restore = container.scrollTop
  let probes = 0

  const probe = async (position: number): Promise<{ anchor: HTMLElement; scrollport: HTMLElement } | null> => {
    probes += 1
    container.scrollTop = Math.max(0, Math.min(maxScroll, position))
    await waitFrames(REVEAL_FRAME_WAIT)
    return findRenderedAnchor(key)
  }

  try {
    const top = await probe(0)
    if (top !== null) return top
    for (let position = step; position <= maxScroll && probes < REVEAL_MAX_STEPS; position += step) {
      const found = await probe(position)
      if (found !== null) return found
    }
    if (probes < REVEAL_MAX_STEPS) {
      const bottom = await probe(maxScroll)
      if (bottom !== null) return bottom
    }
    return null
  } finally {
    // Leave the list where it is when we found the row; otherwise restore the
    // reader's position so a failed jump does not move their history.
    if (findRenderedAnchor(key) === null) container.scrollTop = restore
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

/**
 * Locate a search hit in the live conversation: open the session, load history
 * through the hit's seq, reveal the row, scroll it into view and flash it.
 * Returns the outcome for the caller to toast; the text marks restore
 * themselves after ~2.5 s.
 */
export async function jumpToAnchor(
  sessionId: string,
  seq: number,
  anchorKey: string,
  query: string,
  context: JumpContext,
): Promise<JumpOutcome> {
  if (sessionId === '' || anchorKey === '') return { ok: false, reason: 'error' }
  if (typeof context.openSession !== 'function') return { ok: false, reason: 'no-binding' }
  // 子代理会话（AgentTeams 成员等）必须经 SubagentAddress 打开，
  // 否则 binding 不会出现；DSH 0.2.2 的 openSession 同时接受 id 与地址。
  const subagentAddress =
    typeof context.resolveSubagent === 'function' ? context.resolveSubagent(sessionId) : undefined
  try {
    context.openSession(subagentAddress ?? sessionId)
  } catch {
    return { ok: false, reason: 'no-binding' }
  }
  const binding = await waitForBinding(sessionId, context)
  if (binding === null) {
    console.warn(`[memory-search] jump 诊断: 会话 ${sessionId} 打开后 ${BINDING_WAIT_MS}ms 内 binding 未就绪`)
    return { ok: false, reason: 'no-binding' }
  }
  const hydrated = await waitForHydratedSession(binding.session)
  if (!hydrated) {
    console.warn(`[memory-search] jump 诊断: 会话 ${sessionId} 历史窗口未能打开`)
    return { ok: false, reason: 'no-binding' }
  }
  const coverage = await ensureCovered(binding.session, binding.eventSource, seq)
  if (coverage === 'compacted') {
    console.warn(
      `[memory-search] jump 诊断: seq ${seq} 已被表面替换（压缩/裁剪），历史窗口耗尽仍未覆盖`,
    )
    return { ok: false, reason: 'compacted' }
  }
  const revealed = coverage === 'error' ? null : await revealAnchor(anchorKey)
  if (revealed === null) {
    console.warn(
      `[memory-search] jump 诊断: seq ${seq} 覆盖结果 ${coverage}，但未在渲染窗口中定位（虚拟化滚动预算内未出现）`,
    )
    return { ok: false, reason: 'not-rendered' }
  }
  const { anchor, scrollport } = revealed
  scrollport.scrollTop += anchor.getBoundingClientRect().top - scrollport.getBoundingClientRect().top
  anchor.setAttribute('data-mhsp-target', '')
  window.setTimeout(() => anchor.removeAttribute('data-mhsp-target'), TARGET_FLASH_MS)
  highlightText(anchor, query)
  return { ok: true }
}
