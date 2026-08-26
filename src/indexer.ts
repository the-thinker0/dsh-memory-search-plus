/**
 * indexer — SQLite FTS5 全文索引（含 node:sqlite 缺失时的内存降级）。
 *
 * QA 契约（tests/README.md）：
 *  - createSearchIndex({ dbPath?, sqliteModule? }) → SearchIndex
 *  - upsert 以 (sessionId, seq) 幂等；rebuildSessionIds 指定会话整会话重建
 *    （丢弃 surface==='shadowed'，保留 current/log-only）
 *  - ':memory:' 与文件路径；close 后重开同一路径数据仍在（WAL 持久化）
 *  - node:sqlite 仅以 try 包裹的动态导入（禁止静态 import）；sqliteModule:null
 *    或加载失败 → 内存索引降级：status.degraded=true，索引/搜索可用，不持久化
 *
 * 架构修正（t11 采纳 REVIEW-architect）：
 *  - L1：表名 ftsevents（契约 §4.2）；
 *  - L2：查询侧统一 buildFtsQuery（单字全含，≤32 token）；
 *  - L5：批次单事务（每会话"同事务先删后插"保持；实测按会话边界提交
 *    1000 次 ≈ 62ms/次 → 单事务 3.73s @100k 行，L5 修订）;
 *  - L6：docs/sessions 计数由 session_state 物化（移除启动全表 hydrateCounts；
 *        兼容旧库一次物化）；
 *  - L7：truncated = 命中数 >= limit（契约 §5.4 边界语义）；
 *  - H2 扩展：sessionState/markSessionDirty/clearSessionDirty/listSessionIds
 *    （持久水印 + 脏标记，SearchIndex 附加 API，非破坏性）。
 */

import { mkdirSync, renameSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { tokenize, buildFtsQuery } from './tokenizer.ts'
import { composeHit, parseSearchRole, typeMatchesRole, typesForRole } from './search.ts'
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_INDEX_TEXT_CHARS,
  MAX_QUERY_CHARS,
  MAX_SEARCH_LIMIT,
  MAX_TEXT,
  RECALL_LIMIT,
  SCHEMA_VERSION,
  type IndexRecord,
  type IndexStatus,
  type SearchHit,
  type SearchIndex,
  type SearchOptions,
  type SearchResult,
  type SessionStateRow,
} from './types.ts'

const DEFAULT_DB_PATH = `${process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')}/storages/memory-search/index.db`

const FTS_COLUMNS =
  'tokens, text UNINDEXED, session_id UNINDEXED, seq UNINDEXED, type UNINDEXED, ' +
  'time UNINDEXED, surface UNINDEXED, anchor_key UNINDEXED'

/** INSERT 列名（不带 UNINDEXED 修饰）。 */
const FTS_COLUMNS_PLAIN = 'tokens, text, session_id, seq, type, time, surface, anchor_key'

/** 同步 FTS5 查询列（不带 tokens）。 */
const HIT_COLUMNS = 'session_id, seq, type, time, surface, anchor_key, text'

// ---------------------------------------------------------------------------
// node:sqlite 动态加载（模块级；失败 → 内存降级）
// ---------------------------------------------------------------------------
let SQLITE_MODULE: { DatabaseSync?: unknown } | null = null
try {
  SQLITE_MODULE = (await import('node:sqlite')) as { DatabaseSync?: unknown }
} catch {
  SQLITE_MODULE = null
}

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint }
    get(...params: unknown[]): Record<string, unknown> | undefined
    all(...params: unknown[]): Array<Record<string, unknown>>
  }
  close(): void
}

type DatabaseCtor = new (path: string) => SqliteDatabase

function resolveDatabaseSync(sqliteModule: unknown): DatabaseCtor | null {
  if (sqliteModule === null || sqliteModule === undefined) return null
  const ctor = (sqliteModule as { DatabaseSync?: unknown })?.DatabaseSync
  if (typeof ctor === 'function') return ctor as DatabaseCtor
  // 兼容注入整个 DatabaseSync 类本身
  if (typeof sqliteModule === 'function') return sqliteModule as DatabaseCtor
  return null
}

function applySqlitePragmas(db: SqliteDatabase): void {
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('PRAGMA synchronous=NORMAL')
  db.exec('PRAGMA temp_store=MEMORY')
  db.exec('PRAGMA cache_size=-16000')
  try {
    db.exec('PRAGMA mmap_size=268435456')
  } catch {
    /* optional on some builds */
  }
}

function defaultDbPath(): string {
  return DEFAULT_DB_PATH
}

