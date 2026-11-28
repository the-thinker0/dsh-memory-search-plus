#!/usr/bin/env node
/**
 * Host-half smoke test for the DSH 0.2.2 adaptation (session format v4).
 *
 * Boots a real Cordis Context with fabricated `sessionQuery` /
 * `sessionPersistence` services shaped like DSH 0.2.2:
 *  - listSessions() → [{ header: { id, version, isSeeded } }]
 *  - readSession(id) → { session, events } with v4 events
 *  - filterEvents(id, []) → semantic documents
 *  - readTitleSnapshots(ids) → { sessionId, status: 'fulfilled', value: { title } }
 *  - open(id, 'read') → handle { read(fromSeq), close() }
 *
 * Phases:
 *  1. mount the built plugin (lib/index.js): index, search, titles, surface
 *     replace rebuild, adapter marker, no leaked read handles;
 *  2. simulate an index written by an OLDER adapter (meta adapter_version=1)
 *     and mount a second instance against the same database: it must rebuild
 *     once and re-stamp the marker.
 *
 * Run: node scripts/smoke-host-v4.mjs [--impl lib/index.js]
 */
import { Context } from '@deepseek-ai/cordis'
import { DatabaseSync } from 'node:sqlite'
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

function fabricateServices(logs) {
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
  return {
    sessionQuery,
    sessionPersistence,
    stats: () => ({ openHandles, openedForRead }),
  }
}

/** Mount the plugin as a real Cordis fiber and wait for its background startup. */
async function mountPlugin(services, waitMs) {
  const ctx = new Context()
  ctx.provide('sessionQuery', services.sessionQuery)
  ctx.provide('sessionPersistence', services.sessionPersistence)
  const hostHalf = await import(pathToFileURL(join(process.cwd(), implArg)).href)
  const fiber = ctx.plugin({ name: 'memory-search', apply: (c, cfg) => hostHalf.apply(c, cfg ?? {}) })
  await fiber
  await new Promise((resolve) => setTimeout(resolve, waitMs))
  const svc = ctx.get('memorySearch')
  if (svc === undefined) throw new Error('service not registered')
  return { ctx, fiber, svc }
}

function readMetaValue(dbPath, key) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row === undefined ? undefined : String(row.value)
  } finally {
    db.close()
  }
}

function writeMetaValue(dbPath, key, value) {
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  } finally {
    db.close()
  }
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'msp-smoke-'))
  const dbPath = join(tempRoot, 'index.db')
  process.env.DSH_HOME = tempRoot
  process.env.DSH_MEMORY_SEARCH_DB = dbPath

  const SESSIONS = [
    { id: 'sess-smoke-1', title: '分词优化讨论' },
    { id: 'sess-smoke-2', title: '索引构建记录' },
  ]
  const logs = new Map(SESSIONS.map((s) => [s.id, { ...s, events: v4Events() }]))
  const services = fabricateServices(logs)

  // ── phase 1: fresh index ────────────────────────────────────────────────
  let mounted = await mountPlugin(services, 2_500)

  const status = await mounted.svc.status()
  check('status ok + ready', status?.ok === true && status?.ready === true, JSON.stringify(status))
  eq('indexed sessions', status.indexedSessions, SESSIONS.length)
  check('indexed docs > 0', typeof status.indexedDocs === 'number' && status.indexedDocs > 0, String(status.indexedDocs))
  check('read handles balanced (no leak)', services.stats().openHandles === 0, 'open=' + services.stats().openHandles)
  check('persistence read via handles happened', services.stats().openedForRead > 0)
  eq('adapter marker written', readMetaValue(dbPath, 'adapter_version'), '2')

  const userHit = await mounted.svc.search({ query: '分词', limit: 10 })
  check('search ok', userHit?.ok === true, JSON.stringify(userHit?.error ?? null))
  check('search finds user message', (userHit.hits ?? []).some((h) => h.type === 'user/message'))
  check('search finds assistant message', (userHit.hits ?? []).some((h) => h.type === 'assistant/message'))
  check('session title upgraded', (userHit.hits ?? []).some((h) => h.sessionTitle === '分词优化讨论'))

  const toolHit = await mounted.svc.search({ query: 'tokenizer', limit: 10 })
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
  await mounted.svc.reindex()
  await new Promise((resolve) => setTimeout(resolve, 2_500))

  const after = await mounted.svc.search({ query: '召回率', limit: 10 })
  check('post-compaction search ok', after?.ok === true)
  check('replacement reply present', (after.hits ?? []).some((h) => h.seq === 6))
  check('shadowed tool/result dropped', (after.hits ?? []).every((h) => h.seq !== 4))
  check('compaction checkpoint not indexed as human text',
    (after.hits ?? []).every((h) => String(h.text).includes('压缩摘要') === false))

  const finalStatus = await mounted.svc.status()
  check('reindex kept session count', finalStatus.indexedSessions === SESSIONS.length, String(finalStatus.indexedSessions))

  // ── phase 2: index written by an older adapter must be rebuilt ───────────
  writeMetaValue(dbPath, 'adapter_version', '1')
  await mounted.fiber.dispose()
  check('dispose closed every read handle', services.stats().openHandles === 0, 'open=' + services.stats().openHandles)

  mounted = await mountPlugin(services, 2_500)
  const upgraded = await mounted.svc.status()
  eq('upgrade rebuild kept documents', upgraded.indexedDocs, finalStatus.indexedDocs)
  eq('upgrade re-stamped adapter marker', readMetaValue(dbPath, 'adapter_version'), '2')
  const upgradedHit = await mounted.svc.search({ query: '召回率', limit: 10 })
  check('upgrade rebuild kept the replacement reply', (upgradedHit.hits ?? []).some((h) => h.seq === 6))

  await mounted.fiber.dispose()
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
