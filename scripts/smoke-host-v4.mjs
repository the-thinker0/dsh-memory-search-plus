#!/usr/bin/env node
/**
 * Host-half smoke test for the DSH 0.2.2 adaptation (format v4).
 *
 * Boots a real Cordis Context with fabricated `sessionQuery` /
 * `sessionPersistence` services shaped like DSH 0.2.2:
 *  - listSessions() → [{ header: { id, version, isSeeded } }]
 *  - readSession(id) → { session, events } with v4 events
 *  - filterEvents(id, []) → semantic documents
 *  - readTitleSnapshots(ids) → { sessionId, status: 'fulfilled', value: { title } }
 *  - open(id, 'read') → handle { read(fromSeq), close() }
 *
 * Then mounts the built plugin (lib/index.js) and asserts the observable
 * contract: status is ready, the v4 log is indexed, search finds both user and
 * assistant text, the title upgrade applies, and a surface `replace` triggers a
 * whole-session rebuild that drops the shadowed rows.
 *
 * Run: node scripts/smoke-host-v4.mjs [--impl lib/index.js]
 */
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const implArg = args.indexOf('--impl') >= 0 ? args[args.indexOf('--impl') + 1] : 'lib/index.js'

const T0 = 1_700_000_000_000
let failures = 0
function check(label, ok, detail = '') {
  if (ok) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.error('  FAIL  ' + label + (detail === '' ? '' : ' — ' + detail))
  }
}
function eq(label, actual, expected) {
  check(label, JSON.stringify(actual) === JSON.stringify(expected),
    'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual))
}

/** Fabricate one v4 session log: user → assistant → tool/call → tool/result. */
function v4Events() {
  return [
    { type: 'turn/start', seq: 0, time: T0, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: T0 + 1_000, surfaceOp: 'append',
      data: {
        id: 'msg-1', role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: '我们之前是怎么优化中文分词搜索的？' }],
      },
    },
    {
      type: 'assistant/message', seq: 2, time: T0 + 2_000, surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: {
          id: 'am-1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: '通过 FTS5 二元组加自定义分词器提高了召回率。' }],
        },
        stream: [],
      },
    },
    {
      type: 'tool/call', seq: 3, time: T0 + 3_000,
      data: { turn: 1, step: 1, callId: 'call-1', name: 'grep', arguments: '{"pattern":"tokenizer"}' },
    },
    {
      type: 'tool/result', seq: 4, time: T0 + 4_000, surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: {
          id: 'tr-1', role: 'tool', source: { kind: 'tool', callId: 'call-1' },
          content: [{ type: 'text', text: 'tokenizer.ts:12 matched tokenizer' }],
        },
      },
    },
  ]
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'msp-smoke-'))
  process.env.DSH_HOME = tempRoot
  process.env.DSH_MEMORY_SEARCH_DB = join(tempRoot, 'index.db')

  const SESSIONS = [
    { id: 'sess-smoke-1', title: '分词优化讨论' },
    { id: 'sess-smoke-2', title: '索引构建记录' },
  ]
  const logs = new Map(SESSIONS.map((s) => [s.id, { ...s, events: v4Events() }]))
  let openHandles = 0
  let openedForRead = 0

  const sessionQuery = {
    async listSessions() {
      return [...logs.values()].map((s) => ({
        header: { id: s.id, version: 4, isSeeded: false }, live: false, persisted: true,
      }))
    },
    async readSession(sessionId) {
      return { session: { id: sessionId }, events: logs.get(sessionId).events }
    },
    async filterEvents(sessionId) {
      return logs.get(sessionId).events
        .filter((e) => ['user/message', 'assistant/message', 'tool/call', 'tool/result'].includes(e.type))
        .map((e) => ({
          sessionId, seq: e.seq, type: e.type, time: e.time,
          surface: e.type === 'tool/call' ? 'log-only' : 'current',
          text: '',
        }))
    },
    async readTitleSnapshots(sessionIds) {
      return sessionIds.map((id) => ({
        sessionId: id,
        status: 'fulfilled',
        value: {
          session: { id },
          title: { title: logs.get(id).title, messageSeqs: [1], source: { kind: 'auto' }, eventSeq: 9, updatedAt: T0 },
        },
      }))
    },
  }

  const sessionPersistence = {
    /** DSH 0.2.2 handle-based read API. */
    async open(sessionId) {
      if (logs.get(sessionId) === undefined) throw new Error('unknown session ' + sessionId)
      openHandles += 1
      openedForRead += 1
      return {
        async read(fromSeq = 0) {
          return { events: logs.get(sessionId).events.filter((e) => (e.seq ?? -1) >= fromSeq) }
        },
        async close() { openHandles -= 1 },
      }
    },
  }

  const ctx = new Context()
  ctx.provide('sessionQuery', sessionQuery)
  ctx.provide('sessionPersistence', sessionPersistence)

  const hostHalf = await import(pathToFileURL(join(process.cwd(), implArg)).href)
  // Mount as a fiber so ctx.effect() has a plugin scope to attach to.
  ctx.plugin({ name: 'memory-search', apply: (c, cfg) => hostHalf.apply(c, cfg ?? {}) })

  // Startup runs in the background (probe/rebuild); give it a moment.
  await new Promise((resolve) => setTimeout(resolve, 2_500))

  const svc = ctx.get('memorySearch')
  check('host service registered as ctx.memorySearch', svc !== undefined && typeof svc?.search === 'function')
  if (svc === undefined) throw new Error('service not registered')

  const status = await svc.status()
  check('status ok + ready', status?.ok === true && status?.ready === true, JSON.stringify(status))
  eq('indexed sessions', status.indexedSessions, SESSIONS.length)
  check('indexed docs > 0', typeof status.indexedDocs === 'number' && status.indexedDocs > 0, String(status.indexedDocs))
  check('handle opened and closed (no leak)', openHandles === 0, 'openHandles=' + openHandles)
  check('persistence read via handles happened', openedForRead > 0)

  const userHit = await svc.search({ query: '分词', limit: 10 })
  check('search ok', userHit?.ok === true, JSON.stringify(userHit?.error ?? null))
  check('search finds user message', (userHit.hits ?? []).some((h) => h.type === 'user/message'), JSON.stringify((userHit.hits ?? []).map((h) => h.type)))
  check('search finds assistant message', (userHit.hits ?? []).some((h) => h.type === 'assistant/message'))
  check('session title upgraded', (userHit.hits ?? []).some((h) => h.sessionTitle === '分词优化讨论'))

  const toolHit = await svc.search({ query: 'tokenizer', limit: 10 })
  check('tool/call indexed', (toolHit.hits ?? []).some((h) => h.type === 'tool/call'))
  check('tool/result indexed', (toolHit.hits ?? []).some((h) => h.type === 'tool/result'))

  // v4 surface replacement: shadow the old assistant message, then reindex.
  logs.get('sess-smoke-1').events = [
    ...v4Events().slice(0, 2),
    {
      type: 'user/message', seq: 5, time: T0 + 5_000,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 },
      sourceEventSeqs: [2, 3, 4],
      data: {
        id: 'msg-compact', role: 'user',
        source: { kind: 'compact-checkpoint', compactionId: 'compact-1' },
        content: [{ type: 'text', text: '压缩摘要：讨论了中文分词优化。' }],
      },
    },
    {
      type: 'assistant/message', seq: 6, time: T0 + 6_000, surfaceOp: 'append',
      data: {
        turn: 2, step: 1,
        message: {
          id: 'am-2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: '继续：召回率提升明显。' }],
        },
        stream: [],
      },
    },
  ]
  await svc.reindex()
  await new Promise((resolve) => setTimeout(resolve, 2_500))

  const after = await svc.search({ query: '召回率', limit: 10 })
  check('post-compaction search ok', after?.ok === true)
  check('replacement reply present', (after.hits ?? []).some((h) => h.seq === 6))
  check('shadowed tool/result dropped', (after.hits ?? []).every((h) => h.seq !== 4))
  check('compaction checkpoint not indexed as human text',
    (after.hits ?? []).every((h) => String(h.text).includes('压缩摘要') === false))

  const finalStatus = await svc.status()
  check('reindex kept session count', finalStatus.indexedSessions === SESSIONS.length, String(finalStatus.indexedSessions))

  // Dispose the fiber (the plugin closes its index through ctx.effect cleanup),
  // then let SQLite release OS locks before removing the temp dir. Windows can
  // hold the WAL/shm handles for a few milliseconds after close.
  if (typeof ctx.dispose === 'function') await ctx.dispose()
  await new Promise((resolve) => setTimeout(resolve, 150))
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch (error) {
    console.warn('  (temp dir left behind: ' + String(error?.message ?? error) + ')')
  }

  console.log(failures === 0 ? 'SMOKE OK' : 'SMOKE FAILED (' + failures + ' checks)')
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('SMOKE CRASHED:', error)
  process.exit(2)
})
