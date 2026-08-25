# BUILD-LOG — 构建链验证与安装冒烟

> 任务 t10（packager）· 2026-08-25 · 环境：Node v22.23.2 / pnpm 11.22.0 / tsdown 0.22.14 / dsh CLI 0.1.1-rc.2

## 结论

**PASS**——`pnpm run check`（typecheck → tsdown build → pack dry-run）全绿；宿主产物与客户端产物均符合 dsh 插件约定；`dsh plugin --profile web add file:...` 安装冒烟无报错，安装后已移除并完整还原 profile（profile 恢复为 6 包/8 bundle 的原始状态，cordis.patch.yml 保持 `[]`，无残留）。

## 1. 构建

```sh
pnpm install --frozen-lockfile   # Already up to date（锁文件一致）
pnpm run check                   # typecheck + build + pack --dry-run
```

| 步骤 | 结果 |
| --- | --- |
| `tsc -p tsconfig.host.json` | 0 错误 |
| `tsc -p tsconfig.client.json` | 0 错误 |
| `tsdown` host（ESM） | `lib/index.js` 27.44 kB（gzip 8.41 kB） |
| `tsdown` client（CJS+包装） | `lib/client.js` 57.53 kB（gzip 15.19 kB）+ map |
| `pnpm pack --dry-run` | 正确包含 `cordis.patch.yml / lib/index.js / lib/client.js / lib/client.js.map / LICENSE / package.json / README.md / README.zh.md` |

## 2. 产物契约核验

- `lib/client.js` 顶部：`window.__ModuleLoader__.load({ id: "dsh-memory-search-plus", factory: (require) => { … ` ✔（id 精确匹配）
- 客户端依赖外置：`require("react") / require("react-dom") / require("react/jsx-runtime")` ✔，未内联 react，与 landmarks 产物模式一致
- `lib/client.js` 尾部：`exports.apply = apply; exports.inject = inject; return module.exports; } });` + sourcemap ✔
- `lib/index.js`：纯 ESM，`export { apply, createSearchIndex, inject, name }`；`name === "memory-search"` ✔
- 无 `node:sqlite` 静态导入（仅函数内 `await import("node:sqlite")`，符合降级契约）✔
- `node --input-type=module` 动态导入 `lib/index.js` 成功：`{ name, inject:[], apply:Function }`；`inject: []` 为架构定案（可选服务 `ctx.get`，不硬 inject 避免 waiting）✔

## 3. 安装冒烟（web profile）

```sh
dsh plugin --profile web add file:/home/yinshuheng/code/dsh-memory-search-plus
```

- 结果：成功，`+ dsh-memory-search-plus file:...`，无报错（唯一提示为 profile 既有 peer 依赖 WARN，非本包引入）
- `dsh plugin --profile web list`：`dsh-memory-search-plus@file:... (react@18.3.1)` 出现在依赖列表 ✔
- `package.json dsh.profile.bundles` 追加了 `"dsh-memory-search-plus"` ✔；`node_modules/dsh-memory-search-plus/lib/{index.js,client.js,client.js.map}` 就位 ✔
- profile 的 `cordis.patch.yml` 保持 `[]`——bundle patch 由 dsh 启动时按各 bundle 的 `dsh.bundle.patch` 读取，不写入用户 patch 层（与 landmarks 一致）✔

安装冒烟完成后执行 `dsh plugin --profile web remove dsh-memory-search-plus` 还原：`list` 回到 6 包，bundles 回到原 8 项，node_modules 无残留 ✔。
注意：`file:` 安装于安装时刻取的本地文件（非 symlink 语义），开发迭代后需重新 add 才能刷新 profile 内副本；发布后按 README 使用 registry/github 安装。

## 4. 非阻塞观察（供 t9/t12 参考，不改 src）

- tsdown client 构建有一条 **COMMONJS_VARIABLE_IN_ESM 警告**（`src/client.tsx:165`）：源文件同时使用 ESM `export`（`export const inject` / `export function apply`）与 CJS 风格 `exports.apply = apply; exports.inject = inject;`。产物正确（工厂内 `exports.apply/inject` 赋值存在），仅 rolldown 静态提示。可选清理：改为 `export { apply, inject }` 并删掉尾部两行 CJS 赋值（属 client-eng src 领地，由 t12/fix 决定）。

