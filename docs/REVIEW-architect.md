# REVIEW-architect — 后端实现架构审查

- 审查人：architect（t6）
- 审查基准：`docs/ARCHITECTURE.md`（含 ADR-1..9 最终版）、`docs/REVIEW-CHECKLIST.md`、`tests/README.md`「QA 测试契约」
- 被审实现：`src/{types,extract,tokenizer,indexer,search,index}.ts`（生产源，23:06–23:26 版本；lib 23:28 构建）
- 测试基线：QA 自研套件 154 通过 / 12 跳过（守护反向用例）/ 0 失败；`tsc -p tsconfig.host.json` ✅
- 结论：**发现 3 项重大（H1–H3，其中 2 项需船长裁决）、2 项中危（M1–M2）、7 项低危/观察（L1–L7）；核心搜索语义、抽取、分词、降级全部合规**。审查意见按 `文件:行号:问题:建议` 输出。
- 附：船长补充审查点（harness 注入路径 / 性能裁定）见 §7–§8。

---

## 0. 审查点总览（对照任务 7 项）

| 审查点 | 结论 |
|---|---|
| 1) 文本抽取与 dsh 语义一致 | ✅ 合规（见 §1-OK-1） |
| 2) 锚点键公式 | ✅ 合规；⚠️ 缺字段伪锚点（L3） |
| 3) FTS5 schema 与分词策略 | ✅ 合规；⚠️ 表名偏离契约（L1）、buildFtsQuery 分叉（L2） |
| 4) 二段式搜索与 spans | ✅ 合规（逐词 AND、text 相对 spans、matchCount=span 数）；⚠️ 性能排序问题（§8 裁定） |
| 5) 增量/压缩/disposed/reconcile | ⚠️ 压缩/disposed ✅；**启动与 reconcile 违反 A3（H2）、并行化缺失（H3）**；SearchIndex 已声明 H2 扩展接口但实现缺（见 H2 附注） |
| 6) 纯 JSON RPC、无 live 泄漏 | ✅ 合规；**传输 = @Remote，经 dsh-goal 生产先例验证（§7）** |
| 7) 降级不炸 | ✅ 合规（动态导入 + 静态守卫 + 内存索引） |

---

### 附注（当前代码相对首轮审查的演进确认）

- `types.ts:85–96` 新增 `TitleObservation`（真实形状 status/value.title.title）与 `SessionStateRow`，且 `SearchIndex` 接口已声明 `sessionState/markSessionDirty/clearSessionDirty/listSessionIds`（H2 扩展面）——**但 `indexer.ts` 无任何实现**（`session_state` 仍仅 CREATE、零读写；接口方法若被调用会 `undefined is not a function`——目前无人调用，属"预留死接口"，t11 要么实现要么删除声明）。
- `upgradeTitles`（`index.ts:330–341`）仍按扁平 `{id,title}` 解析，**未使用 `TitleObservation`**——H1 确认仍存在。

---

## 1. 通过项（OK，无需改动）