// ---------------------------------------------------------------------------
// SQLite 实现
// ---------------------------------------------------------------------------
function ensureSchema(db: SqliteDatabase): void {
  const versionRow = db.prepare('PRAGMA user_version').get()
  const existingVersion = Number(versionRow?.user_version ?? 0)
  if (Number.isFinite(existingVersion) && existingVersion > SCHEMA_VERSION) {
    throw new Error(`unsupported future schema version ${existingVersion}`)
  }

  db.exec('BEGIN')
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ftsevents USING fts5(${FTS_COLUMNS})`)
    db.exec(
      'CREATE TABLE IF NOT EXISTS session_state(' +
        'session_id TEXT PRIMARY KEY, max_seq INTEGER NOT NULL DEFAULT -1, ' +
        'dirty INTEGER NOT NULL DEFAULT 0, built_at INTEGER, docs INTEGER NOT NULL DEFAULT 0)',
    )
    db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)')
    // FTS UNINDEXED metadata cannot be efficiently filtered by session. Keep a
    // compact indexed rowid map so rebuild/delete is O(rows in session), not
    // O(all rows × sessions).
    db.exec(
      'CREATE TABLE IF NOT EXISTS event_keys(' +
        'session_id TEXT NOT NULL, seq INTEGER NOT NULL, rowid INTEGER NOT NULL, ' +
        'PRIMARY KEY(session_id, seq)) WITHOUT ROWID',
    )

    const ftsColumns = new Set(
      db.prepare('PRAGMA table_info(ftsevents)').all().map((row) => String(row.name ?? '')),
    )
    const stateColumns = new Set(
      db.prepare('PRAGMA table_info(session_state)').all().map((row) => String(row.name ?? '')),
    )
    const metaColumns = new Set(
      db.prepare('PRAGMA table_info(meta)').all().map((row) => String(row.name ?? '')),
    )
    const keyColumns = new Set(
      db.prepare('PRAGMA table_info(event_keys)').all().map((row) => String(row.name ?? '')),
    )
    for (const column of ['tokens', 'text', 'session_id', 'seq', 'type', 'time', 'surface', 'anchor_key']) {
      if (!ftsColumns.has(column)) throw new Error(`incompatible ftsevents schema: missing ${column}`)
    }
    for (const column of ['session_id', 'max_seq', 'dirty', 'built_at', 'docs']) {
      if (!stateColumns.has(column)) throw new Error(`incompatible session_state schema: missing ${column}`)
    }
    for (const column of ['key', 'value']) {
      if (!metaColumns.has(column)) throw new Error(`incompatible meta schema: missing ${column}`)
    }
    for (const column of ['session_id', 'seq', 'rowid']) {
      if (!keyColumns.has(column)) throw new Error(`incompatible event_keys schema: missing ${column}`)
    }

    const mappingReady = db.prepare("SELECT value FROM meta WHERE key='event_keys_version'").get()
    if (mappingReady?.value !== '1') {
      db.exec('DELETE FROM event_keys')
      db.exec(
        'INSERT OR REPLACE INTO event_keys(session_id, seq, rowid) ' +
          'SELECT session_id, CAST(seq AS INTEGER), rowid FROM ftsevents',
      )
      db.prepare(
        "INSERT INTO meta(key, value) VALUES('event_keys_version', '1') " +
          'ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      ).run()
    }
    const stateCoverage = db.prepare("SELECT value FROM meta WHERE key='state_coverage_version'").get()
    if (stateCoverage?.value !== '1') {
      // Repair legacy/partially migrated databases that contain logical rows
      // without a corresponding materialized session_state row.
      db.prepare(
        'INSERT INTO session_state(session_id, max_seq, dirty, built_at, docs) ' +
          'SELECT k.session_id, MAX(k.seq), 0, ?, COUNT(*) FROM event_keys k ' +
          'LEFT JOIN session_state s ON s.session_id = k.session_id ' +
          'WHERE s.session_id IS NULL GROUP BY k.session_id',
      ).run(Date.now())
      db.prepare(
        "INSERT INTO meta(key, value) VALUES('state_coverage_version', '1') " +
          'ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      ).run()
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.prepare(
      "INSERT INTO meta(key, value) VALUES('schema_version', ?) " +
        'ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    ).run(String(SCHEMA_VERSION))
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* no active transaction */
    }
    throw error
  }
}

function rowToState(row: Record<string, unknown> | undefined, sessionId: string): SessionStateRow | undefined {
  if (row === undefined) return undefined
  return {
    sessionId,
    maxSeq: typeof row.max_seq === 'number' ? row.max_seq : -1,
    dirty: typeof row.dirty === 'number' ? row.dirty : 0,
    builtAt: typeof row.built_at === 'number' ? row.built_at : null,
    docs: typeof row.docs === 'number' ? row.docs : 0,
  }
}

function closeSqlite(db: SqliteDatabase | undefined): void {
  if (db === undefined) return
  try {
    db.close()
  } catch {
    /* already closed */
  }
}

/** 主库 + WAL sidecar 一起改名，避免新文件回放旧 -wal/-shm。 */
function backupSqliteFiles(dbPath: string): string {
  const backupPath = `${dbPath}.bak-${Date.now()}`
  renameSync(dbPath, backupPath)
  for (const suffix of ['-wal', '-shm'] as const) {
    const src = `${dbPath}${suffix}`
    if (!existsSync(src)) continue
    try {
      renameSync(src, `${backupPath}${suffix}`)
    } catch {
      /* sidecar 尽力而为；主文件已挪走 */
    }
  }
  return backupPath
}

function createSqliteIndex(dbPath: string, DatabaseSync: DatabaseCtor, warn: (msg: string) => void): SearchIndex {
  if (dbPath !== ':memory:') {
    try {
      mkdirSync(path.dirname(dbPath), { recursive: true })
    } catch {
      /* open 阶段统一失败降级 */
    }
  }

  let db: SqliteDatabase | undefined
  try {
    db = new DatabaseSync(dbPath)
    applySqlitePragmas(db)
    ensureSchema(db)
  } catch (error) {
    closeSqlite(db)
    db = undefined
    if (dbPath !== ':memory:') {
      try {
        const backupPath = backupSqliteFiles(dbPath)
        warn(`[memory-search] SQLite 打开失败，坏库已备份为 ${backupPath}（含 wal/shm），重建文件库`)
        db = new DatabaseSync(dbPath)
        applySqlitePragmas(db)
        ensureSchema(db)
      } catch (retryError) {
        closeSqlite(db)
        warn(
          `[memory-search] SQLite 打开/建表失败（备份重建也失败），降级为内存索引: ` +
            `${retryError instanceof Error ? retryError.message : String(retryError)}（原错误: ` +
            `${error instanceof Error ? error.message : String(error)}）`,
        )
        return createMemoryIndex(warn)
      }
    } else {
      warn(`[memory-search] 内存库打开/建表失败，降级为内存索引: ${error instanceof Error ? error.message : String(error)}`)
      return createMemoryIndex(warn)
    }
  }

  if (db === undefined) {
    return createMemoryIndex(warn)
  }
  const sqlite = db

  const selectState = sqlite.prepare('SELECT session_id, max_seq, dirty, built_at, docs FROM session_state WHERE session_id = ?')
  const insertState = db.prepare(
    'INSERT INTO session_state(session_id, max_seq, dirty, built_at, docs) VALUES (?,?,?,?,?) ' +
      'ON CONFLICT(session_id) DO UPDATE SET max_seq=excluded.max_seq, dirty=excluded.dirty, built_at=excluded.built_at, docs=excluded.docs',
  )
  const deleteState = db.prepare('DELETE FROM session_state WHERE session_id = ?')
  const listStateIds = db.prepare('SELECT session_id FROM session_state')

  const insert = db.prepare(`INSERT INTO ftsevents(${FTS_COLUMNS_PLAIN}) VALUES (?,?,?,?,?,?,?,?)`)
  const selectKey = db.prepare('SELECT rowid FROM event_keys WHERE session_id = ? AND seq = ?')
  const insertKey = db.prepare('INSERT OR REPLACE INTO event_keys(session_id, seq, rowid) VALUES (?,?,?)')
  const deleteKey = db.prepare('DELETE FROM event_keys WHERE session_id = ? AND seq = ?')
  const listSessionKeys = db.prepare('SELECT rowid FROM event_keys WHERE session_id = ?')
  const deleteSessionKeys = db.prepare('DELETE FROM event_keys WHERE session_id = ?')
  const deleteFtsRow = db.prepare('DELETE FROM ftsevents WHERE rowid = ?')
  const listAllStateRows = db.prepare('SELECT session_id, max_seq, dirty, built_at, docs FROM session_state')
  const countState = db.prepare('SELECT COUNT(*) AS c FROM session_state')

  /** 兼容旧库（session_state 空但 ftsevents 有行）时一次性物化（启动一次，价格可接受）。 */
  function materializeStateOnce(): void {
    const states = countState.get()
    if (states !== undefined && Number(states.c) > 0) return
    // event_keys is the logical unique-key source. Reading ftsevents directly
    // could count orphaned duplicate rows left by a pre-v2 interrupted build.
    const docs = sqlite.prepare('SELECT session_id, seq FROM event_keys').all()
    if (docs.length === 0) return
    const perSession = new Map<string, { maxSeq: number; docs: number }>()
    for (const row of docs) {
      const sid = row.session_id
      const seq = row.seq
      if (typeof sid !== 'string' || typeof seq !== 'number') continue
      let entry = perSession.get(sid)
      if (entry === undefined) {
        entry = { maxSeq: -1, docs: 0 }
        perSession.set(sid, entry)
      }
      entry.maxSeq = Math.max(entry.maxSeq, seq)
      entry.docs += 1
    }
    for (const [sid, entry] of perSession) {
      insertState.run(sid, entry.maxSeq, 0, Date.now(), entry.docs)
    }
  }
  materializeStateOnce()

  /**
   * 内存会话状态（与 session_state 同源，同事务写回）：
   *  - maxSeqBySession：upsert 幂等判定（FTS5 UNINDEXED 列不可索引，逐条
   *    SELECT 存在性 = 全表扫描 → 批量增量 O(N²)，实测挂起/分钟级）；
   *  - docCountBySession：refreshState 物化计数（原实现每会话 COUNT/MAX 全表
   *    扫描，1000 会话 × 100k 行 ≈ 10⁸ 行访问 ≈ 60s）。
   * 两者在每次 mutation 的同一事务内更新，避免任何按会话的全表聚合。
   */
  const maxSeqBySession = new Map<string, number>()
  const docCountBySession = new Map<string, number>()
  for (const row of listAllStateRows.all()) {
    if (typeof row.session_id === 'string') {
      if (typeof row.max_seq === 'number') maxSeqBySession.set(row.session_id, row.max_seq)
      if (typeof row.docs === 'number') docCountBySession.set(row.session_id, row.docs)
    }
  }

  function readState(sessionId: string): SessionStateRow | undefined {
    return rowToState(selectState.get(sessionId), sessionId)
  }

  /** 重物化某会话的 session_state 行（max_seq/docs 取内存增量状态，无全表扫描）。 */
  function refreshState(sessionId: string, dirty: number): void {
    const maxSeq = maxSeqBySession.get(sessionId) ?? -1
    const docs = docCountBySession.get(sessionId) ?? 0
    if (maxSeq >= 0) maxSeqBySession.set(sessionId, maxSeq)
    else maxSeqBySession.delete(sessionId)
    const prev = selectState.get(sessionId)
    const prevBuiltAt = prev !== undefined && typeof prev.built_at === 'number' ? prev.built_at : Date.now()
    const prevDirty = prev !== undefined && typeof prev.dirty === 'number' ? prev.dirty : 0
    insertState.run(sessionId, maxSeq, dirty === 1 ? 1 : prevDirty, prevBuiltAt, docs)
  }

  function deleteSessionRows(sessionId: string): void {
    const keys = listSessionKeys.all(sessionId)
    for (const row of keys) {
      const rowid = row.rowid
      if (typeof rowid === 'number' || typeof rowid === 'bigint') deleteFtsRow.run(rowid)
    }
    deleteSessionKeys.run(sessionId)
  }

  function indexText(text: string): string {
    return text.length > MAX_INDEX_TEXT_CHARS ? text.slice(0, MAX_INDEX_TEXT_CHARS) : text
  }

  function upsertOne(record: IndexRecord): void {
    // event_keys is indexed by the real idempotency key, so consult it even
    // when a damaged/legacy session_state watermark is missing. Relying only
    // on max_seq can otherwise insert a duplicate orphan row.
    const key = selectKey.get(record.sessionId, record.seq)
    const rowid = key?.rowid
    const replaced = typeof rowid === 'number' || typeof rowid === 'bigint'
    if (replaced) {
      deleteFtsRow.run(rowid)
      deleteKey.run(record.sessionId, record.seq)
    }
    if (!replaced) {
      docCountBySession.set(record.sessionId, (docCountBySession.get(record.sessionId) ?? 0) + 1)
    }
    if (record.seq > (maxSeqBySession.get(record.sessionId) ?? -1)) {
      maxSeqBySession.set(record.sessionId, record.seq)
    }
    const text = indexText(record.text)
    const tokens = tokenize(text).join(' ')
    const inserted = insert.run(
      tokens,
      text,
      record.sessionId,
      record.seq,
      record.type,
      record.time,
      record.surface,
      record.anchorKey,
    )
    insertKey.run(record.sessionId, record.seq, inserted.lastInsertRowid)
  }

  function validateRecords(records: IndexRecord[], rebuildSessionIds: string[]): void {
    for (const sessionId of rebuildSessionIds) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('rebuild session id must be a non-empty string')
      }
    }
    for (const record of records) {
      if (record === null || typeof record !== 'object') throw new TypeError('index record must be an object')
      if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
        throw new TypeError('index record sessionId must be a non-empty string')
      }
      if (!Number.isSafeInteger(record.seq) || record.seq < 0) {
        throw new TypeError('index record seq must be a non-negative safe integer')
      }
      if (typeof record.type !== 'string' || typeof record.text !== 'string') {
        throw new TypeError('index record type/text must be strings')
      }
      if (!Number.isFinite(record.time)) throw new TypeError('index record time must be finite')
      if (!['current', 'shadowed', 'log-only'].includes(record.surface)) {
        throw new TypeError(`invalid index record surface: ${String(record.surface)}`)
      }
      if (record.anchorKey !== null && typeof record.anchorKey !== 'string') {
        throw new TypeError('index record anchorKey must be a string or null')
      }
    }
  }

  function normalizeLimit(raw: number | undefined): number {
    if (raw === undefined) return DEFAULT_SEARCH_LIMIT
    if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SEARCH_LIMIT
    return Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(raw)))
  }

  function searchImpl(query: string, options: SearchOptions = {}): SearchResult {
    if (typeof query !== 'string' || query.trim() === '') {
      // L8/契约：空查询友好空结果（不报 E_EMPTY_QUERY；ADR 已记录）
      return { ok: true, hits: [], truncated: false }
    }
    const normalizedQuery = query.trim()
    if (normalizedQuery.length > MAX_QUERY_CHARS) {
      return {
        ok: false,
        hits: [],
        truncated: false,
        error: `query exceeds ${MAX_QUERY_CHARS} characters`,
      }
    }
    // Stage 2 uses the same punctuation-free tokenizer as FTS. Whitespace
    // splitting made `search, chat` falsely fail after a successful recall.
    const terms = tokenize(normalizedQuery).map((term) => term.toLowerCase())
    if (terms.length === 0) return { ok: true, hits: [], truncated: false }
    const limit = normalizeLimit(options.limit)
    const surface = options.surface ?? 'all'
    const role = parseSearchRole(options.role)

    let rows: Array<Record<string, unknown>>
    try {
      // L2：统一使用 buildFtsQuery（全 token 双引号包裹，≤32 token）
      const fts = buildFtsQuery(normalizedQuery)
      if (fts === '') return { ok: true, hits: [], truncated: false }
      // 召回上限与搜索上限对齐：按时间取最近 RECALL_LIMIT 条，避免 bm25
      // 小窗口把更早的命中挤掉。JS 侧再按 current → time → seq 精排。
      // Speaker filter belongs in recall: post-filtering mixed LIMIT hits
      // lets Agent paraphrases crowd out the user's own lines.
      const types = typesForRole(role)
      let sql = `SELECT ${HIT_COLUMNS} FROM ftsevents WHERE ftsevents MATCH ?`
      const params: unknown[] = [fts]
      if (surface !== 'all') {
        sql += ' AND surface = ?'
        params.push(surface)
      }
      if (types !== null) {
        if (types.length === 1) {
          sql += ' AND type = ?'
          params.push(types[0])
        } else {
          sql += ` AND type IN (${types.map(() => '?').join(',')})`
          params.push(...types)
        }
      }
      sql += ' ORDER BY time DESC LIMIT ?'
      params.push(RECALL_LIMIT)
      rows = sqlite.prepare(sql).all(...params)
    } catch (error) {
      return {
        ok: false,
        hits: [],
        truncated: false,
        error: `search failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    // 阶段 2：逐词精确校验（多关键词按词分别 indexOf）
    const matches = rows.filter((row) => {
      const text = typeof row.text === 'string' ? row.text : ''
      const lower = text.toLowerCase()
      return terms.every((term) => lower.includes(term))
    })
    // JS 侧排序：与原 SQL ORDER BY 语义一致（current 优先 → time DESC → seq DESC），
    // 仅在 ≤ RECALL_LIMIT 候选集上执行，避免 SQL 全匹配集排序（1M 规模瓶颈）。
    matches.sort((a, b) => {
      const sa = a.surface === 'current' ? 1 : 0
      const sb = b.surface === 'current' ? 1 : 0
      if (sa !== sb) return sb - sa
      const ta = typeof a.time === 'number' ? a.time : 0
      const tb = typeof b.time === 'number' ? b.time : 0
      if (ta !== tb) return tb - ta
      const qa = typeof a.seq === 'number' ? a.seq : 0
      const qb = typeof b.seq === 'number' ? b.seq : 0
      return qb - qa
    })

    const hits: SearchHit[] = []
    for (const row of matches) {
      const time = typeof row.time === 'number' ? row.time : 0
      const seq = typeof row.seq === 'number' ? row.seq : 0
      const text = typeof row.text === 'string' ? row.text.slice(0, MAX_TEXT) : ''
      if (text.length === 0) continue
      hits.push(
        composeHit(
          {
            sessionId: String(row.session_id ?? ''),
            seq,
            type: String(row.type ?? ''),
            time,
            anchorKey: (row.anchor_key as string | null) ?? null,
            text,
          },
          normalizedQuery,
        ),
      )
    }
    hits.sort((a, b) => b.time - a.time || b.seq - a.seq)
    // L7：truncated = 命中数 >= limit（契约 §5.4 边界语义）
    const sliced = hits.slice(0, limit)
    return { ok: true, hits: sliced, truncated: hits.length >= limit }
  }

  return {
    ready: true,
    degraded: false,
    status(): IndexStatus {
      let indexedDocs = 0
      let indexedSessions = 0
      for (const row of listAllStateRows.all()) {
        if (typeof row.session_id !== 'string') continue
        indexedSessions += 1
        indexedDocs += typeof row.docs === 'number' ? row.docs : 0
      }
      return {
        ready: true,
        indexedSessions,
        indexedDocs,
        building: false,
        degraded: false,
      }
    },
    upsertRecords(records, rebuildSessionIds = []): void {
      const rebuildIds = rebuildSessionIds ?? []
      validateRecords(records, rebuildIds)
      const rebuild = new Set(rebuildIds)
      const affected = new Set<string>(rebuild)
      for (const record of records) affected.add(record.sessionId)
      const mapSnapshot = new Map<string, { max: number | undefined; docs: number | undefined }>()
      for (const sessionId of affected) {
        mapSnapshot.set(sessionId, {
          max: maxSeqBySession.get(sessionId),
          docs: docCountBySession.get(sessionId),
        })
      }
      db.exec('BEGIN')
      try {
        for (const sessionId of rebuild) {
          deleteSessionRows(sessionId)
          deleteState.run(sessionId)
          maxSeqBySession.delete(sessionId)
          docCountBySession.delete(sessionId)
        }
        // 整个批次单事务：实测每会话边界 COMMIT ≈62ms/次（WAL，1000 会话
        // 批次 61.9s vs 单事务 3.73s @100k 行）——L5 语义不变（每个重建会话的
        // "先删后插"仍在同一事务内原子完成），生产调用路径本就每批次单会话。
        for (const record of records) {
          if (rebuild.has(record.sessionId) && record.surface === 'shadowed') continue
          upsertOne(record)
        }
        // 受影响会话重物化 state（rebuild 后 dirty 归 0）
        for (const sessionId of affected) {
          refreshState(sessionId, 0)
        }
        db.exec('COMMIT')
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* 已回滚 */
        }
        // The SQLite transaction rolled back, so restore its in-memory mirror
        // too. Disk-full/corruption failures must not poison later counts.
        for (const [sessionId, previous] of mapSnapshot) {
          if (previous.max === undefined) maxSeqBySession.delete(sessionId)
          else maxSeqBySession.set(sessionId, previous.max)
          if (previous.docs === undefined) docCountBySession.delete(sessionId)
          else docCountBySession.set(sessionId, previous.docs)
        }
        throw error
      }
    },
    removeSession(sessionId: string): void {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      db.exec('BEGIN')
      try {
        deleteSessionRows(sessionId)
        deleteState.run(sessionId)
        db.exec('COMMIT')
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* no active transaction */
        }
        throw error
      }
      maxSeqBySession.delete(sessionId)
      docCountBySession.delete(sessionId)
    },
    search: searchImpl,
    close(): void {
      try {
        db.close()
      } catch {
        /* 已关闭 */
      }
    },
    /** FTS5 段合并 + WAL 截断：压实 token 段并回收 sidecar，主文件 free pages
     * 留给 SQLite 复用（不做 VACUUM 全库重写，避免百 MB 级重建后再阻塞主线程）。 */
    optimize(): void {
      try {
        db.exec("INSERT INTO ftsevents(ftsevents) VALUES('optimize')")
      } catch {
        /* optimize 失败不致命 */
      }
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        /* checkpoint 失败不致命 */
      }
    },
    sessionState(sessionId: string): SessionStateRow | undefined {
      return readState(sessionId)
    },
    markSessionDirty(sessionId: string): void {
      try {
        const prev = selectState.get(sessionId)
        if (prev === undefined) {
          insertState.run(sessionId, -1, 1, null, 0)
        } else {
          insertState.run(sessionId, prev.max_seq, 1, prev.built_at, prev.docs)
        }
      } catch {
        /* 幂等 */
      }
    },
    clearSessionDirty(sessionId: string): void {
      try {
        const prev = selectState.get(sessionId)
        if (prev !== undefined) insertState.run(sessionId, prev.max_seq, 0, prev.built_at, prev.docs)
      } catch {
        /* 幂等 */
      }
    },
    advanceSessionWatermark(sessionId: string, maxSeq: number): void {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      if (!Number.isSafeInteger(maxSeq) || maxSeq < -1) return
      const previous = maxSeqBySession.get(sessionId)
      if (maxSeq > (previous ?? -1)) maxSeqBySession.set(sessionId, maxSeq)
      try {
        refreshState(sessionId, 0)
      } catch (error) {
        if (previous === undefined) maxSeqBySession.delete(sessionId)
        else maxSeqBySession.set(sessionId, previous)
        throw error
      }
    },
    listSessionIds(): string[] {
      try {
        return listStateIds
          .all()
          .map((row) => row.session_id)
          .filter((sid): sid is string => typeof sid === 'string')
      } catch {
        return []
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 内存降级实现（node:sqlite 不可用 / 注入 sqliteModule:null）
// ---------------------------------------------------------------------------
function createMemoryIndex(warn: (msg: string) => void): SearchIndex {
  const docs = new Map<string, Map<number, IndexRecord>>()
  const state = new Map<string, SessionStateRow>()

  function status(): IndexStatus {
    let indexedDocs = 0
    for (const row of state.values()) indexedDocs += row.docs
    return { ready: true, indexedSessions: state.size, indexedDocs, building: false, degraded: true }
  }

  function refreshState(sessionId: string): void {
    const bucket = docs.get(sessionId)
    if (bucket === undefined || bucket.size === 0) {
      state.delete(sessionId)
      return
    }
    let maxSeq = -1
    for (const seq of bucket.keys()) maxSeq = Math.max(maxSeq, seq)
    const prev = state.get(sessionId)
    state.set(sessionId, {
      sessionId,
      maxSeq: Math.max(prev?.maxSeq ?? -1, maxSeq),
      dirty: prev?.dirty ?? 0,
      builtAt: prev?.builtAt ?? Date.now(),
      docs: bucket.size,
    })
  }

  function searchImpl(query: string, options: SearchOptions = {}): SearchResult {
    if (typeof query !== 'string' || query.trim() === '') {
      return { ok: true, hits: [], truncated: false }
    }
    const normalizedQuery = query.trim()
    if (normalizedQuery.length > MAX_QUERY_CHARS) {
      return {
        ok: false,
        hits: [],
        truncated: false,
        error: `query exceeds ${MAX_QUERY_CHARS} characters`,
      }
    }
    const terms = tokenize(normalizedQuery).map((term) => term.toLowerCase())
    if (terms.length === 0) return { ok: true, hits: [], truncated: false }
    const rawLimit = options.limit
    const limit = rawLimit === undefined || !Number.isFinite(rawLimit) || rawLimit <= 0
      ? DEFAULT_SEARCH_LIMIT
      : Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(rawLimit)))
    const surface = options.surface ?? 'all'
    const role = parseSearchRole(options.role)

    const candidates: IndexRecord[] = []
    for (const bucket of docs.values()) {
      for (const record of bucket.values()) {
        if (surface !== 'all' && record.surface !== surface) continue
        if (!typeMatchesRole(record.type, role)) continue
        const lower = record.text.toLowerCase()
        if (terms.every((term) => lower.includes(term))) candidates.push(record)
      }
    }
    candidates.sort((a, b) => b.time - a.time || b.seq - a.seq)
    const candidatesHit = candidates
      .slice(0, RECALL_LIMIT)
      .map((record) => composeHit(record, normalizedQuery))
    return { ok: true, hits: candidatesHit.slice(0, limit), truncated: candidatesHit.length >= limit }
  }

  return {
    ready: true,
    degraded: true,
    status,
    upsertRecords(records, rebuildSessionIds = []): void {
      const rebuildIds = rebuildSessionIds ?? []
      for (const sessionId of rebuildIds) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new TypeError('rebuild session id must be a non-empty string')
        }
      }
      for (const record of records) {
        if (record === null || typeof record !== 'object') throw new TypeError('index record must be an object')
        if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
          throw new TypeError('index record sessionId must be a non-empty string')
        }
        if (!Number.isSafeInteger(record.seq) || record.seq < 0) {
          throw new TypeError('index record seq must be a non-negative safe integer')
        }
        if (typeof record.type !== 'string' || typeof record.text !== 'string') {
          throw new TypeError('index record type/text must be strings')
        }
        if (!Number.isFinite(record.time)) throw new TypeError('index record time must be finite')
        if (!['current', 'shadowed', 'log-only'].includes(record.surface)) {
          throw new TypeError(`invalid index record surface: ${String(record.surface)}`)
        }
        if (record.anchorKey !== null && typeof record.anchorKey !== 'string') {
          throw new TypeError('index record anchorKey must be a string or null')
        }
      }
      const rebuild = new Set(rebuildIds)
      for (const sessionId of rebuild) {
        docs.delete(sessionId)
        state.set(sessionId, {
          sessionId,
          maxSeq: -1,
          dirty: 0,
          builtAt: Date.now(),
          docs: 0,
        })
      }
      for (const record of records) {
        if (rebuild.has(record.sessionId) && record.surface === 'shadowed') continue
        let bucket = docs.get(record.sessionId)
        if (bucket === undefined) {
          bucket = new Map()
          docs.set(record.sessionId, bucket)
        }
        bucket.set(record.seq, {
          ...record,
          text: record.text.length > MAX_INDEX_TEXT_CHARS
            ? record.text.slice(0, MAX_INDEX_TEXT_CHARS)
            : record.text,
        })
        refreshState(record.sessionId)
      }
    },
    removeSession(sessionId: string): void {
      docs.delete(sessionId)
      state.delete(sessionId)
    },
    search: searchImpl,
    close(): void {
      docs.clear()
      state.clear()
    },
    optimize(): void {
      /* 内存降级无可回收磁盘空间 */
    },
    sessionState(sessionId: string): SessionStateRow | undefined {
      return state.get(sessionId)
    },
    markSessionDirty(sessionId: string): void {
      const prev = state.get(sessionId)
      state.set(sessionId, {
        sessionId,
        maxSeq: prev?.maxSeq ?? -1,
        dirty: 1,
        builtAt: prev?.builtAt ?? null,
        docs: prev?.docs ?? 0,
      })
    },
    clearSessionDirty(sessionId: string): void {
      const prev = state.get(sessionId)
      if (prev !== undefined) state.set(sessionId, { ...prev, dirty: 0 })
    },
    advanceSessionWatermark(sessionId: string, maxSeq: number): void {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      if (!Number.isSafeInteger(maxSeq) || maxSeq < -1) return
      const prev = state.get(sessionId)
      const bucket = docs.get(sessionId)
      state.set(sessionId, {
        sessionId,
        maxSeq: Math.max(prev?.maxSeq ?? -1, maxSeq),
        dirty: prev?.dirty ?? 0,
        builtAt: prev?.builtAt ?? Date.now(),
        docs: bucket?.size ?? 0,
      })
    },
    listSessionIds(): string[] {
      return [...state.keys()]
    },
  }
}

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------
export interface CreateSearchIndexOptions {
  dbPath?: string
  /** 测试注入：null 模拟 node:sqlite 不可用；缺省用模块级动态加载结果。 */
  sqliteModule?: unknown
  warn?: (msg: string) => void
}

export function createSearchIndex(options: CreateSearchIndexOptions = {}): SearchIndex {
  const warn = options.warn ?? ((msg: string) => console.warn(msg))
  const dbPath = options.dbPath ?? defaultDbPath()

  const DatabaseSync = resolveDatabaseSync(
    options.sqliteModule !== undefined ? options.sqliteModule : SQLITE_MODULE,
  )

  if (DatabaseSync === null) {
    warn('[memory-search] node:sqlite 不可用，降级为内存索引（不持久化，仅本地搜索）')
    return createMemoryIndex(warn)
  }

  return createSqliteIndex(dbPath, DatabaseSync, warn)
}
