/**
 * dsh-memory-search-plus Host half — 插件入口（静态插件 RPC 标准路径）。
 *
 * Host→Client RPC 走 @Remote Service（与 dsh-goal 同构）：
 *   class MemorySearchRemoteService extends TypertRemoteService {
 *     constructor(ctx) { super(ctx, 'memorySearch') }   // ctx.reflect.provide 注册
 *     @Remote('search') async search(request) {...}
 *     ...
 *   }
 * 客户端经 inject ['remote','remote.memorySearch'] 以 ctx.remote.memorySearch.search(...) 调用。
 *
 * H2/H3（t11 采纳 REVIEW-architect）：
 *  - session_state 持久水印：upsert/重建回写 max_seq/dirty/built_at；压缩检查点置
 *    dirty=1 持久化；启动 = 空库才 rebuildAll，非空库只 reconcile（断点续建语义）；
 *  - reconcile：① 新会话补索引 ② max_seq 缺口 readFrom(max_seq+1) 补齐 ③ 孤儿删除；
 *  - H3：全量重建 worker 池并发（env DSH_MEMORY_SEARCH_REINDEX_CONCURRENCY，默认 4，clamp 1..8）。
 *
 * - 可选服务：ctx.get('sessionQuery') / ctx.get('sessionPersistence')；缺失时插件可加载
 *   （ready=false，30s 探测重试），不硬 inject 避免进入 waiting。
 * - 事件：session/event 增量（300ms debounce 批量）；session/disposed → 删除；
 *   5 分钟 reconcile（上限 20 会话/周期）。
 * - 全部清理走 ctx.effect（事件订阅、定时器、debounce、索引 close）。
 *
 * 所有 JSON 往返仅含纯数据：无 Service/Session 对象，不序列化 live 对象。
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createSearchIndex } from './indexer.ts'
import { anchorKeyFor, extractSessionEventText } from './extract.ts'
import {
  DEFAULT_REINDEX_CONCURRENCY,
  DEFAULT_SEARCH_LIMIT,
  MAX_REINDEX_CONCURRENCY,
  MAX_SEARCH_LIMIT,
  isCompactionCheckpoint,
  type IndexRecord,
  type SearchHit,
  type SearchIndex,
  type SessionEvent,
  type SessionPersistenceLike,
  type SessionQueryLike,
  type Surface,
  type TitleObservation,
} from './types.ts'

export const name = 'memory-search'

export const inject: readonly string[] = []

// 供基准脚本（scripts/bench.mjs --impl lib/index.js）直接驱动真实实现。
export { createSearchIndex } from './indexer.ts'

const RECONCILE_INTERVAL_MS = 5 * 60_000
const SERVICE_PROBE_INTERVAL_MS = 30_000
const DEBOUNCE_MS = 300
const RECONCILE_BATCH = 20

/** H3：重建并发度（env 可配；默认 4，clamp 1..8）。 */
export function reindexConcurrency(): number {
  const raw = Number(process.env.DSH_MEMORY_SEARCH_REINDEX_CONCURRENCY)
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_REINDEX_CONCURRENCY
  return Math.min(MAX_REINDEX_CONCURRENCY, Math.max(1, Math.floor(raw)))
}

interface RebuildDoc {
  sessionId: string
  seq: number
  type: string
  time: number
  surface: Surface
  text: string
}

// ---------------------------------------------------------------------------
// H1：标题观察 → hits 映射（导出的纯函数，RPC 层单测覆盖）
// ---------------------------------------------------------------------------
/**
 * 按真实形状解析 readTitleSnapshots 观察结果：
 * `[{sessionId, status, value?: {title?: {title?}}}]`，规则（ARCHITECTURE §0 事实表）：
 * `status === 'fulfilled' && value.title?.title` 为字符串且非空 → 替换 hit.sessionTitle；
 * rejected / 缺 value / 空标题 → 保留回退（会话 id 前 8 位）；单条 rejected 不抛错。
 * 旧扁平形状（{sessionId, title}）防御兼容保留（QA 测试锁定）。
 */