- **OK-1 抽取语义** `extract.ts:20–106`：`joinText/contentText/turnEndText/六类事件` 与 dsh `extractSessionEventText` 逐条一致（含 turn/end 的 aborted/max-tokens/interrupted 分支；error 分支 `joinText(['error', message])`）；缺字段容错优于 dsh（`error?.message` 可选链）✅
- **OK-2 锚点公式** `extract.ts:114–131`：四类事件映射与契约公式逐字一致（"13:input-message"+id / "14:assistant-step"+turn+":"+step / "9:tool-call"+callId / source.callId；其余 null）✅
- **OK-3 分词** `tokenizer.ts:25–55`：Segmenter 词（纯 CJK 交由单字/二元组规则避免重复）+ `\p{L}|\p{N}` 小写 + CJK 单字/相邻二元组 + 去重；token 仅 `[\p{L}\p{N}]`（无标点/FTS 元字符）；空串容错 ✅
- **OK-4 二段式搜索核心** `indexer.ts:174–247`：阶段1 `MATCH` + `surface='current' DESC, time DESC, seq DESC LIMIT 300`；阶段2 `terms.every(includes)` 逐词 AND（不整串 indexOf）；spans 经 `computeSpans` 为 text 相对、非重叠、合并；`composeHit` text 先截 4000 再算 spans（§5.3/ADR-6 两层语义正确）；`matchCount = spans.length`；排序 `time DESC, seq DESC` ✅
- **OK-5 snippet** `search.ts:63–84`：`start=max(0,first-120)`、`end=min(len,max(first+120,last))`——**end 已延展覆盖末 span**（回应 client-eng t7 遗留建议 #3「buildSnippet 不覆盖后段 span」：本实现已修正为 `max(first[1]+radius, last[1])`）✅；返回 `{snippet, spans(snippet 相对), start}` 与 QA 断言一致 ✅
- **OK-6 shadowed 丢弃与幂等** `indexer.ts:264–292`：`rebuildSessionIds` 先删会话行再跳过 `shadowed` 插入；`(sessionId, seq)` 幂等（已存在先 DELETE 再 INSERT）；`:memory:`/WAL/close 重开持久化 ✅
- **OK-7 降级** `indexer.ts:47–52,390–403`：`node:sqlite` 仅 try 包裹**动态导入**（静态守卫通过）；`sqliteModule:null`/加载失败 → 内存索引 `degraded:true, ready:true`，搜索语义一致（逐词 AND + hover 排序）；`createSqliteIndex` open/建表失败同样回落 ✅
- **OK-8 纯 JSON** `types.ts/indexer.ts/search.ts`：类型全部为纯数据；无 Service/Session 进入返回值；错误包装 `{ok:false, error:{code,message}}`；无对 live 对象 stringify ✅
- **OK-9 清理** `index.ts:79–171`：事件订阅/两个 timer/debounce/`index.close()` 全部挂 `ctx.effect` disposer；`closed` 旗标防迟发写入 ✅
- **OK-10 压缩检查点** `types.ts:114–122, index.ts:264–268`：主判据 `user/message + data.source={kind:'plugin',plugin:'compact'}`（surfaceOp 佐证未用但主判据正确）；处置 = dirty 标记 + 立即异步 `rebuildSession`（带 `rebuildSessionIds` → shadowed 丢弃）✅
- **OK-11 标题回退基线** `search.ts:106`：indexer 层 `sessionId.slice(0,8)` 回退（QA 断言非空满足）；RPC 层升级逻辑存在（但解析有 bug，见 H1）
- **OK-12 surface 过滤** `indexer.ts:193–207`：`search(query,{surface})` 选项实现完整（当前/shadowed/log-only/all），默认 all ✅

---

## 2. 重大问题（H — 需修复，H2/H3 请船长裁决）

### H1【高 · 功能缺陷】`readTitleSnapshots` 解析形状错误 → 会话标题永远不升级

- **位置**：`src/index.ts:330–345`（`upgradeTitles`）；根因同型在 `src/types.ts:100–103`
- **问题**：实测真实返回为 `[{sessionId, status:'fulfilled'|'rejected', value?: {session, title?: {title,messageSeqs,source,eventSeq,updatedAt}}}]`（船长/共享事实已注明，ARCHITECTURE §0 事实表/§5.4 已写死）。实现却按扁平 `{id?, title?}` 解析：`observation.title` 恒为 undefined → `byId` 恒空 → **每个命中都停留在 `sessionId.slice(0,8)` 回退标题**，UI 永远不会显示真实会话名（客户端兜底"未命名会话"也不会触发，因为回退值非空）。QA 单测不覆盖 RPC 层，故未挂。
- **修复**：`src/index.ts:336–340` 改为
  ```ts
  for (const observation of observations ?? []) {
    const sid = observation.sessionId
    const value = (observation as { value?: { title?: { title?: unknown } } }).value
    const title = value?.title?.title
    if (typeof sid === 'string' && typeof title === 'string' && title.length > 0) {
      byId.set(sid, title)
    }
  }
  ```
  同步修正 `src/types.ts:100–103` 的 `SessionQueryLike.readTitleSnapshots` 类型形状（`status/value` 联合）。

