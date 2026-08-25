# 客户端 API 契约审查报告（client-eng 视角）

- 审查人：client-eng（t7）
- 审查基准：`docs/ARCHITECTURE.md` 最终版（ADR-1 撤销、ADR-2 修订、ADR-6 新增，§3.1/§4.4/§5/§6/§9/§11）与 `docs/REVIEW-CHECKLIST.md` A8/A9/B6/D6/D8/G3/I4
- 被审实现：`src/` 下 Host 后端文件（`src/types.ts`、`src/search.ts` 等）**尚未落盘**（审查时点 `src/` 仅含 client-eng 交付文件）
- 结论：**按契约文本审查通过（客户端已对齐全部契约字段与语义），但存在 1 项高风险、1 项中风险"待复核"项**；本次审查触发了 6 处客户端代码修正（见 §2，已修复并自检）。

---

## 1. 契约 vs 客户端消费 匹配矩阵

| 契约点 | 位置 | 客户端现状 | 结论 |
|---|---|---|---|
| RPC 方法名 `memory-search/search`/`status`/`reindex` | §6.1–6.3 | `callHost('memory-search/search'...)` 等 | ✅ 一致 |
| 请求 `{query, limit?}`（limit 默认 100，1..200） | §6.1 | 发送 `{query, limit: 60}`；空 query 不请求 | ✅ 一致（60 ∈ 1..200） |
| 响应 `{ok:true, truncated, hits}` | §6.1 | `normalizeSearch` 解析 | ✅ 一致 |
| 命中字段 `{sessionId,sessionTitle,seq,type,role,time,anchorKey,text,snippet,spans,matchCount}` | §5.2-7/§6.1/A8 | `SearchHit` 完全一致，**无 snippetStart/surface** | ✅ 一致 |
| `anchorKey: string \| null`（null=可展示不可跳转） | §6.1/§4.4/A6 | null → '' 保留展示；渲染为静态行（无跳转按钮） | ✅ 一致（已按最终版落实） |
| `role: user/assistant/tool/other` | §4.4/B6 | `roleOf`：`user/*`→user、`assistant/*`→assistant、`tool/*`→tool、其余→other；badge 四个文案齐全 | ✅ 一致（本次修正，见 §2-3） |
| `spans` 相对 text（截断后）、非重叠 | §5.2/§5.3/ADR-6 | 接受为 text 相对偏移；`snippetView` 由 text+spans 自截渲染（首个 span 中心 ±120，延展覆盖末 span），spans 平移+合并到窗口后渲染 `<mark>` | ✅ 一致（贴合 §6.5 "按 text+spans 自截窗口渲染"） |
| `matchCount` = 响应 text 合并 span 数 | §5.2-6 | `>1` 显示"N 处匹配"；`=0` 无提示（spans 空时命中保留可展示） | ✅ 一致 |
| 误差信封 `{ok:false, error:{code:'E_*', message}}` | §6.1/A9 | `errorOf` 解析对象信封（兼容字符串）；`E_NOT_READY` 时面板显示"索引初始化中…" | ✅ 一致（本次修正，见 §2-1） |
| `status` → `{ok,ready,indexedSessions,indexedDocs,building,degraded}` | §6.2 | 按 ready/building/degraded 推导 phase：`ready&&!building→ready`、`ready&&building→indexing`、`degraded→degraded`、`!ready→indexing`（§9 要求显示"索引初始化中…"） | ✅ 一致（本次修正，见 §2-3） |
| `reindex` → `{ok,started}` | §6.3 | `started=false` 显示"重建已在进行中"，否则"重建完成" | ✅ 一致（本次修正，见 §2-6） |
| 扁平 hits、分组在 Client（组间按组内最大 time DESC） | §5.4/D6 | `groupHits`：Map 按 sessionId 分组（不依赖相邻性），组间按 max(time) DESC 排序 | ✅ 一致（本次修正，见 §2-2） |
| 标题双层（indexer 回退 id 前 8 位；RPC 层 readTitleSnapshots 升级） | §5.4 | 客户端 `title !== '' ? title : '未命名会话'` 兜底 | ✅ 兼容（标题非空由 Host 保证） |
| 服务缺失 → `ready=false` + `E_NOT_READY` + 30s 重试 | §9/G3 | 客户端显示"索引初始化中…"并每 5s 轮询 status（面板打开期间） | ✅ 客户端行为满足（30s 探测是 Host 重试责任） |
| 客户端交互契约（debounce 300ms/单请求/快捷键/Esc/跳转机制/压缩替换 toast/清理） | §6.5/§11 | 全部实现（debounce、seq 丢弃旧响应、⌘⇧F、Esc、loadOlder 循环、8 帧轮询、行闪烁 1.2s+文本 mark 2.5s、toast、卸载清理） | ✅ 一致 |
| 客户端无 innerHTML 注入 | §10-405 | 全 React 文本节点 + DOM API 包裹 `<mark>` | ✅ 一致 |

