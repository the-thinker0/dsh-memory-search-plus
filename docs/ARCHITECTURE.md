# dsh-memory-search-plus — 架构文档（Architecture）

> 版本：0.1（架构基线，供实现与审查对照）
> 状态：REVIEW BASELINE（实现应以本文为准；与本文件冲突处以本文为准，并记入 REVIEW-architect.md）
> 作者：architect（团队：dsh-memory-search-plus）
> 关联任务：t1（本文）、t2（Host 实现）、t3（Client 实现）、t5（测试）、t6（架构审查）
> 仓库：<https://github.com/the-thinker0/dsh-memory-search-plus>（发布名 `dsh-memory-search-plus`）

**English abstract（对照摘要）**: dsh-memory-search-plus is a local-only, cross-session full-text search plugin for dsh chat histories. Because the platform's built-in FTS5 (`unicode61`) tokenizes a whole CJK run as a single token, Chinese substring search fails — the plugin therefore maintains its **own SQLite FTS5 index with a pre-tokenized `tokens` column** (Intl.Segmenter words + CJK bigrams + CJK single chars), and runs a **two-stage query**: FTS fuzzy recall (time-desc, topN) then exact `indexOf` verification with highlight spans. Incremental updates ride the `session/event` feed; compaction checkpoints trigger per-session rebuilds; a 5-minute reconcile keeps the index convergent. If `node:sqlite` is unavailable, the plugin degrades to an in-memory index, staying loadable and searchable.

---

## 0. 概述与验收目标（Overview & Acceptance）

**一句话**：为 dsh Web 提供 ChatGPT/VSCode 风格的全本地、跨会话聊天记录全文搜索——精确到单条消息、可点击跳转并高亮。

**目标（Goals）**

| # | 目标 | 验收标准（Acceptance） |
|---|------|------------------------|
| A1 | 首次全量索引 | 10 000 会话 / 100 万条消息 < 60 s（单机、磁盘 WAL、冷启动） |
| A2 | 查询延迟 | 典型查询（召回 300 候选、返回 ≤100 命中）p95 < 300 ms |
| A3 | 增量 | 增量路径只改动变化部分；重启后不重复整库重建 |
| A4 | 隐私 | 数据全部本地（`DSH_HOME` 下 SQLite），零网络、零遥测、不持久化会话标题 |
| A5 | 搜索语义 | 中/英/大小写/多关键词（AND）/短语/子串命中；结果按事件时间降序、按会话分组 |
| A6 | 消息级定位 | 命中可跳转到会话内精确消息并高亮（锚点 + 文本 <mark>） |

**非目标（Non-Goals）**：不使用/不依赖平台自带 `sessionQuery.searchSessions/searchEvents`（本部署已因 `SESSION_QUERY_SEARCH_DISABLED` 禁用，且其 CJK 分词不可用）；不做侧边栏条件过滤/表单；不做云同步；不做语义向量检索；不做跨会话聚合统计。

**核心事实（已实测验证，直接采用）**：

| 事实 | 说明 |
|------|------|
| 运行时 | DSH 0.1.1-rc.2；宿主 Node 22.23.2（`node:sqlite` `DatabaseSync` + FTS5 可用，仅 `ExperimentalWarning`）；安装 `dsh plugin --profile web add <pkg>` |
| 平台内置搜索 | 本部署 `sessionQuery.searchSessions` 抛 `SESSION_QUERY_SEARCH_DISABLED`（openAt: never，内置 FTS 被**禁用**）→ **自建索引是唯一搜索方案，不做平台回退**（§9）；且即便启用，其 unicode61 分词把整段 CJK 视为单 token、中文子串搜索失效——双重理由 |
| `listSessions()` | `SessionRecord[]`，形状 `{header:{version,id,createdAt,cwd,parentSession,origin,delegationDepth,agentPreset}, live, persisted}`；**sessionId 取 `record.header.id`**，新→旧 |
| `filterEvents(sessionId, [])` | 返回 `[{sessionId,seq,type,time,surface,text}]`，实测类型覆盖 `user/message`、`assistant/message`、`tool/call`、`tool/result`；dsh 已按当前/被替换 surface 分类；**会话重建的事实源** |
| `readTitleSnapshots(ids)` | 返回 `[{sessionId, status:'fulfilled'|'rejected', value?: {session, title?: {title,messageSeqs,source,eventSeq,updatedAt}}}]`；标题必须**按 status 逐项解析**（见 §5.4），不持久化 |

---

## 1. 术语（Glossary）