### H2【高 · 违反验收 A3 与 §7 契约】启动无条件全量重建；`session_state` 死表；reconcile 缺①③

- **位置**：`src/index.ts:157–160,232–259`（启动 → `rebuildAll` 全量）；`src/indexer.ts:84`（`session_state` 仅 CREATE、无任何读写）；`src/index.ts:354–384`（reconcile 仅处理 dirty + 孤儿警告）
- **问题**：
  1. 插件重启（或启停/禁用再启用）时**无条件对全部会话执行 `filterEvents` 重建**——109 会话/49,595 文档实测串行 288 s 基线将**每次启动全额重演**；1M 文档规模为小时级。**违反 A3「重启后不重复整库重建」**。
  2. `session_state`（max_seq/dirty/built_at）按 ADR-3/§7 契约应为持久水印，实现只建表不读写（水印实际由内存 `docs` Map 扮演，重启即失）；§7 的"③ max_seq 与数据源不一致 → `readFrom(max_seq+1)` 补齐"**完全未实现**；"① 会话在 DB 缺失 → 索引整会话"也未在 reconcile 实现（仅靠增量 feed 与启动全量兜底）。
  3. 断点续建（船长 §8 要求"中断/重启后从断点继续，不重复已建会话"）**未实现**：重建中断（`this.closed` return）后重启，已建会话照样重做。
- **修复建议（一步到位）**：
  1. `upsertRecords` 成功后回写 `session_state`（`session_id, max_seq=记录内该会话最大 seq, dirty=0, built_at=now, docs=计数`）；`rebuildSession` 开始前 先按 `(sessionId, seq)` 幂等性**跳过已完整索引且无 dirty 的会话**（`max_seq` 与重建源最大 seq 比较）；压缩检查点置 `dirty=1` 持久化。
  2. 启动改为：空库（`status().indexedDocs===0`）→ `rebuildAll`；非空库 → 只跑一次 `reconcile()`（补未索引/补齐 seq 缺口/清理孤儿），不再无条件全量。
  3. reconcile 实现契约①②③：新增会话补索引；`session_state.max_seq < 源最大 seq` 时 `readFrom(sessionId, max_seq+1)` 补齐（逐条 extract，更新水印）；孤儿删除（`removeSession`）。
  4. 可选：`hydrateCounts`（`indexer.ts:91–105`）在 1M 行上每次启动全表扫描——随 session_state 落库后可移除（或按 session_state 物化计数）。
- **裁决请求**：若 3 项均实现，A1/A3 双达标；若本轮仅做 H1+并行化（H3）、启动全量保留，请在 REVIEW 记录"过渡接受"并由船长拍板（见 §4）。

### H3【高 · 船长指令未落实】全量重建串行化，未实现会话级并行

- **位置**：`src/index.ts:249–253`（`for (const sessionId of ids) await this.rebuildSession(sessionId)`）
- **问题**：ARCHITECTURE §8 A1 明确要求"会话级并行化（并发 4–8，可配置）+ 断点续建 + partial 响应"三项；其中：
  - partial 响应 ✅ 已实现（`search` 返回 `partial: this.building`，`index.ts:411`）；
  - **并行化 ✖**（串行 await）；**断点续建 ✖**（见 H2）。
  - 串行下 288 s 基线无法改善，越接近 1M 规模越是灾难；且 `rebuildSession` 每次还附带 `readFrom(sessionId, 0)` 全量锚点读取（`index.ts:210`），端到端串行成本 ≥ 288 s × 2。
- **修复建议**：
  ```ts
  const CONCURRENCY = 4 // 可配置；建议 4–8（宿主资源折中）
  let cursor = 0
  const worker = async () => {
    while (cursor < ids.length) {
      const sessionId = ids[cursor++]!
      if (this.closed) return
      await this.rebuildSession(sessionId)   // 每个会话内部已有限流；锚点读取也在此内
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  ```
  并行需注意：`upsertRecords` 均为同步单连接写（同进程串行），并行收益主要来自 `filterEvents`/`readFrom` 的异步 I/O 叠加；每个 worker 独立 `rebuildSession` 可安全并发（无共享可变状态）。并发度建议入配置项（`ReindexConcurrency`），bench 实测取最优。
