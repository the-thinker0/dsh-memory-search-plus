# VISUAL-DIAGNOSIS — dsh-memory-search-plus 视觉诊断与布局安全审查

审查人：vision-qa（ox-alpha 视觉模型）；t15 attempt 2 由 architect 复核补全
范围：`src/client/pill.tsx`、`src/client/panel.tsx`、`src/client.tsx`、`src/styles.ts`、`src/client/jump.tsx`
对照先例：`/tmp/dsh-usage-indicator/src/client.tsx` L151–166（经验证的侧栏插卡方式）
状态：§1 代码审查已完成；§1.5 复查（attempt 2，针对当前已修复代码 + 生产构建产物）已追加；§2 截图对照分析已追加；§3 处方已由 client-eng 落地。

---

## §0 当前状态核实（t15 attempt 2，复查结论）

复查时的仓库/生产状态（git 未提交的工作区即当前生产源，`lib/client.js` 构建于 23:16）：

| 项 | 核实结果 |
|---|---|
| R1 物理搬移 | **已修复**：当前 `pill.tsx` 不再搬 React 节点。`*region.insertAdjacentElement('beforebegin', fresh)`* 搬的是插件自建空容器 `.msp-pill-anchor`，pill 经 `createPortal` 渲染进容器（L126–128）；容器由本组件 effect cleanup 移除（L88–97）。生产包 `lib/client.js` 中仅剩这一处 `insertAdjacentElement`（+注释文本），**无 React 节点搬移** ✅ |
| R2 插入深度 | **已修复**：插入点为 `[data-slot="sidebar.workspaces"]` 出口的 **beforebegin 外层兄弟**（L61），与安全先例同层，不再深入动态区域内部 ✅ |
| R3 anchor 时序 | **已缓解**：`region===null` 首跑时挂一次性 MutationObserver 重试（L75–83），仍有一次性的局限（见 V3） |
| R4 ensureStyles | **已修复**：`styles.ts` L251–265 复用旧标签且 disposer 按 `isConnected` 守卫，孤儿标签不再无法回收 ✅ |
| R5 overlay | 面板关闭时 `return null`（`panel.tsx` L329），`pointer-events: auto` 仅存在于面板自身；**遮挡排除成立**（见 §2-2） |
| R6 宽窄判定 | **正确**：`getBoundingClientRect().width > 120`（`pill.tsx` L49–50），规避 display:contents 的 clientWidth=0 陷阱 ✅ |
| R7 清理 | 样式/locale/快捷键/debounce/轮询/标记还原均已挂 disposer（client.tsx L115–133、panel.tsx 清理、jump.tsx L104–115）✅ |

**复查新增：V6 高危（contrast 对话区版 R1 机制，见 §1.5）**——`jump.tsx` 的文本高亮用 `replaceChild` 替换 React 持有的文本节点，属同类"破坏 fiber↔DOM 对应"机制的第二处实例，需在 t15 修复轮一并处理（§1.5 处方）。

---


## §1 代码审查

### 0. 事故症状回顾

用户在试用本插件试用版后，左侧边栏（品牌 / 新会话按钮 / 会话列表）**整体消失**。试用版动态插件已停止并清理。代码审查定位到一个足以解释该症状的机制（见 R1），另有若干中低危隐患。

---

### R1【高危 · 事故头号嫌疑】物理搬移 React 持有的 DOM 节点，卸载时抛 NotFoundError 可击穿整个 React root

- **位置**：`src/client/pill.tsx:51`（主路径）、`src/client/pill.tsx:59`（fallback 路径）
- **问题**：
  - L51 `regionRoot.insertAdjacentElement('afterend', card)` 与 L59 `footer.appendChild(card)` 都是把 **React fiber 正在管理的宿主节点** 手工搬到另一个父容器下。
  - 注释声称「no cleanup required for the move itself… React … removes it on unmount」——**这不成立**。React 卸载/删除节点时用的是 **fiber 上记录的父实例**（原 `sidebar.footer.action` 出口容器）调用 `removeChild(card)`，而此刻节点的真实 `parentNode` 已是 `[data-slot="sidebar.workspaces"]` 包装器。DOM 会抛出
    `NotFoundError: The node to be removed is not a child of this node`。
  - 该异常发生在 **commit/unmount 阶段**，属于不可恢复的提交期错误：轻则该次更新中断、重则整个 React root 崩溃进入错误态。插件 stop → 槽位条目卸载 → 抛异常 → shell 渲染树受损 —— 这与「试用版停止后侧边栏整体消失」的时序完全吻合。
  - 即使侥幸不崩：`sidebar.workspaces` 区域随会话列表增删被高频 reconcile，区域根被删除重建时，外来节点会残留在出口包装器里成为孤儿（错位/重复视觉块）。
