#!/usr/bin/env node
/**
 * 有界压力测试：模拟 1M 规模的「贵路径」，不堆 TB 数据。
 *
 * 为什么不能靠堆行数：
 *   本插件索引的是聊天事件，100k 行 ≈ 40MB。TB 级合成数据只会先把 RSS/磁盘打满，
 *   测不到真正的瓶颈。真正贵的是：
 *     1) 宽词 FTS MATCH 集（「索引」「聊天」这类高重复 token）
 *     2) 重建时 filterEvents 的「假 I/O 延迟」（平台读取，不是 SQLite 写入）
 *     3) 建库写入吞吐（流式插入，禁止一次性 new Array(1e6)）
 *
 * 硬顶（不可突破，除非 --i-accept-risk，且仍有绝对上限）：
 *   rows ≤ 200k（风险模式 ≤ 500k）
 *   db  ≤ 512 MB
 *   RSS ≤ 1.5 GB → 立刻 abort 并删临时库
 *
 * 用法：
 *   node scripts/stress.mjs
 *   node scripts/stress.mjs --mode query --rows 100000 --impl lib/index.js
 *   node scripts/stress.mjs --mode rebuild --sessions 80 --docs-per 400
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
function opt(name, dflt) {
  const i = args.indexOf(name)
  return i >= 0 ? (i + 1 < args.length ? args[i + 1] : dflt) : dflt
}
function flag(name) {
  return args.includes(name)
}

const ACCEPT_RISK = flag('--i-accept-risk')
const HARD_ROWS = ACCEPT_RISK ? 500_000 : 200_000
const HARD_DB_MB = 512
const HARD_RSS_MB = 1536
const DEFAULT_ROWS = 50_000

const MODE = opt('--mode', 'all') // write | query | rebuild | all
const ROWS = Math.min(HARD_ROWS, Math.max(1, Number(opt('--rows', DEFAULT_ROWS))))
const SESSIONS = Math.min(500, Math.max(1, Number(opt('--sessions', 200))))
const DOCS_PER = Math.min(2_000, Math.max(1, Number(opt('--docs-per', 250))))
const QUERIES = Math.min(80, Math.max(10, Number(opt('--queries', 40))))
const SEED = Number(opt('--seed', 20260826))
const IMPL = opt('--impl', existsSync(join(process.cwd(), 'lib/index.js')) ? 'lib/index.js' : null)
const CONCURRENCY = Math.min(8, Math.max(1, Number(opt('--concurrency', 4))))

if (Number(opt('--rows', DEFAULT_ROWS)) > HARD_ROWS) {
  console.error(
    `[stress] --rows 超过硬顶 ${HARD_ROWS}，已截断为 ${ROWS}。` +
      (ACCEPT_RISK ? '' : ' 真要更高请加 --i-accept-risk（绝对上限 500k）。'),
  )
}

// ---------------------------------------------------------------------------
// abort rails
// ---------------------------------------------------------------------------
const tmpRoot = mkdtempSync(join(tmpdir(), 'msp-stress-'))
const dbPath = join(tmpRoot, 'stress.db')
let aborted = false

function rssMb() {
  return process.memoryUsage().rss / 1048576
}
function dbMb() {
  try {
    return statSync(dbPath).size / 1048576
  } catch {
    return 0
  }
}
function abort(reason) {
  if (aborted) return
  aborted = true
  console.error(`\n[stress] ABORT: ${reason}  (rss=${rssMb().toFixed(0)}MB db=${dbMb().toFixed(1)}MB)`)
  cleanup()
  process.exit(2)
}
function cleanup() {
  try {
    rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
process.on('SIGINT', () => abort('SIGINT'))
process.on('SIGTERM', () => abort('SIGTERM'))
const watchdog = setInterval(() => {
  if (rssMb() > HARD_RSS_MB) abort(`RSS 超过 ${HARD_RSS_MB}MB`)
  if (dbMb() > HARD_DB_MB) abort(`DB 超过 ${HARD_DB_MB}MB`)
}, 500)
watchdog.unref()

// ---------------------------------------------------------------------------
// tiny deterministic corpus — 故意制造「宽词」而不是「大文件」
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = mulberry32(SEED)
const pick = (arr) => arr[Math.floor(rand() * arr.length)]
const rint = (n) => Math.floor(rand() * n)

const ZH = [
  '请帮我查找聊天记录',
  '我们来优化索引构建的性能',
  '会议安排已经更新',
  '增量索引非常重要',
  '中文分词效果还不错',
  '搜索响应时间需要控制',
  '压缩检查点触发了重建',
  '跨会话检索很有用',
]
const EN = [
  'search chat history',
  'incremental indexing works',
  'query latency budget',
  'performance matters a lot',
]
const HOT = ['索引', '聊天', '搜索'] // 宽词：小库也能把 MATCH 集撑满

function oneDoc(sessionId, seq, hot) {
  const type = seq % 6 === 2 ? 'tool/call' : seq % 2 === 0 ? 'user/message' : 'assistant/message'
  const body = hot
    ? `${pick(HOT)}：${pick(ZH)} ${pick(EN)} ${pick(HOT)}`
    : `${pick(ZH)}，${pick(EN)}`
  return {
    sessionId,
    seq,
    type,
    time: 1_700_000_000_000 + seq * 1000 + rint(500),
    surface: type === 'tool/call' ? 'log-only' : 'current',
    text: body,
    anchorKey: type.startsWith('tool') ? null : `13:input-message${sessionId}-${seq}`,
  }
}

/** 流式产出，不 new Array(ROWS)。约 30% 宽词文档，用来压 MATCH 集。 */
function* streamDocs(count, sessions) {
  for (let i = 0; i < count; i++) {
    const sid = `ses-stress-${String(i % sessions).padStart(4, '0')}`
    yield oneDoc(sid, Math.floor(i / sessions), i % 10 < 3)
  }
}