- **裁决请求**：船长 §8 语句已定序；建议 t11 一并实现（H2+H3 同源，实现一个 reconcile/续建状态机即可覆盖）。

---

## 3. 中等问题（M）

### M1【中 · 契约变更 + 待运行时验证】RPC 传输从 `harness.handle` 改为 @Remote TypertRemoteService

- **位置**：`src/index.ts:22–23,63–76`（class `MemorySearchRemoteService extends TypertRemoteService`，`@Remote('search'|'status'|'reindex')`，`super(ctx,'memorySearch')`）；`src/client/rpc.tsx:4–11` + `src/client.tsx:117,157,168`（客户端 `inject ['remote','remote.memorySearch']`，`ctx.remote.memorySearch.search()`）
- **问题**：ARCHITECTURE §6.1–6.4 约定 `harness.handle('memory-search/search|status|reindex')` + 客户端 `host.call(...)`（共享事实同此）。实现未注册任何 harness 方法，两侧一致改用 @Remote——**内部自洽**（client-eng 与 host-eng 已对齐），且静态插件的 Cordis 服务路径比动态插件通道更合理；但：
  1. 契约与共享事实未同步（文档/评审清单 A8/A10 仍写 harness/host.call）——需以 ADR-8 更新 ARCHITECTURE §6 与 REVIEW-CHECKLIST；
  2. **运行时未验证**：`@deepseek-ai/dsh-client-runtime` 类型声明中**未检索到 `remote` 服务**（d.ts grep 无 `remote`）；`ctx.remote.memorySearch` 能通过 tsc 说明声明合并存在（或 any），但**真实 wire 可达性只有运行时能证明**——t10 冒烟（构建+安装）未覆盖 UI 交互 RPC。若 `remote.memorySearch` 不可达：面板/设置整块失效（搜索"搜索中…"后报错）。
- **建议**：①接受传输变更（ADR-8），文档同步；②t9/t14 增加运行时验证项：打开面板输入关键词发起真调用（或至少 console 检查 `window.__ModuleLoader__` 加载后 `ctx.remote` 含 memorySearch）；③若不可达，回退 harness.handle 方案（client 侧 `host.call`，t3 原设计）——两条路二选一，不要两边都留。
- **附加（M1b）**：`typert` wire 命名：`@Remote('search')` + serviceKey `'memorySearch'` → 客户端 `remote.memorySearch.search` 的方法名/参数序列化与 `types.ts` 的 `{query,limit}` 一致性由运行时验证覆盖。

### M2【中 · 契约偏差】`limit` 上限 500 ≠ 契约 1..200

- **位置**：`src/index.ts:395`（`Math.min(Math.floor(payload.limit), 500)`）
- **问题**：ARCHITECTURE §6.1/§5.4 定为"limit 默认 100，范围 1–200（超出取 200）"；实现为 500。客户端发 60，不影响现状，但契约与实现不一致，且 500 会放大响应体积预算（§8 按 100 计）。
- **修复**：`Math.min(..., 200)`（一行）。

---

## 4. 低危/观察（L）