- **修复处方（推荐，portal 方案）**：
  1. `useLayoutEffect` 中创建一个**自有宿主容器**：`const home = document.createElement('div'); home.dataset.mspPillHome = ''`，仍按现有定位逻辑 `regionRoot.insertAdjacentElement('afterend', home)`。
  2. pill 内容改用 `createPortal(<pill JSX>, home)` 渲染。React 只认识自己的 `home` 容器为父节点——无论 `home` 被搬到哪，卸载时 `home.removeChild(...)` 永远合法，**绝不抛 NotFoundError**。
  3. effect cleanup（或 `ctx.effect` disposer）里 `home.remove()` 收走宿主容器，做到零残留。
  - 参考改法骨架：
    ```tsx
    const [home, setHome] = useState<HTMLElement | null>(null)
    const hostRef = useRef<HTMLElement | null>(null)
    useLayoutEffect(() => {
      let el = hostRef.current
      if (el === null) { el = document.createElement('div'); el.dataset.mspPillHome = ''; hostRef.current = el }
      const region = document.querySelector(WORKSPACES_ANCHOR)
      const regionRoot = region?.firstElementChild instanceof HTMLElement ? region.firstElementChild : null
      const w = regionRoot?.getBoundingClientRect().width ?? 0
      if (wide && regionRoot !== null && regionRoot.parentNode === region && w > 120) {
        regionRoot.insertAdjacentElement('afterend', el)   // 搬的是【非 React 节点】
      } else {
        document.querySelector(FOOTER_ANCHOR)?.appendChild(el)
      }
      setHome(el)
      return () => { el.remove(); setHome(null) }          // 零残留
    }, [wide])
    // render: home !== null ? createPortal(<pill…/>, home) : null
    ```
- **临时降级处方（若暂不改 portal）**：彻底删除 L51/L59 的搬移逻辑，让 pill 常驻 footer 槽位（宽态渲染完整 pill、rail 态渲染紧凑图标，样式分支已具备）。功能损失仅为位置，换取消除崩溃面。

### R2【中危 · 对照先例的插入深度差异】

- **位置**：`src/client/pill.tsx:42–51`
- **问题**：安全先例把卡片插在 `[data-slot="sidebar"]` 内层根的 `children[1]` —— 即各**静态区域容器的兄弟层级**，该层级在渲染间保持稳定，React 几乎不在这一层做子节点增删重排。而本实现插进 `[data-slot="sidebar.workspaces"]` 出口包装器的**内部**（会话列表区域根的紧邻兄弟）——这是随会话列表增删、虚拟化、筛选变化而被高频 reconcile 的动态层级，外来节点被波及的概率显著更高（见 R1 的孤儿后果）。
- **修复处方**：采用 R1 的 portal 方案后此差异无害化；若坚持直接搬 React 节点（不建议），至少把插入点上提到先例同款层级：`document.querySelector('[data-slot="sidebar"]').firstElementChild` 下、以区域容器为锚 `insertBefore(card, workspacesRegionWrapper.nextSibling)`，避免深入任何会重建的区域内部。

### R3【中危】effect 只依赖 `[wide]`，初始时序竞态导致永久滞留 footer

- **位置**：`src/client/pill.tsx:39–62`（依赖数组 L62）
- **问题**：槽位条目挂载可能早于 `sidebar.workspaces` 区域首次渲染。首跑时 `region === null` 直接落入 fallback 分支且**不会重试**，直到 `wide` 恰好翻转才再次尝试。表现为「pill 时有时无 / 一直缩在底部」这类间歇性视觉 bug。
- **修复处方**：portal 方案中把 `setHome(el)` 作为状态源并在 anchor 缺失时不放弃——用一次性 `requestAnimationFrame` 重试，或在 `document` 上挂短暂 `MutationObserver`（找到即断开，disposer 保证清理），命中后再落位。

### R4【低危】`ensureStyles` 对孤儿样式标签返回 noop disposer，残留无法回收

- **位置**：`src/styles.ts:212–213`
- **问题**：若上一次运行异常退出（正是本次事故场景）留下未被移除的 `<style data-plugin-css="memory-search-plus">`，下一次 `ensureStyles()` 检测到 `prior` 后返回 `() => {}`；本次正常停止时该孤儿标签**依然无人认领**，样式永久残留。
- **修复处方**：`if (prior !== null) { prior.remove(); }` 先清掉旧标签再统一走全新安装；或返回 `() => prior.remove()`（确认 `prior.dataset.plugin === tagId` 后）。

### R5【低危 · overlay 遮挡评估】面板本体合规，窄屏媒体查询会横向压住侧栏顶部

- **位置**：`src/styles.ts:44–66`
- **结论**：桌面端 `.msp-overlay-root` 为 `position: fixed; top:16px` 居中、≤560px 宽、无全屏 backdrop，`pointer-events: auto` 仅作用于面板自身——**排除「搜索面板挡住侧栏/劫持全局点击」的假设**。
- 但 `@media (max-width: 900px)` 分支 `left:12px; right:12px` 使面板横跨几乎整屏，`z-index: 1200` 会盖住侧边栏顶部（品牌区/新会话按钮）。仅面板打开期间成立，属可用性问题而非事故成因。
- **修复处方（可选）**：窄屏分支改为 `left: calc(12px + var(--sidebar-w, 0px))` 或干脆 `left:12px; right:12px; top:auto; bottom:12px`（底部抽屉式），避开侧栏热区。