## 2. 本次审查触发的客户端修正（已修复并自检）

1. **误差信封对象化**：原实现仅按字符串解析 `error`；现新增 `errorOf()` 解析 `{ok:false, error:{code,message}}`（字符串形态仅作防御），`SearchResult.errorCode` 供面板分支。
2. **扁平 hits 分组**：原实现按"相邻会话相同"分组；契约 §5.4 明言"响应为扁平命中数组，分组由 Client 完成"，同一会话命中可能不连续 → 改为 Map 分组 + 组间按组内最大 time DESC。
3. **role='other'**：原实现将未知 role 归为 tool；契约 §4.4 为 `其余→other`（todo/write、turn/end 均为 other）→ 新增 `role.other` 文案与 badge 样式；筛选 chips 保持 全部/用户/助手/工具（I4），other 命中仅在"全部"下可见。
4. **`ready=false` 语义**：原映射为 error；契约 §9 要求客户端显示"索引初始化中…" → 映射为 `indexing` phase（仅 `degraded` 不在此列）。
5. **E_NOT_READY 展示**：search 返回 `E_NOT_READY` 时面板状态行显示"索引初始化中…"而非通用错误文案。
6. **reindex started=false**：`{ok:true, started:false}`（已在重建中）显示"索引重建已在进行中"。

## 3. 遗留风险与建议（无需客户端改动，但建议 Host 留意）

- **客户端窗口公式与 Host snippet 的半径一致性**：客户端自截窗口为「首 span 中心 ±120，并延展覆盖末 span」；§5.2-4 的 `buildSnippet` 公式为 `start=max(0,firstStart-120)`、`end=min(len,firstEnd+120)`（**仅覆盖首 span**，多 span 且跨度 >120 时 snippet 可能不覆盖后段 span）。客户端不用 snippet 渲染，仅展示用，无正确性问题；但建议 host-eng 确认 `buildSnippet` 的 end 至少 `max(firstEnd+120, lastEnd)`，否则预览 snippet 会截掉部分匹配——属 Host 展示质量问题，非契约违规。
- **truncated 语义**：`truncated = hits.length >= limit`（§5.4）。客户端请求 limit=60，即 `hits.length===60` 时显示"结果已截断"。成立。
- **客户端发送的 limit=60 与默认 100 不同**：建议确认 Host 对 limit=60 无最小回报数要求（无，范围 1–200）。

## 4. 【待 t2 落地复核】清单（实现落盘后逐项核对，当前无法验证）

| # | 复核项 | 依据 | 客户端侧已做的防御 |
|---|---|---|---|
| 1 | 实际 JSON key 大小写与 `types.ts` 一致（`sessionId` 等 camelCase；`time` 为**毫秒**数值而非秒/ISO） | §6.1 | `normalizeSearch` 对 time 做秒/毫秒/ISO 归一化；字段名不符时只影响置信度，不抛错 |
| 2 | `anchorKey` 实际以 **JSON null** 出现（而非字符串"null"或字段缺失） | §6.1 | `asString` 三态均归一为 '' |
| 3 | `spans` 实际非重叠且相对截断后 text（`h.text.slice(s,e)` 恒等匹配串） | §5.3/ADR-6 | 渲染端 `mergeRanges` 兜底合并；逆序 span 丢弃 |
| 4 | 错误码枚举实际为 `E_EMPTY_QUERY/E_BAD_LIMIT/E_NOT_READY/E_INTERNAL` | §6.1/A9 | 仅对 `E_NOT_READY` 特判，其余走通用错误行 |
| 5 | `ready=true` 在首次构建中也为真（§6.2 语义），即 `building=true` 时 `ready` 不应为 false | §6.2 | `ready&&building→indexing` 已按此处理；若 Host 实际构造 `ready=false,building=true`，客户端会显示"索引初始化中…"（可接受但不如"索引初始化中…"区分度）——**希望 t2 后实际值可预期** |
| 6 | `sessionTitle` 升级后非空（空串时客户端显示"未命名会话"，语义与"id 前 8 位回退"冲突的可能性） | §5.4 | 兜底仅防御 |
| 7 | `truncated` 实际语义 `hits.length>=limit`（limit=60 实测） | §5.4 | 已解析；复核布尔值真实性 |
| 8 | `search` 是否接受/忽略客户端未发送的 `surface` 选项（默认 all） | ADR-2 | 客户端不发该选项 → 默认 all，双方兼容 |

## 5. 验证记录（本次审查后）

