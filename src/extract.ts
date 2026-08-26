/**
 * extract — 事件文本抽取与锚点键。
 *
 * v1 索引范围（ADR-12，用户验收裁定）：只索引会话可见正文——
 *  - user/message → contentText(data.content)
 *  - assistant/message → contentText(data.message.content)
 *  - 其余类型（tool 调用/输出、todo、turn 统计等运行痕迹）→ ""（跳过索引）。
 * 锚点键公式（消息级定位，与 dsh-client-ui-conversation chat projection 的
 * conversationContextKey(kind,id)=`${kind.length}:${kind}${id}` 一致）：
 *  - user/message → "13:input-message"+id
 *  - assistant/message → "14:assistant-step"+turn+":"+step
 *  - 其余 → null。
 * joinText = trim → filter(Boolean) → join("\n")。
 */

import { MAX_INDEX_TEXT_CHARS, type IndexRecord, type SessionEvent, type Surface } from './types.ts'

/** trim → filter 空 → join("\n")。 */
export function joinText(parts: readonly string[]): string {
  const out: string[] = []
  for (const part of parts) {
    const trimmed = part.trim()
    if (trimmed.length > 0) out.push(trimmed)
  }
  return out.join('\n')
}

/** content 块 → 文本：text→text；reasoning→跳过；tool-call→[name, arguments]；
 * tool-result→content 递归；其余/非对象→跳过。 */
export function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    if (raw === null || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') parts.push(block.text)
        break
      case 'reasoning':
        break
      case 'tool-call':
        parts.push(typeof block.name === 'string' ? block.name : '')
        parts.push(typeof block.arguments === 'string' ? block.arguments : '')
        break
      case 'tool-result':
        parts.push(contentText(block.content))
        break
      default:
        break
    }
  }
  return joinText(parts)
}

/** 单事件文本抽取。返回 "" 表示该事件应跳过索引。
 *
 * ADR-12（v1 范围收敛——用户验收裁定）：只索引**会话可见正文**——
 *  - user/message（用户发给 Agent 的可见文字）
 *  - assistant/message（Agent 最终展示的可见文字，含正文中的代码块/Markdown/报错）
 * tool 调用参数/输出、todo、turn 统计等运行痕迹**不进入索引**（避免技术噪声污染
 * 结果与索引膨胀）；后续向 Memory Search 扩展时再放开。 */
export function extractSessionEventText(event: SessionEvent): string {
  const data = event.data as Record<string, unknown> | null | undefined
  switch (event.type) {
    case 'user/message':
      return contentText(data?.content)
    case 'assistant/message':
      return contentText((data?.message as Record<string, unknown> | undefined)?.content)
    default:
      return ''
  }
}

/** 锚点键公式（消息级定位）：
 *  user/message → "13:input-message"+id
 *  assistant/message → "14:assistant-step"+turn+":"+step
 *  tool/call → "9:tool-call"+callId
 *  tool/result → "9:tool-call"+message.source.callId
 *  其余 → null（可索引不可定位）。
 *  L3：id/turn/step/callId/source.callId 缺失时返回 null（不生成 '...undefined' 伪锚点）。 */
export function anchorKeyFor(event: SessionEvent): string | null {
  const data = event.data as Record<string, unknown> | null | undefined
  switch (event.type) {
    case 'user/message':
      return data?.id === undefined || data?.id === null
        ? null
        : '13:input-message' + String(data.id)
    case 'assistant/message': {
      const turn = data?.turn
      const step = data?.step
      if (turn === undefined || turn === null || step === undefined || step === null) return null
      return '14:assistant-step' + String(turn) + ':' + String(step)
    }
    case 'tool/call':
      return data?.callId === undefined || data?.callId === null
        ? null
        : '9:tool-call' + String(data.callId)
    case 'tool/result': {
      const message = data?.message as Record<string, unknown> | undefined
      const source = message?.source as Record<string, unknown> | undefined
      const callId = source?.callId
      return callId === undefined || callId === null ? null : '9:tool-call' + String(callId)
    }
    default:
      return null
  }
}

/**
 * Build index rows from a raw event log (readFrom / readSession).
 * Used by the fast rebuild path so we do not also call filterEvents —
 * those two persistence reads serialize on the same session id.
 */
export function buildIndexRecordsFromEvents(
  sessionId: string,
  events: readonly SessionEvent[],
  surface: Surface = 'current',
): IndexRecord[] {
  const records: IndexRecord[] = []
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (!Number.isSafeInteger(event.seq) || event.seq! < 0) continue
    const text = extractSessionEventText(event)
    if (text.length === 0) continue
    const bounded = text.length > MAX_INDEX_TEXT_CHARS ? text.slice(0, MAX_INDEX_TEXT_CHARS) : text
    records.push({
      sessionId,
      seq: event.seq!,
      type: event.type,
      time: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now(),
      surface,
      text: bounded,
      anchorKey: anchorKeyFor(event),
    })
  }
  return records
}