| 编号 | 位置 | 问题 | 建议 |
|---|---|---|---|
| L1 | `src/indexer.ts:83` | FTS 表名 `doc_search`，契约 §4.2 为 `ftsevents` | 改表名与注释一致（无外部依赖表名，一处替换）；或在 ADR 记录更名（推荐改实现） |
| L2 | `src/tokenizer.ts:67–73` | `buildFtsQuery` 已导出但**内部未使用**；indexer 自行 `tokenize(query).map('"'+t+'"').join(' ')`（含单字）——两条 FTS 串构造语义分叉（前者单字取舍、后者全含） | 统一为单一构造器：indexer 改用 `buildFtsQuery`；单字取舍定案为"全含"（当下 indexer 行为，召回更全、QA 允许） |
| L3 | `src/extract.ts:118–126` | `'13:input-message' + String(data?.id)` 在 `id/turn/step/callId` 缺失时生成 `...undefined` **伪锚点**（客户端跳转必失败且语义错误——应为不可定位） | 字段缺失时返回 `null`（与 §4.4「锚点键为 null 的事件可索引不可定位」一致） |
| L4 | `src/index.ts:210` | `rebuildSession` 每个会话 `readFrom(sessionId, 0)` 全量读原始日志取锚点——全量重建时 I/O 翻倍（288 s 基线×2） | 增量补齐路径改 `readFrom(max_seq+1)`（配合 H2 水印）；全量路径可接受但需在性能预算注明 |
| L5 | `src/indexer.ts:266–283` | 每 5000 行 COMMIT 拆事务——单会话 >5000 事件时"同事务先删后插"（§7-3）被拆散 | 罕见；可将 BATCH 提升至 ≥ 会话最大事件数或按会话边界提交；记录为已知限制 |
| L6 | `src/indexer.ts:91–105` | `hydrateCounts` 启动全表扫描 | 随 H2 的 session_state 物化后移除 |
| L7 | `src/indexer.ts:244–246` | `truncated = hits.length > limit`；契约 §5.4 为 `>= limit` | 边界统一为 `>=`（QA 用例 `limit:2` 在恰好 2 命中时语义不同） |
| L8 | `src/index.ts:389–424` | 错误码仅有 `E_NOT_READY/E_INTERNAL`；契约 §6.1 列 `E_EMPTY_QUERY/E_BAD_LIMIT`（空查询实现为 `ok:true + 空 hits`，`indexer.ts:175–177`） | 空查询→空结果是更友好的语义，建议 ADR 记录"空查询不报错"并删去文档中的 E_EMPTY_QUERY 条目；或将实现改为报错（二选一，保持唯一真相） |

---

## 5. 与 client-eng t7「待复核 8 项」逐项对照

| # | 复核项 | 复核结果（本审查） |
|---|---|---|
| 1 | JSON key camelCase、time 毫秒 | ✅ `indexer.ts:196–206` 读列名 snake_case 映射到 camelCase hits；`time` 为 epoch 毫秒（`Row.time` number） |
| 2 | anchorKey JSON null | ✅ `indexer.ts:237` `(row.anchor_key as string \| null) ?? null`；client 归一 '' |
| 3 | spans 非重叠且相对截断 text | ✅ `computeSpans` 合并重叠、`composeHit` 先截 4000 再算（§5.3） |
| 4 | 错误码枚举 | ⚠️ 仅 E_NOT_READY/E_INTERNAL；E_EMPTY_QUERY/E_BAD_LIMIT 未产生（见 L8/M2） |
| 5 | ready=true 在首次构建中 | ✅ `index.ts:431` `ready = servicesReady()`（services 在即在真），`building` 独立字段 |
| 6 | sessionTitle 升级非空 | ❌ **H1**：升级路径解析错误，标题恒为 id 前 8 位回退（非空但非真实标题） |
| 7 | truncated 语义 | ⚠️ `>` vs 契约 `>=`（L7，边界差异，QA 用例通过） |
| 8 | surface 选项默认 all | ✅ `indexer.ts:185` `options.surface ?? 'all'`；客户端不发即 all |

---

## 6. 结论与处置建议

**核心搜索链路（抽取/分词/两段式/spans/snippet/降级/纯 JSON/清理）审查通过**；功能侧两个真 bug（H1 标题、L3 伪锚点）+ 架构侧两个大项（H2 增量/重启模型、H3 并行化）达标要求：

1. **H1 + L3 + M2 + L7** 属常规修复，t11 必做（半小时内）。
2. **H2 + H3** 涉及"启动重建模型"重构（session_state 状态机 + 并行 worker），工作量中等；**与船长明确要求的 §8 三项缺二直接冲突**，建议：船长确认「本迭代实现 H2+H3」（推荐，A1/A3 验收随之达标）；或「本迭代接受 H2/H3 暂缓（启动全量+串行）并记录到 REVIEW.md 残余风险」——由船长拍板后 t11 执行。
3. **M1** 架构变更：本审查裁定**接受 @Remote 传输**（静态插件正确姿势），需：ADR-8 更新 ARCHITECTURE §6/§9/§6.6 + REVIEW-CHECKLIST A8/A10/I 相关项；并在 t9/t14 增加**运行时 RPC 冒烟**（面板真实搜索一次）。