| 术语 | 含义 |
|------|------|
| 事件（event） | `session/event` 馈送中的一条原始日志：`{type, seq, time, data}`，`seq` 会话内单调递增 |
| 抽取文本（text） | `extract.ts` 从事件提炼的可搜索语义文本（复刻 dsh `extractSessionEventText`） |
| 锚点键（anchorKey） | 消息在会话 UI 中的稳定定位键（见 §4.4），可用于 `data-chat-anchor-key` 查找 |
| 文档（doc） | 索引中的一行：预分词 tokens + 原文 text + 元数据 |
| 二段式搜索 | 阶段1 FTS 模糊召回 → 阶段2 `indexOf` 精确校验 |
| 复核（reconcile） | 对照数据源修正索引偏差（新增/补齐/删除/重建） |
| 压缩检查点 | `user/message` 且 `data.source.kind==='plugin' && data.source.plugin==='compact'` 的事件，表示会话 surface 被替换 |
| 内置搜索禁用 | 本部署 `sessionQuery.searchSessions` 抛 `SESSION_QUERY_SEARCH_DISABLED`（openAt: never）——自建索引是唯一搜索路径 |
| 降级模式 | `node:sqlite` 不可用时的内存索引后备（degraded） |

---

## 2. 总体架构与数据流（Data Flow）