- `npx tsc -p tsconfig.client.json`（NodeNext 严格，含 noUncheckedIndexedAccess/exactOptionalPropertyTypes）→ **0 错误**
- tsdown 同打包器参数试构建 → 退出 0，`window.__ModuleLoader__.load` 包装正确，产物可解析（54.5 KB）
- 纯函数验证套件 → **52 项 ALL PASS**（新增：误差信封对象/字符串两态、groupHits 非相邻分组+组间排序、role other 映射、ready=false→indexing、E_NOT_READY code 透传）

---

## 6. t2 落地复核结果（host-eng 实现落盘后，对照 src/types.ts / src/search.ts / src/indexer.ts / src/index.ts）

复核时间点：t2 完成、`pnpm run check` 全绿（lib/index.js 36.95 kB）。

### 6.1 【待 t2 落地复核】清单逐项结果（原 §4 的 8 项）

| # | 复核项 | 结论 | 证据 |
|---|---|---|---|
| 1 | JSON key 大小写（camelCase）与 `time` 毫秒 | ✅ | `types.ts SearchHit.time: number`（毫秒）；`indexer.ts` 直接透传 `event.time`；`index.ts` 同。客户端 `toEpoch` 兜底仅防御 |
| 2 | `anchorKey` 以 JSON null 出现 | ✅ | `types.ts anchorKey: string \| null`；`indexer.ts` `(row.anchor_key as string\|null) ?? null`，SQL 列可空；客户端归一化 `null→''` 不变 |
| 3 | `spans` 非重叠、相对截断后 text | ✅ | `composeHit`：`text.slice(0,MAX_TEXT)` 后 `computeSpans`（`search.ts:102-103`）；`mergeRanges` 合并重叠；`matchCount = spans.length` |
| 4 | 错误码枚举 | ✅（附注） | `E_NOT_READY`（服务缺失，`index.ts:554`）、`E_INTERNAL`（catch 兜底）实际存在；`E_EMPTY_QUERY/E_BAD_LIMIT` **未被实现使用**——空查询与非法 limit 被友好归一化（空查询返回 `{ok:true,hits:[],truncated:false}`，limit clamp 1..200 后默认 100，见 `indexer.ts:214-225`）。客户端不触发、不受影响；A9 检查点可按"归一化优先于错误"口径记录 |
| 5 | ready/building 组合语义 | ✅ | `index.ts status()`：`ready=servicesReady()`、`building=this.building \|\| status.building`、`degraded=status.degraded`、counts 出自 session_state |
| 6 | title 非空 + 实际升级形状 | ✅ | `applyTitleObservations` 按真实形状 `{sessionId, value:{title:{title}}}` 解析（H1 已修），失败/缺失保留 `id.slice(0,8)` 回退；附注：实现在值命中时不检查 `status==='fulfilled'`（安全，缺值即保留回退） |
| 7 | `truncated = hits.length >= limit` | ✅ | `indexer.ts:286` `truncated: hits.length >= limit`；客户端传 limit=60，语义成立 |
| 8 | surface 选项默认 all | ✅ | `SearchOptions.surface?` 默认 `'all'`（`indexer.ts:225`）；客户端不发该选项 → all；ADR-2 一致性 |

### 6.2 本次复核新发现（均不影响客户端正确性）

1. **role 契约偏差【已撤销——当前实现正确】**：本条基于 t7 时的旧快照；现 `src/search.ts:107-112` `hitRoleOf` 已为 `return 'other'` 兜底（user/assistant/tool 三类 → 对应，其余 → 'other'），与 §4.4/§6.1/B6 一致；客户端 `roleOf` 防御性重推导不变（todo/write→'other'，badge/筛选一致），QA 契约已定案 'other'。
2. **snippet 窗口公式差异【纯展示·不改】**：Host `buildSnippet` end=`max(firstEnd+radius,lastEnd)`（`search.ts:75`）；客户端自截窗口 end=`max(firstStart+120,lastEnd)`（`panel.tsx snippetView`）。差异 ≤ 首个匹配长度，仅窗口右缘几个字符，mark 渲染不受影响；为遵守 QA 已锁定的 snippetView 语义，不做客户端改动（如需像素一致请 qa 放行后再改）。
3. **`partial` 字段【注意·客户端有意忽略】**：search 响应含 `partial: this.building`（重建期间可查已索引部分）；客户端面板的"索引初始化中/重建中"状态由 status 轮询 banner 表达，未解析 `partial`——功能等价，记录在案。

### 6.3 结论

客户端与最终契约在实测实现上**完全对齐**：8/8 待复核项通过；3 条附注不构成客户端缺陷，其中 1 条（role 枚举）属 Host 契约偏差建议由 host-eng 在 t11 修复（客户端已防御，无需等）。REVIEW-client-eng.md 的 §1–§5 结论保持不变。