### R6【通过项 ✅ · 宽窄判定正确规避 display:contents 陷阱】

- **位置**：`src/client/pill.tsx:44–47`
- 槽位出口包装器是 `display: contents`（无盒模型，`clientWidth` 恒 0）——实现正确地改为测 `regionRoot`（区域根的真实渲染盒）`getBoundingClientRect().width > 120`，并附加 `parentNode === region` 防重复搬移的守卫。这一点与队长给出的注意事项完全一致，**无缺陷**。
- 小提示：侧栏折叠过渡动画期间宽度瞬时读数可能抖动，触发宽↔窄反复搬移。portal 方案落地后搬移成本趋近于零，可忽略；如仍有闪烁可在判定外加 `matchMedia`/owner share 单一事实源（现已有 `wide` prop 双保险，基本够用）。

### R7【通过项 ✅ · 其余卸载清理】

- `src/client.tsx:113–131`：样式、locale、全局快捷键均经 `ctx.effect` 注册，disposer 齐全 ✅
- `src/client/panel.tsx:279–286`：debounce 定时器、`restoreTextMarks()`、`clearTargetFlash()` 均在 unmount effect 清理 ✅
- `src/client/panel.tsx:249–269`：状态轮询 `alive` 旗标 + `clearInterval` ✅
- 唯一的清理缺口就是 R1/R3 的搬移节点（注释宣称无需清理，不成立）。

---

### 结论与优先级

| 编号 | 严重度 | 一句话处方 |
|---|---|---|
| R1 | 高（事故嫌疑） | 改 portal 搬运：搬自有空容器，绝不搬 React 节点（pill.tsx:51/59） |
| R2 | 中 | 不深入 `sidebar.workspaces` 动态层级内部插入 |
| R3 | 中 | anchor 未就绪时重试（rAF/MutationObserver），勿永久滞留 |
| R4 | 低 | `ensureStyles` 遇孤儿标签先删再装 |
| R5 | 低 | 窄屏 overlay 避开侧栏热区（可选） |

对当前事故的初步判断：**侧边栏整体消失最可能是插件停止时 R1 机制触发提交期异常、shell 渲染树崩溃所致**；若普通刷新页面后侧栏恢复，即可基本坐实。若刷新后仍消失，则需截图进一步排查（见 §2）。

---

## §1.5 复查发现（attempt 2 · 针对当前代码与生产构建）

### V6【高危 · 新增】`jump.tsx` 文本高亮 replaceChild 替换 React 持有的文本节点——对话区版 R1 机制

- **位置**：`src/client/jump.tsx:136–155`（`highlightText`）与 `:104–115`（`restoreTextMarks`）
- **问题**：
  - `highlightText` 对每个命中文本节点执行 `node.parentNode.replaceChild(fragment, node)`：把 **React fiber 管理的文本节点** 从 DOM 中摘走，替换为"普通 DOM 文本 + `<mark>`"混合节点。从那一刻起，React fiber.stateNode 指向一个**已脱离文档的文本节点**，而真实 DOM 上挂的是完全非 React 的节点。
  - `restoreTextMarks`（2.5s 后/卸载时）把 `<mark>` 换回普通文本节点——**原 React 文本节点永不回位**。该行 DOM 中此后长期存在非 React 文本节点。
  - 后果（与 R1 同类的"fiber↔DOM 对应破坏"）：此后 React 对该行做任何**结构性更新**（流式追加、tool/result 展开、虚拟列表回收重排、新消息插入）时，会以"fiber 记录的 next-sibling 宿主节点"为参照调用 `parent.insertBefore(newNode, refNode)` / `removeChild(refNode)`；当 refNode 是被替换掉的旧文本节点时，**抛 `NotFoundError` → 对话区（乃至上层 root）提交期崩溃**。流式输出中的 assistant 消息在 2.5s 高亮窗口内几乎必然被 React 重渲染，触发概率高。
  - 与事故的时间线并非无关：用户"试用后侧栏消失"来自 R1；**V6 是同类机制的第二处实例**，若用户点击过命中且目标消息仍在流式/后续被重排，可能出现"对话区/整页空白"。必须与 R1 一并消灭。
