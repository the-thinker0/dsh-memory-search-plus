# dsh-memory-search-plus — 评审清单（Review Checklist）

> 用途：交叉审查与最终回归的逐项对照清单。审查者依据本节逐条核对，输出格式统一为
> **`文件:行号:问题:建议`**，写入对应 REVIEW 文件（`docs/REVIEW-architect.md`、`docs/REVIEW-host-eng.md`、`docs/REVIEW-client-eng.md`、`docs/REVIEW-qa.md`）。
> 契约索引：`docs/ARCHITECTURE.md`（下文以 §n 引用）。本清单是验收标准的**可执行化**，不是独立契约。

---

## A. 契约与 Schema（对照 ARCHITECTURE.md §4.2 / §6）

- [ ] A1 DB 路径 = `${DSH_HOME ?? ~/.dsh}/storages/memory-search/index.db`，`mkdir -p recursive`
- [ ] A2 `PRAGMA journal_mode=WAL; synchronous=NORMAL; user_version=2`（含双重 schema 版本：`meta.schema_version`，v1→v2 原子迁移）
- [ ] A3 `ftsevents` FTS5 列为 `tokens, text UNINDEXED, session_id UNINDEXED, seq UNINDEXED, type UNINDEXED, time UNINDEXED, surface UNINDEXED, anchor_key UNINDEXED`
- [ ] A4 `session_state` 表存在（session_id 主键、max_seq、dirty、built_at、docs）（ADR-3 列名以 built_at 定稿；max_seq/dirty 与 ftsevents 行同事务更新）
- [ ] A5 `meta` KV 表存在（schema_version / event_keys_version / state_coverage_version）
- [ ] A5b `event_keys(session_id,seq,rowid)` 存在；重建/删除不按 UNINDEXED `session_id` 全表扫描
- [ ] A6 空文本事件不索引（structural 事件与空串跳过）
- [ ] A7 幂等键 `(sessionId, seq)`（同键重放不重复计数）；重建时 `rebuildSessionIds` 会话**丢弃 `surface==='shadowed'`**，保留 current/log-only（§4.2-2/QA 测试契约）
- [ ] A8 RPC 三个方法名、请求/响应字段与 §6 一致：`search/status/reindex`；SearchHit 字段全集 = QA 契约 `{sessionId,sessionTitle,seq,type,role,time,anchorKey,text,snippet,spans,matchCount}`（**无 snippetStart/surface**）；truncated 语义正确（`hits.length >= limit`）
- [ ] A8.1 传输载体 = ADR-8 `@Remote`（Host `TypertRemoteService`+`@Remote`，Client `inject ['remote','remote.memorySearch']` → `ctx.remote.memorySearch.*`；无 harness.handle/host.call）；错误码收敛 = ADR-9（E_NOT_READY/E_INTERNAL，空查询 ok:true 空 hits，limit 1..200）
- [ ] A8.2 **运行时 RPC 冒烟**：打开面板真实发起一次 search/status（t9/t14 验证 `remote.memorySearch` 运行时可达，非仅 tsc；client-runtime 类型未见 remote 声明，必须运行验证）
- [ ] A9 错误信封统一 `{ok:false, error:{code:'E_*', message}}`；错误码与 ADR-9 收敛表一致（E_NOT_READY/E_QUERY_TOO_LONG/E_INTERNAL）
- [ ] A10 Host 插件导出 `{name:'memory-search', inject:[], apply}`（与 cordis.patch.yml id 一致）；`@Remote` 方法经 Cordis 服务暴露
- [ ] A11 响应 `text` 截断 ≤4000；**spans 相对截断后 text**（QA 硬断言 `h.text.slice(s,e)`）；snippet 为首匹配 ±120 窗口（§5.2/§5.3/ADR-1·ADR-6）
- [ ] A12 纯 JSON 往返：无 Service/Session/function 进入响应；无 live 对象被 stringify/枚举/复制（§3.3）
- [ ] A13 会话枚举统一 `record.header.id`（listSessions 实测形状 `{header:{version,id,createdAt,...}, live, persisted}`），无 `record.id` 之类的错误取法
- [ ] A14 标题双层：indexer 层回退 `sessionId.slice(0,8)`（非空，indexer 无 sessionQuery 访问权）；RPC 层 `status:'fulfilled' && value.title?.title` 升级；rejected/title 缺失不抛、保持回退值
- [ ] A15 不出现任何调用 `sessionQuery.searchSessions/searchEvents` 的代码（本部署抛 `SESSION_QUERY_SEARCH_DISABLED`，自建索引是唯一路径）
- [ ] A16 indexer 导出 `createSearchIndex({dbPath?, sqliteModule?})` + `SearchIndex`（ready/degraded/status/upsertRecords/removeSession/search/close）+ `IndexRecord`/`SearchHit` 类型（QA 契约）；search 返回 `{ok,hits,truncated}`
- [ ] A17 surface 值域 = `'current'|'shadowed'|'log-only'`（foldSurface 实测）；`search(query,{surface?})` 支持 `'current'|'shadowed'|'log-only'|'all'` 过滤（默认 all）
- [ ] A18 `dbPath: ':memory:'` 支持；close 后重开同路径数据仍在（WAL 持久化）
- [ ] A19 ADR-10 落地：schema 表名 = `ftsevents`（无 `doc_search` 残留）；FTS 查询串统一 `buildFtsQuery`（优先去 CJK 单字 + **空集回退保单字**——`buildFtsQuery('3天')` 非空、无空 FTS 0 命中；indexer 查询路径复用）
- [ ] A20 ADR-8 配置契约：`ReindexConcurrency`（默认 4，范围 1–8）以 env `DSH_MEMORY_SEARCH_REINDEX_CONCURRENCY` 为载体（已随 H3 实现生效；bench/部署可调）