---

## 7. 船长补充审查点 A：harness 注入路径（三级解析）——裁定：不存在也不需要

- **核实结果**：当前 `src/index.ts`（23:26 版）**没有任何 harness 代码**（全库 grep：仅 L11 注释一处），不存在"全局 harness → ctx.harness → ctx.get('harness')"三级解析；RPC 走 `@Remote` + `TypertRemoteService`（L23、L63）。
- **dsh 0.1.1 先例核验（源码级，非臆测）**：
  - Host 侧：`@deepseek-ai/dsh-goal/lib/index.js` L422 `_classSuper = TypertRemoteService`、L433–438 `@Remote("edit"|"pause"|"resume"|"complete"|"clear"|"create")`、L517 `super(ctx, "goals")` —— 与本插件 `MemorySearchRemoteService extends TypertRemoteService` + `@Remote('search'|'status'|'reindex')` + `super(ctx,'memorySearch')` **逐字同构**。
  - Client 侧：`@deepseek-ai/dsh-client-ui-goal/lib/client.js` L372–373 `inject ["remote","remote.goals"]`、L419 `ctx.remote.goals.edit(...)` —— 与本插件 `inject ['remote','remote.memorySearch']` + `ctx.remote.memorySearch.search(...)` **逐字同构**。
  - dsh-goal 是 web profile 内置生产插件（随 DSH 0.1.1 发布、日常运行）→ **该通道在运行时必然可达**。
- **裁定**：a) 不支持 harness.handle（动态 Cordis 插件专用通道，本插件是静态插件）；b) @Remote 即正确写法，A8.2 的运行时冒烟保留为低成本保险（预期通过）；c) 若未来要支持动态形态再议 harness —— 届时正确解析顺序是 `ctx.get('harness')`（服务化访问），**不采用** globalThis 全局变量。

## 8. 船长补充审查点 B：性能裁定（1M 外推 ≈590ms > 300ms 预算）

- **事实**：`indexer.ts:196–206` 的召回 SQL 为 `MATCH ? ORDER BY surface='current' DESC, time DESC, seq DESC LIMIT 300` —— SQLite 必须**先对全部匹配行排序再截断**；宽查询（如"记录"，CJK 单字/二元组膨胀下匹配数十万行）在 1M 规模外推 ≈590 ms（50k 实测 42 ms——排序代价随匹配集而非文档集增长）。阶段 2（300 候选 indexOf）与组件阶段均 <10 ms，瓶颈 100% 在 SQL 全量排序。
- **裁定：推荐 (b) 轻量优化（必做，~5 行改动）+ (a) 文档化接受为兜底线**：
  1. **去掉 SQL ORDER BY**（`indexer.ts:196–198/202–205`）：改为 `WHERE doc_search MATCH ? LIMIT ?`（surface 过滤分支同理保留 `AND surface = ?`）。FTS5 无 ORDER BY 时按默认 bm25 序扫描，可配合 LIMIT 提前截断；排序变为 **JS 侧对 ≤300 行** 排序（micro 级）。
  2. **JS 侧排序**（`indexer.ts:218–244` 阶段 2 前/后）：对 `rows` 按 `(surface==='current' ? 0 : 1) || time DESC || seq DESC` 排序后再验证/截断——语义与现状完全一致（current 优先 + 时间倒序），仅排序面从 O(全集) 降为 O(300)。
  3. **预期**：1M 外推 590 ms → 瓶颈变为 FTS5 匹配集扫描（无排序），预计回落到 <300 ms（bench 实测为准）；50k 实例 42 ms 不受影响。
  4. **surface 分区索引**（分 current/log-only 两张 FTS 表）：收益仅覆盖极限场景，且破坏单一表结构/迁移面大——**不做**，如优化后仍超预算再议。
  5. **文档化（a 兜底）**：ARCHITECTURE §8 增补——"50k 实测 42 ms（本部署档案 109 会话/49,595 文档达标）；1M 为理论上限，优化后以外推/bench 实测为准；超预算场景记录在 REVIEW.md"。
