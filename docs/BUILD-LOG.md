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