function pct(values, p) {
  const v = [...values].sort((a, b) => a - b)
  return v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))]
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// ---------------------------------------------------------------------------
// index backend: real impl (batched) or inline sqlite
// ---------------------------------------------------------------------------
async function loadImpl(path) {
  const href = path.startsWith('file:') ? path : pathToFileURL(join(process.cwd(), path)).href
  const m = await import(href)
  const fn = m.createSearchIndex ?? m.default?.createSearchIndex
  if (!fn) throw new Error(`--impl ${path} 未导出 createSearchIndex`)
  return fn
}

function openRef(path) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('PRAGMA synchronous=NORMAL')
  db.exec(
    'CREATE VIRTUAL TABLE IF NOT EXISTS ftsevents USING fts5(' +
      'tokens, text UNINDEXED, session_id UNINDEXED, seq UNINDEXED, type UNINDEXED, ' +
      'time UNINDEXED, surface UNINDEXED, anchor_key UNINDEXED)',
  )
  return db
}

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
const SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' })
function tokenize(input) {
  const tokens = new Set()
  for (const seg of SEGMENTER.segment(input)) {
    if (!seg.isWordLike) continue
    const w = seg.segment
    if ([...w].every((ch) => CJK.test(ch))) continue
    tokens.add(w.toLowerCase())
  }
  for (const m of input.matchAll(/\p{L}+|\p{N}+/gu)) {
    if ([...m[0]].every((ch) => CJK.test(ch))) continue
    tokens.add(m[0].toLowerCase())
  }
  const chars = [...input]
  for (let i = 0; i < chars.length; i++) {
    if (!CJK.test(chars[i])) continue
    tokens.add(chars[i])
    if (i + 1 < chars.length && CJK.test(chars[i + 1])) tokens.add(chars[i] + chars[i + 1])
  }
  return [...tokens]
}