## 5. 后续（终验）

- `scripts/bench.mjs --impl lib/index.js`（QA 契约，动态 import 加载 ESM 产物）——留给 t9/t14 终验执行。
- 宿主插件实机 `dsh web` 重启加载验证——发布/终验阶段由 captain 执行（本冒烟未重启 web，避免影响进行中的会话环境）。

## 6. 追加：@Remote Service 依赖变更（2026-08-25，第二次验证）

- `package.json` dependencies 新增 `@deepseek-ai/dsh-typert-protocol@^0.1.1-rc.2`（以宿主实际安装版本 0.1.1-rc.2 为准，`^0.1.x` 同段）；`pnpm install` 解析到 0.1.1-rc.2，pnpm-lock.yaml 已更新（提交 196fc1e）。
- `pnpm run check` 重跑全绿（tsc host/client 0 错；lib/index.js 28.31 kB / lib/client.js 57.78 kB + map；pack dry-run 通过）。
- 安装冒烟重跑：`dsh plugin --profile web add file:...` 无报错，profile 内 `@deepseek-ai/dsh-typert-protocol@0.1.1-rc.2` 安装成功；从 profile 目录 `import('@deepseek-ai/dsh-typert-protocol')` 解析成功，导出含 `Remote / RemoteScope / TypertRemoteService / bindTypertRemote` 等（@Remote Service 面）；随后 remove 还原 profile（6 包 / 8 bundle，无残留）。
- 当前产物中 `lib/index.js`/`lib/client.js` 尚无 dsh-typert-protocol 引用（src 侧 @Remote 修正尚未落地该 import）；待 src 侧修正落地后需再跑一次构建验证（预期 host 产物新增一条外置 import，tsdown 默认不打包 dependencies —— 与 landmarks zod 同模式，运行时由插件安装目录解析）。

## 7. @Remote 修正落地后的第三次验证（2026-08-25）

- host-eng 的 @Remote 修正已落地：`src/index.ts` import `{ Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'`；`class MemorySearchRemoteService extends TypertRemoteService`（`super(ctx, 'memorySearch')`，wire 命名空间默认 = serviceKey）；`apply()` 直接 `new MemorySearchRemoteService(ctx)`（Service 构造即完成 fiber-scope 注册，卸载自动移除；此前 `ctx.effect(() => new S(ctx))` 写法触发 TS2769——effect 要求返回 disposer 函数，实例不是）。
- `pnpm run check` 全绿（tsc host/client 均 0 错）：lib/index.js 28.52 kB，lib/client.js 57.79 kB + map，pack dry-run 通过。
- `lib/index.js` 首行新增外置 import：`import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";` ✓（与 §6 预期一致，tsdown 默认不打包 dependencies）。
- `lib/client.js`：`window.host`/`host.call` 引用 **0**（含注释）；`remote.memorySearch` 引用 3 处（inject 数组 + 两处槽位 props）；ModuleLoader 包装完好。
- node 动态导入 lib/index.js 成功：name='memory-search'，exports = apply/createSearchIndex/inject/name。
- 注意：`lib/` 已按当前 src 重建并随本日志提交（产物随 fix 流更新，最终 t14 之前需再同步一次）。
- 候选遗留（t13 决策）：host `inject: []`（架构定案：可选服务 ctx.get）；`@Remote` 装饰器经 applyRemoteMark 手动应用（tsdown/rolldown 不转换 TS 装饰器——宿主产物无裸 @Remote 语法，Node 可解析），此为 host-eng 定案，非打包问题。

## 8. 关键修正：@deepseek-ai/dsh-typert-protocol 从 dependencies 改为 optional peer（第四次验证，2026-08-25）

**背景（QA 提示的 Remote 可达性风险被证实）**：gateway（dsh-api-gateway）通过 `remoteMethods(service)` 发现 @Remote 方法，而该实现只读 `@deepseek-ai/dsh-typert-protocol` **模块私有 WeakMap**（`markers`，keyed by 类原型）。因此「插件与 gateway 必须绑定同一物理模块实例」，否则 markers 不可见 → SRC 发现为空 → `remote.memorySearch.*` 报 invocation-unavailable。