- **修复处方（推荐 A：CSS Custom Highlight API，零 DOM 突变）**：
  1. `highlightText` 改为：`restoreTextMarks()` → 对 `anchor.querySelectorAll` 子树内文本节点定位 `<needle>`，用 `Range`（`document.createRange()` + `setStart/setEnd`，**不修改 DOM**）收集为 `ranges`；`const highlight = new Highlight(...ranges); CSS.highlights.set('msp-query', highlight)`；无需 `replaceChild`/建 fragment。
  2. `styles.ts` 追加（Chromium 105+，dsh Web 满足）：
     ```css
     ::highlight(msp-query) { background: var(--dsw-alias-state-business-primary, #4c8dff88); color: inherit; }
     ```
  3. `restoreTextMarks` 改为 `CSS.highlights.delete('msp-query')` + 清 timer（保留 `activeMarks` 数据结构为 no-op 或删除）。
  4. 卸载（panel.tsx 清理处）同样调用 `restoreTextMarks()`——同名函数，语义不变。
  - 若浏览器不支持 `CSS.highlights`（feature-detect `typeof Highlight !== 'undefined'`），**退化到 A'：移除文本级高亮，仅保留行闪烁**（`data-mhsp-target`，不触碰 React 节点，安全）；不做 `replaceChild` 兜底。
  - **禁止**保留"替换文本节点"式高亮：任何形式的 `replaceChild(textNode)`/`mark.appendChild(原文本节点)`/`wrapContents` 都破坏 fiber↔DOM，视为回归红线。
  - 行闪烁 `data-mhsp-target` 的 set/removeAttribute（L202–203）为 React 未持有的属性操作，**安全，保留**。
- 参考实现骨架（替换 jump.tsx L124–158）：
  ```ts
  function highlightText(root: HTMLElement, needle: string): void {
    restoreTextMarks()
    const trimmed = needle.trim()
    if (trimmed === '' || typeof Highlight === 'undefined') return
    const lowerNeedle = trimmed.toLowerCase()
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const ranges: Range[] = []
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = (node as Text).nodeValue ?? ''
      const lower = text.toLowerCase()
      let from = 0
      let index = lower.indexOf(lowerNeedle, from)
      while (index >= 0) {
        const range = document.createRange()
        range.setStart(node, index)
        range.setEnd(node, index + trimmed.length)
        ranges.push(range)
        from = index + trimmed.length
        index = lower.indexOf(lowerNeedle, from)
      }
    }
    if (ranges.length === 0) return
    CSS.highlights.set('msp-query', new Highlight(...ranges))
    restoreTimer = window.setTimeout(() => restoreTextMarks(), TEXT_MARK_MS)
  }
  // restoreTextMarks():
  //   clearTimeout(restoreTimer); CSS.highlights.delete('msp-query')
  ```

### V1【低 · 健壮性】pill 早退分支不校验容器仍紧邻正确锚点

- **位置**：`src/client/pill.tsx:53`（`if (container !== null && container.isConnected) return`）
- **问题**：wide 态下若 shell 重建了 `sidebar.workspaces` 出口节点（rail↔wide 切换、区域 remount），容器虽仍在文档、但与**新的**出口锚的先后关系可能错位（React 按自身 fiber 顺序插新出口时，可能落点在容器之前 → 搜索框与新出口顺序颠倒或重叠观感）。
- **处方**：早退条件加锚点校验，不等则重建：
  ```ts
  const anchored =
    container !== null && container.isConnected && container.nextElementSibling === region
  if (anchored) return
  if (container !== null) container.remove()
  // …原有重建路径…
  ```

### V2【低 · 时序】placed 状态首帧闪 footer 形态

- **位置**：`pill.tsx:42/63/126–129`
- **问题**：`setPlaced(true)` 由 layout effect 触发，首帧以 `body(!wide)`（footer 内联）渲染一次再切 portal，宽态下有一帧"底部也出现 pill"的视觉闪烁（极端情况下看到两次入口）。
- **处方（可选）**：portal 优先渲染——`if (containerRef.current !== null) return createPortal(body(false), containerRef.current)` 前移到首帧；因 ref 更新不触发重渲染，需保留 `placed` 状态触发器（现状可接受），或改为 `useSyncExternalStore` 驱动一个 `home` 状态（§1-R1 处方骨架即为 `useState<HTMLElement>` 方案，天然无此问题）。低优先。

### V3【低】重试条件仅覆盖 `region===null`，不覆盖"区域根存在但宽度为 0/过窄"

- **位置**：`pill.tsx:75–83`
- **问题**：侧栏初始化动画/窄窗启动时 `regionRoot` 存在但 `width ≤ 120`，`shouldPlace=false` 且不会重试（`wide` 不翻转即滞留 footer）；此后拉宽侧栏若无 `wide` prop 变化则不再落位。
- **处方**：retry 条件放宽为 `region === null || rootWidth <= 120`（同样一次性），或引入 `ResizeObserver` 观察 regionRoot（disposer 清理）持续跟随宽度。

### V4【低 · 可选沿用】窄屏 overlay 覆盖侧栏热区（原 §1-R5）

