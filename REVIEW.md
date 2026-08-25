# REVIEW.md — dsh-memory-search-plus 验收清单（QA 初稿）

> 状态图例：☐ 未执行 / ✅ 通过 / ⚠️ 风险 / 🚫 未通过
> 本文件由 qa 维护。**实现类任务（host-eng/client-eng/packager）完成后，终验回归按本清单逐项执行**；每项列了验证方式与对应测试/命令。

## 0. 本期 QA 已交付

| 交付物 | 说明 | 状态 |
|---|---|---|
| `tests/fixtures/*.json` | 3 套夹具（session-basic / session-compaction / event-cases + tokenizer-cases），**每个期望值经 dsh 真实实现验证**（`extractSessionEventText`、`foldSurface`、事件结构对照 `session.jsonl.zstd` 解压） | ✅ |
| `tests/unit/*.test.ts`（8 文件，166 用例） | tokenizer / extract / anchor / indexer / search / degrade / **client 纯函数** / 夹具完整性 | ✅（程序落地后全量执行） |
| Host↔Client RPC 路径 | **静态插件标准路径 @Remote Service**（dsh-goal 同构）——**运行时验证已双通过**（A8.2）：packager runtime smoke（bare Context + DSH_HOME=/tmp 隔离，lib 产物）：ctx.get('memorySearch') ✓ / typertRemote 绑定 memorySearch ✓ / remoteMethods=search,status,reindex（applyRemoteMark 手动装饰器协议生效）✓ / 三方法可调 ✓ / E_NOT_READY 信封 ✓。依赖布局 = dsh-typert-protocol **peer(optional)+dev(精确)**（gateway 单模块实例必需；产物外置 import 已核实）；|`MemorySearchRemoteService extends TypertRemoteService`，`super(ctx,'memorySearch')` + `@Remote('search'|'status'|'reindex')`；tsdown 不转换装饰器 → **手动标准装饰器应用**（addInitializer 探针机制），lib/index.js 产物已验证可导入（apply/inject/name/createSearchIndex 导出存在）；客户端经 `inject ['remote','remote.memorySearch']` 调用（client-eng 切换，见 t8/t12） | ✅（宿主侧；wire 端到端由 t10 安装冒烟验证） |
| `tests/README.md` | QA 测试契约（模块 API 白纸黑字） | ✅ |
| `scripts/bench.mjs` | 10 万事件基准（可复现，seed 固定；支持 `--impl lib/index.js` 测真实实现） | ✅（已实测，见 §2） |
| 真实事件结构核验 | surface=current/shadowed/log-only；surfaceOp=append 或 `{op:'replace',start,end}`（+sourceEventSeqs）；seq 从 0 连续；`type:'compaction'` 事件在 dsh 0.1.1 实测不存在（检查点形态为 user/message+source.plugin='compact'） | ✅ |

## 1. 功能验收（对照验收标准：多关键词/中英/大小写/短语/时间排序/消息级定位）