async function makeBackend() {
  if (IMPL) {
    const createSearchIndex = await loadImpl(IMPL)
    const idx = createSearchIndex({ dbPath })
    return {
      kind: `impl ${IMPL}`,
      async writeBatch(records, rebuildIds) {
        await idx.upsertRecords(records, rebuildIds)
      },
      async search(q) {
        return (await idx.search(q, { limit: 60 })).hits.length
      },
      close() {
        idx.close()
      },
    }
  }
  const db = openRef(dbPath)
  const ins = db.prepare(
    'INSERT INTO ftsevents(tokens, text, session_id, seq, type, time, surface, anchor_key) VALUES(?,?,?,?,?,?,?,?)',
  )
  const del = db.prepare('DELETE FROM ftsevents WHERE session_id = ?')
  return {
    kind: 'inline sqlite',
    async writeBatch(records, rebuildIds = []) {
      db.exec('BEGIN')
      for (const id of rebuildIds) del.run(id)
      for (const r of records) {
        ins.run(tokenize(r.text).join(' '), r.text, r.sessionId, r.seq, r.type, r.time, r.surface, r.anchorKey)
      }
      db.exec('COMMIT')
    },
    async search(q) {
      const fts = tokenize(q)
        .slice(0, 32)
        .map((t) => `"${t}"`)
        .join(' ')
      if (fts === '') return 0
      const rows = db.prepare('SELECT text FROM ftsevents WHERE ftsevents MATCH ? LIMIT 300').all(fts)
      const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
      return rows.filter((row) => terms.every((t) => String(row.text).toLowerCase().includes(t))).length
    },
    close() {
      db.close()
    },
  }
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------
async function scenarioWrite(backend) {
  console.log(`\n[write] 流式插入 ${ROWS} 行 / ${SESSIONS} 会话（batch=2000，不驻留全表）`)
  const t0 = performance.now()
  let n = 0
  let batch = []
  for (const doc of streamDocs(ROWS, SESSIONS)) {
    batch.push(doc)
    if (batch.length >= 2000) {
      await backend.writeBatch(batch)
      n += batch.length
      batch = []
      if (n % 10_000 === 0) {
        console.log(`  … ${n}/${ROWS}  rss=${rssMb().toFixed(0)}MB db=${dbMb().toFixed(1)}MB`)
      }
    }
  }
  if (batch.length) {
    await backend.writeBatch(batch)
    n += batch.length
  }
  const sec = (performance.now() - t0) / 1000
  const docsPerSec = n / sec
  console.log(
    `[write] ${n} 行 ${sec.toFixed(2)}s  (${(docsPerSec / 1000).toFixed(1)}k docs/s)  db=${dbMb().toFixed(1)}MB rss=${rssMb().toFixed(0)}MB`,
  )
  return { n, sec, docsPerSec }
}

async function scenarioQuery(backend) {
  console.log(`\n[query] 窄词 vs 宽词（各 ${QUERIES} 次；宽词才是 1M 时的贵路径）`)
  const groups = [
    { name: '窄短语', queries: ['查找聊天记录', '增量索引', 'query latency'] },
    { name: '宽单字/词', queries: ['索引', '聊天', '搜索'] },
  ]
  const out = []
  for (const g of groups) {
    const lat = []
    let hits = 0
    for (let i = 0; i < QUERIES; i++) {
      const q = g.queries[i % g.queries.length]
      const t0 = performance.now()
      hits += await backend.search(q)
      lat.push(performance.now() - t0)
    }
    const row = { group: g.name, p50: pct(lat, 50), p95: pct(lat, 95), max: Math.max(...lat), avgHits: hits / QUERIES }
    out.push(row)
    console.log(
      `  ${g.name.padEnd(10)}  p50=${row.p50.toFixed(1)}ms  p95=${row.p95.toFixed(1)}ms  max=${row.max.toFixed(1)}ms  均命中≈${row.avgHits.toFixed(0)}`,
    )
  }
  return out
}

/**
 * 不读真实 session.jsonl：用 sleep 模拟 filterEvents 的平台读取延迟，
 * 再按会话并行 upsert。这才是「109 会话 / 288s」那条路径的缩影。
 */
async function scenarioRebuild(backend) {
  const sessionN = Math.min(SESSIONS, 80)
  const docs = Math.min(DOCS_PER, 400)
  const fakeIoMs = 40
  console.log(
    `\n[rebuild] ${sessionN} 会话 × ${docs} 文档，并发 ${CONCURRENCY}，每会话假 I/O ${fakeIoMs}ms（不读真日志）`,
  )
  const ids = Array.from({ length: sessionN }, (_, i) => `ses-rebuild-${String(i).padStart(3, '0')}`)
  let cursor = 0
  let done = 0
  const t0 = performance.now()
  const worker = async () => {
    for (;;) {
      const i = cursor++
      const id = ids[i]
      if (id === undefined) return
      await sleep(fakeIoMs)
      const records = []
      for (let s = 0; s < docs; s++) records.push(oneDoc(id, s, s % 4 === 0))
      await backend.writeBatch(records, [id])
      done++
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker()))
  const sec = (performance.now() - t0) / 1000
  const serialEst = (sessionN * fakeIoMs) / 1000
  console.log(
    `[rebuild] ${done} 会话 ${sec.toFixed(2)}s  （纯串行假 I/O 下界 ${serialEst.toFixed(1)}s；并发收益看是否明显短于它）  rss=${rssMb().toFixed(0)}MB`,
  )
  return { sessions: done, sec }
}

async function main() {
  console.log(`=== dsh-memory-search-plus stress ===`)
  console.log(
    `mode=${MODE} rows=${ROWS} sessions=${SESSIONS} impl=${IMPL ?? '(inline sqlite)'}  caps: rows≤${HARD_ROWS} db≤${HARD_DB_MB}MB rss≤${HARD_RSS_MB}MB`,
  )
  console.log(`tmp ${tmpRoot}`)
  if (!['write', 'query', 'rebuild', 'all'].includes(MODE)) {
    abort(`未知 --mode ${MODE}`)
  }
  const backend = await makeBackend()
  console.log(`backend: ${backend.kind}`)
  try {
    if (MODE === 'write' || MODE === 'query' || MODE === 'all') {
      await scenarioWrite(backend)
    }
    if (MODE === 'query' || MODE === 'all') {
      await scenarioQuery(backend)
    }
    if (MODE === 'rebuild' || MODE === 'all') {
      await scenarioRebuild(backend)
    }
    console.log(`\n[ok] 峰值 rss=${rssMb().toFixed(0)}MB  db=${dbMb().toFixed(1)}MB  （临时库将删除）`)
    console.log('读数怎么用：宽词 p95 才是 1M 外推对象；rebuild 应明显短于串行假 I/O 下界。不要线性把 rows 加到百万。')
  } finally {
    try {
      backend.close()
    } catch {
      /* ignore */
    }
    cleanup()
  }
}

main().catch((error) => {
  console.error(error)
  cleanup()
  process.exit(1)
})