**双锚点解析机制**（dsh-app-boot profile 文档，lib/index.js:287-306）：bundle 先按 dsh 安装解析、再按 profile 目录解析；`$DSH_HOME/profiles/node_modules` 是「每个 in-box 包一个符号链接」的共享回退目录（其中 `@deepseek-ai/dsh-typert-protocol` → dsh 安装内的同一物理副本）。

实验 A（dependencies 布局）：profile 内安装了自己的副本，plugin 的 import 解析到 `~/.dsh/profiles/web/node_modules/@deepseek-ai/dsh-typert-protocol`（store 副本）→ **与 gateway 双副本，markers 隔离** ✗。
实验 B（optional peer 布局）：profile 不再安装副本（解析回退到 `~/.dsh/profiles/node_modules/...` 符号链接）→ plugin import 解析到 **gated 同一模块**（`.../dsh/node_modules/@deepseek-ai/dsh-typert-protocol`）✓。

**因此本次变更**：package.json `dependencies` 移除 `@deepseek-ai/dsh-typert-protocol`，改为 `peerDependencies`（`^0.1.1-rc.2`）+ `peerDependenciesMeta.optional: true` + `devDependencies` 精确 `0.1.1-rc.2`（供 tsc/本地开发）。注意：**打包进产物反而更糟**——bundle 内自成一份模块，自有私有 WeakMap，同样与 gateway 副本隔离；external + peer（宿主单例）才是唯一正确布局。（zod 仍为 dependencies：非身份敏感模块，与 landmarks 同模式。）

**运行时可达性冒烟**（bare Cordis Context + DSH_HOME=/tmp/msp-smoke，对当前 lib/ 产物）：
- [3] `ctx.get('memorySearch')` → MemorySearchRemoteService ✓（Service 构造即注册）
- [4] `typertRemote` 绑定：serviceKey/namespace 均为 `memorySearch` ✓（service 引用经 proxy 包装，gateway 用 originalOf 解包，符合其验证逻辑）
- [5] `remoteMethods(service)`：`search,status,reindex` ✓（applyRemoteMark 手动装饰器协议生效，mark 落到类原型表）
- [6] search/status/reindex 均可调用 ✓
- [7] `status()` → `{ok:true, ready:false, indexedSessions:0, indexedDocs:0, building:false, degraded:false}`（无 dsh 服务时的降级形状）✓
- [8] `search({query:'中文'})` → `{ok:false, error:{code:'E_NOT_READY', message:'会话查询服务不可用'}, hits:[], truncated:false, partial:false}` ✓（Remote 方法调用链端到端可用，错误契约形状正确）
- `reindex()` → `{ok:true, started:true}` 并后台 `rebuildAll()`（裸 ctx 下后台对账循环持活事件循环——冒烟脚本需强制退出，属冒烟环境产物，非产品缺陷；真实环境由 sessionQuery/sessionPersistence 就绪判断）
- 已清理冒烟脚本；profile 已移除插件还原。

