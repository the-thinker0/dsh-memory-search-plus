/**
 * 会话跳转（DSH 0.2.2）：客户端 Session 快照不再携带 chat.nodes，锚点
 * 存在性以渲染 DOM 为准。这里用最小 DOM stub 覆盖 pageToAnchor /
 * findRenderedAnchor 的翻页与匹配路径（node key、tool call id 两种键）。
 *
 * 冷打开语义：binding 先出现、历史窗口后就绪；openState 到 'open' 前不能
 * 把空历史当成「已被压缩」。
 */
import { afterEach, describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { loadModule, notLoaded } from '../helpers/load-module'

const here = dirname(fileURLToPath(import.meta.url))
const loaded = await loadModule(join(here, '..', '..', 'src', 'client', 'jump.tsx'))

type StubRow = {
  dataset: { chatAnchorKey?: string; chatNodeKey?: string; chatCallId?: string }
  closest(selector: string): unknown
}
type StubDom = { rows: StubRow[]; scrollport: { querySelectorAll(sel: string): StubRow[] } }

function makeRow(parts: { anchorKey?: string; nodeKey?: string; callId?: string }): StubRow {
  const dataset: StubRow['dataset'] = {}
  if (parts.anchorKey !== undefined) dataset.chatAnchorKey = parts.anchorKey
  if (parts.nodeKey !== undefined) dataset.chatNodeKey = parts.nodeKey
  if (parts.callId !== undefined) dataset.chatCallId = parts.callId
  const row: StubRow = { dataset, closest: () => scrollport }
  return row
}

let scrollport: StubDom['scrollport']

function installDom(rows: StubRow[]): StubDom {
  scrollport = { querySelectorAll: () => rows }
  for (const row of rows) row.closest = () => scrollport
  const dom: StubDom = { rows, scrollport }
  const documentStub = {
    querySelectorAll(selector: string) {
      if (selector === '[data-conversation-scroll]') return [scrollport]
      return rows
    },
    createTreeWalker() {
      return { nextNode: () => null }
    },
    createRange() {
      return {}
    },
  }
  ;(globalThis as any).document = documentStub
  return dom
}

afterEach(() => {
  delete (globalThis as any).document
})

describe.skipIf(notLoaded(loaded))('jump hydration (src/client/jump.tsx)', () => {
  const waitForHydratedSession = loaded.mod!.waitForHydratedSession as (
    session: { getSnapshot(): unknown; loadOlder(): Promise<void> },
    timeoutMs?: number,
  ) => Promise<boolean>
  const pageToAnchor = loaded.mod!.pageToAnchor as (
    session: { getSnapshot(): unknown; loadOlder(): Promise<void> },
    anchorKey: string,
  ) => Promise<boolean>
  const findRenderedAnchor = loaded.mod!.findRenderedAnchor as (
    key: string,
  ) => { anchor: unknown; scrollport: unknown } | null

  it('loading 空快照等到 open 才算就绪；行渲染后 pageToAnchor 命中', async () => {
    const dom = installDom([])
    const face = {
      sessionOpenState: 'loading' as string,
      getSnapshot() {
        return { hasMore: false, loadingOlder: false, openState: this.sessionOpenState }
      },
      async loadOlder() {},
    }
    setTimeout(() => {
      face.sessionOpenState = 'open'
      dom.rows.push(makeRow({ nodeKey: '13:input-messageu1' }))
    }, 40)
    expect(await waitForHydratedSession(face, 800)).toBe(true)
    expect(await pageToAnchor(face, '13:input-messageu1')).toBe(true)
  })

  it('open 后锚点不在且没有更早页 → paging 失败（真压缩）', async () => {
    installDom([makeRow({ nodeKey: '13:input-messageother' })])
    const face = {
      getSnapshot() {
        return { hasMore: false, loadingOlder: false, openState: 'open' }
      },
      async loadOlder() {},
    }
    expect(await waitForHydratedSession(face, 200)).toBe(true)
    expect(await pageToAnchor(face, '13:input-messageu1')).toBe(false)
  })

  it('hasMore 时会 loadOlder 直到锚点渲染出现', async () => {
    const dom = installDom([makeRow({ nodeKey: '13:input-messagetail' })])
    let hasMore = true
    const face = {
      getSnapshot() {
        return { hasMore, loadingOlder: false, openState: 'open' }
      },
      async loadOlder() {
        hasMore = false
        dom.rows.unshift(makeRow({ nodeKey: '13:input-messageu1' }))
      },
    }
    expect(await pageToAnchor(face, '13:input-messageu1')).toBe(true)
  })

  it('tool 行按 call id 匹配宿主锚点（9:tool-call<callId>）', () => {
    installDom([makeRow({ anchorKey: 'call:call_42', callId: 'call_42' })])
    const found = findRenderedAnchor('9:tool-callcall_42')
    expect(found).not.toBeNull()
  })

  it('消息行按 flow anchor key 直接匹配', () => {
    installDom([makeRow({ anchorKey: '14:assistant-step2:1' })])
    expect(findRenderedAnchor('14:assistant-step2:1')).not.toBeNull()
  })
})