- **QA 联动**：`scripts/bench.mjs` 增加"无 ORDER BY + JS 排序"变体计时列；t9 以两个变体数字写入 REVIEW.md。

## 9. 更新后的待办（并入 §6）

| 项 | 处置 |
|---|---|
| H1 标题解析（index.ts:330–341；types.ts TitleObservation 已备好未用） | t11 必改 |
| H2 session_state 状态机（接口已声明未实现：types.ts SearchIndex 扩展 + indexer.ts 零实现；启动全量、reconcile ①③、续建） | 船长裁决后 t11（或删声明+记录残余风险） |
| H3 并行化（无 Promise.all/worker） | 随 H2 同判 |
| M2 limit 500→200（index.ts:394） | t11 必改 |
| §8 性能优化（去 SQL ORDER BY + JS 排序） | t11 必改（新增自 §8 裁定） |
| L1/L2/L3/L7 | t11 必改（原名同） |
| M1/A8.2（@Remote 已裁定正确，运行时冒烟） | t9/t14 冒烟 |

---

## 10. 审查意见核销状态（host-eng 对齐轮后复核，当前代码）

宿主已按定稿契约实现，逐项复核（tsc/vitest 165 通过/12 跳过）：

| 项 | 状态 | 证据（当前 src） |
|---|---|---|
| H1 标题解析 | ✅ 已修 | `index.ts:90` 使用 `observation.value?.title?.title`（TitleObservation） |
| H2 增量模型 | ✅ 已修 | session_state 全生命周期（`indexer.ts:137-142` select/upsert-on-conflict/delete；max_seq/dirty 同事务）+ **四个扩展方法双实现**（sqlite+memory：sessionState/markSessionDirty/clearSessionDirty/listSessionIds，`indexer.ts:403-426`；QA 2 个单测：dirty 跨 close/reopen 持久化、rebuild 归 0、removeSession 清除）；启动 `startup()` 空库 rebuildAll / 非空库 reconcile；reconcile 增量 readFrom(max_seq+1)；断点续建成立 |
| H3 并行化 | ✅ 已修 | worker 池并发（env `DSH_MEMORY_SEARCH_REINDEX_CONCURRENCY`，默认 4，clamp 1..8） |
| M1/@Remote | ✅ 定论 | ADR-8（dsh-goal 先例验证）；A8.2 运行时冒烟待 t9/t14 |
| M2 limit | ✅ 已修 | `MAX_SEARCH_LIMIT = 200`（types.ts:170；index.ts:548） |
| L1 表名 | ✅ 已修 | `ftsevents`（indexer.ts:93,145-146；doc_search 无残留） |
| L2 buildFtsQuery | ✅ 已修 | indexer 查询路径统一 `buildFtsQuery`（indexer.ts:26,230）；单字取舍定稿 ADR-10 终稿：去单字为主+空集回退（待补回退一行，见 §11-附） |
| L3 伪锚点 | ✅ 已修 | `anchorKeyFor` 缺字段返回 null（extract.ts） |
| L7 truncated | ✅ 已修 | `命中数 >= limit`（indexer.ts:284） |
| L6 hydrateCounts | ✅ 已修 | session_state 物化计数（docs 列）+ `docCountBySession` 内存计数（`indexer.ts:186-217`）移除热路径全表扫描 |
| ADR-9/10 文档 | ✅ 已同步 | 空查询/错误码/limit/表名/buildFtsQuery 语义落 ARCHITECTURE + CHECKLIST（A19/A20） |
| 列名裁定 | ✅ 定稿 | `built_at`（QA 契约 builtAt 锁定；ARCHITECTURE §4.2/CHECKLIST A4 已同步） |