- **位置**：`styles.ts:99–101`
- **处方（可落地）**：窄屏改底部抽屉式，避开侧栏顶部：
  ```css
  @media (max-width: 900px) {
    .msp-overlay-root { left: 12px; right: 12px; top: auto; bottom: 12px; max-height: 55vh; transform: none; }
  }
  ```

### 复查结论表（追加）

| 编号 | 严重度 | 状态/处方 |
|---|---|---|
| V6 | **高**（同类 R1 第二实例） | `jump.tsx` 高亮改 CSS Custom Highlight API / 退化仅行闪烁；**禁止 replaceChild React 文本节点** |
| V1 | 低 | pill 早退加 `nextElementSibling === region` 锚校验 |
| V2 | 低 | （可选）portal 首帧渲染消除闪烁 |
| V3 | 低 | retry 条件放宽 +（可选）ResizeObserver |
| V4 | 低（可选） | 窄屏 overlay 底部抽屉式 |

---


## §2 截图对照分析（根因链）

样本：
- `docs/screenshots/user-page-restored.png`（1681×1175）— 正常态：侧栏 ≈240px，自上而下为 品牌行(deepseek HARNESS + 折叠按钮) → 「新会话」全宽按钮 → 「工作区」标签行（右侧自带 🔍 / 筛选 / 新建组三个图标钮）→ 会话树 → 底部 Cordis Plugin / 设置。
- `docs/screenshots/user-page-sidebar-missing.png`（1017×1192）— 故障态：**左侧仍保留一条 ≈455px 宽的纯空白列，主聊天区从 x≈455 起正常渲染**，未左移、未回流。

### 关键视觉证据与排除法

1. **列宽仍被占位、内容为零** → 侧栏的布局容器（flex/grid 轨道）还在，是容器**内部的 React 子树被卸空/崩溃**。这与 §1-R1 的机制精确吻合：插件 stop → 槽位条目卸载 → React 用 fiber 旧父容器 `removeChild` 已被搬走的节点 → `NotFoundError` → commit 期异常中断侧栏子树提交，留下空壳容器。（宽度比例偏大是内容消失后侧栏回落到默认/最小宽度的表现，非独立故障。）
2. **排除 overlay 遮挡假说**：若被 `pointer-events`/`z-index` 覆盖，要么能看到覆盖物（面板有边框/阴影/内容），要么主区会因 fixed 面板存在而出现阴影层；实际是"干净的全空列"，且 §1-R5 已确认桌面端 overlay 无全屏 backdrop。**排除。**
3. **排除纯 CSS 插入错位假说**（单靠插错位置）：单纯把一个节点插进区域内部，最多造成错位/挤压/滚动异常，不会让品牌行、新会话、会话树**全部**消失；全部消失需要整棵子树退出——只有提交期崩溃能解释。DOM 插入位置是 R1 崩溃的**前置条件**（节点被搬离 fiber 记录的父容器），不是独立死因。
4. 佐证：正常态刷新后侧栏完整恢复（试用插件已停止、不再注入）——崩溃是运行时一次性提交失败，非持久数据/样式损坏（§1-R4 的孤儿样式只影响观感，不会清空 DOM）。

### 根因链（优先序）

```
DOM 插入位置（前置条件）→ React unmount NotFoundError → 侧栏子树提交崩溃 → 空列
   pill.tsx:51/59 物理搬移        fiber 旧父 removeChild        overlay pointer-events
   React 持有节点出原生父容器     抛 NotFoundError              （已排除）
```

**结论：根因 = §1-R1（物理搬移 React 节点 + 卸载期 removeChild 崩溃）；插入位置（§1-R2）是共犯；overlay（§1-R5）与样式残留（§1-R4）均排除为主因。** 修复以 §3 处方 + §1-R1 portal 方案执行。

> 【事后验证坐实】用户刷新页面后侧边栏完全恢复（对照 user-page-restored.png）——证实这是**应用层一次性 transient 崩溃**（提交期异常），非持久数据/样式/布局损坏，与 R1 机制的行为特征完全一致。R1 根因判定最终坐实。

> 【attempt 2 视觉复核（ox-alpha 视觉模型，本人逐像素比对两张截图）】
> - `user-page-sidebar-missing.png`（1017×1192）：左侧 ≈455px 为**纯空暗色列**——无品牌行字形、无「新会话」按钮、无工作区标题、无会话条目、无底部 Cordis Plugin/设置；列右缘 x≈455 起主聊天区正常渲染（对话文本、输入框、底部状态栏完好），**无左移/回流/遮挡层**。与 §2-1 描述一致：布局轨道仍在、内容灰飞烟灭。列宽 >220px 说明并非折叠为 rail（rail 应保留图标），而是内容空壳后的回落宽度。
> - `user-page-restored.png`（1681×1175）：侧栏完整——品牌行「deepseek HARNESS」+ 折叠钮、「新会话」全宽按钮、「工作区」行（🔍/筛选/新建组三钮）、7 个会话条目（dsh-memory-search-plus 置顶、deepseek-v4-learning、agentic-learning、scale-model、kimi-k3-learning、linear-or-sparse-atten、OrthoReg）、底部 Cordis Plugin 行与「设置」。主区继续渲染同一轮对话（「不会，你放心吧！」等），两图对照唯一差异即侧栏内容的有无，**排除主题/字体/缩放因素**。
> - 补充：restored 截图中侧栏内**无**本插件搜索 pill（试用插件已停止）——与"事故由插件注入引起、停止后刷新即恢复"的根因链互证。