**当前 tsc 门状态**：src/indexer.ts 出现进行中的 TS2739（249/353 行，SearchIndex 接口新增 sessionState/markSessionDirty/clearSessionDirty/listSessionIds 后 indexer 未同步实现——session_state 持久化改造进行中）。此属 host-eng/qa 在途代码，**待其完成后我重跑 check 并重建 lib/**；本日志 §8 之前的状态均为最新绿色产物。

## 9. session_state 改造落地后的第五次验证（2026-08-25）

- host-eng/qa 修复后：`pnpm run check` 全绿（tsc host/client 0 错）；lib/index.js 36.95 kB（含 session_state 持久化 + title 升级路径——新导出 applyTitleObservations / reindexConcurrency / upgradeTitlesWith），lib/client.js 57.79 kB + map；pack dry-run 通过。
- 运行时冒烟（bare Context + DSH_HOME=/tmp，进程末 process.exit(0) 规避后台对账事件循环）：服务注册 ✓、typertRemote 绑定 'memorySearch' ✓、remoteMethods=search,status,reindex ✓、三方法可调用 ✓、status()={ok:true,ready:false…} ✓、search()={ok:false,E_NOT_READY} ✓、reindex()={ok:true,started:true} ✓。
- 安装冒烟 round-trip：add → 7 包并列出 dsh-memory-search-plus → remove → 6 包还原，无报错。
- 本状态为当前最新绿色产物（lib/ 已随 §9 提交）。

## 10. 上线前最终构建（2026-08-25 · captain 最终构建指令）

- `pnpm run check` 全绿：tsc host/client 0 错；tsdown 重建 lib/index.js 42.09 kB（gzip 12.99）、lib/client.js 58.18 kB（gzip 15.53）+ map；pack --dry-run 内容正确（cordis.patch.yml / lib×3 / LICENSE / package.json / README×2）。
- 最终修改产物核验（captain 指令项）：
  - `grep -c "ORDER BY surface" lib/index.js` → **0**（全 bundle 无任何 ORDER BY——SQL 排序移除，排序移至 JS）✓
  - roleOf 回退：`return "other"` 存在（role 枚举含 other 分支）✓
  - 性能 JS 排序：`.sort((` 出现 3 次（结果排序路径）✓
- 状态：构建链 PASS，产物就绪，t14 终验可开始。

## 11. 性能直测后的最终重建（2026-08-25 · captain 指令）

- 仓库验证：tsc host ✅；vitest **165 通过 / 12 跳过 / 0 失败**（QA 背书）。
- 性能直测（QA/captain 实测 `node scripts/bench.mjs --impl lib/index.js`）：建库 **3.70 s / 10 万事件**；查询 **p95 3.7 ms**；1M 外推 **≈37 s 建库 / 36.5 ms 查询**——全部达标（目标 <60 s / <300 ms）。此前 §2 识别的中文宽词风险已解决（ORDER BY 移除 + JS 排序 + 查询侧裁剪后实测 p95 降至 3.7 ms）。
- `pnpm run check` 全绿：tsc host/client 0 错；lib/index.js **43.00 kB**（gzip 13.32）、lib/client.js 58.18 kB（gzip 15.53）+ map；pack --dry-run 通过。
- 状态：本提交为上线终版产物（§10 的 ORDER BY/role/sort 核验项继续成立）；`--impl lib/index.js` 复测背书由 qa 即刻执行以完成 t14 终验。

## 12. 冻结构建（2026-08-25 · ADR-10 终稿 · captain 指令，此后不再改码）

- 代码新增（tokenizer.ts `queryTokens` 空集回退，ADR-10 终稿）：查询分词为空集时回退到单字符/保底 token——已验证 `3天→"3"` 非空、`天→"天"`、`聊天记录→聊天|天记|记录`、`Agentic RL→agentic|rl`；仓库验证 tsc ✅ + vitest **165/12/0** ✅。
- 冻结构建：`pnpm run check` 全绿（tsc host/client 0 错）；lib/index.js **43.09 kB**（gzip 13.34）、lib/client.js 58.18 kB（gzip 15.53）+ map；pack --dry-run 正确。
- **冻结线**：本轮为最终产物；后续仅更新文档/发布材料，不再改动代码与 lib 重建。
- 下一步：qa 背书（`node scripts/bench.mjs --impl lib/index.js` 复测 + 结论写入 REVIEW.md）→ captain 正式安装。

## 13. Grok 修复后最终重建（2026-08-26 · captain 指令）

- 三层 Grok 修复已入 src（client-eng×3 + captain×3：世代循环 / started / G2-bak；qa 并行补测试缺口）。
- `pnpm run check` 全绿：tsc host/client 0 错；lib/index.js **44.67 kB**（gzip 13.72，含三层 fix）、lib/client.js **58.80 kB**（gzip 15.82）+ map；pack --dry-run 通过。
- vitest 快速复核：**165 通过 / 12 跳过 / 0 失败**（9 个文件，922ms）。
- package.json 新增脚本（qa）：`bench` = `node scripts/bench.mjs --impl lib/index.js`、`stress` = `node scripts/stress.mjs --impl lib/index.js`（有界压力测试：1M 规模贵路径模拟，不堆 TB 数据）。
- 状态：本提交为 Grok 修复后的最新产物；captain 将执行重装（remove+add）+ `pnpm stress` 三种模式压力测试后再请重启验收。