**剩余待办**：A8.2 运行时 RPC 冒烟（t9/t14）；bench 性能优化变体（去 SQL ORDER BY + JS 排序 ≤300 行）实测列；其余审查项全部核销。

---

## 11. 补：建库性能回归 — refreshState O(N²)（QA bench 实测 100k=73.92s vs 基线 3.64s）

- **根因（已定位到 SQL 层）**：`indexer.ts:150–151` 为每个会话准备了 `COUNT(*) WHERE session_id=?` 与 `MAX(seq) WHERE session_id=?` 两条聚合；FTS5 虚拟表的 `session_id` 是 **UNINDEXED 列、无二级索引**，`WHERE session_id=?` 即全表扫描 → 每次 `refreshState()` = 2×全表扫描；而批量 upsert 后在**受影响的每个会话**（100k 记录 → 100k 次会话级 refresh，L513 循环内逐记录调用）执行 → **O(记录数 × 全表行数)**，100k≈74s。
- **对比**：旧 hydrateCounts 方案是**一次性**全表扫描（O(N)，被作为 L6 移除）——回归是把"O(N) 一次"换成了"O(N) 每次"。session_state 物化方向正确，但**热路径重聚合**实现错误。
- **修复处方（indexer.ts，~30 行）**：
  1. **热路径零聚合**：内存维护 `maxSeqBySession`（已有）+ 新增 `docsBySession`；`upsertOne` 中对新 seq 增计数（docs+1、maxSeq 更新），`deleteOne/removeSession/rebuild 删除` 时递减/删除——全部 O(1)。
  2. **refreshState 改为参数化**：`refreshState(sessionId, {maxSeq, docs})` 接收内存/重建集计算值；**删除 countDocsOf/maxSeqOf 两条 prepared 聚合**（或仅留一次校验路径，禁止热路径）。
  3. **rebuild 路径**：重建会话的 max/docs 直接从该会话 records 数组计算（O(记录数)，无 SQL）；语句"先删后插"结构不变。
  4. **materializeStateOnce**（兼容旧库）改为**单次 GROUP BY**：`SELECT session_id, MAX(seq) m, COUNT(*) c FROM ftsevents GROUP BY session_id`（1 次全表扫描，启动一次可接受）。
  5. session_state 行内 `docs/max_seq` 与 ftsevents 变更同事务（现有 insertState ON CONFLICT 结构复用）。
- **预期**：100k 建库回到 ~3.6s 基线（1M 外推 <60s 恢复成立）；查询路径不受影响（p95 2.3–6.9ms 保持）。
- **归属**：indexer.ts → host-eng；QA 以 bench --impl 复测（建库计时 + 数据量与 session_state 一致断言）。
- **验证点**：新增/复现用例——批量 upsert 后 `session_state.docs` 与 `status().indexedDocs` 一致；rebuild 后 max_seq 正确；`removeSession` 后计数归零。

---

## 12. 封板核销（QA 终态数字 · 20260825）

| 项 | 终态 |
|---|---|
| A1' 建库（写入侧） | 100k/1000 会话 seed：**4.02s**（1M ≈40.2s ✅ <60s）——docCountBySession 内存计数修复后回归消除 |
| A2 查询 | p95 **2.0–5.6ms**（1M ≈56.4ms ✅ <300ms）；未命中 0/100；双变体实测：30k 中文短语 A(SQL ORDER BY) 11.5ms vs B(JS 排序) 2.0ms、单关键词 18.5 vs 3.0、英文 8.0 vs 1.7——§8 性能裁定（b 轻量优化）验证成立 |
| 套件 | tsc 双端 0 错；vitest **165 通过 / 12 跳过 / 0 失败**（含 H1×4、H2×2 等新增） |
| A8.2 运行时 RPC 冒烟 | 归 t14 真实项（唯一未验证点：gateway 运行时绑定；@Remote 通道+装饰器手动应用协议已在 lib 产物导入验证） |

**后端审查全部关闭**：H1–H3、M1/M2、L1–L7、ADR-1..11 与 QA 契约逐项一致；REVIEW.md §2 已录终态数字。