export function applyTitleObservations(hits: SearchHit[], observations: unknown[]): void {
  const byId = new Map<string, string>()
  for (const raw of observations ?? []) {
    if (raw === null || typeof raw !== 'object') continue
    const observation = raw as TitleObservation
    const sid = observation.sessionId
    if (typeof sid !== 'string' || sid.length === 0) continue
    const nested = observation.value?.title?.title
    if (
      observation.status === 'fulfilled' &&
      typeof nested === 'string' &&
      nested.length > 0
    ) {
      byId.set(sid, nested)
      continue
    }
    // 旧扁平形状防御兼容（无 status 字段）
    if (typeof observation.title === 'string' && observation.title.length > 0) {
      byId.set(sid, observation.title)
    }
  }
  for (const hit of hits) {
    const title = byId.get(hit.sessionId)
    if (title !== undefined) hit.sessionTitle = title
  }
}

/**
 * RPC 层标题升级入口：readTitleSnapshots 拒绝/异常时保留回退（id 前 8 位）。
 */
export async function upgradeTitlesWith(
  hits: SearchHit[],
  readTitleSnapshots: (ids: string[]) => Promise<unknown[]>,
): Promise<void> {
  if (hits.length === 0 || typeof readTitleSnapshots !== 'function') return
  const ids = [...new Set(hits.map((hit) => hit.sessionId))]
  try {
    const observations = await readTitleSnapshots(ids)
    applyTitleObservations(hits, observations)
  } catch {
    /* 标题升级失败不致命：保留回退 */
  }
}

/**
 * memory-search 远程服务：memory-search/search|status|reindex 三个纯 JSON 方法
 * （wire 命名空间默认 = serviceKey 'memorySearch'）。
 */
class MemorySearchRemoteService extends TypertRemoteService {
  static inject: readonly string[] = []