## B. 文本抽取与锚点（§4.4）

- [ ] B1 `extractSessionEventText` 六类事件与 dsh 语义逐条一致（user/assistant/tool-call/tool-result/todo-write/turn-end-error）
- [ ] B2 内容块规则：text→文本；reasoning→[]；tool-call→[name,arguments]；tool-result→递归展开
- [ ] B3 `joinText`：trim → 过滤空 → `"\n"` 连接；空串跳过
- [ ] B4 锚点键公式四个分支逐一正确（`"13:input-message"+id`、`"14:assistant-step"+turn+":"+step`、`"9:tool-call"+callId`、`"9:tool-call"+source.callId`）
- [ ] B5 不可定位事件（todo/write、turn/end 等）anchor_key=null 但仍可索引、可展示，客户端不跳转
- [ ] B6 role 映射：user/assistant/tool/other 与 §4.4 表一致
- [ ] B7 turn/end 非 error 分支（completed/aborted/max-tokens/interrupted）输出空串
- [ ] B8 抽取不抛异常（缺字段容错：`data.message?.content` 等可选链），坏事件跳过不炸库

## C. 分词与 FTS 查询（§4.3）

- [ ] C1 `tokenize`：Intl.Segmenter 中文词 + 英文/数字 `[\p{L}]+|\p{N}+` 小写 + CJK 二元组 + CJK 单字 + 去重
- [ ] C2 查询与索引使用同一 tokenize 函数（对称性）
- [ ] C3 FTS 查询串 `buildFtsQuery(text)`：每 token 双引号包裹 + **空格**连接（FTS5 隐式 AND），引号外无运算符；≥2 字符 token 必须全部进入（单字推荐含）；特殊字符不破坏查询（'"*/^:()' 等）
- [x] C4 空输入→空 token 列表→空查询 `ok:true + 空 hits`（ADR-9：不产生 `E_EMPTY_QUERY`）；token 数 ≤32 上限
- [ ] C5 英文大小写规范化（索引与查询同路）："ChatGPT" 命中 "chatgpt"
- [ ] C6 中文子串 recall：短词（如"聊天记录"）经 bigram/单字冗余命中（如"查找聊天记录"）
- [ ] C7 单字 CJK 查询可命中（无 UTF-8/长度陷阱）

## D. 二段式搜索（§5）

- [ ] D1 阶段1：MATCH + `LIMIT 300` 有界召回（不做全匹配集 SQL 排序）；阶段2仅保证候选窗内 `current/time/seq` 排序，并在文档中明确非全库严格 newest-300
- [ ] D2 阶段2：**逐词 AND 校验**（tokens.every(includes)），不得以整串 `indexOf(q)` 为主校验（多词查询必 0 命中）；不通过→丢弃（ADR-4 强化）
- [ ] D3 spans（命中层）：相对响应 text（截断后）、不重叠贪婪；短语用 `computeSpans(text,q)` 精确定位，多词不连续时逐 token 定位并合并重叠区间（相邻不合并）；QA 硬断言 `h.text.slice(s,e)` 为匹配串
- [ ] D4 snippet（`buildSnippet(text,spans,radius=120)` 纯函数）：首匹配中心 ±120 窗口；函数返回 `{snippet,spans,start}`——spans 相对 snippet（QA 断言 `r.snippet.slice(s,e)`）；spans 空时前缀预览 ≤240 字符；不抛异常
- [ ] D5 matchCount = 响应 text 上合并后 span 数；匹配超出截断窗口时命中保留但 spans 空/matchCount=0
- [ ] D6 最终排序 `time DESC, seq DESC`；响应扁平 hits；分组在 Client
- [ ] D7 标题：indexer 层回退 id 前 8 位（非空）；RPC 层 `readTitleSnapshots` 逐项升级（`status==='fulfilled' && value.title?.title`）；不持久化；不因单条 rejected 抛错
- [ ] D8 缺 `sessionQuery` 时 search 返回 `E_NOT_READY` 而非 throw

