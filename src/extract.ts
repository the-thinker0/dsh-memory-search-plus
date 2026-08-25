/**
 * extract — 事件文本抽取与锚点键（逐字节复刻 dsh extractSessionEventText 语义）。
 *
 * QA 契约（tests/README.md；event-cases.json 的 expectedText 由 dsh 真实实现
 * extractSessionEventText 逐事件验证生成）：
 *  - user/message → contentText(data.content)
 *  - assistant/message → contentText(data.message.content)
 *  - tool/call → joinText([data.name, data.arguments])
 *  - tool/result → joinText([contentText(message.content), error.name, error.code])
 *  - todo/write → joinText(todos.flatMap(t => [t.status, t.content]))
 *  - turn/end → turnEndText(reason)：error→joinText(["error",message])；
 *    aborted→"aborted"；max-tokens|interrupted→kind；completed→""；default→""
 *  - 其余类型/空文本 → ""（跳过索引）
 * joinText = trim → filter(Boolean) → join("\n")。
 */

import type { SessionEvent } from './types.ts'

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

/** turn/end reason → 文本（与 dsh turnEndText 一致）。 */
function turnEndText(reason: unknown): string {
  if (reason === null || typeof reason !== 'object') return ''
  const rec = reason as Record<string, unknown>
  const kind = rec.kind
  if (kind === 'error') {
    const error = rec.error as Record<string, unknown> | undefined
    return joinText(['error', typeof error?.message === 'string' ? error.message : ''])
  }
  if (kind === 'aborted') return 'aborted'
  if (kind === 'max-tokens' || kind === 'interrupted') return String(kind)
  return ''
}

/** 单事件文本抽取。返回 "" 表示该事件应跳过索引。 */
export function extractSessionEventText(event: SessionEvent): string {
  const data = event.data as Record<string, unknown> | null | undefined
  switch (event.type) {
    case 'user/message':
      return contentText(data?.content)
    case 'assistant/message':
      return contentText((data?.message as Record<string, unknown> | undefined)?.content)
    case 'tool/call':
      return joinText([
        typeof data?.name === 'string' ? data.name : '',
        typeof data?.arguments === 'string' ? data.arguments : '',
      ])
    case 'tool/result': {
      const error = data?.error as Record<string, unknown> | undefined
      return joinText([
        contentText((data?.message as Record<string, unknown> | undefined)?.content),
        typeof error?.name === 'string' ? error.name : '',
        typeof error?.code === 'string' ? error.code : '',
      ])
    }
    case 'todo/write': {
      const todos = Array.isArray(data?.todos) ? (data.todos as Array<Record<string, unknown>>) : []
      const parts: string[] = []
      for (const todo of todos) {
        parts.push(typeof todo?.status === 'string' ? todo.status : '')
        parts.push(typeof todo?.content === 'string' ? todo.content : '')
      }
      return joinText(parts)
    }
    case 'turn/end':
      return turnEndText(data?.reason)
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