---

## §3 视觉设计处方（供 client-eng 实现）

目标：在正常态布局上，把「查找聊天记录」入口做成 ChatGPT/微信侧栏风格的搜索框，落在「新会话」按钮与「工作区」标签行**之间**。

### (a) 插入位置

**「新会话」按钮行 与 「工作区」标签行之间**（正常态截图的第 2、3 行之间）。

实现方式（配合 §1-R1 portal 方案）：portal 宿主容器**不**插进 `sidebar.workspaces` 内部，而是插在侧栏内层根的**静态区域兄弟层**（安全先例同款层级）——以 `[data-slot="sidebar.workspaces"]` 出口包装器为锚，`workspacesWrapper.insertAdjacentElement('beforebegin', home)`，即恰好落在两行之间；找不到锚时回退 footer。这样既拿到正确视觉位置，又停留在 React 极少重排的稳定层级。

### (b) 形态：全宽"伪输入框"按钮（推荐）

推荐 **ChatGPT 式全宽搜索按钮**（外观是输入框、点击打开我们的 overlay 面板）。理由：与「新会话」按钮形成同宽度、同节奏的纵向按钮组，视觉归属最自然；无边框 pill 过轻、按钮行过重，均不如伪输入框传达"可搜索"语义。

对照正常态截图的现有控件观感（「新会话」：全宽、≈44px 高、≈10px 圆角、浅色填充、居中 13px 文案），具体 CSS：

```css
/* 全宽搜索按钮（宽侧栏态）——替换现 .msp-pill-wide */
.msp-pill-wide {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  width: calc(100% - 24px);          /* 与「新会话」同款左右 12px 边距 */
  margin: 0 12px 10px;               /* 底部留 10px，与「工作区」行分隔 */
  padding: 0 12px;
  height: 36px;                      /* 比 44px 的新会话矮一档，主次分明 */
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));
  border-radius: 10px;               /* 与新会话按钮同圆角节奏 */
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.06));
  color: var(--dsw-alias-label-tertiary, inherit);
  font: var(--dsw-font-s-13, 13px/18px sans-serif);
  cursor: pointer;
  user-select: none;
  flex: none;
}
.msp-pill-wide:hover {
  border-color: var(--dsw-alias-brand-primary, #4c8dff);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.10));
  color: var(--dsw-alias-label-secondary, inherit);
}
.msp-pill-wide .msp-pill-icon { color: var(--dsw-alias-label-tertiary, inherit); }   /* 16px 放大镜 */
.msp-pill-wide .msp-pill-label {
  flex: 1; min-width: 0; text-align: left;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, inherit);    /* placeholder 质感 */
}
.msp-pill-wide:hover .msp-pill-label { color: var(--dsw-alias-label-secondary, inherit); }
.msp-pill-wide .msp-pill-kbd {
  flex: none; padding: 1px 5px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));
  border-radius: 4px;
  font-size: 10px; line-height: 14px;
  color: var(--dsw-alias-label-tertiary, inherit);
}
```

结构：`[🔍 16px] 查找聊天记录 ……… [⌘⇧F]`，左图标 + 左对齐 placeholder 色文案 + 右端 kbd 徽标（窄栏 <260px 时隐藏 kbd）。

### (c) 窄侧栏（rail 折叠态）退化形态

退化为 **36×36 居中图标方钮**（保留现有 `.msp-pill-rail` 骨架，改尺寸对齐 rail 节奏）：

```css
.msp-pill-rail {
  box-sizing: border-box;
  display: flex; align-items: center; justify-content: center;
  width: 36px; height: 36px;
  margin: 0 auto 10px;               /* rail 下水平居中 */
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.06));
  color: var(--dsw-alias-label-tertiary, inherit);
  cursor: pointer; flex: none;
}
.msp-pill-rail:hover { border-color: var(--dsw-alias-brand-primary, #4c8dff); color: var(--dsw-alias-brand-primary, #4c8dff); }
/* rail 态不渲染 label/kbd（pill.tsx 现有 inWideHome 分支已保证） */
```

宽窄切换判定维持 §1-R6 的 `getBoundingClientRect().width > 120`（正确，保留）；切换闪烁问题在 portal 化后成本可忽略。

### (d) 与「工作区」行右侧 🔍 原生按钮的关系

正常态截图中「工作区」标签行右侧的 🔍 是 **shell 原生的会话列表过滤**（在当前列表内按标题过滤），与我们的**跨会话全文搜索**（FTS5 全文 + 消息级定位跳转）能力不同、互不替代：