## E. 增量与一致性（§7）

- [ ] E1 `session/event` 订阅：debounce 300 ms 批量事务插入；单条阻塞不阻塞事件循环
- [ ] E2 压缩检查点检测：主判据 `user/message && data.source?.kind==='plugin' && data.source?.plugin==='compact'`（佐证 surfaceOp={op:'replace',...}+sourceEventSeqs；无 type:'compaction' 事件）→ dirty=1 + 异步整会话重建（filterEvents 事实源 + rebuildSessionIds → shadowed 丢弃）
- [ ] E3 `session/disposed` → 删除该会话全部行 + session_state 行
- [ ] E4 `max_seq`/dirty 与 ftsevents 行同事务更新（崩溃安全）
- [ ] E5 启动：空库全量重建（listSessions → filterEvents 逐会话，事务分批 + setImmediate 让出）；非空库增量复核
- [ ] E6 5 分钟 reconcile：新增/补齐（readFrom(sessionId, max_seq+1)）/孤儿删除；每周期 ≤20 会话；dirty 遗留下周期
- [ ] E7 重建期间搜索不排空、不返回半重建数据（同事务删+插）
- [ ] E8 FTS5 删除语义正确：先收集 rowid 再逐条 DELETE（`WHERE rowid=?`），同事务
- [ ] E9 事件馈送与 filterEvents 不一致时以重建为准；回调 indexedSessions/indexedDocs 计数正确
- [ ] E10 断点续建：首建/重建中断（kill/重启）后从 session_state 恢复，不重复已完整索引的会话；partial 响应成立（building=true 期间 search 可查已索引部分）

## F. 性能（§8，预算已按实测修正：查询 <300ms；建库端到端受平台读取路径限制，并行后分钟级）

- [ ] F1 写入侧隔离测量：bench.mjs 10 万条模拟数据直连 node:sqlite < 8 s（≥16.7k 文档/s，extract+tokenize+事务插入）
- [ ] F1.1 端到端实测记录：真实部署建库计时（基线 109 会话/49,595 文档串行 288 s）及并行化后结果写入 REVIEW 或 docs/，不得只外推
- [ ] F1.2 首建并行化（会话级并发 4–8，可配置）+ 断点续建 + partial 响应，三项均已实现（§8 要求）
- [ ] F2 查询 p95 < 300 ms（中文/英文/多关键词 ×100 次）；bench 有表格输出
- [ ] F3 增量 10 万事件摊薄 < 1 ms/事件
- [ ] F4 单会话重建 < 1 s（数千事件规模；不含 filterEvents 读取时间）
- [ ] F5 无 O(N²) 陷阱：recall 上限 300；spans/verify 线性；标题每查询一次且 1.5s 超时回退
- [ ] F6 索引体积合理（记录 1M 规模估算 token 膨胀，二元组冗余在预算内；基准记录体积）

## G. 降级与健壮性（§9）

- [ ] G1 `node:sqlite` 不可用 → MemoryIndexer 降级：插件仍加载、UI 可搜索、`status.degraded=true`、console.warn 一次、绝不 throw；`node:sqlite` 仅 **try 包裹动态导入**（indexer.ts/index.ts 无静态 import）；`sqliteModule:null` 注入等价触发且搜索语义一致（spans 正确）
- [ ] G2 DB 损坏 → 重试一次 → 改名 `index.db.bak-<ts>` 重建新库
- [ ] G3 服务缺失 → `ready=false`、search 返 `E_NOT_READY`、30 s 重试探测
- [ ] G4 reindex 并发 → `started:false`、building=true 期间查询继续可用
- [ ] G5 查询期 DB 异常 → E_INTERNAL 单次失败，不崩溃
- [ ] G6 降级模式下 search/status/reindex 功能语义一致（只差持久化与 degraded 标志）
- [ ] G7 二次实例 → 内存降级 + warn
- [ ] G8 无平台搜索回退：代码中不存在 `searchSessions/searchEvents` 调用（本部署 `SESSION_QUERY_SEARCH_DISABLED`）；索引不可用时只展示"索引初始化中/搜索不可用"状态