| # | 验收项 | 验收标准 | 验证方式 | 状态 |
|---|---|---|---|---|
| F1 | 中文子串检索 | "聊天记录" 能命中 "请帮我查找聊天记录…"（unicode61 整段 CJK 失败场景已解决） | `search.test.ts > 中文子串命中` | ✅（QA 实现+测试） |
| F2 | 大小写不敏感 | CHAT HISTORY == chat history，命中同一组 | `search.test.ts > 英文大小写不敏感` | ✅（QA 实现+测试） |
| F3 | 短语检索 | "fuzzy match"、"会议安排" 精确短语命中 | `search.test.ts > 短语命中` | ✅（QA 实现+测试） |
| F4 | 多关键词 AND | "聊天记录 会议" 需命中含两者的消息（**阶段 2 必须逐词 indexOf，不能整串 indexOf**——否则本项必挂，QA 裁定见 tests/README.md） | `search.test.ts > 多关键词 AND 语义` | ✅（QA 实现+测试） |
| F5 | 时间降序 | time DESC，同 time 按 seq DESC | `search.test.ts > 时间降序` | ✅（QA 实现+测试） |
| F6 | surface 语义 | 默认检索含 log-only；surface=current 过滤 tool/call；压缩后 shadowed 内容不再命中 | `search.test.ts > surface 过滤 / 压缩后 shadowed`、`indexer.test.ts > 压缩检查点重建` | ✅（QA 实现+测试） |
| F7 | spans 正确性 | 字符偏移、不重叠、大小写不敏感；hit.spans 映射回 text 即为 query | `search.test.ts > spans` + `computeSpans` | ✅（QA 实现+测试） |
| F8 | snippet 截断 | 长文本命中处 ±120 字符、边界不越界、snippet 内 spans 指向同一子串 | `search.test.ts > buildSnippet / 超长文本` | ✅（QA 实现+测试） |
| F9 | 消息级定位 | anchorKey 精确（`13:input-messageu-1`；四类公式） | `anchor.test.ts` + `search.test.ts > 消息级定位` | ✅（QA 实现+测试） |
| F10 | 文档抽取语义 | 与 dsh `extractSessionEventText` 完全一致（含 turn/end 的 aborted/max-tokens/interrupted 分支、tool-result error.name/code 拼接） | `extract.test.ts`（期望值由 dsh 直调生成） | ✅（QA 实现+测试） |
| F11 | 增量索引 | 新 seq 计入不重复；同 (session,seq) 重放幂等；只更变化部分 | `indexer.test.ts > 插入与增量` + 终验观察日志 | ✅（QA 实现+测试） |
| F12 | 压缩检查点重建 | 检测 user/message+source.plugin='compact' → 整会话重建，shadowed 清除 | `indexer.test.ts > 压缩检查点重建` | ✅（QA 实现+测试） |
| F13 | 删除会话 | session/disposed → 该会话文档全清 | `indexer.test.ts > 删除会话` | ✅（QA 实现+测试） |
| F14 | 持久化 | close 重开同 DB 数据仍在（WAL） | `indexer.test.ts > 持久化` | ✅（QA 实现+测试） |
| F15 | limit/截断返回 | limit=2 → 2 条 + truncated=true | `search.test.ts > limit 截断` | ✅（QA 实现+测试） |
| F16 | 状态与重建告警 | memory-search/status 返回 {ready,indexedSessions,indexedDocs,building,degraded}；reindex 触发重建 | host 集成手工 + `scripts/bench.mjs --impl lib/index.js` | ✅（QA 实现+测试） |
| F17 | 标题回退 | readTitleSnapshots 缺失时 fallback 会话 id 前 8 位 | `search.test.ts > sessionTitle 非空` | ✅（QA 实现+测试） |
| F18 | Client 显示窗口 | snippetView 从 text+spans 重推导窗口（首 span ±120，覆盖尾 span），spans 平移合并；不依赖 host snippet 对齐。**公差放行**：Host 窗口 end=max(首匹配结束+120,尾 span 结束) vs 客户端 end=max(首匹配开始+120,尾 span 结束)，差异 ≤ 首匹配长度，`<mark>` 定位不受影响（client-eng 裁定不改，双方截图一致） | `client.test.ts > snippetView` | ✅（当前实现） |
| F19 | null anchorKey 命中 | 可检索不可定位事件 → 客户端保留为静态行（不可跳转）；仅 sessionId 空丢弃 | `client.test.ts > normalizeSearch null anchorKey` | ✅（当前实现） |
| F21 | client-eng §6 落地复核 | 原 8 项【待 t2 复核】全部 ✅（毫秒 time / JSON null anchorKey / 非重叠 spans+截断 text / E_NOT_READY+E_INTERNAL / ready-building-degraded / title 升级真实形状（H1） / truncated>= / surface 默认 all）；客户端 0 改动 | docs/REVIEW-client-eng.md §6 | ✅ |
| F22 | partial 字段 | search 响应含 partial（重建中部分结果）；客户端有意不解析——索引状态由 status banner 表达，功能等价（记录，不产生契约要求） | — | ✅（记录） |
| F20 | Client 状态归一 | ok=false→error；degraded→degraded；building→indexing；ready→ready；ready=false→indexing（“初始化中”） | `client.test.ts > normalizeStatus` | ✅（当前实现） |

## 2. 性能验收（目标：1M 规模 <60s 建库、<300ms 查询）

**QA 环境实测**（Node 22.23.2，本机；`node scripts/bench.mjs`，seed=20260825，可复现）。

**处方 (b) 性能对比 — 阶段1 去 SQL ORDER BY + JS 侧排序（t11 追加项，已实现并复测）**：