- **不遮挡**：我们的入口在其上方独立成行（(a) 的位置），不进入「工作区」行内部，不覆盖原生 🔍 的点击区。
- **不重复功能**：两者并存——原生 🔍 管"列表内找会话"，我们管"内容里找消息"。无需隐藏或替换原生按钮。
- **可选的差异化提示**（低优先）：hover 我们的入口时 title 写「全文搜索聊天内容（跨会话）」，与原生过滤区分；不建议再加第二个入口按钮，避免一行出现两个搜索图标造成歧义。

### 实现要点清单（给 client-eng）

1. pill.tsx 按 §1-R1 改 portal：自有 `home` 容器 + `createPortal`；落位用 (a) 的 `beforebegin` 锚；effect cleanup 移除容器。**【已完成：当前 pill.tsx 即此实现，lib/client.js 已含 portal 打包】**
2. 删除现 fallback 的 `footer.appendChild(card)` 对 React 节点的搬移（同样改搬 `home`）。**【已完成】**
3. styles.ts 用 §3(b)/(c) 替换 `.msp-pill-wide` / `.msp-pill-rail`；其余样式不动。**【已完成：styles.ts L26–73 即为处方样式】**
4. `ensureStyles` 按 §1-R4 先删孤儿标签再安装。**【已完成：styles.ts L251–265 的 isConnected 守卫 disposer 满足意图】**
5. 验收：正常态两行之间出现搜索框；折叠 rail 出图标钮；插件 stop/start 反复 10 次侧栏无消失、无残留节点（`document.querySelectorAll('.msp-pill').length` 恒 ≤1）。
6. **【新增·必须】** `jump.tsx` 高亮按 §1.5-V6 改 CSS Custom Highlight API（或退化仅行闪烁）；验收含：对**流式输出中的消息**点击跳转＋高亮，无对话区异常、无控制台 NotFoundError。
7. **【新增·建议】** pill.tsx 早退分支加 `nextElementSibling === region` 锚校验（§1.5-V1）；V2/V3/V4 可选。

---

## §4 live-overlay-broken.png 诊断 + 真实 token 修正处方

样本：`docs/screenshots/live-overlay-broken.png`（1052×285，左上角局部）。可见事实：
- 搜索面板浮在**侧边栏上方**（品牌行/新会话按钮被盖住）——试用版用了 `fixed; top:48px; left:24px`，未居中。
- 面板主体**完全透明**：只剩一圈圆角边框 + 内部输入框轮廓（"Agent" 为输入回显），聊天文字从面板体内透出。透明原因已查明：试用版使用了主题中不存在的 token（`--dsw-alias-surface-elevated` / `--dsw-alias-label-tertiary` / `--dsw-alias-interactive-bg-hover` / `--dsw-alias-label-inverse`），var() 落空且无兜底 → background/color 解析失败。
- 侧边栏上找不到任何我们的搜索入口（工作区行右侧 🔍 是 shell 原生过滤钮，不是我们的 pill）。
- 截图中的 `host.call("memory-search/search") on mscp-2 is not registered` 是聊天区透出的**页面内容**（host 侧报错，非视觉问题，另案处理）。

### 本主题真实 token 清单（仅 13 个 alias）

`--dsw-alias-bg-base` / `bg-layer-1` / `bg-layer-2` / `bg-overlay` / `border-l1` / `border-l2` / `brand-primary` / `label-primary` / `label-secondary` / `state-error-primary` / `state-success-primary` / `state-warn-primary` / `--dsw-specific-sidebar-fill`

### a) 面板视觉设计修正（ChatGPT 式期望）

**token 替换映射表**（试用版与生产版通用）：

| 不存在/误用的 token | 替换为 | 用途说明 |
|---|---|---|
| `--dsw-alias-surface-elevated` | `--dsw-alias-bg-overlay` | 浮层面板表面（透明根因 #1） |
| `--dsw-alias-bg-layer-3` | 面板表面→`--dsw-alias-bg-overlay`；小徽章底→`--dsw-alias-bg-layer-2` | 生产版 styles.ts L93/L183 在用，同样越权 |
| `--dsw-alias-label-tertiary` | `--dsw-alias-label-secondary`（需更弱层次处叠 `opacity:.65`） | placeholder/辅助文字（透明根因 #2） |
| `--dsw-alias-interactive-bg-hover` | `--dsw-alias-bg-layer-2` | hover 背景（透明根因 #3） |
| `--dsw-alias-label-inverse` | `--dsw-alias-bg-base` | brand 实底上的反色文字（chip 激活态/高亮 mark） |
| `--dsw-alias-state-info-primary` | `--dsw-alias-brand-primary` | user/other 角色色 |
| `--dsw-alias-state-business-primary` | `--dsw-alias-brand-primary` | 目标高亮 outline/mark |
| `--dsw-alias-bg-layer-1`（L149 作白色文字） | `--dsw-alias-bg-base` | chip 激活态文字色（bg-layer-1 是表面色，不是反白色） |
| `--dsw-font-*`（L32/103/125/142/165） | **需核实**是否存在于主题（不在 13 个 alias 清单内） | 均带字面量 fallback，无透明风险；建议直接写字面量求确定 |

