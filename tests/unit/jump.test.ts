/**
 * 会话跳转（DSH 0.2.2）：判定完全走数据层——`binding.eventSource` 的已加载事件
 * 窗口决定「是否已被压缩」，渲染 DOM 只用于滚动揭示。聊天列表是虚拟化的，
 * DOM 缺席不能当作消息不存在。
 */
import { afterEach, describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { loadModule, notLoaded } from '../helpers/load-module'

const here = dirname(fileURLToPath(import.meta.url))
const loaded = await loadModule(join(here, '..', '..', 'src', 'client', 'jump.tsx'))

type Row = {
  dataset: { chatAnchorKey?: string; chatNodeKey?: string; chatCallId?: string }
  closest(selector: string): unknown
}
type Scrollport = {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
  rows: () => Row[]
  querySelectorAll(selector: string): Row[]
}

function makeRow(parts: { anchorKey?: string; nodeKey?: string; callId?: string }): Row {
  const dataset: Row['dataset'] = {}
  if (parts.anchorKey !== undefined) dataset.chatAnchorKey = parts.anchorKey
  if (parts.nodeKey !== undefined) dataset.chatNodeKey = parts.nodeKey
  if (parts.callId !== undefined) dataset.chatCallId = parts.callId
  return { dataset, closest: () => scrollport }
}

let scrollport: Scrollport

function installDom(container: Scrollport): void {
  scrollport = container
  const documentStub = {
    querySelectorAll(selector: string) {
      if (selector === '[data-conversation-scroll]') return [container]
      return container.rows()
    },
    createTreeWalker() {
      return { nextNode: () => null }
    },
    createRange() {
      return {}
    },
  }
  ;(globalThis as any).document = documentStub
}

function plainScrollport(rows: Row[]): Scrollport {
  const container: Scrollport = {
    scrollTop: 0,
    clientHeight: 500,
    scrollHeight: 500,
    rows: () => rows,
    querySelectorAll: () => rows,
  }
  return container
}

afterEach(() => {
  delete (globalThis as any).document
})

describe.skipIf(notLoaded(loaded))('jump hydration + data-level coverage (src/client/jump.tsx)', () => {
  const waitForHydratedSession = loaded.mod!.waitForHydratedSession as (
    session: { getSnapshot(): unknown },
    timeoutMs?: number,
  ) => Promise<boolean>
  const ensureCovered = loaded.mod!.ensureCovered as (
    session: { getSnapshot(): unknown; loadThrough(seq: number): Promise<void> },
    eventSource: { getSnapshot(): unknown } | undefined,
    seq: number,
  ) => Promise<'covered' | 'compacted' | 'unavailable' | 'error'>
  const revealAnchor = loaded.mod!.revealAnchor as (
    key: string,
  ) => Promise<{ anchor: Row; scrollport: Scrollport } | null>
  const findRenderedAnchor = loaded.mod!.findRenderedAnchor as (
    key: string,
  ) => { anchor: Row; scrollport: Scrollport } | null

  function eventSourceOf(seqs: number[], hasMore = false) {
    return {
      getSnapshot: () => ({
        entries: seqs.map((seq) => ({ type: 'event', event: { seq, type: 'user/message' } })),
        hasMore,
        revision: 1,
        change: { kind: 'replace', entries: [] },
      }),
    }
  }

  it('loading 空快照等到 open 才算就绪', async () => {
    let openState = 'loading'
    const session = {
      getSnapshot() {
        return { openState, hasMore: false, loadingOlder: false, historyLoadStatus: 'idle' }
      },
    }
    setTimeout(() => { openState = 'open' }, 40)
    expect(await waitForHydratedSession(session, 800)).toBe(true)
  })

  it('目标 seq 已在窗口内 → covered，且不再调 loadThrough', async () => {
    let calls = 0
    const session = {
      getSnapshot: () => ({ openState: 'open', loadingOlder: false, hasMore: false, historyLoadStatus: 'idle' }),
      async loadOlder() {},
      async loadThrough() { calls += 1 },
    }
    expect(await ensureCovered(session, eventSourceOf([1, 2, 3]), 2)).toBe('covered')
    expect(calls).toBe(0)
  })

  it('目标 seq 未加载 → loadThrough 补齐后 covered', async () => {
    let loaded: number[] = [1]
    const session = {
      getSnapshot: () => ({ openState: 'open', loadingOlder: false, hasMore: true, historyLoadStatus: 'idle' }),
      async loadOlder() {},
      async loadThrough(seq: number) { loaded = [1, seq] },
    }
    const source = {
      getSnapshot: () => ({
        entries: loaded.map((seq) => ({ type: 'event', event: { seq } })),
        hasMore: false,
        revision: 1,
        change: { kind: 'replace', entries: [] },
      }),
    }
    expect(await ensureCovered(session, source, 9)).toBe('covered')
  })

  it('历史耗尽仍未覆盖 → compacted（数据判定，非 DOM）', async () => {
    const session = {
      getSnapshot: () => ({ openState: 'open', loadingOlder: false, hasMore: false, historyLoadStatus: 'idle' }),
      async loadOlder() {},
      async loadThrough() {},
    }
    expect(await ensureCovered(session, eventSourceOf([1, 2]), 99)).toBe('compacted')
  })

  it('loadThrough 失败写 historyLoadStatus=error → error', async () => {
    const session = {
      getSnapshot: () => ({ openState: 'open', loadingOlder: false, hasMore: true, historyLoadStatus: 'error' }),
      async loadOlder() {},
      async loadThrough() {},
    }
    expect(await ensureCovered(session, eventSourceOf([1]), 99)).toBe('error')
  })

  it('无 eventSource → unavailable（不得谎报 compressed）', async () => {
    const session = {
      getSnapshot: () => ({ openState: 'open', loadingOlder: false, hasMore: false, historyLoadStatus: 'idle' }),
      async loadOlder() {},
      async loadThrough() {},
    }
    expect(await ensureCovered(session, undefined, 99)).toBe('unavailable')
  })

  it('虚拟化列表：行不在可视区时靠有界滚动扫描揭示', async () => {
    const target = makeRow({ nodeKey: '13:input-messageu1' })
    const container: Scrollport = {
      scrollTop: 0,
      clientHeight: 500,
      scrollHeight: 3_000,
      rows: () => (container.scrollTop >= 1_000 && container.scrollTop <= 1_900 ? [target] : []),
      querySelectorAll(selector: string) { return this.rows() },
    }
    installDom(container)
    const found = await revealAnchor('13:input-messageu1')
    expect(found).not.toBeNull()
    expect(found!.anchor).toBe(target)
  })

  it('始终不渲染 → reveal 返回 null 并恢复原滚动位置', async () => {
    const container: Scrollport = {
      scrollTop: 700,
      clientHeight: 500,
      scrollHeight: 3_000,
      rows: () => [],
      querySelectorAll: () => [],
    }
    installDom(container)
    expect(await revealAnchor('13:input-messagemissing')).toBeNull()
    expect(container.scrollTop).toBe(700)
  })

  it('tool 行按 call id 匹配宿主锚点（9:tool-call<callId>）', () => {
    installDom(plainScrollport([makeRow({ anchorKey: 'call:call_42', callId: 'call_42' })]))
    expect(findRenderedAnchor('9:tool-callcall_42')).not.toBeNull()
  })

  it('消息行按 flow anchor key 直接匹配', () => {
    installDom(plainScrollport([makeRow({ anchorKey: '14:assistant-step2:1' })]))
    expect(findRenderedAnchor('14:assistant-step2:1')).not.toBeNull()
  })
})