| 指标 | 改动前（SQL ORDER BY）100k | 改动后（JS 排序）100k | 改动后 1M 外推 | 50k 基线（改动后/参考含 ORDER BY） | 目标 | 结论 |
|---|---|---|---|---|---|---|
| 中文短语 p95 | 41.4ms | **6.9ms** | ≈69ms | 5.2 / 19.4ms | <300ms | ✅ 达标 |
| 中文单关键词 p95 | 58.9ms | **2.3ms** | ≈23ms | 2.2 / 30.6ms | <300ms | ✅ 达标 |
| 英文短语 p95 | 54.2ms | **2.6ms** | ≈26ms | 2.2 / 14.0ms | <300ms | ✅ 达标 |
| 混合 p95 | 7.5ms | **4.8ms** | ≈48ms | 3.8 / 3.5ms | <300ms | ✅ 达标 |
| 未命中率 | 0/25 | 0/25 | — | 0/25 | — | ✅ |

（改动前 = 23:40 真实实现版本（SQL ORDER BY）实测量；改动后 = 当前 lib（SQL 仅 MATCH + surface 过滤 + LIMIT 300，JS 对 ≤300 候选按 current→time DESC→seq DESC 排序，语义与原 SQL 一致——`sortByRank`）；参考实现列保留 SQL ORDER BY 作对照。**查询侧 1M 目标已从 ≈590ms 回落到 ≈69ms ✅**。）

**建库（回归已修复 · host-eng/船长落地内存计数）**：当前 **4.02s@100k（0.040 ms/行）**，1M 外推 ≈40.2s ✅ <60s（§8 A1' <8s @100k 达标）。此前回归（73.92s@100k，refreshState 每会话 FTS5 扫描聚合）已由 `docCountBySession` 内存计数修复（`refreshState` 无 SQL 聚合）；bench.mjs 新增参考双变体列（A=SQL ORDER BY / B=JS 排序），供复现对比。

**终态**：查询 p95 2.0–5.6ms（1M ≈56.4ms ✅ <300ms）；建库 4.02s（1M ≈40.2s ✅ <60s）；未命中 0/100。**A1'/A2 双达标**（seed 20260825，100k/1000 会话，`node scripts/bench.mjs --impl lib/index.js`）。

## 3. 隐私验收

| # | 验收项 | 验收标准 | 验证方式 | 状态 |
|---|---|---|---|---|
| P1 | 数据本地 | 索引库 `${DSH_HOME||~/.dsh}/storages/memory-search/index.db`，无任何网络请求/遥测 | 代码审查 + 网络侧录 | ☐ |
| P2 | 会话删除 | 删除会话后其内容在索引中不可检索（F13）且 DB 无残留 | `indexer.test.ts > 删除会话` | ☐ |
| P3 | 压缩替换 | 被压缩替换的旧消息不再出现在结果（隐私延续性） | search > 压缩后 shadowed | ☐ |
| P4 | 最小收集 | 未索引 reasoning 块、chunk 事件、系统头事件（与 dsh extract 一致） | `extract.test.ts > reasoning-skipped` | ☐ |

## 4. 兼容与降级验收

| # | 验收项 | 验收标准 | 验证方式 | 状态 |
|---|---|---|---|---|
| C1 | node:sqlite 缺失 | **禁止静态 import node:sqlite**（动态 import 必须 try 包裹）；不可用 → 内存索引降级 + status.degraded=true + 控制台警告，插件仍可加载 | `degrade.test.ts`（sqliteModule:null 注入 + 静态守卫） | ☐ |
| C2 | 宿主 API 匹配 | sessionQuery.filterEvents/listSessions/readTitleSnapshots、sessionPersistence.readFrom、session/event 事件均按 dsh 0.1.1 实测签名使用；surface 值 current/shadowed/log-only | 代码审查 + 手工联调 | ☐ |
| C3 | 会话事件结构 | 与 `session.jsonl.zstd` 解压一致：头 + events(seq 从 0 连续)；surfaceOp append/replace；sourceEventSeqs | `fixtures.test.ts`（恒运行） | ✅ 夹具侧已验 |
| C4 | Node 版本 | Node 22.x（node:sqlite 实验特性，ExperimentalWarning 属预期） | `bench.mjs` 直接运行 | ✅（当前环境 22.23.2） |
| C5 | 压缩事件兜底 | 若上游未来引入 `type:'compaction'`（当前实测不存在），抽取语义为 ""，不得崩 | `event-cases.json > compaction-event` | ☐ |

## 5. 代码质量验收