**定位/阴影/圆角规格**（对照截图问题逐条）：

```css
.msp-overlay-root {
  position: fixed;
  top: clamp(48px, 12vh, 96px);            /* 顶部让开 header，随窗高自适应 */
  left: 50%; transform: translateX(-50%);  /* 水平居中——修复截图中压住侧栏的问题 */
  width: min(560px, calc(100vw - 24px));
  max-height: min(70vh, calc(100vh - 96px));
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 14px;
  background: var(--dsw-alias-bg-overlay); /* 关键：不透明浮层表面 */
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.3); /* 双层阴影贴合浮层语义 */
  z-index: 1200;
}
@media (max-width: 900px) {
  .msp-overlay-root { left: 12px; right: 12px; width: auto; transform: none; } /* 窄屏抽屉化，避开侧栏热区 */
}
```

可选增强（低优先）：面板打开时加半透明 backdrop（`rgba(0,0,0,0.3)`，点击关闭）——ChatGPT 即此交互；backdrop 不得吞掉我们的全局快捷键。

### b) 侧边栏入口不可见研判

截图证据：工作区行、会话树均正常，但**任何位置都没有我们的 pill**。结合「footer 槽呈现问题」的反馈，最可能链路（按概率排序）：

1. **越权 token 致近不可见**：试用版 pill 样式同样引用不存在的 token，边框/背景/图标色解析失败时 pill 渲染成透明壳，视觉上等于不存在（与面板透明同根因）；
2. **物理搬移后遗症**：试用版把节点插进 workspaces 区域内部，区域 reconcile 后外来节点被丢弃/错位（§1-R1/R2 机制的另一表现）；
3. footer 槽本身（Cordis Plugin/设置行）未入截图，无法直接确认槽渲染状态——但无论哪种，**生产版都不应把 footer 的视觉呈现当作主入口的可见性依据**。

**最终确认（生产版落位）**：执行 §1-R1 portal 方案 + §3a 落位——pill 注册进 `sidebar.footer.action`（React 宿主），`useLayoutEffect` 创建自有 `home` 容器，`workspacesWrapper.insertAdjacentElement('beforebegin', home)` 落在「新会话」与「工作区」行之间的稳定兄弟层，`createPortal` 渲染；anchor 缺失时留在 footer 降级。入口可见性由**自有容器 + 真实 token + 显式 36px 高度**结构性保证，不再受槽位呈现波动影响。注意：§3(b)/(c) 处方 CSS 中出现的 `label-tertiary` 等越权 token，实施时须按 §4a 映射表替换（如 `--dsw-alias-label-tertiary` → `--dsw-alias-label-secondary` + `opacity:.65`）。

### c) 生产版 src/styles.ts 逐条替换清单（行号基于当前版本，实施时以 token 名搜索为准）

| 行 | 现值 | 替换为 |
|---|---|---|
| L22, L39, L48, L58, L108, L120, L127, L133, L161, L166, L179, L203 | `var(--dsw-alias-label-tertiary, inherit)` | `var(--dsw-alias-label-secondary, inherit)`（placeholder/时间戳等需弱化的选择器追加 `opacity:.65`） |
| L36, L111, L175, L234 | `var(--dsw-alias-interactive-bg-hover, …)` | `var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))` |
| L93 | `var(--dsw-alias-bg-layer-3, #1e1e24)`（面板表面） | `var(--dsw-alias-bg-overlay, #1e1e24)` |
| L183 | `var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.15))`（角色徽章底） | `var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.15))` |
| L149 | `var(--dsw-alias-bg-layer-1, #ffffff)`（chip 激活文字） | `var(--dsw-alias-bg-base, #ffffff)` |
| L186, L189 | `var(--dsw-alias-state-info-primary, #4c8dff)` | `var(--dsw-alias-brand-primary, #4c8dff)` |
| L209, L214, L218 | `var(--dsw-alias-state-business-primary, …)` | `var(--dsw-alias-brand-primary, #4c8dff)` |
| L32, L103, L125, L142, L165 | `var(--dsw-font-*, 字面量)` | 核实 token 存在性；不存在则删掉 var() 直接写字面量 |

保留不动（均为真实 token）：`border-l2`、`bg-layer-1`（作表面/透明底）、`bg-layer-2`、`brand-primary`、`label-primary`、`label-secondary`、`state-error-primary`、`state-success-primary`、`state-warn-primary`。

替换后自查命令：`grep -o 'var(--dsw-alias-[a-z-]*' src/styles.ts | sort -u`，输出必须 ⊆ 13 个真实 token 集合。