```
┌────────────────────────── 写路径（Incremental Write） ──────────────────────────┐
│                                                                                │
│  sessionPersistence/session.live ──append──▶ session/event(session, event)      │
│                                                    │ (commit 后馈送)             │
│                                                    ▼                            │
│                                    indexer.append(event)                        │
│                                    ├─ 压缩检查点? ──yes──▶ 标记 dirty → 整会话重建│
│                                    └─ 否则: extract → tokenize ──debounce 300ms──│
│                                                    ▼                            │
│                                     FTS5 INSERT (事务) + session_state.max_seq  │
└────────────────────────────────────────────────────────────────────────────────┘

┌────────────────────────── 读路径（Query） ──────────────────────────────────────┐
│                                                                                │
│  Client 搜索框 (input) ──debounce 300ms──▶ host.call('memory-search/search')   │
│                                                   │                            │
│  Host: validate → tokenize(q) → 阶段1 FTS MATCH                                  │
│         (surface='current' 优先, time DESC, LIMIT 300)                          │
│                  → 阶段2 精确校验 indexOf + spans + snippet(截断text上)          │
│                  → readTitleSnapshots(unique sessionIds) → 按 time DESC         │
│                  ──▶ { ok, hits, truncated } (纯 JSON)                          │
│                                                   │                            │
│  Client: 按会话分组渲染 → 点击命中 → sessions.open → loadOlder 循环找锚点         │
│          → scrollIntoView + 行闪烁 + 文本 <mark> 高亮                            │
└────────────────────────────────────────────────────────────────────────────────┘

┌────────────────────────── 维护路径（Maintenance） ─────────────────────────────┐
│  启动: openDB → ensureSchema → (空库? 全量重建 : 增量复核)                        │
│  每 5 min: ctx.setInterval → reconcile (抽查 seq 偏差, 补齐/删除孤儿)              │
│  session/disposed ──▶ 删除该会话全部文档                                          │
│  memory-search/reindex ──▶ 异步全量重建 (status.building=true)                   │
└────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 模块划分与文件归属（Module Layout）

### 3.1 Host 侧（Node，产物 `lib/index.js`，普通 ESM）

| 文件 | 职责 | 依赖/方向 | 备注 |
|------|------|-----------|------|
| `src/types.ts` | 全部 RPC 请求/响应/错误类型、事件类型常量、role/surface 枚举；**只含纯 JSON 类型** | 无 | 契约的唯一事实源 |
| `src/extract.ts` | `extractText(event)`（复刻 dsh 语义）、`anchorKeyFor(event)`、`roleOf(type)`、`buildDoc(event, sessionId)`；纯函数 | 无 IO | 见 §4.4 |
| `src/tokenizer.ts` | `tokenize(text): string[]`（Intl.Segmenter + 英文/数字 + CJK 二元组 + CJK 单字）、`queryToFts(tokens)`（引号包裹 + AND）；缓存 Segmenter | 无 IO | 见 §4.3 |
| `src/indexer.ts` | `SqliteIndexer`（openDB/schema/事务插入/删会话/重建/watermark/reconcile）与 `MemoryIndexer`（降级后备），共同接口 `IndexBackend`；`createIndexBackend()` 工厂（try/catch 包裹 `node:sqlite`） | 依赖 `extract`/`tokenizer` | 见 §4/§7 |
| `src/search.ts` | 二段式搜索：`recallStage1(backend, tokens)`、`verifyStage2(doc, q)`、`computeSpans(text, q, tokens)`、`buildSnippet(text, spans)`、`search(query, limit)`；纯函数尽量可独立测试 | 依赖 `tokenizer`/`types` | 见 §5 |
| `src/index.ts` | 插件入口 `{name:'memory-search', inject:[], apply(ctx)}`：获取可选服务、注册 `harness.handle` 三个 JSON 方法、监听 `session/event`/`session/disposed`、启动与 5 分钟 timer、降级选择、`ctx.effect` 清理 | 依赖以上全部 | 见 §6/§9/§11 |

### 3.2 Client 侧（浏览器，产物 `lib/client.js`，`window.__ModuleLoader__.load` 包装）

| 文件 | 职责 |
|------|------|
| `src/client.tsx`（或 `src/client/index.tsx`） | 插件入口：注册 `sidebar.footer.action` 搜索 pill、`shell.overlay` 结果面板、`Ctrl/Cmd+Shift+F` 快捷键、`locale.register('memorySearch', {zh,en})`；侧边栏"物理搬移"逻辑（见 t3/§6.3） |
| `src/client/SearchOverlay.tsx` | 面板：输入框（自动 focus）、角色筛选 chips、结果计数、按会话分组列表、状态（搜索中/未找到/错误/索引初始化中） |
| `src/client/HitCard.tsx` | 单条命中：角色 badge、时间、摘要渲染（spans→`<mark>`）、"N 处匹配" |
| `src/client/useMessageJump.ts` | 点击命中跳转：`sessions.open` → `loadOlder` 循环 → 轮询 `[data-chat-anchor-key]` → scroll → 行闪烁 + 文本 `<mark>`（TreeWalker）+ 压缩替换 toast + 卸载清理 |
| `src/styles.ts` | 手动 `<style>` 标签（`data-plugin-css='memory-search-plus'`），只引用 dsh CSS 变量 |
| `src/invariant.ts` | 锚点解析/滚动常量与公共小工具 |

### 3.3 依赖边界规则

- **Host 从不 import Client**；Client 只经 `host.call('memory-search/*')` 与 Host 通信。
- **RPC 只传纯 JSON**：任何 Service/Session 对象不得进入参数、响应或日志对象（禁止对 live 对象 `JSON.stringify`/`structuredClone`/整体枚举；只读所需叶子字段）。
- **Host 服务一律可选**：`ctx.get('sessionQuery')`、`ctx.get('sessionPersistence')`，判 `undefined` 并按 §9 降级。

---

## 4. 索引设计（Index Design）

### 4.1 数据库文件与 PRAGMA

- 路径：`${process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')}/storages/memory-search/index.db`（`mkdir -p recursive`）。
- 单进程写者假设：`DatabaseSync` 独占打开；若二次实例打开失败 → 降级内存模式并 `console.warn`。
- `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA user_version=1;`
- schema 版本双重记录：`PRAGMA user_version` + `meta` 表 `schema_version`（迁移入口，未来 v2/v3 兼容）。
- 索引是**可重建缓存**：损坏时允许备份重建（见 §9），不做数据承诺。

### 4.2 Schema（v1）—— **契约（Contract）**

```sql
-- 搜索正文：预分词 tokens + 原文 + 元数据（全部非全文列 UNINDEXED）
CREATE VIRTUAL TABLE IF NOT EXISTS ftsevents USING fts5(
  tokens,                          -- 预分词串（空格分隔，小写规范化）
  text UNINDEXED,                  -- 抽取原文（截断策略见 §5.3）
  session_id UNINDEXED,
  seq UNINDEXED,
  type UNINDEXED,                  -- 原始事件类型，如 'user/message'
  time UNINDEXED,                  -- 事件毫秒时间戳（number）
  surface UNINDEXED,               -- dsh surface 分类：'current' | 'replaced' | 'log-only'
  anchor_key UNINDEXED             -- 可定位消息的锚点键；不可定位为 NULL
);

-- 会话级进度与水印（持久化，跨重启增量只更变化部分的关键）
CREATE TABLE IF NOT EXISTS session_state (
  session_id  TEXT PRIMARY KEY,
  max_seq     INTEGER NOT NULL DEFAULT -1,  -- 已索引的最大原始 seq；-1=新建未索引
  dirty       INTEGER NOT NULL DEFAULT 0,   -- 1=需要整会话重建（压缩检查点/异常）
  rebuilt_at  INTEGER NOT NULL DEFAULT 0
);

-- 元信息 KV
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- meta 键：schema_version、built_at、last_reconcile_at
```

**契约规则（Rows 均为行为契约，实现不得偏离）**：

1. 每个可抽取事件 = 一行 ftsevents；`extractText` 返回空串的事件**不索引**（结构性事件如 `step/start`、`assistant/chunk`、`turn/start`、`request/header` 与空文本跳过）。
2. 同一会话内 `(seq, surface)` 视为唯一键；重建/去重时 `surface='current'` 优先，其他版本保留（客户端可显示"已替换"）。
3. 插入/删除**必须同步更新** `session_state.max_seq`（插入取事件 seq；整会话重建后取重建源的最大 seq；删会话则删除行）。
4. 全量重建 = 事务分批（建议每批 500 ~ 1000 行），每批之间 `await setImmediate` 让出事件循环。
5. FTS5 删除语义：**先收集 rowid 再逐条 DELETE**（`SELECT rowid FROM ftsevents WHERE session_id = ?` → `DELETE FROM ftsevents WHERE rowid = ?`），同一事务内完成；性能受限时可引入 `(session_id, seq) → rowid` 映射表（实现细节，非契约）。

### 4.3 分词策略（tokenizer.ts）—— **契约**

```
tokenize(text: string): string[]
  1. 空串 → []
  2. Intl.Segmenter('zh', {granularity:'word'}) 对整串分段：
     - 中文词片段 → 原样保留（中文词，如 "查找"、"聊天记录"）
     - 英文/数字片段 → 按 /[\p{L}]+|\p{N}+/ 切分后 toLowerCase()（大小写规范化）
  3. CJK 二元组：相邻两个 CJK 字符组成 bigram 加入（如 "聊天记录" → "聊天"、"天记"、"记录"）
  4. CJK 单字：每个 CJK 字符单独加入（保证单字查询与短词 recall）
  5. 去重（按出现顺序去重），返回
```

- 中文词来自 Segmenter；bigram/单字是**召回冗余**，保证 substring 级命中（"聊天记录" 命中 "查找聊天记录"）。
- 查询侧使用**同一函数**；FTS 查询串构造：`tokens.map(t => '"' + t + '"').join(' AND ')`——引号包裹规避 FTS 元字符（`" * ^ : ( )` 等），token 集合只含 `[\p{L}\p{N}]` 所以天然无引号；英文 token 已小写，与索引一致。
- token 数量上限：查询取前 32 个（防极端长查询）；空 token 列表 = 空查询（阶段1 直接返回 0 候选；错误码 `E_EMPTY_QUERY` 由上层拒绝）。
- 单字 CJK 查询（如 "聊"）：token 为 "聊"，FTS `"聊"` 直接命中单字词项；无需 LIKE 兜底。

### 4.4 文本抽取与锚点（extract.ts）—— **契约**

复刻 dsh `@deepseek-ai/dsh-session-query` 的 `extractSessionEventText` 语义（可直接 import 复用，若打包可用；否则本地复刻，语义必须逐条一致）：

| 事件 type | 抽取文本 | 锚点键 | role |
|-----------|----------|--------|------|
| `user/message` | `contentText(data.content)` | `"13:input-message" + String(data.id)` | `user` |
| `assistant/message` | `contentText(data.message.content)` | `"14:assistant-step" + String(data.turn) + ":" + String(data.step)` | `assistant` |
| `tool/call` | `joinText([data.name, data.arguments])` | `"9:tool-call" + String(data.callId)` | `tool` |
| `tool/result` | `joinText([contentText(data.message.content), data.error?.name ?? "", data.error?.code ?? ""])` | `"9:tool-call" + String(data.message.source.callId)` | `tool` |
| `todo/write` | `joinText(data.todos.flatMap(t => [t.status, t.content]))` | `null` | `other` |
| `turn/end` | 仅 `reason.kind === 'error'`：`joinText(["error", reason.error.message])`；其余 `""` | `null` | `other` |
| `turn/start`/`step/start`/`step/end`/`assistant/chunk`/`request/header`/其他 | `""`（跳过，不索引） | `null` | — |

**内容块（contentText）**：`blocks.flatMap`：`text → [block.text]`；`reasoning → []`（不索引）；`tool-call → [block.name, block.arguments]`；`tool-result → block.content.flatMap(递归)`。
**joinText**：`parts.map(p => String(p).trim()).filter(Boolean).join("\n")`；结果为空串 → 跳过该事件。
**锚点键公式**：`${kind.length}:${kind}${id}`——如 `user/message` 的 kind 为 `input-message`（13 字符），`assistant/message` 的 kind 为 `assistant-step`（14 字符），`tool/*` 的 kind 为 `tool-call`（9 字符）。**锚点键为 null 的事件仍可索引、可展示，但客户端不提供跳转**。
**role 映射**：`user/*`→`user`；`assistant/*`→`assistant`；`tool/*`→`tool`；其余→`other`。

---

## 5. 搜索管线（Search Pipeline）—— **契约**

### 5.1 阶段 1：FTS 模糊召回（recall）

```
SELECT rowid, text, session_id, seq, type, time, surface, anchor_key
FROM ftsevents
WHERE ftsevents MATCH ?              -- '"tok1" AND "tok2" ...'（queryToFts 输出）
ORDER BY (surface = 'current') DESC, time DESC
LIMIT 300;
```

- `surface='current'` 优先**仅用于召回优先级**（新旧 surface 同批候选，被替换 surface 的命中靠后，物理一致性由后续校验保证），**最终排序不受 surface 影响**。
- 候选上限 300（常量 `RECALL_LIMIT`），控制阶段 2 成本。
- 召回 0 行 → 直接返回空结果（无需阶段 2）。

### 5.2 阶段 2：精确校验 + spans + snippet（verify）

对每个候选：

1. 定义 `q` = 用户输入 `trim()` 后的串；`tokens` = `tokenize(q)`。
2. **校验规则 V**（按序）：
   - V-primary：`text.toLowerCase().includes(q.toLowerCase())`（短语/连续子串，中文 "聊天记录" 命中 "查找聊天记录"）；
   - V-fallback（仅当 `q` 含空白，多关键词场景）：`tokens.every(t => text.toLowerCase().includes(t.toLowerCase()))`（AND 语义）。
   - 均不通过 → 该候选丢弃（FTS 召回是模糊的，这里是精确闸门）。
3. **spans**：`[start, end)` 字符偏移，**相对响应中的 `text` 字段**（即截断后的 text，见 §5.3），非重叠：
   - V-primary：所有 `q_lc` 的不重叠出现位置（指针依次 `indexOf(q_lc, from)`）；
   - V-fallback：每个 token 的不重叠出现集合，全部收集后按 start 排序，**合并重叠区间**（`next.start < prev.end`），相邻不合并。
4. **snippet**：以首个 span 为中心的窗口 `start = max(0, firstSpanStart - 120)`、`end = min(text.length, firstSpanEnd + 120)`，`text.slice(start, end)`；**契约保证 `snippetStart = start`，即 snippet 是 text 在 `[snippetStart, snippetStart + snippet.length)` 的子串**（客户端可精确映射 spans→snippet 高亮；若实现未提供 `snippetStart`，客户端按 t3 规定从 text+spans 自行截取渲染，两者是同一窗口公式）。
5. **matchCount**：全 text（截断前语义：见 §5.3）中 V 路径的总出现次数（V-primary 用 q_lc 计数；V-fallback 用各 token 计数之和）；仅用于 "N 处匹配" 提示。
6. 命中保留字段：`{sessionId, sessionTitle, seq, type, role, time, anchorKey, text, snippet, snippetStart?, surface?, spans, matchCount}`（`snippetStart`/`surface` 为架构增补字段，见 §6.6 ADR；其余为既定契约）。

### 5.3 text 截断与偏移一致性（**契约**）

- 入库 text 为完整抽取文本；响应中 `text` 截断为前 `MAX_TEXT_CHARS = 4000` 字符：`textRes = text.slice(0, 4000)`。
- **所有偏移（spans、snippetStart）一律相对 `textRes`（截断后）计算**；匹配完全落在 4000 之后时该命中 spans 为空、`matchCount` 仍为全文本计数（客户端显示 "N 处匹配" 但无高亮）。
- 不因截断丢命中（阶段 2 校验在截断前全文本执行，spans 计算在截断文本上做交集）。

### 5.4 排序、分组与标题（**契约**）

- 命中列表按 `time DESC`，同 `time` 按 `seq DESC`（A5）。
- 响应为**扁平命中数组**（`hits`），分组由 Client 完成（按 sessionId 分组，组内按 time DESC，组间以组内最大 time DESC）。
- 标题**查询时**取：`sessionQuery.readTitleSnapshots(uniqueSessionIds)`（实测返回 `[{sessionId, status, value}]` 数组）→ 解析规则：`status === 'fulfilled' && value.title?.title ? value.title.title : sessionId.slice(0, 8)`（未 fulfilled、被 rejected 或 title 缺失（无标题事件）→ 回退 id 前 8 位）；**不持久化**（隐私 A4）。
- `truncated = hits.length >= limit`；`limit` 默认 100，范围 1–200（超出取 200）。

---

## 6. RPC 契约（JSON Methods）—— **契约**

Host 经 `harness.handle(method, handler)` 注册（纯 JSON 往返），Client 经 `host.call(method, args)` 调用。

### 6.1 `memory-search/search`

```ts
// Request
{ query: string; limit?: number }        // query 非空 ≤512 字符；limit 默认 100，1..200

// Response (ok)
{
  ok: true,
  truncated: boolean,
  hits: Array<{
    sessionId: string;
    sessionTitle: string;      // 查询时 readTitleSnapshots；回退 id 前 8 位
    seq: number;
    type: string;              // 原始事件类型 'user/message' | ...
    role: 'user' | 'assistant' | 'tool' | 'other';
    time: number;              // 毫秒时间戳
    anchorKey: string | null;  // null = 不可定位（仍可展示）
    text: string;              // ≤4000 字符（截断后）
    snippet: string;           // 首匹配中心窗口；text 的 [snippetStart, snippetStart+len) 子串
    snippetStart: number;      // snippet 在 text 中的起始偏移（架构增补，见 §6.6）
    surface: string;           // 'current' | 'replaced' | 'log-only'（架构增补，见 §6.6）
    spans: Array<[number, number]>;   // [start,end) 相对 text（§5.3 截断后），非重叠
    matchCount: number;        // 全文本总出现次数（提示用）
  }>
}

// Response (error)
{ ok: false, error: { code: 'E_*', message: string } }
```

错误码：`E_EMPTY_QUERY`（query 空/超长）、`E_BAD_LIMIT`、`E_NOT_READY`（索引未就绪，见 §9）、`E_INTERNAL`（数据库异常；message 可含细节，不泄漏 live 对象）。

### 6.2 `memory-search/status`

```ts
// Request: {}
// Response:
{ ok: true, ready: boolean, indexedSessions: number, indexedDocs: number,
  building: boolean, degraded: boolean }
// 错误同 search（E_INTERNAL || E_NOT_READY ⊆ ready=false）
```

- `ready`：索引后端可用且已成功打开（即使首次构建中也为 true；服务缺失时为 false）。
- `building`：首建或 reindex 进行中（查询仍可用旧数据）。
- `degraded`：当前为内存降级模式（§9）。

### 6.3 `memory-search/reindex`

```ts
// Request: {}
// Response: { ok: true, started: boolean }   // started=false 表示已在重建中
// 触发异步全量重建；building=true；失败置 degraded 并 console.warn
```

### 6.4 方法注册与插件标识

- Host 插件导出：`{ name: 'memory-search', inject: [], apply(ctx) }`（`name` 必须与 `cordis.patch.yml` 行 `id: memory-search` 一致——已验证参考插件 `dsh-conversation-landmarks` 同构）。
- 服务为空时方法仍可注册：search/status 正常返回错误/状态，不抛异常。

### 6.5 Client 交互契约（与 Host 无关的本地行为）

- 搜索输入 debounce 300 ms；同一时刻只保留一个进行中请求（旧请求丢弃/忽略）。
- 打开方式：侧边栏 pill 点击 / `Ctrl|Cmd+Shift+F`；关闭：右上角按钮 / Esc。
- 点击跳转（`useMessageJump`）：`sessions.open(sessionId)` → 若 `binding(id)?.session` 已绑定则复用；`loadOlder()` 循环直到 `chat.nodes.get(anchorKey)` 出现或 `hasMore=false`；轮询 `[data-chat-anchor-key]`（最多 8 帧）；`scrollTop += anchorRect.top - scrollportRect.top`；行闪烁 1.2 s（`data-mhsp-target`）+ 文本 `<mark class="mhsp-textmark">` 2.5 s 还原；锚点不存在（被压缩/替换）→ toast "目标消息已被压缩替换，已定位到会话"。

### 6.6 架构决策记录（ADR，相对共享事实的增补）

| ADR | 决策 | 理由 |
|-----|------|------|
| ADR-1 | 响应增加 `snippetStart` | "spans 是原 text 偏移"但客户端又要渲染 snippet，无起点偏移则映射不唯一（重复子串歧义）；一个字段使映射精确 |
| ADR-2 | 响应增加 `surface` | 已入库字段，供"已替换"徽标与调试；不影响既定字段 |
| ADR-3 | 新增 `session_state` 持久化表 | A3"重启后不重复整库重建"要求持久水印；内存 watermark 无法满足跨重启增量 |
| ADR-4 | 多关键词 V-fallback AND 校验 | 阶段2 单一 `indexOf(q)` 会拒绝"聊天 记录"这类空白分隔查询，与 A5 多关键词矛盾 |
| ADR-5 | schema 版本 = `user_version` + `meta.schema_version` 双写 | 迁移可编程化 |

---

## 7. 增量索引与一致性（Incremental Consistency）—— **契约**

| 触发 | 行为 |
|------|------|
| `session/event(session, event)`（commit 后馈送） | `indexer.append(sessionId, event)`：先判定压缩检查点（`type==='user/message' && data.source?.kind==='plugin' && data.source?.plugin==='compact'`），命中 → `session_state.dirty=1` 并**异步整会话重建**（`filterEvents(sessionId, [])` 全量重建该会话）；否则：`extract → tokenize → INSERT`（附 anchor/role/surface），更新 `max_seq`。写入按 debounce 300 ms 批量（事务），事件循环不被单条阻塞 |
| `session/disposed(session)` | 删除该会话全部 ftsevents 行 + `session_state` 行；`indexedSessions/indexedDocs` 相应回调 |
| `session/created` | 仅登记 `session_state` 占位行（max_seq=-1），不预抽取 |
| 插件启动（apply） | `openDB → ensureSchema →` 空库（无任何 ftsevents 行且无 built_at）则**全量重建**：`sessionQuery.listSessions()` → 逐会话（**`sessionId = record.header.id`**）`filterEvents(sessionId, [])` → 事务分批插入；非空库 → **增量复核**（见下） |
| 后台 reconcile（启动后 5 min 周期，`ctx.setInterval`） | 对 `listSessions()`（会话 id 取 `header.id`）：① 会话在 DB 缺失 → 索引整会话；② 会话在 DB 但 `session_state.dirty=1` → 整会话重建；③ `max_seq` 与数据源不一致 → 从 `sessionPersistence.readFrom(sessionId, max_seq+1)` 补齐（逐条 extract；以返回 meta/事件推进 max_seq；无法判定时退化为整会话重建）；④ DB 有而源列表无（孤儿）→ 删除。每周期处理上限 20 个会话防长阻塞；dirty/缺口留到下一周期 |

**一致性规则**：

1. 事件馈送是事实源；`filterEvents` 是会话重建事实源；二者不一致时以重建为准。
2. 单实例内所有 DB 操作串行（同一 `DatabaseSync` 连接，同步 API）；读（search）与写共享同一连接，搜索路径无缓存一致性窗口之外的问题（SQLite 单连接自刷新）。
3. 重建过程中搜索不排空：旧行保留至新行提交（重建 = 同事务内先删后插；中途崩溃则下次 reconcile 见 dirty 重做——**崩溃安全**：要么完整重建，要么脏标记仍在）。
4. `session_state.max_seq` 与 ftsevents 行同事务更新（崩溃时不出现"有行无水印"）。

---

## 8. 性能预算（Performance Budget）

| 场景 | 预算 | 测量 |
|------|------|------|
| A1 全量建库 10000 会话/1M 消息（10 万条规模外推） | **< 60 s**（≥ 16.7k 事件/s） | `scripts/bench.mjs`（10 万条：目标 < 8 s，含 extract+tokenize+事务插入） |
| A2 查询 p95（1M doc，召回 300，limit 100） | **< 300 ms**（典型 < 100 ms） | bench：中文短语/英文/多关键词各 100 次 |
| 增量单事件摊薄 | < 1 ms（debounce 批量后） | 10 万增量事件计时 |
| 单会话重建（≤ 数千事件） | < 1 s | 单元测试计时 |
| 响应传输 | hits 总 text ≤ 4000×100 = 400 KB 上限（snippet 远小于） | — |

**预算分解**：阶段1 FTS MATCH（索引在磁盘、WAL、`synchronous=NORMAL`）≈ 数 ms；阶段2 300 × `indexOf`（平均文本数百字符）≈ 个位数 ms；标题 `readTitleSnapshots` 每查询一次（唯一会话数 ≤ hits 数）——1M 规模下全部落在 300 ms 内；reconcile 周期内不阻塞主查询（批量 + setImmediate 让出）。

**测试基准**：QA 用 10 万条夹具在 CI 机器上跑；1M 外推由线性关系论证（t5）。

---

## 9. 失败降级与健壮性（Failure & Degradation）—— **契约**

| 故障 | 行为 |
|------|------|
| `node:sqlite` import 失败 / `DatabaseSync` open 失败 / schema 建表失败 | **内存降级**：`MemoryIndexer`（`Map<sessionId, Doc[]>`；同一 extract/tokenize/verify/spans 管线；阶段1 线性扫描 token 命中；无持久化）；`console.warn` 一次；`status.degraded=true`；插件仍加载、UI 仍可搜索；`reindex` 重建内存索引。**绝不 throw 导致插件加载失败** |
| DB 文件损坏（open/查询抛错） | 重试一次；仍失败 → 将原文件改名 `index.db.bak-<ts>`，重建新库（缓存可丢弃），`degraded` 保留 false 但 `console.warn` |
| `sessionQuery` 或 `sessionPersistence` 缺失（undefined） | 插件加载成功但不建索引：`ready=false`；search 返回 `E_NOT_READY`；Client 显示"索引初始化中…"；每 30 s 重试探测（启动后该服务可能晚到） |
| 二次实例占用 DB | open 失败 → 内存降级 + warn（单写者假设，见 §4.1） |
| 查询期 DB 异常 | 返回 `{ok:false, error:{code:'E_INTERNAL'}}`，单次失败不崩溃 |
| reindex 并发 | `building=true` 期间再调 reindex → `{ok:true, started:false}`；搜索继续用旧数据 |
| 平台内置搜索禁用（`SESSION_QUERY_SEARCH_DISABLED`） | 本插件是**唯一**搜索路径；**禁止**任何失败降级为调用 `sessionQuery.searchSessions/searchEvents`（本部署必抛错，且与"自建索引是唯一方案"的事实矛盾）。UI 只呈现"索引初始化中…/搜索中…/未找到"，不出现"平台搜索结果" |
| 崩溃恢复 | 由 §7 一致性规则 3/4 保证：脏标记重做，不产生半重建索引 |

---

## 10. 隐私与安全（Privacy & Security）

- **全本地**：索引仅写 `DSH_HOME/storages/memory-search/index.db`；无任何网络请求、遥测、分析。
- **不持久化**会话标题（查询时读取）、不持久化用户输入查询（除 SQLite 内部无意缓冲外不做日志；日志只输出计数与进度）。
- 日志/错误信息**不得**包含消息正文全文（允许截断片段与计数）。
- 客户端无 `innerHTML` 注入点：全部 `React.createElement` / 文本节点渲染；`<mark>` 用 DOM API 包裹文本节点（TreeWalker），避免 HTML 字符串。

---

## 11. 生命周期（Lifecycle）—— **契约**

- `apply(ctx)`：`openDB → ensureSchema`（同步快速）；首次全量重建 **异步启动**（`void rebuildAll()`，`building=true`——不阻塞 apply 返回）；注册 3 个 JSON 方法；订阅事件；启动 reconcile timer。
- `inject: []`（依赖全部 `ctx.get` 可选获取；不用 `inject` 硬依赖，避免服务晚到时插件进 waiting）。
- **清理（`ctx.effect` / ctx.on 自动卸载）**：事件订阅、`setInterval`、debounce 定时器、DB `close()`、内存索引释放。
- Client：样式 `<style>` 标签、keydown 监听、`loadOlder` 轮询、TreeWalker `<mark>`、toast timer 全部随组件卸载/`ctx.effect` 清理。

---

## 12. 验收标准 → 契约 → 测试映射（Acceptance Mapping）

| 验收项 | 契约章节 | QA 用例（t5） |
|--------|----------|----------------|
| A1 全量 < 60 s | §8 | bench.mjs 建库计时（10 万条 < 8 s） |
| A2 查询 < 300 ms | §8/§5 | bench.mjs 查询计时 ×100 |
| A3 增量只更变化部分 | §7/ADR-3 | 增量插入/重启补齐/孤儿删除用例 |
| A4 全本地 | §10 | REVIEW 检查（无网络代码、无标题持久化） |
| A5 中/英/大小写/多词/短语/时间排序 | §4.3/§5 | tokenizer、二段式搜索用例（子串、大小写、AND、短语、time DESC、surface 过滤） |
| A6 消息级定位 | §6.5/§4.4 | anchorKey 四类映射 + 客户端跳转手测 |

---

## 13. 风险与开放问题（Risks & Open Items）

1. **`filterEvents` 的 surface 语义已验证到：形状 `{sessionId,seq,type,time,surface,text}` 与类型覆盖（user/assistant/tool）实测无误**；仍待确认同一 seq 是否可能返回多个 surface 版本：实现按 §4.2-2 处理（current 优先、其余保留）；t6 审查时以真实 dsh 输出核对。
2. **`readFrom` 的 meta/事件形态未完全验证**：reconcile 补齐路径按 §7 实现；t6 核对（`listSessions`/`filterEvents`/`readTitleSnapshots` 形状已实测，`sessionPersistence.readFrom` 待实测）。
3. **1M 规模外推**：10 万基准 × 线性外推；若 1M 处 FTS 插入退化（WAL 检查点），需批量 `PRAGMA wal_checkpoint` 或分片；t5 基准需给出外推表。
4. **CJK 二元组的索引膨胀**：约为文本长度 2 倍 token 数（词+2×字），1M 消息估计索引体积可接受（< 1 GB）；t5 基准记录体积。
5. **断点单字查询的 recall 噪声**：单字/二元组是 recall 冗余，精确闸门（§5.2 V）保证精度；无 UI 侧排序质量问题。