  private readonly index: SearchIndex
  private building = false
  private started = false
  private readonly dirtySessions = new Set<string>()
  /** sessionId → 待写增量事件（debounce 后批量落库） */
  private readonly pendingEvents = new Map<string, SessionEvent[]>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(ctx: Context) {
    super(ctx, 'memorySearch')
    this.index = createSearchIndex()

    ctx.effect(() => {
      const subscribe = (
        event: string,
        listener: (...args: unknown[]) => void,
      ): (() => void) => {
        const raw = ctx.on as unknown as (name: string, fn: (...args: unknown[]) => void) => () => void
        return raw(event, listener)
      }
      const disposers: Array<() => void> = []

      try {
        disposers.push(
          subscribe('session/event', (session: unknown, rawEvent: unknown) => {
            const event = (rawEvent ?? {}) as SessionEvent & { sessionId?: string }
            const sessionId =
              (session !== null && typeof session === 'object' ? (session as { id?: string }).id : undefined) ??
              event.sessionId
            if (typeof sessionId !== 'string' || sessionId.length === 0) return
            this.onSessionEvent(sessionId, event)
          }),
        )
      } catch (error) {
        console.warn(`[memory-search] session/event 订阅失败: ${error instanceof Error ? error.message : String(error)}`)
      }

      try {
        disposers.push(
          subscribe('session/disposed', (session: unknown) => {
            const sessionId =
              session !== null && typeof session === 'object' ? (session as { id?: string }).id : undefined
            if (typeof sessionId === 'string') this.onSessionDisposed(sessionId)
          }),
        )
      } catch (error) {
        console.warn(`[memory-search] session/disposed 订阅失败: ${error instanceof Error ? error.message : String(error)}`)
      }

      try {
        disposers.push(
          subscribe('session/created', () => {
            /* 占位：reconcile 处理新会话 */
          }),
        )
      } catch {
        /* 可选事件，订阅失败不致命 */
      }

      const reconcileTimer = setInterval(() => {
        void this.reconcile()
      }, RECONCILE_INTERVAL_MS)
      disposers.push(() => clearInterval(reconcileTimer))

      const probeTimer = setInterval(() => {
        if (this.servicesReady() && !this.started) {
          void this.startup()
        }
      }, SERVICE_PROBE_INTERVAL_MS)
      disposers.push(() => clearInterval(probeTimer))

      let closePending = false
      disposers.push(() => {
        if (closePending) return
        closePending = true
        if (this.flushTimer !== null) {
          clearTimeout(this.flushTimer)
          this.flushTimer = null
        }
        this.closed = true
        try {
          this.index.close()
        } catch {
          /* 已关闭 */
        }
      })

      if (this.servicesReady() && !this.started) {
        void this.startup()
      }

      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* 幂等 */
          }
        }
      }
    })
  }

  // -------------------------------------------------------------------------
  // 服务获取
  // -------------------------------------------------------------------------
  private queryService(): SessionQueryLike | undefined {
    const ctx = this.ctx
    return ctx.get('sessionQuery') as SessionQueryLike | undefined
  }

  private persistenceService(): SessionPersistenceLike | undefined {
    const ctx = this.ctx
    return ctx.get('sessionPersistence') as SessionPersistenceLike | undefined
  }

  private servicesReady(): boolean {
    return this.queryService() !== undefined && this.persistenceService() !== undefined
  }

  // -------------------------------------------------------------------------
  // H2 启动模型：空库 → 全量重建；非空库 → 只 reconcile（断点续建/不重复已建）
  // -------------------------------------------------------------------------
  private async startup(): Promise<void> {
    // Grok P3 修复：started 在启动真正开始后置位；失败复位，由探针/下轮重试，
    // 避免 listSessions 一次失败后首建空窗钉死到 5 分钟 reconcile。
    const status = this.index.status()
    if (status.indexedDocs === 0 && status.indexedSessions === 0) {
      try {
        await this.rebuildAll()
        this.started = true
      } catch (error) {
        this.started = false
        console.warn(
          `[memory-search] 首次全量重建失败（等待后续重试）: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    } else {
      this.started = true
      try {
        await this.reconcile()
      } catch (error) {
        this.started = false
        console.warn(
          `[memory-search] reconcile 失败（等待后续重试）: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  // -------------------------------------------------------------------------
  // 会话重建（filterEvents 为 surface 事实源；readSession/readFrom 提供锚点键）
  // -------------------------------------------------------------------------
  /** 正在重建的会话（并发守卫：同会话只跑一个重建，避免重复删除+重插）。 */
  private readonly rebuildingSessions = new Set<string>()

  /**
   * 锚点键原始事件来源（按实测读取成本选择，ARCHITECTURE §8：filterEvents 串行
   * 288s/109 会话，读取路径是建库瓶颈，必须避免每会话二次全量读）：
   *  1. 优先 sessionPersistence.readFrom(id, 0)——detached 物理后缀读（无 replay
   *     校验/无准备缓存），历史持久化会话全量日志一次到手，成本最低；船长实测
   *     32,898 条事件会话全量可取（{meta, events}，events 为 {type,seq,time,data}，
   *     无 surface 字段——surface 以 filterEvents 为事实源，此处仅取锚点）；
   *  2. 为空（活的会话尚无持久化日志）→ 回退 sessionQuery.readSession
   *     （live-preferred，含未持久化尾部；仅对少量活跃会话触发）；
   *  3. 仍失败 → 锚点 null（可搜索不跳转，不致命）。
   */
  private async loadRawEvents(sessionId: string): Promise<SessionEvent[]> {
    const persistence = this.persistenceService()
    if (persistence !== undefined) {
      try {
        const { events } = await persistence.readFrom(sessionId, 0)
        if (Array.isArray(events) && events.length > 0) return events
      } catch {
        /* 回退到 live 来源 */
      }
    }
    const sessionQuery = this.queryService()
    if (sessionQuery !== undefined && typeof sessionQuery.readSession === 'function') {
      try {
        const snapshot = await sessionQuery.readSession(sessionId)
        const events = snapshot?.events
        if (Array.isArray(events) && events.length > 0) return events
      } catch {
        /* 锚点缺失不致命：命中不可跳转但可搜索 */
      }
    }
    return []
  }

  private async rebuildSession(sessionId: string): Promise<void> {
    if (this.rebuildingSessions.has(sessionId)) return
    this.rebuildingSessions.add(sessionId)
    try {
      // Grok P1 修复：重建期间再次压缩/剪裁产生的 dirty 不可被本遍吞掉——
      // 每遍结束前复查 dirty，仍脏则再跑（上限 3 遍防死循环，超限留脏给 reconcile）。
      for (let pass = 0; pass < 3; pass++) {
        const sessionQuery = this.queryService()
        if (sessionQuery === undefined) return
        let docs: RebuildDoc[] = []
        try {
          docs = (await sessionQuery.filterEvents(sessionId, [])) as RebuildDoc[]
        } catch (error) {
          console.warn(
            `[memory-search] filterEvents(${sessionId}) 失败: ${error instanceof Error ? error.message : String(error)}`,
          )
          return
        }
        const anchorBySeq = new Map<number, string | null>()
        const rawEvents = await this.loadRawEvents(sessionId)
        for (const event of rawEvents) {
          if (event === null || typeof event !== 'object') continue
          if (typeof event.seq !== 'number') continue
          anchorBySeq.set(event.seq, anchorKeyFor(event))
        }
        const records: IndexRecord[] = docs.map((doc) => ({
          sessionId,
          seq: doc.seq,
          type: doc.type,
          time: doc.time,
          surface: doc.surface,
          text: doc.text,
          anchorKey: anchorBySeq.get(doc.seq) ?? null,
        }))
        await this.index.upsertRecords(records, [sessionId])
        const stillDirty =
          this.dirtySessions.has(sessionId) ||
          (typeof this.index.sessionState === 'function' &&
            this.index.sessionState(sessionId)?.dirty === 1)
        if (!stillDirty) {
          this.index.clearSessionDirty(sessionId)
          this.dirtySessions.delete(sessionId)
          return
        }
        console.warn(`[memory-search] ${sessionId} 重建完成但期间再次变脏，重跑第 ${pass + 2} 遍`)
      }
      console.warn(`[memory-search] ${sessionId} 连续 3 遍重建仍未收敛，保留 dirty 交 reconcile 处理`)
    } finally {
      this.rebuildingSessions.delete(sessionId)
    }
  }

  // -------------------------------------------------------------------------
  // H3：并发构建池（ARCHITECTURE §8：读取路径实测 109 会话/49,595 文档串行
  // 288s · 172 docs/s，必须按会话粒度并行；并发度 env 可配，默认 4，范围 1..8）
  // -------------------------------------------------------------------------
  /**
   * 并发构建会话列表（每会话 filterEvents + 锚点读取 + 同事务 upsert）。
   * 期间 this.building=true：search 可查已索引部分并返回 partial:true，
   * 已建会话不重复读（断点续建依赖 session_state 行）。
   * 单会话失败记录 warn 后跳过（无 state 行 → 下次 reconcile 续建）。
   */
  private async buildSessions(ids: string[]): Promise<void> {
    if (ids.length === 0 || this.building || this.closed) return
    this.building = true
    let completed = 0
    try {
      const CONCURRENCY = reindexConcurrency()
      let cursor = 0
      const worker = async (): Promise<void> => {
        for (;;) {
          if (this.closed) return
          const slot = cursor++
          const sessionId = ids[slot]
          if (sessionId === undefined) return
          // eslint-disable-next-line no-await-in-loop
          await this.rebuildSession(sessionId)
          completed++
          if (completed % 10 === 0) {
            console.log(`[memory-search] 构建进度: ${completed}/${ids.length} 个会话`)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker()))
    } finally {
      this.building = false
    }
  }

  private async rebuildAll(): Promise<void> {
    if (this.building) return
    const sessionQuery = this.queryService()
    if (sessionQuery === undefined) return
    let sessions: Array<{ id?: string; header?: { id?: string } }> = []
    try {
      sessions = (await sessionQuery.listSessions()) as Array<{ id?: string; header?: { id?: string } }>
    } catch (error) {
      console.warn(`[memory-search] listSessions 失败: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const ids = sessions
      .map((record) => record.header?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    if (ids.length === 0) return
    console.log(
      `[memory-search] 开始全量索引: ${ids.length} 个会话，并发 ${reindexConcurrency()}` +
        '（平台读取路径实测 109 会话/49,595 文档串行 288s，并行+断点续建后分钟级）',
    )
    await this.buildSessions(ids)
    const status = this.index.status()
    console.log(`[memory-search] 全量索引完成: ${status.indexedDocs} 条文档 / ${status.indexedSessions} 个会话`)
  }

  // -------------------------------------------------------------------------
  // 增量：session/event → debounce 批量 upsert；压缩/裁剪替换 → dirty=1 + 重建
  // -------------------------------------------------------------------------
  private onSessionEvent(sessionId: string, event: SessionEvent): void {
    // 表面替换事件：① 压缩检查点（user/message+source.plugin='compact'）；
    // ② tool-result 裁剪（compaction/prune + 随后的替换 tool/result）。
    // 两者都会把旧节点置为 shadowed，必须整会话重建刷新 surface 分类。
    if (isCompactionCheckpoint(event) || event.type === 'compaction/prune') {
      // H2：脏标记持久化（重启后 reconcile 仍会重建该会话）
      this.index.markSessionDirty(sessionId)
      this.dirtySessions.add(sessionId)
      void this.rebuildSession(sessionId)
      return
    }
    const bucket = this.pendingEvents.get(sessionId)
    if (bucket === undefined) this.pendingEvents.set(sessionId, [event])
    else bucket.push(event)
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        this.flushPending()
      }, DEBOUNCE_MS)
    }
  }

  private flushPending(): void {
    if (this.closed) return
    for (const [sessionId, events] of this.pendingEvents) {
      this.pendingEvents.delete(sessionId)
      const records: IndexRecord[] = []
      for (const event of events) {
        const text = extractSessionEventText(event)
        if (text.length === 0) continue
        if (typeof event.seq !== 'number') continue
        records.push({
          sessionId,
          seq: event.seq,
          type: event.type,
          time: typeof event.time === 'number' ? event.time : Date.now(),
          surface: 'current',
          text,
          anchorKey: anchorKeyFor(event),
        })
      }
      if (records.length > 0) {
        try {
          this.index.upsertRecords(records)
        } catch (error) {
          console.warn(
            `[memory-search] 增量写入失败(${sessionId}): ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
  }

  private onSessionDisposed(sessionId: string): void {
    this.dirtySessions.delete(sessionId)
    this.pendingEvents.delete(sessionId)
    try {
      this.index.removeSession(sessionId)
    } catch {
      /* 幂等 */
    }
  }

  // -------------------------------------------------------------------------
  // 标题升级：upgradeTitlesWith（H1 修复；失败回退 id 前 8 位）
  // -------------------------------------------------------------------------
  private async upgradeTitles(hits: SearchHit[]): Promise<void> {
    const sessionQuery = this.queryService()
    if (sessionQuery === undefined || typeof sessionQuery.readTitleSnapshots !== 'function') return
    const read = async (ids: string[]): Promise<unknown[]> =>
      (await sessionQuery.readTitleSnapshots(ids)) as unknown[]
    await upgradeTitlesWith(hits, read)
  }

  // -------------------------------------------------------------------------
  // H2 reconcile：① 新会话补索引 ② max_seq 缺口 readFrom(max_seq+1) 补齐 ③ 孤儿删除
  // -------------------------------------------------------------------------
  private async reconcile(): Promise<void> {
    const sessionQuery = this.queryService()
    const persistence = this.persistenceService()
    if (sessionQuery === undefined || persistence === undefined) return
    let source: Array<{ id?: string; header?: { id?: string } }> = []
    try {
      source = (await sessionQuery.listSessions()) as Array<{ id?: string; header?: { id?: string } }>
    } catch {
      return
    }
    const sourceIds = new Set(
      source
        .map((record) => record.header?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    )

    // ③ 孤儿删除：DB 有而源列表无
    for (const indexedId of this.index.listSessionIds()) {
      if (!sourceIds.has(indexedId)) {
        try {
          this.index.removeSession(indexedId)
        } catch {
          /* 幂等 */
        }
      }
    }

    // 断点续建主路径（① + dirty）：未索引（无 state 行）与 dirty（压缩/裁剪替换）
    // 会话并发池整会话重建——不受 RECONCILE_BATCH 限制（那是稳态增量巡检的
    // 每周期配额）；中断/重启后剩余会话在此继续，已建会话不重读。
    const needsBuild: string[] = []
    const remaining: string[] = []
    for (const sessionId of sourceIds) {
      const row = this.index.sessionState(sessionId)
      if (row === undefined || row.dirty === 1) needsBuild.push(sessionId)
      else remaining.push(sessionId)
    }
    if (needsBuild.length > 0) {
      console.log(`[memory-search] 续建 ${needsBuild.length} 个会话（并发 ${reindexConcurrency()}）`)
      await this.buildSessions(needsBuild)
    }

    // ② max_seq 缺口补齐（L4：readFrom(max_seq+1)；每周期上限 RECONCILE_BATCH，串行廉价后缀读）
    let scanned = 0
    for (const sessionId of remaining) {
      if (scanned >= RECONCILE_BATCH) break
      scanned++
      const row = this.index.sessionState(sessionId)
      if (row === undefined) continue
      let events: SessionEvent[] = []
      try {
        const result = await persistence.readFrom(sessionId, row.maxSeq + 1)
        events = result?.events ?? []
      } catch {
        continue
      }
      if (events.length > 0) {
        const records: IndexRecord[] = []
        for (const event of events) {
          if (event === null || typeof event !== 'object') continue
          if (typeof event.seq !== 'number') continue
          const text = extractSessionEventText(event)
          if (text.length === 0) continue
          records.push({
            sessionId,
            seq: event.seq,
            type: event.type,
            time: typeof event.time === 'number' ? event.time : Date.now(),
            surface: 'current',
            text,
            anchorKey: anchorKeyFor(event),
          })
        }
        if (records.length > 0) {
          try {
            this.index.upsertRecords(records)
          } catch {
            /* 下一周期重试 */
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // @Remote 方法（纯 JSON 往返；wire 命名 'memory-search/*' → 客户端 remote.memorySearch）
  // -------------------------------------------------------------------------
  async search(request: unknown): Promise<unknown> {
    const payload = (request ?? {}) as { query?: unknown; limit?: unknown }
    const query = typeof payload.query === 'string' ? payload.query : ''
    const limit =
      typeof payload.limit === 'number' && Number.isFinite(payload.limit) && payload.limit > 0
        ? Math.min(Math.floor(payload.limit), MAX_SEARCH_LIMIT)
        : DEFAULT_SEARCH_LIMIT
    try {
      if (!this.servicesReady()) {
        return {
          ok: false,
          error: { code: 'E_NOT_READY', message: '会话查询服务不可用' },
          hits: [],
          truncated: false,
          partial: false,
        }
      }
      const result = this.index.search(query, { limit })
      if (result.ok && result.hits.length > 0) {
        await this.upgradeTitles(result.hits)
      }
      return { ...result, partial: this.building }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'E_INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        },
        hits: [],
        truncated: false,
        partial: false,
      }
    }
  }

  async status(): Promise<unknown> {
    try {
      const status = this.index.status()
      return {
        ok: true,
        ready: this.servicesReady(),
        indexedSessions: status.indexedSessions,
        indexedDocs: status.indexedDocs,
        building: this.building || status.building,
        degraded: status.degraded,
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'E_INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  async reindex(): Promise<unknown> {
    try {
      if (this.building) return { ok: true, started: false }
      void this.rebuildAll()
      return { ok: true, started: true }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'E_INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
}

/**
 * tsdown/rolldown 不转换 TS 装饰器（产物含裸 @Remote 语法，Node 无法解析）。
 * 按标准装饰器协议手动应用：Remote("x") 返回 (method, context) 装饰器，
 * 其 addInitializer 在构造时把 method 标记进 typert markers 表。
 * 用探针实例执行 initializer（getPrototypeOf(probe) === 类原型 → mark 落到共享原型表）。
 */
type AnyMethod = (this: object, ...args: any[]) => any
type RemoteMethodDecorator = (method: AnyMethod | undefined, context: ClassMethodDecoratorContext<object, AnyMethod>) => void

function applyRemoteMark(exportName: string, methodName: string): void {
  const decorator = Remote(exportName) as unknown as RemoteMethodDecorator
  const initializers: Array<() => void> = []
  const context = {
    kind: 'method',
    name: methodName,
    static: false,
    private: false,
    addInitializer(fn: () => void) {
      initializers.push(fn)
    },
  } as unknown as ClassMethodDecoratorContext<object, AnyMethod>
  decorator(undefined, context)
  const probe = Object.create(MemorySearchRemoteService.prototype)
  for (const init of initializers) init.call(probe)
}

applyRemoteMark('search', 'search')
applyRemoteMark('status', 'status')
applyRemoteMark('reindex', 'reindex')

export function apply(ctx: Context): void {
  // Service 构造即完成 fiber-scope 注册（卸载时自动移除）；@Remote 方法经
  // Typert Gateway 暴露为客户端 ctx.remote.memorySearch.* 调用。
  new MemorySearchRemoteService(ctx)
}