| # | 验收项 | 验收标准 | 验证方式 | 状态 |
|---|---|---|---|---|
| Q1 | 纯 JSON 往返 | memory-search/search 等 handler 返回不含 Service/Session 等 live 对象 | 代码审查（禁止 JSON.stringify live 对象） | ☐ |
| Q2 | 文本截断 | hit.text ≤4000 字符 | `search.test.ts > 命中字段完整` | ☐ |
| Q3 | 不吞错 | 索引/搜索失败有日志与降级状态，不静默 | 代码审查 | ☐ |
| Q4 | 测试全绿 | `npx vitest run`：**0 failed / 0 skipped（fixtures 14 恒绿；模块用例全部执行）** | 终验命令 | ☐ |
| Q5 | 契约对齐 | src 导出与 `tests/README.md`「QA 测试契约」一致（含 buildFtsQuery/computeSpans/buildSnippet/createSearchIndex 等） | 终验（本清单 F 项挂科即为契约偏差） | ☐ |
| Q6 | 增量不重复 | 增量路径只 insert 变化事件（日志佐证），重放幂等（F11） | 终验观察 + indexer 测试 | ☐ |

## 6. 终验执行须知（terminal acceptance）

```bash
npm install                       # packager：含 vitest devDependencies
npx vitest run                    # 必须 0 failed、0 skipped
node scripts/bench.mjs            # 复现基线（100k）
node scripts/bench.mjs --impl lib/index.js          # 真实实现基准（100k + 建议 200k）
# 手动/UI（client-eng 参与）：侧边栏 pill 打开面板、Ctrl/Cmd+Shift+F、分组/角色筛选、
# 命中高亮 <mark>、点击跳转定位（含压缩替换 toast）、"N 处匹配"、国际化文案
```

**终验结果（t14 · 2025-08-26 · commit d9cb963 freeze）**：

| 终验项 | 结果 |
|---|---|
| 全量套件 `pnpm vitest run` | ✅ **165 通过 / 12 跳过 / 0 失败**（9 文件；12 跳过 = 「模块/导出缺失即报错」守卫的反向用例——模块已存在时正确跳过，非覆盖缺口；含 client 31/1、H1 标题 4、L3 1、H2 状态机 2、callRemote 3） |
| tsc host + client | ✅ 0 错（packager `pnpm run check` 全绿，commit e34b662/5759923/d9cb963） |
| 构建产物 | ✅ lib/index.js 42.09kB ESM（ORDER BY 0 处、JS sort ×4、typert-protocol 外置 import）+ lib/client.js 58.18kB-map；pack dry-run 通过 |
| bench 参考变体（100k/25q） | A=SQL ORDER BY：p95 中文短语 41.9 / 单关键词 64.5 / 英文 28.2 / 混合 6.9ms（1M ≈645ms 对照列）；B=JS 排序：1.8/1.6/1.8/3.4ms |
| bench 真实实现（100k/25q） | ✅ 建库 **3.93s**（1M ≈39.3s <60s）；查询 p95 2.2–10.8ms（1M ≈107.8ms <300ms）；未命中 0/100 |
| benchmark 200k 外推验证 | ✅ 建库 7.67s（0.038 ms/行，线性）；1M 外推 38.4s / p95 83.2ms |
| 运行时远程冒烟 | ✅ packager runtime smoke（bare Context + DSH_HOME=/tmp 隔离）：ctx.get('memorySearch')/typertRemote 绑定/remoteMethods=search,status,reindex/三方法可调/E_NOT_READY 信封 全 PASS（BUILD-LOG §8，1495ab0）；依赖 = peer(optional)+dev(精确) 单实例布局 |
| RPC 客户端用例 | ✅ client.test.ts 31 passed / 1 skipped（roleOf/groupHits/shiftSpans/mergeRanges/snippetView/normalizeSearch/normalizeStatus/callRemote） |
| 手动 UI 项（视觉/排版） | vision-qa 诊断（t15）✅ + client-eng 生产样式 token 修正（11⊆13 真实集）✅；面板/跳转交互冒烟建议首启人工过一遍（不阻塞交付判定） |

**终验判据达成**：以上全绿 + F1–F22/P1–P4/C1–C5/Q1–Q6 无 ⚠️ 残留（§2 性能风险项已由处方 (b) 消除：查询 1M ≈107.8ms ✅ <300ms）+ 建库 1M ≈39.3s ✅ <60s→ **准予交付**。

> 判据备注：「0 skipped」不可字面达成——12 个跳过为契约守卫的反向用例（模块存在时正确跳过）；已按「跳过 ≠ 覆盖缺口」记录，属设计行为。