## H. 代码质量与生命周期（§11）

- [ ] H1 事件订阅/timer/debounce/DB close 全部在 ctx.effect 或等价机制内清理（无泄漏、无重复注册）
- [ ] H2 类型完整（tsc --noEmit -p tsconfig.host.json / tsconfig.client.json 通过）
- [ ] H3 extract/tokenizer/verify/spans 为纯函数（无隐式 IO/全局状态），可单测
- [ ] H4 索引器与内存后端实现统一接口，工厂函数选择（一处 try/catch）
- [ ] H5 无 `any` 泛滥；响应字段显式类型
- [ ] H6 注释解释"为什么"（搬移 DOM、锚点轮询、span 语义等关键处），不解释明显代码
- [ ] H7 日志无消息正文全文（隐私），只计数/进度/摘要

## I. Client UI（§6.5 / t3 设计）

- [ ] I1 侧边栏 pill 注册 `sidebar.footer.action`（id `memory-search-search`，order 0）；宽侧栏（>120px 且 `getBoundingClientRect` 判定）经**自有容器 + createPortal** 落位于 `[data-slot="sidebar.workspaces"]` 出口**外层兄弟**（beforebegin；绝不动 React 节点，fallback 留 footer）
- [ ] I2 面板 `shell.overlay`（id `memory-search-overlay`）默认关闭；打开：pill 点击 / Ctrl|Cmd+Shift+F；关闭：按钮 / Esc
- [ ] I3 输入 debounce 300 ms + 请求竞态保护（旧响应丢弃）
- [ ] I4 角色筛选 chips（全部/用户/助手/工具）+ 会话分组 + 时间在右 + "N 处匹配"
- [ ] I5 spans 渲染：以 text 为基准裁剪窗口后映射 `<mark>`；语义与 §5.3/ADR-1 一致
- [ ] I6 点击跳转：binding→open→loadOlder 循环（含 hasMore 边界）→ 锚点轮询（≤8 帧）→ scroll 计算 → 行闪烁 + TreeWalker `<mark>` 2.5 s 还原；锚点缺失 → toast 降级
- [ ] I7 样式：`<style data-plugin-css='memory-search-plus'>` 手动标签；只用 `var(--dsw-*)` 主题变量；无写死颜色
- [ ] I8 键盘/定时器/标记/样式随卸载清理；无 `innerHTML`；i18n 文案齐（zh/en，含"索引初始化中…"等状态）
- [ ] I9 无 live 对象入 UI 状态：RPC 响应解码后仅保留渲染所需纯数据
- [ ] I10 Client 经 `ctx.remote.memorySearch.*` 调用（`inject ['remote','remote.memorySearch']`，ADR-8）；无 `host.call`/全局 harness；RPC 错误信封/状态归一化与 §6/ADR-9 一致

## J. 打包与分发（对照 t4，QA/打包审查）

- [ ] J1 package.json：name/version/type/module/main/exports{.,./client,./cordis.patch.yml,./package.json}/files/license/engines/scripts 合规
- [ ] J2 `lib/index.js` 为 ESM 导出 `{name,inject,apply}`；`lib/client.js` 顶部为 `window.__ModuleLoader__.load({id:'dsh-memory-search-plus', factory: ...})` 包装
- [ ] J3 `cordis.patch.yml`：`- insert: [{id: memory-search, name: dsh-memory-search-plus}]`
- [ ] J4 `dsh` package 字段（bundle.patch、client.platform/inject）与权威参考最小必要集一致
- [ ] J5 README/README.zh：安装（发布版 `dsh plugin --profile web add dsh-memory-search-plus` + 本地 file: 路径）、功能、隐私声明（全本地）、性能指标、与侧边栏搜索/landmarks 的差异说明
- [ ] J6 LICENSE MIT（the-thinker0）；.gitignore 不含 `lib/` 之外必要的忽略项；首次 git commit 含 docs/

---

## 使用方式（How to use）

1. **实现后审查**（t6/t7/t8）：审查者只审自己负责的域；每条输出 `文件:行号:问题:建议`；无问题的项标注 `OK`。
2. **QA 最终回归**（t9/t14）：逐项运行（测试/基准/构建检查），`[ ]`→`[x]`，失败项写明失败原因与修复建议后交回修复任务（t11/t12/t13）。
3. **契约冲突处理**：发现 code 与 ARCHITECTURE.md 冲突时，以 ARCHITECTURE.md 为默认裁判；若判断架构文档错误，在 REVIEW 文件中同时提出"架构修订建议"（ADR 追加），由 captain/architect 决策。
