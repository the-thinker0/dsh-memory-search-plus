window.__ModuleLoader__.load({
	id: "dsh-memory-search-plus",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_dom = require("react-dom");
		let react_jsx_runtime = require("react/jsx-runtime");
		/** Install plugin-owned styles (idempotent); returns the disposer. */
		/**
		* Install plugin-owned styles (idempotent — repeated calls reuse the
		* existing tag) and return a disposer that only removes the tag when it is
		* still connected to the document, so an owner whose fiber outlives a
		* re-created tag never orphans or double-removes it.
		*/
		function ensureStyles() {
			const tagId = "memory-search-plus";
			const tag = document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) ?? (() => {
				const created = document.createElement("style");
				created.dataset.plugin = tagId;
				created.dataset.pluginCss = tagId;
				created.textContent = "\n/* ---------- sidebar entrance pill ---------- */\n/* VISUAL-DIAGNOSIS §3(b)/(c): ChatGPT-style pseudo-input button (wide) and a\n   36×36 centered icon square (rail). */\n.msp-pill {\n  box-sizing: border-box;\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));\n  border-radius: 10px;\n  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.06));\n  color: var(--dsw-alias-label-secondary, inherit);\n  cursor: pointer;\n  user-select: none;\n}\n.msp-pill-wide {\n  flex: none;\n  width: auto;\n  align-self: stretch;\n  margin: 0 2px 8px;\n  padding: 0 12px;\n  height: 38px;\n  font: 14px/22px sans-serif;\n  border-radius: 12px;\n}\n.msp-pill-wide:hover {\n  border-color: var(--dsw-alias-brand-primary, #4c8dff);\n  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.1));\n  color: var(--dsw-alias-label-secondary, inherit);\n}\n.msp-pill-icon { display: inline-flex; flex: none; color: var(--dsw-alias-label-secondary, inherit); }\n.msp-pill-wide:hover .msp-pill-icon { color: var(--dsw-alias-label-secondary, inherit); }\n.msp-pill-label {\n  flex: 1;\n  min-width: 0;\n  text-align: left;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  color: var(--dsw-alias-label-secondary, inherit);\n}\n.msp-pill-wide:hover .msp-pill-label { color: var(--dsw-alias-label-secondary, inherit); }\n.msp-pill-kbd {\n  flex: none;\n  padding: 1px 5px;\n  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));\n  border-radius: 4px;\n  font-size: 10px;\n  line-height: 14px;\n  color: var(--dsw-alias-label-secondary, inherit);\n}\n@media (max-width: 260px) {\n  .msp-pill-wide .msp-pill-kbd { display: none; }\n}\n.msp-pill-rail {\n  flex: none;\n  width: 36px;\n  height: 36px;\n  margin: 0 auto 10px;\n  justify-content: center;\n}\n.msp-pill-rail:hover {\n  border-color: var(--dsw-alias-brand-primary, #4c8dff);\n  color: var(--dsw-alias-brand-primary, #4c8dff);\n}\n/* Plugin-owned portal container beside the workspace region (created and\n   removed by the pill itself; never inside React's managed subtree). */\n.msp-pill-anchor { display: block; flex: none; align-self: stretch; }\n\n/* §4c 弱化层：主题无第三级标签色 → 用第二级 label 色 + opacity .65\n   （placeholder/辅助文字/时间戳等最弱层次）；hover 恢复全亮。 */\n.msp-pill-icon,\n.msp-pill-label,\n.msp-pill-kbd,\n.msp-close-btn,\n.msp-search-icon,\n.msp-search-input::placeholder,\n.msp-status-searching,\n.msp-empty,\n.msp-group-time,\n.msp-hit-static .msp-hit-text,\n.msp-hit-time {\n  opacity: 0.65;\n}\n.msp-pill-wide:hover .msp-pill-icon,\n.msp-pill-wide:hover .msp-pill-label,\n.msp-close-btn:hover { opacity: 1; }\n\n/* ---------- floating panel (portaled to document.body) ---------- */\n.msp-overlay-layer {\n  position: fixed;\n  inset: 0;\n  z-index: 10000;\n  pointer-events: none;\n}\n.msp-overlay-root {\n  position: absolute;\n  top: clamp(48px, 12vh, 96px);\n  left: 50%;\n  transform: translateX(-50%);\n  box-sizing: border-box;\n  display: flex;\n  flex-direction: column;\n  gap: 10px;\n  width: min(560px, calc(100vw - 24px));\n  max-height: min(70vh, calc(100vh - 96px));\n  padding: 14px 16px;\n  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));\n  border-radius: 14px;\n  background: var(--dsw-alias-bg-overlay, #1e1e24);\n  color: var(--dsw-alias-label-primary, inherit);\n  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.3);\n  pointer-events: auto;\n}\n@media (max-width: 900px) {\n  .msp-overlay-root { left: 12px; right: 12px; width: auto; transform: none; }\n  .msp-overlay-root.msp-overlay-moved { right: auto; }\n}\n.msp-panel-header {\n  display: flex; align-items: center; gap: 8px;\n  cursor: grab; user-select: none; touch-action: none;\n}\n.msp-overlay-dragging,\n.msp-overlay-dragging .msp-panel-header { cursor: grabbing; }\n.msp-panel-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 600 14px/20px sans-serif; }\n.msp-close-btn {\n  display: inline-flex; align-items: center; justify-content: center;\n  width: 24px; height: 24px; padding: 0;\n  border: 1px solid transparent; border-radius: 8px;\n  background: transparent; color: var(--dsw-alias-label-secondary, inherit);\n  cursor: pointer;\n}\n.msp-close-btn:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08)); color: var(--dsw-alias-label-primary, inherit); }\n.msp-search-row {\n  display: flex; align-items: center; gap: 8px;\n  padding: 8px 10px;\n  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));\n  border-radius: 10px;\n  background: var(--dsw-alias-bg-layer-1, transparent);\n}\n.msp-search-row:focus-within { border-color: var(--dsw-alias-brand-primary, #4c8dff); }\n.msp-search-icon { flex: none; color: var(--dsw-alias-label-secondary, inherit); }\n.msp-search-input {\n  flex: 1; min-width: 0;\n  border: 0; outline: none; background: transparent;\n  color: var(--dsw-alias-label-primary, inherit);\n  font: 14px/20px sans-serif;\n}\n.msp-search-input::placeholder { color: var(--dsw-alias-label-secondary, inherit); }\n.msp-banner { padding: 6px 10px; border-radius: 8px; font-size: 12px; line-height: 16px; }\n.msp-banner-indexing { border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25)); background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-secondary, inherit); }\n.msp-banner-error { border: 1px solid var(--dsw-alias-state-error-primary, #e5484d); color: var(--dsw-alias-state-error-primary, #e5484d); }\n.msp-banner-degraded { border: 1px solid var(--dsw-alias-state-warn-primary, #f5a623); color: var(--dsw-alias-state-warn-primary, #f5a623); }\n.msp-status { flex: none; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary, inherit); }\n.msp-status-searching { color: var(--dsw-alias-label-secondary, inherit); }\n.msp-status-error { color: var(--dsw-alias-state-error-primary, #e5484d); }\n.msp-chips { flex: none; display: flex; gap: 6px; flex-wrap: wrap; }\n.msp-chip {\n  padding: 3px 10px;\n  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));\n  border-radius: 999px;\n  background: var(--dsw-alias-bg-layer-1, transparent);\n  color: var(--dsw-alias-label-secondary, inherit);\n  font: 12px/18px sans-serif;\n  cursor: pointer;\n}\n.msp-chip:hover { border-color: var(--dsw-alias-brand-primary, #4c8dff); color: var(--dsw-alias-label-primary, inherit); }\n.msp-chip-active {\n  border-color: var(--dsw-alias-brand-primary, #4c8dff);\n  background: var(--dsw-alias-brand-primary, #4c8dff);\n  color: var(--dsw-alias-bg-base, #ffffff);\n}\n.msp-toast {\n  flex: none;\n  padding: 8px 10px;\n  border: 1px solid var(--dsw-alias-state-warn-primary, #f5a623);\n  border-radius: 8px;\n  background: var(--dsw-alias-bg-layer-1, transparent);\n  color: var(--dsw-alias-state-warn-primary, #f5a623);\n  font-size: 12px; line-height: 16px;\n}\n.msp-groups { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }\n.msp-empty { padding: 24px 0; text-align: center; font-size: 13px; color: var(--dsw-alias-label-secondary, inherit); }\n.msp-empty-error { color: var(--dsw-alias-state-error-primary, #e5484d); }\n.msp-group { display: flex; flex-direction: column; gap: 6px; }\n.msp-group-header { display: flex; align-items: baseline; gap: 10px; }\n.msp-group-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 600 13px/18px sans-serif; color: var(--dsw-alias-label-primary, inherit); }\n.msp-group-time { flex: none; font-size: 11px; color: var(--dsw-alias-label-secondary, inherit); }\n.msp-hit-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; }\n.msp-hit {\n  display: flex; align-items: flex-start; gap: 8px; width: 100%;\n  padding: 7px 8px; text-align: left;\n  border: 1px solid transparent; border-radius: 8px;\n  background: transparent; color: var(--dsw-alias-label-primary, inherit);\n  cursor: pointer;\n}\n.msp-hit:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08)); border-color: var(--dsw-alias-border-l2, rgba(127,127,127,0.25)); }\n.msp-hit-busy, .msp-hit:disabled { opacity: 0.55; cursor: default; }\n.msp-hit-static { cursor: default; }\n.msp-hit-static .msp-hit-role { opacity: 0.65; }\n.msp-hit-static .msp-hit-text { color: var(--dsw-alias-label-secondary, inherit); }\n.msp-hit-role {\n  flex: none; margin-top: 1px; padding: 1px 6px;\n  border-radius: 6px; font-size: 10px; line-height: 14px;\n  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.15));\n  color: var(--dsw-alias-label-secondary, inherit);\n}\n.msp-role-user { color: var(--dsw-alias-brand-primary, #4c8dff); }\n.msp-role-assistant { color: var(--dsw-alias-state-success-primary, #46a758); }\n.msp-role-tool { color: var(--dsw-alias-state-warn-primary, #f5a623); }\n.msp-role-other { color: var(--dsw-alias-brand-primary, #4c8dff); }\n/* 用户验收反馈：用户/Agent 命中行加左侧色条，扫一眼即区分谁说的。 */\n.msp-hit-user { box-shadow: inset 3px 0 0 0 var(--dsw-alias-brand-primary, #4c8dff); }\n.msp-hit-assistant { box-shadow: inset 3px 0 0 0 var(--dsw-alias-state-success-primary, #46a758); }\n.msp-hit-tool { box-shadow: inset 3px 0 0 0 var(--dsw-alias-state-warn-primary, #f5a623); }\n.msp-hit-other { box-shadow: inset 3px 0 0 0 var(--dsw-alias-border-l2, rgba(127,127,127,0.35)); }\n.msp-hit-text {\n  flex: 1 1 auto; min-width: 0;\n  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden;\n  font-size: 12px; line-height: 18px;\n  color: var(--dsw-alias-label-secondary, inherit);\n  overflow-wrap: anywhere;\n}\n/* 用户验收反馈：实底 brand 高亮在深色主题下呈\"白花花方块\"——改为半透明\n * 品牌浸染 + 原文字色（label-primary），柔和且对比可读。 */\n.msp-mark {\n  padding: 0 1px; margin: 0 -1px; border-radius: 3px;\n  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4c8dff) 32%, transparent);\n  color: var(--dsw-alias-label-primary, inherit);\n  outline: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #4c8dff) 45%, transparent);\n}\n.msp-hit-side { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 2px; }\n.msp-hit-time { font-size: 10px; color: var(--dsw-alias-label-secondary, inherit); white-space: nowrap; }\n.msp-hit-matches { font-size: 10px; color: var(--dsw-alias-state-success-primary, #46a758); white-space: nowrap; }\n.msp-hit-truncated { font-size: 10px; color: var(--dsw-alias-label-secondary, inherit); white-space: nowrap; }\n\n/* ---------- in-conversation target flash + text marks ---------- */\n[data-mhsp-target] { border-radius: 8px; animation: msp-target 1.2s ease-out; }\n@keyframes msp-target {\n  from { outline: 2px solid var(--dsw-alias-brand-primary, #4c8dff); outline-offset: 4px; background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4c8dff) 12%, transparent); }\n  to { outline: 2px solid transparent; outline-offset: 10px; background: transparent; }\n}\n/* CSS Custom Highlight for the in-conversation query match (jump.tsx):\n   ranges live in the Highlight registry, no DOM nodes are touched. */\n/* CSS Custom Highlight for the in-conversation query match (jump.tsx):\n   ranges live in the Highlight registry, no DOM nodes are touched.\n   同 .msp-mark：半透明品牌浸染，深色主题下不再\"白花花\"。 */\n::highlight(dsh-msp) {\n  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4c8dff) 32%, transparent);\n  color: var(--dsw-alias-label-primary, inherit);\n}\n@media (prefers-reduced-motion: reduce) {\n  [data-mhsp-target] { animation: none; outline: 2px solid var(--dsw-alias-brand-primary, #4c8dff); outline-offset: 4px; }\n}\n\n/* ---------- settings section ---------- */\n.msp-settings { display: flex; flex-direction: column; gap: 10px; max-width: 640px; padding: 4px 0; }\n.msp-settings-hint { margin: 0; color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; line-height: 18px; }\n.msp-settings-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }\n.msp-settings-status { font-size: 12px; line-height: 16px; }\n.msp-settings-status-ready { color: var(--dsw-alias-state-success-primary, #46a758); }\n.msp-settings-status-indexing { color: var(--dsw-alias-state-warn-primary, #f5a623); }\n.msp-settings-status-degraded { color: var(--dsw-alias-state-warn-primary, #f5a623); }\n.msp-settings-status-error { color: var(--dsw-alias-state-error-primary, #e5484d); }\n.msp-settings-action {\n  flex: none; padding: 5px 14px;\n  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));\n  border-radius: 8px;\n  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08));\n  color: var(--dsw-alias-label-primary, inherit);\n  font: inherit; cursor: pointer;\n}\n.msp-settings-action:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary, #4c8dff); }\n.msp-settings-action:disabled { opacity: 0.5; cursor: default; }\n.msp-settings-path { display: flex; flex-direction: column; gap: 6px; }\n.msp-settings-path-label { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-primary, inherit); }\n.msp-settings-path-row { display: flex; align-items: center; gap: 8px; }\n.msp-settings-path-input {\n  flex: 1; min-width: 0; padding: 5px 8px;\n  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));\n  border-radius: 8px;\n  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08));\n  color: var(--dsw-alias-label-primary, inherit);\n  font: inherit; font-size: 12px;\n}\n.msp-settings-path-input:focus {\n  outline: none;\n  border-color: var(--dsw-alias-brand-primary, #4c8dff);\n}\n.msp-settings-path-input:disabled { opacity: 0.5; }\n.msp-settings-path-actions { display: flex; gap: 8px; flex-wrap: wrap; }\n.msp-settings-progress {\n  height: 4px; border-radius: 999px;\n  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12));\n  overflow: hidden;\n}\n.msp-settings-progress > span {\n  display: block; height: 100%;\n  background: var(--dsw-alias-brand-primary, #4c8dff);\n  transition: width 0.2s ease-out;\n}\n.msp-settings-notice { margin: 0; font-size: 12px; color: var(--dsw-alias-state-success-primary, #46a758); }\n.msp-settings-notice-failed { color: var(--dsw-alias-state-error-primary, #e5484d); }\n";
				document.head.appendChild(created);
				return created;
			})();
			return () => {
				if (tag.isConnected) tag.remove();
			};
		}
		// src/client/store.tsx
		let snapshot = {
			open: false,
			toast: null,
			toastSeq: 0
		};
		const listeners = /* @__PURE__ */ new Set();
		function emit() {
			for (const listener of [...listeners]) listener();
		}
		function set(patch) {
			snapshot = {
				...snapshot,
				...patch
			};
			emit();
		}
		/** Open the search panel (idempotent). */
		function openOverlay() {
			if (snapshot.open) return;
			set({ open: true });
		}
		/** Close the search panel. */
		function closeOverlay() {
			if (!snapshot.open) return;
			set({ open: false });
		}
		/** Toggle the search panel (global shortcut handler). */
		function toggleOverlay() {
			set({ open: !snapshot.open });
		}
		/** Show a transient toast; a later `clearToast` / new toast supersedes it. */
		function setToast(message) {
			set({
				toast: message,
				toastSeq: snapshot.toastSeq + 1
			});
		}
		/** Clear the current toast. */
		function clearToast() {
			if (snapshot.toast === null) return;
			set({ toast: null });
		}
		function subscribeOverlay(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		}
		function getOverlaySnapshot() {
			return snapshot;
		}
		// src/client/pill.tsx
		/**
		* memory-search-plus — sidebar entrance pill.
		*
		* Registered into `sidebar.footer.action` (order 0), beside the Settings
		* row. The pill is PORTALED into a plugin-owned container next to the
		* workspace region instead of being physically moved:
		*
		*   - The container (`msp-pill-anchor`) is created by US with plain DOM,
		*     inserted right after the `[data-slot="sidebar.workspaces"]` outlet
		*     (a sibling in the sidebar column flow, OUTSIDE the region's
		*     React-managed subtree). React only ever owns the portal children
		*     INSIDE the container, and the container is removed by our own
		*     cleanup — so React unmount/removal always targets the real parent
		*     (`NotFoundError` crash class cannot occur).
		*   - NEVER physically relocate the component's own React-held node: the
		*     earlier insertAdjacentElement approach made fiber-remembered remove
		*     run against the OLD parent — an R1 transient crash that took the
		*     whole sidebar tree down.
		*   - Wide gate: shell `wide` prop AND region root rendered width > 120 px
		*     (the slot outlet wrapper is `display: contents`, so its own
		*     clientWidth is always 0). When the anchor is not ready, ONE retry
		*     observer waits for the region; afterwards the pill degrades to the
		*     footer seat (inline render, no portal).
		*/
		const WORKSPACES_ANCHOR = "[data-slot=\"sidebar.workspaces\"]";
		function SearchPill({ wide, t }) {
			const containerRef = (0, react.useRef)(null);
			const retriedRef = (0, react.useRef)(false);
			const [placed, setPlaced] = (0, react.useState)(false);
			const [retryTick, setRetryTick] = (0, react.useState)(0);
			(0, react.useLayoutEffect)(() => {
				const container = containerRef.current;
				const region = document.querySelector(WORKSPACES_ANCHOR);
				const regionArea = region instanceof HTMLElement ? region.parentElement : null;
				const regionRoot = region === null ? null : region.firstElementChild;
				const rootWidth = regionRoot instanceof HTMLElement ? regionRoot.getBoundingClientRect().width : 0;
				if (wide && regionArea !== null && regionRoot !== null && rootWidth > 120 && regionArea !== null) {
					if (container !== null && container.isConnected && container.nextElementSibling === regionArea) return;
					if (container !== null) container.remove();
					const fresh = document.createElement("div");
					fresh.className = "msp-pill-anchor";
					regionArea.insertAdjacentElement("beforebegin", fresh);
					containerRef.current = fresh;
					setPlaced(true);
					return;
				}
				if (container !== null) {
					container.remove();
					containerRef.current = null;
					setPlaced(false);
				}
				if (!retriedRef.current && region === null) {
					retriedRef.current = true;
					const observer = new MutationObserver(() => {
						observer.disconnect();
						setRetryTick((value) => value + 1);
					});
					observer.observe(document.body, {
						childList: true,
						subtree: true
					});
					return () => {
						observer.disconnect();
					};
				}
			}, [wide, retryTick]);
			(0, react.useEffect)(() => () => {
				const container = containerRef.current;
				if (container !== null) {
					container.remove();
					containerRef.current = null;
				}
			}, []);
			const label = t("pill.label");
			const body = (rail) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: `msp-pill${rail ? " msp-pill-rail" : " msp-pill-wide"}`,
				role: "button",
				tabIndex: 0,
				"data-msp-pill": "",
				title: `${label} — ${t("pill.fullSearch")}`,
				onClick: () => openOverlay(),
				onKeyDown: (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						openOverlay();
					}
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "msp-pill-icon",
						"aria-hidden": "true",
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
							viewBox: "0 0 16 16",
							width: "16",
							height: "16",
							fill: "none",
							"aria-hidden": "true",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
								cx: "7",
								cy: "7",
								r: "4.5",
								stroke: "currentColor",
								strokeWidth: "1.5"
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("line", {
								x1: "10.5",
								y1: "10.5",
								x2: "14",
								y2: "14",
								stroke: "currentColor",
								strokeWidth: "1.5",
								strokeLinecap: "round"
							})]
						})
					}),
					!rail ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "msp-pill-label",
						children: label
					}) : null,
					!rail ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "msp-pill-kbd",
						children: "⌘⇧F"
					}) : null
				]
			});
			if (placed && containerRef.current !== null) return (0, react_dom.createPortal)(body(false), containerRef.current);
			return body(!wide);
		}
		// src/client/rpc.tsx
		/**
		* The gateway client face returns `{ ok: true, value: <host json> }`. Host
		* methods already return `{ ok, hits|started|ready, … }`. Unwrap the box so
		* normalizeSearch/normalizeStatus see the contract payload. Direct Host-shaped
		* returns (unit tests, older carriers) pass through.
		*/
		function unwrapRemotePayload(payload) {
			if (payload === null || typeof payload !== "object") return payload;
			if (!Object.prototype.hasOwnProperty.call(payload, "value")) return payload;
			const record = payload;
			if (record.ok !== true) return payload;
			if (Object.prototype.hasOwnProperty.call(payload, "hits")) return payload;
			return record.value;
		}
		/** Dispatch one RPC call through the injected Remote face. */
		async function callRemote(remote, method, args) {
			switch (method) {
				case "search": return unwrapRemotePayload(await remote.search(args));
				case "status": return unwrapRemotePayload(await remote.status());
				case "reindex": return unwrapRemotePayload(await remote.reindex());
				case "setDbPath": return unwrapRemotePayload(await remote.setDbPath(args));
			}
		}
		/** Normalize an epoch value that may arrive as seconds, ms, or an ISO string. */
		function toEpoch(value) {
			if (typeof value === "number" && Number.isFinite(value)) return value < 0xe8d4a51000 ? value * 1e3 : value;
			if (typeof value === "string") {
				const parsed = Date.parse(value);
				if (Number.isFinite(parsed)) return parsed;
			}
			return 0;
		}
		function asString(value, fallback) {
			return typeof value === "string" ? value : fallback;
		}
		/** Contract error envelope: `{ ok: false, error: { code: 'E_*', message } }` —
		* the `error` member may alternatively arrive as a plain string defensively. */
		function errorOf(record) {
			const error = record.error;
			if (error !== null && typeof error === "object") {
				const box = error;
				return {
					code: asString(box.code, "E_INTERNAL"),
					message: asString(box.message, asString(record.message, "RPC failed"))
				};
			}
			const message = asString(error, asString(record.message, "RPC failed"));
			return {
				code: message.startsWith("E_") ? message : "E_INTERNAL",
				message
			};
		}
		function toSpans(value, maxEnd) {
			if (!Array.isArray(value)) return [];
			const spans = [];
			for (const item of value) {
				if (!Array.isArray(item) || item.length < 2) continue;
				const start = typeof item[0] === "number" && Number.isFinite(item[0]) ? item[0] : -1;
				const end = typeof item[1] === "number" && Number.isFinite(item[1]) ? item[1] : -1;
				if (start >= 0 && end > start && start < maxEnd) spans.push([start, Math.min(end, maxEnd)]);
			}
			return spans;
		}
		/** Normalize an arbitrary `memory-search/search` payload into a SearchResult. */
		function normalizeSearch(payload) {
			if (payload === null || typeof payload !== "object") return {
				hits: [],
				error: "search returned no payload",
				errorCode: "E_INTERNAL",
				truncated: false
			};
			const record = payload;
			if (record.ok === false) {
				const failure = errorOf(record);
				return {
					hits: [],
					error: failure.message,
					errorCode: failure.code,
					truncated: false
				};
			}
			const raw = Array.isArray(record.hits) ? record.hits.slice(0, 200) : [];
			const hits = [];
			for (const item of raw) {
				if (item === null || typeof item !== "object") continue;
				const h = item;
				const sessionId = asString(h.sessionId, "");
				const anchorKey = asString(h.anchorKey, "");
				if (sessionId === "") continue;
				const text = asString(h.text, "").slice(0, 8192);
				const spans = toSpans(h.spans, text.length);
				const rawMatchCount = h.matchCount;
				hits.push({
					sessionId,
					sessionTitle: asString(h.sessionTitle, "").slice(0, 1e3),
					seq: typeof h.seq === "number" ? h.seq : 0,
					type: asString(h.type, ""),
					role: asString(h.role, ""),
					time: toEpoch(h.time),
					anchorKey,
					text,
					snippet: asString(h.snippet, text).slice(0, 4e3),
					spans,
					matchCount: typeof rawMatchCount === "number" && Number.isFinite(rawMatchCount) && rawMatchCount >= 0 ? Math.floor(rawMatchCount) : spans.length,
					textTruncated: h.textTruncated === true
				});
			}
			return {
				hits,
				error: null,
				errorCode: null,
				truncated: record.truncated === true
			};
		}
		function emptyIndexStatus(overrides = { phase: "unknown" }) {
			return {
				message: null,
				indexedSessions: null,
				indexedMessages: null,
				rebuildCurrent: null,
				rebuildTotal: null,
				storageBytes: null,
				storageLimitBytes: null,
				prunedDocs: 0,
				coverageSince: null,
				dbPath: null,
				defaultDbPath: null,
				...overrides
			};
		}
		function asDbPath(value) {
			return typeof value === "string" && value.length > 0 ? value : null;
		}
		/** Normalize a `memory-search/status` payload into an IndexStatus.
		*
		* Contract §6.2 shape is resolved first:
		*   { ok, ready: boolean, indexedSessions: number, indexedDocs: number,
		*     building: boolean, degraded: boolean }
		*   - ok === false                  → 'error'
		*   - degraded === true             → 'degraded' (in-memory fallback, !ready)
		*   - ready && building             → 'indexing'
		*   - ready && !building            → 'ready'
		*   - !ready (no degraded flag)     → 'error'
		* The alternate `{ ok, phase|status, error|message }` spelling is kept as a
		* defensive fallback only (counts: indexedDocs → indexedMessages, with the
		* legacy `indexedMessages`/`messages` spellings as tertiary).
		*/
		function normalizeStatus(payload) {
			if (payload === null || typeof payload !== "object") return emptyIndexStatus({ phase: "unknown" });
			const record = payload;
			if (record.ok === false) return emptyIndexStatus({
				phase: "error",
				message: errorOf(record).message
			});
			const hasContractFlags = typeof record.ready === "boolean" || typeof record.building === "boolean" || typeof record.degraded === "boolean";
			let phase;
			if (record.degraded === true) phase = "degraded";
			else if (record.building === true) phase = "indexing";
			else if (record.ready === true) phase = "ready";
			else if (record.ready === false) phase = "indexing";
			else if (hasContractFlags) phase = "unknown";
			else {
				const rawPhase = asString(record.phase, asString(record.status, "")).toLowerCase();
				phase = rawPhase === "ready" || rawPhase === "indexing" || rawPhase === "error" || rawPhase === "degraded" ? rawPhase : "unknown";
			}
			const sessions = typeof record.indexedSessions === "number" ? record.indexedSessions : typeof record.sessions === "number" ? record.sessions : null;
			const messages = typeof record.indexedDocs === "number" ? record.indexedDocs : typeof record.indexedMessages === "number" ? record.indexedMessages : typeof record.messages === "number" ? record.messages : null;
			return {
				phase,
				message: typeof record.error === "string" ? record.error : typeof record.message === "string" ? record.message : null,
				indexedSessions: sessions,
				indexedMessages: messages,
				rebuildCurrent: typeof record.rebuildCurrent === "number" ? record.rebuildCurrent : null,
				rebuildTotal: typeof record.rebuildTotal === "number" ? record.rebuildTotal : null,
				storageBytes: typeof record.storageBytes === "number" ? record.storageBytes : null,
				storageLimitBytes: typeof record.storageLimitBytes === "number" ? record.storageLimitBytes : null,
				prunedDocs: typeof record.prunedDocs === "number" ? Math.max(0, Math.floor(record.prunedDocs)) : 0,
				coverageSince: typeof record.coverageSince === "number" ? record.coverageSince : null,
				dbPath: asDbPath(record.dbPath),
				defaultDbPath: asDbPath(record.defaultDbPath)
			};
		}
		// src/client/jump.tsx
		const TARGET_FLASH_MS = 1200;
		const TEXT_MARK_MS = 2500;
		const BINDING_WAIT_MS = 8e3;
		const OPEN_WAIT_MS = 8e3;
		const LOAD_WAIT_MS = 1e4;
		/** Scroll-scan budget: each step renders about one viewport of virtualized rows. */
		const REVEAL_MAX_STEPS = 48;
		const REVEAL_FRAME_WAIT = 2;
		function waitFrame() {
			return new Promise((resolve) => {
				if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
					window.requestAnimationFrame(() => resolve());
					return;
				}
				setTimeout(resolve, 16);
			});
		}
		async function waitFrames(count = 1) {
			for (let i = 0; i < count; i += 1) await waitFrame();
		}
		/** Tool-row anchor keys: the host stores `9:tool-call<callId>` (conversation
		* context key) while the tool row advertises `call:<callId>` as its flow key. */
		const TOOL_CONTEXT_PREFIX = "9:tool-call";
		function matchesAnchor(row, key) {
			if (row.dataset.chatAnchorKey === key) return true;
			if (row.dataset.chatNodeKey === key) return true;
			if (key.startsWith(TOOL_CONTEXT_PREFIX)) {
				const callId = key.slice(11);
				if (callId.length > 0 && row.dataset.chatCallId === callId) return true;
			}
			return false;
		}
		const ROW_SELECTOR = "[data-chat-anchor-key], [data-chat-node-key], [data-chat-call-id]";
		function findAnchor(root, key) {
			for (const element of root.querySelectorAll(ROW_SELECTOR)) if (matchesAnchor(element, key)) return element;
			return null;
		}
		function scrollports() {
			if (typeof document === "undefined") return [];
			return [...document.querySelectorAll("[data-conversation-scroll]")];
		}
		/**
		* Locate the rendered row. Session switches keep the outgoing conversation
		* column mounted, so the first visible scrollport is often the WRONG one.
		*/
		function findRenderedAnchor(key) {
			for (const candidate of scrollports()) {
				const anchor = findAnchor(candidate, key);
				if (anchor === null) continue;
				return {
					anchor,
					scrollport: candidate
				};
			}
			if (typeof document === "undefined") return null;
			const loose = findAnchor(document, key);
			if (loose === null) return null;
			const scrollport = loose.closest("[data-conversation-scroll]");
			if (scrollport instanceof HTMLElement) return {
				anchor: loose,
				scrollport
			};
			return null;
		}
		/** Wait until the session is bound after openSession, so its snapshot is live. */
		async function waitForBinding(sessionId, context) {
			const deadline = Date.now() + BINDING_WAIT_MS;
			for (;;) {
				const binding = context.bindingSession(sessionId);
				if (binding !== void 0) return binding;
				if (Date.now() >= deadline) return null;
				await waitFrame();
			}
		}
		/**
		* Binding appears immediately, but the history window is still `cold`/`loading`
		* with empty chat and hasMore=false. Paging in that window looks identical to
		* a compacted hit. Wait until dsh flips openState to `open`.
		*/
		async function waitForHydratedSession(session, timeoutMs = OPEN_WAIT_MS) {
			const deadline = Date.now() + timeoutMs;
			const started = Date.now();
			for (;;) {
				const state = session.getSnapshot().openState;
				if (state === "error") return false;
				if (state === "open") return true;
				if (state === void 0 && Date.now() - started >= 1e3) return true;
				if (Date.now() >= deadline) return state === "open" || state === void 0;
				await waitFrame();
			}
		}
		/** `SessionEventWindow.entries` → the durable seqs currently loaded. */
		function loadedSeqs(eventSource) {
			if (eventSource === void 0 || typeof eventSource.getSnapshot !== "function") return null;
			const window = eventSource.getSnapshot();
			if (window === null || typeof window !== "object" || !Array.isArray(window.entries)) return null;
			const seqs = /* @__PURE__ */ new Set();
			for (const entry of window.entries) {
				if (entry === null || typeof entry !== "object") continue;
				const event = entry.event;
				if (typeof event?.seq === "number" && Number.isSafeInteger(event.seq)) seqs.add(event.seq);
			}
			return seqs;
		}
		/**
		* Ensure the history window COVERS `seq` using dsh's own turn-jump loader, then
		* decide in data whether the event still exists.
		*
		* `loadThrough` resolves for covered, exhausted, superseded, and soft-failed
		* cases; failures land in `snapshot.historyLoadStatus === 'error'` rather than
		* a throw. Without an event source we cannot inspect coverage, so the caller is
		* told `unavailable` and must report "not rendered" instead of "compacted".
		*/
		async function ensureCovered(session, eventSource, seq) {
			if (!Number.isSafeInteger(seq) || seq < 0) return "unavailable";
			const initial = loadedSeqs(eventSource);
			if (initial === null) return "unavailable";
			if (initial.has(seq)) return "covered";
			if (typeof session.loadThrough !== "function") return "unavailable";
			const deadline = Date.now() + LOAD_WAIT_MS;
			try {
				await session.loadThrough(seq);
			} catch {
				return "error";
			}
			for (;;) {
				const snapshot = session.getSnapshot();
				if (snapshot.historyLoadStatus === "error") return "error";
				const seqs = loadedSeqs(eventSource);
				if (seqs !== null && seqs.has(seq)) return "covered";
				if (seqs !== null && snapshot.hasMore === false) return seq === void 0 ? "unavailable" : "compacted";
				if (Date.now() >= deadline) return "error";
				await waitFrame();
			}
		}
		/**
		* Reveal one anchored row inside a virtualized conversation list.
		*
		* The list renders a window around the current scroll offset, so scrolling is
		* the only way to make an off-screen row exist in the DOM. Bounded: we probe
		* the current offset, the top, and then walk downward in viewport-sized steps.
		* Returns null when the budget is exhausted (caller reports "not rendered").
		*/
		async function revealAnchor(key) {
			const immediate = findRenderedAnchor(key);
			if (immediate !== null) return immediate;
			const container = scrollports()[0];
			if (container === void 0) return null;
			const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
			const step = Math.max(1, Math.floor(container.clientHeight * .8));
			const restore = container.scrollTop;
			let probes = 0;
			const probe = async (position) => {
				probes += 1;
				container.scrollTop = Math.max(0, Math.min(maxScroll, position));
				await waitFrames(REVEAL_FRAME_WAIT);
				return findRenderedAnchor(key);
			};
			try {
				const top = await probe(0);
				if (top !== null) return top;
				for (let position = step; position <= maxScroll && probes < REVEAL_MAX_STEPS; position += step) {
					const found = await probe(position);
					if (found !== null) return found;
				}
				if (probes < REVEAL_MAX_STEPS) {
					const bottom = await probe(maxScroll);
					if (bottom !== null) return bottom;
				}
				return null;
			} finally {
				if (findRenderedAnchor(key) === null) container.scrollTop = restore;
			}
		}
		const HIGHLIGHT_NAME = "dsh-msp";
		const MAX_RANGES = 200;
		function highlightRegistry() {
			if (typeof CSS === "undefined") return null;
			const registry = CSS.highlights;
			if (registry === void 0 || typeof registry.set !== "function") return null;
			if (typeof window.Highlight !== "function") return null;
			return registry;
		}
		let restoreTimer;
		/**
		* Remove the transient CSS text highlight (unload-safe). Never touches the
		* React-owned DOM — the highlight lives in the CSS Highlight registry.
		*/
		function restoreTextMarks() {
			if (restoreTimer !== void 0) {
				window.clearTimeout(restoreTimer);
				restoreTimer = void 0;
			}
			const registry = highlightRegistry();
			if (registry !== null) registry.delete(HIGHLIGHT_NAME);
		}
		/** Remove any leftover `data-mhsp-target` row-flash attributes. */
		function clearTargetFlash() {
			for (const element of document.querySelectorAll("[data-mhsp-target]")) element.removeAttribute("data-mhsp-target");
		}
		/**
		* Highlight case-insensitive occurrences of `needle` in text nodes under
		* `root` via the CSS Custom Highlight API (ranges over the EXISTING text
		* nodes — no node splitting, no DOM mutation, so React's tree is untouched;
		* same crash class as R1 is therefore impossible). When the API is absent,
		* the row flash (`data-mhsp-target`) is the only highlight and returns.
		* The registered highlight clears itself after ~2.5 s (or on unmount).
		*/
		function highlightText(root, needle) {
			restoreTextMarks();
			const trimmed = needle.trim();
			if (trimmed === "") return;
			const registry = highlightRegistry();
			if (registry === null) return;
			const lowerNeedle = trimmed.toLowerCase();
			const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
			const ranges = [];
			for (let node = walker.nextNode(); node !== null && ranges.length < MAX_RANGES; node = walker.nextNode()) {
				const text = node;
				const lowerHay = (text.nodeValue ?? "").toLowerCase();
				let index = lowerHay.indexOf(lowerNeedle, 0);
				while (index >= 0 && ranges.length < MAX_RANGES) {
					const range = document.createRange();
					range.setStart(text, index);
					range.setEnd(text, index + trimmed.length);
					ranges.push(range);
					index = lowerHay.indexOf(lowerNeedle, index + trimmed.length);
				}
			}
			if (ranges.length === 0) return;
			const HighlightCtor = window.Highlight;
			if (typeof HighlightCtor !== "function") return;
			registry.set(HIGHLIGHT_NAME, new HighlightCtor(...ranges));
			restoreTimer = window.setTimeout(() => restoreTextMarks(), TEXT_MARK_MS);
		}
		/**
		* Locate a search hit in the live conversation: open the session, load history
		* through the hit's seq, reveal the row, scroll it into view and flash it.
		* Returns the outcome for the caller to toast; the text marks restore
		* themselves after ~2.5 s.
		*/
		async function jumpToAnchor(sessionId, seq, anchorKey, query, context) {
			if (sessionId === "" || anchorKey === "") return {
				ok: false,
				reason: "error"
			};
			if (typeof context.openSession !== "function") return {
				ok: false,
				reason: "no-binding"
			};
			const subagentAddress = typeof context.resolveSubagent === "function" ? context.resolveSubagent(sessionId) : void 0;
			try {
				context.openSession(subagentAddress ?? sessionId);
			} catch {
				return {
					ok: false,
					reason: "no-binding"
				};
			}
			const binding = await waitForBinding(sessionId, context);
			if (binding === null) {
				console.warn(`[memory-search] jump 诊断: 会话 ${sessionId} 打开后 ${BINDING_WAIT_MS}ms 内 binding 未就绪`);
				return {
					ok: false,
					reason: "no-binding"
				};
			}
			if (!await waitForHydratedSession(binding.session)) {
				console.warn(`[memory-search] jump 诊断: 会话 ${sessionId} 历史窗口未能打开`);
				return {
					ok: false,
					reason: "no-binding"
				};
			}
			const coverage = await ensureCovered(binding.session, binding.eventSource, seq);
			if (coverage === "compacted") {
				console.warn(`[memory-search] jump 诊断: seq ${seq} 已被表面替换（压缩/裁剪），历史窗口耗尽仍未覆盖`);
				return {
					ok: false,
					reason: "compacted"
				};
			}
			const revealed = coverage === "error" ? null : await revealAnchor(anchorKey);
			if (revealed === null) {
				console.warn(`[memory-search] jump 诊断: seq ${seq} 覆盖结果 ${coverage}，但未在渲染窗口中定位（虚拟化滚动预算内未出现）`);
				return {
					ok: false,
					reason: "not-rendered"
				};
			}
			const { anchor, scrollport } = revealed;
			scrollport.scrollTop += anchor.getBoundingClientRect().top - scrollport.getBoundingClientRect().top;
			anchor.setAttribute("data-mhsp-target", "");
			window.setTimeout(() => anchor.removeAttribute("data-mhsp-target"), TARGET_FLASH_MS);
			highlightText(anchor, query);
			return { ok: true };
		}
		// src/client/panel.tsx
		/**
		* memory-search-plus — ChatGPT/VSCode-style search panel (shell.overlay).
		*
		* A floating panel (≤560px wide, ≤70vh) anchored near the top of the
		* viewport and draggable from its title bar: search input (auto-focused, 300 ms debounce), result count,
		* role filter chips (all / user / assistant / tool), hits grouped by
		* session with relative session time, and per-hit snippet with `<mark>`
		* highlights. Clicking a hit jumps the live conversation to the exact
		* message and flash-highlights it (see jump.tsx).
		*
		* The entry renders null when closed; it stays mounted so query/results
		* survive close/reopen.
		*/
		const DEBOUNCE_MS = 300;
		const STATUS_POLL_MS$1 = 5e3;
		const TOAST_MS = 4e3;
		const SEARCH_LIMIT = 200;
		const MAX_QUERY_CHARS = 1024;
		/** Contract role enum: user/assistant/tool/other (fallback: type prefix). */
		function roleOf(hit) {
			const raw = (hit.role !== "" ? hit.role : hit.type).toLowerCase();
			if (raw.startsWith("user")) return "user";
			if (raw.startsWith("assistant")) return "assistant";
			if (raw.startsWith("tool")) return "tool";
			return "other";
		}
		/**
		* §5.4: the host returns a FLAT hits array (sorted time DESC, seq DESC);
		* grouping is the client's job. Hits of one session need not be contiguous,
		* so group by sessionId and order groups by their max time DESC; per-session
		* items keep the global (time DESC) scan order.
		*/
		function groupHits(hits) {
			const bySession = /* @__PURE__ */ new Map();
			for (const hit of hits) {
				const existing = bySession.get(hit.sessionId);
				if (existing !== void 0) {
					existing.items.push(hit);
					if (hit.time > existing.time) existing.time = hit.time;
				} else bySession.set(hit.sessionId, {
					sessionId: hit.sessionId,
					title: hit.sessionTitle,
					time: hit.time,
					items: [hit]
				});
			}
			return [...bySession.values()].sort((a, b) => b.time - a.time || a.sessionId.localeCompare(b.sessionId));
		}
		/** Map character offsets [start,end) of `full` onto the `base`-shifted window. */
		function shiftSpans(spans, base, length) {
			const shifted = [];
			for (const span of spans) {
				const start = Math.max(0, span[0] - base);
				const end = Math.min(length, span[1] - base);
				if (end > start) shifted.push([start, end]);
			}
			return shifted;
		}
		/** Merge overlapping/adjacent ranges (also sorts and normalizes inverted spans). */
		function mergeRanges(ranges) {
			if (ranges.length === 0) return [];
			const sorted = ranges.map(([start, end]) => start <= end ? [start, end] : [end, start]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
			const merged = [];
			for (const [start, end] of sorted) {
				const last = merged[merged.length - 1];
				if (last !== void 0 && start <= last[1]) last[1] = Math.max(last[1], end);
				else merged.push([start, end]);
			}
			return merged;
		}
		/**
		* Build the display window for a hit by slicing `text` + `spans` directly
		* (final contract: spans are offsets INTO text; the hit carries no snippet
		* window metadata). The window is centered on the FIRST span with ±120
		* characters — the same formula the host uses for its snippet — and extends
		* to cover the last span. Spans are then shifted onto the window and merged.
		* The host `snippet` is used only when there is nothing to slice (empty
		* text / no spans), never as an alignment basis.
		*/
		function snippetView(hit) {
			const full = hit.text;
			if (full === "") return {
				text: hit.snippet,
				spans: []
			};
			if (hit.spans.length === 0) return {
				text: hit.snippet !== "" ? hit.snippet : full,
				spans: []
			};
			const firstSpan = hit.spans[0];
			const lastSpan = hit.spans[hit.spans.length - 1];
			if (firstSpan === void 0 || lastSpan === void 0) return {
				text: hit.snippet !== "" ? hit.snippet : full,
				spans: []
			};
			const start = Math.max(0, firstSpan[0] - 120);
			const end = Math.min(full.length, Math.max(firstSpan[0] + 120, lastSpan[1]));
			return {
				text: full.slice(start, end),
				spans: mergeRanges(shiftSpans(hit.spans, start, end - start))
			};
		}
		/**
		* Keep a dragged overlay inside the viewport. If the panel is larger than
		* the viewport, pin it to the margin instead of letting it escape.
		*/
		function clampOverlayPosition(left, top, width, height, viewportWidth, viewportHeight, margin = 8) {
			const maxLeft = Math.max(margin, viewportWidth - width - margin);
			const maxTop = Math.max(margin, viewportHeight - height - margin);
			return {
				left: Math.min(maxLeft, Math.max(margin, left)),
				top: Math.min(maxTop, Math.max(margin, top))
			};
		}
		function relativeTime(epochMs) {
			const diff = Date.now() - epochMs;
			const rtf = new Intl.RelativeTimeFormat(navigator.language, { numeric: "auto" });
			if (diff < 6e4) return rtf.format(0, "minute");
			if (diff < 36e5) return rtf.format(-Math.round(diff / 6e4), "minute");
			if (diff < 864e5) return rtf.format(-Math.round(diff / 36e5), "hour");
			if (diff < 12096e5) return rtf.format(-Math.round(diff / 864e5), "day");
			return new Date(epochMs).toLocaleDateString(navigator.language, {
				year: "numeric",
				month: "short",
				day: "numeric"
			});
		}
		function absoluteTime(epochMs) {
			return new Date(epochMs).toLocaleString(navigator.language, {
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit"
			});
		}
		function MarkedText({ text, spans }) {
			if (spans.length === 0) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(react_jsx_runtime.Fragment, { children: text });
			const nodes = [];
			let cursor = 0;
			for (const [start, end] of spans) {
				if (start > cursor) nodes.push(text.slice(cursor, start));
				nodes.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("mark", {
					className: "msp-mark",
					children: text.slice(start, end)
				}, `${start}-${end}`));
				cursor = end;
			}
			if (cursor < text.length) nodes.push(text.slice(cursor));
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(react_jsx_runtime.Fragment, { children: nodes });
		}
		const ROLE_CHIPS = [
			"all",
			"user",
			"assistant",
			"tool"
		];
		function SearchPanel({ t, bindingSession, openSession, resolveSubagent, remote }) {
			const overlay = (0, react.useSyncExternalStore)(subscribeOverlay, getOverlaySnapshot);
			const [query, setQuery] = (0, react.useState)("");
			const [state, setState] = (0, react.useState)({ kind: "idle" });
			const [status, setStatus] = (0, react.useState)(emptyIndexStatus());
			const [roleFilter, setRoleFilter] = (0, react.useState)("user");
			const [busyKey, setBusyKey] = (0, react.useState)(null);
			const inputRef = (0, react.useRef)(null);
			const panelRef = (0, react.useRef)(null);
			const dragRef = (0, react.useRef)(null);
			const seqRef = (0, react.useRef)(0);
			const debounceRef = (0, react.useRef)(void 0);
			const [panelPos, setPanelPos] = (0, react.useState)(null);
			const [dragging, setDragging] = (0, react.useState)(false);
			const { open, toast } = overlay;
			const runSearch = (0, react.useCallback)(async (q, seq, role) => {
				try {
					const payload = await callRemote(remote, "search", {
						query: q,
						limit: SEARCH_LIMIT,
						role
					});
					if (seqRef.current !== seq) return;
					const result = normalizeSearch(payload);
					if (result.error !== null) setState({
						kind: "error",
						message: result.error,
						errorCode: result.errorCode
					});
					else setState({
						kind: "done",
						hits: result.hits,
						truncated: result.truncated
					});
				} catch (error) {
					if (seqRef.current !== seq) return;
					setState({
						kind: "error",
						message: error instanceof Error ? error.message : String(error),
						errorCode: "E_INTERNAL"
					});
				}
			}, [remote]);
			(0, react.useEffect)(() => {
				const q = query.trim();
				if (q === "") {
					seqRef.current += 1;
					setState({ kind: "idle" });
					return;
				}
				setState((previous) => ({
					kind: "searching",
					previous: previous.kind === "done" ? previous.hits : []
				}));
				debounceRef.current = window.setTimeout(() => {
					const seq = seqRef.current + 1;
					seqRef.current = seq;
					runSearch(q, seq, roleFilter);
				}, DEBOUNCE_MS);
				return () => {
					if (debounceRef.current !== void 0) window.clearTimeout(debounceRef.current);
				};
			}, [
				query,
				roleFilter,
				runSearch
			]);
			(0, react.useEffect)(() => {
				if (!open) return;
				const focus = () => {
					inputRef.current?.focus();
				};
				focus();
				const frame = window.requestAnimationFrame(focus);
				const timer = window.setTimeout(focus, 0);
				const q = query.trim();
				if (q !== "") {
					setState((previous) => ({
						kind: "searching",
						previous: previous.kind === "done" ? previous.hits : []
					}));
					const seq = seqRef.current + 1;
					seqRef.current = seq;
					runSearch(q, seq, roleFilter);
				}
				return () => {
					window.cancelAnimationFrame(frame);
					window.clearTimeout(timer);
				};
			}, [open]);
			(0, react.useEffect)(() => {
				if (!open) return;
				let alive = true;
				let inFlight = false;
				let timer;
				const poll = async () => {
					if (inFlight) return;
					inFlight = true;
					try {
						const payload = await callRemote(remote, "status");
						if (!alive) return;
						const next = normalizeStatus(payload);
						setStatus(next);
					} catch {
						if (alive) setStatus(emptyIndexStatus());
					} finally {
						inFlight = false;
					}
				};
				poll();
				timer = window.setInterval(() => {
					poll();
				}, STATUS_POLL_MS$1);
				return () => {
					alive = false;
					if (timer !== void 0) window.clearInterval(timer);
				};
			}, [open, remote]);
			(0, react.useEffect)(() => {
				if (toast === null) return;
				const timer = window.setTimeout(() => clearToast(), TOAST_MS);
				return () => window.clearTimeout(timer);
			}, [toast, overlay.toastSeq]);
			(0, react.useEffect)(() => {
				if (panelPos === null) return;
				const onResize = () => {
					const panel = panelRef.current;
					if (panel === null) return;
					setPanelPos((current) => current === null ? current : clampOverlayPosition(current.left, current.top, panel.offsetWidth, panel.offsetHeight, window.innerWidth, window.innerHeight));
				};
				window.addEventListener("resize", onResize);
				return () => window.removeEventListener("resize", onResize);
			}, [panelPos === null]);
			(0, react.useEffect)(() => {
				if (open) return;
				dragRef.current = null;
				setDragging(false);
			}, [open]);
			const onHeaderPointerDown = (event) => {
				if (event.button !== 0) return;
				const target = event.target;
				if (!(target instanceof Element) || target.closest(".msp-close-btn") !== null) return;
				const panel = panelRef.current;
				if (panel === null) return;
				const rect = panel.getBoundingClientRect();
				dragRef.current = {
					pointerId: event.pointerId,
					startX: event.clientX,
					startY: event.clientY,
					origLeft: rect.left,
					origTop: rect.top
				};
				setPanelPos({
					left: rect.left,
					top: rect.top
				});
				setDragging(true);
				event.preventDefault();
				event.currentTarget.setPointerCapture(event.pointerId);
			};
			const onHeaderPointerMove = (event) => {
				const drag = dragRef.current;
				const panel = panelRef.current;
				if (drag === null || panel === null || event.pointerId !== drag.pointerId) return;
				setPanelPos(clampOverlayPosition(drag.origLeft + (event.clientX - drag.startX), drag.origTop + (event.clientY - drag.startY), panel.offsetWidth, panel.offsetHeight, window.innerWidth, window.innerHeight));
			};
			const endHeaderDrag = (event) => {
				if (dragRef.current === null || event.pointerId !== dragRef.current.pointerId) return;
				dragRef.current = null;
				setDragging(false);
				if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
			};
			(0, react.useEffect)(() => () => {
				if (debounceRef.current !== void 0) window.clearTimeout(debounceRef.current);
				restoreTextMarks();
				clearTargetFlash();
			}, []);
			const jumpToHit = async (hit) => {
				const queryTrimmed = query.trim();
				if (busyKey !== null) return;
				const key = `${hit.sessionId}:${hit.seq}`;
				setBusyKey(key);
				try {
					const outcome = await jumpToAnchor(hit.sessionId, hit.seq, hit.anchorKey, queryTrimmed, {
						bindingSession: (sessionId) => bindingSession(sessionId),
						openSession,
						resolveSubagent
					});
					if (outcome.ok) closeOverlay();
					else if (outcome.reason === "compacted") setToast(t("toast.anchorMissing"));
					else if (outcome.reason === "not-rendered") setToast(t("toast.anchorPending"));
					else setToast(t("toast.sessionUnavailable"));
				} finally {
					setBusyKey(null);
				}
			};
			const flushSearch = () => {
				const q = query.trim();
				if (q === "") return;
				if (debounceRef.current !== void 0) window.clearTimeout(debounceRef.current);
				const seq = seqRef.current + 1;
				seqRef.current = seq;
				runSearch(q, seq, roleFilter);
			};
			const shownHits = state.kind === "done" ? state.hits.filter((hit) => roleFilter === "all" || roleOf(hit) === roleFilter) : state.kind === "searching" && roleFilter === "all" ? state.previous : [];
			const groups = groupHits(shownHits);
			if (!open) return null;
			const searching = state.kind === "searching";
			const statusLine = state.kind === "searching" ? t("panel.searching") : state.kind === "error" ? state.errorCode === "E_NOT_READY" ? t("panel.indexing") : `${t("panel.error")}: ${state.message}` : state.kind === "done" ? state.hits.length === 0 ? t("panel.notFound") : roleFilter === "all" ? `${t("panel.count", { n: state.hits.length })}${state.truncated ? ` · ${t("panel.truncated")}` : ""}` : `${shownHits.length} / ${state.hits.length}` : t("panel.hint");
			return (0, react_dom.createPortal)(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "msp-overlay-layer",
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					ref: panelRef,
					className: `msp-overlay-root${dragging ? " msp-overlay-dragging" : ""}${panelPos !== null ? " msp-overlay-moved" : ""}`,
					role: "dialog",
					"aria-modal": "true",
					"aria-label": t("panel.title"),
					style: panelPos === null ? void 0 : {
						left: panelPos.left,
						top: panelPos.top,
						right: "auto",
						transform: "none"
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
							className: "msp-panel-header",
							onPointerDown: onHeaderPointerDown,
							onPointerMove: onHeaderPointerMove,
							onPointerUp: endHeaderDrag,
							onPointerCancel: endHeaderDrag,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "msp-panel-title",
								"aria-hidden": "true",
								children: t("panel.title")
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: "msp-close-btn",
								"aria-label": t("panel.close"),
								onClick: () => closeOverlay(),
								onPointerDown: (event) => event.stopPropagation(),
								children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
									viewBox: "0 0 16 16",
									width: "14",
									height: "14",
									"aria-hidden": "true",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("line", {
										x1: "4",
										y1: "4",
										x2: "12",
										y2: "12",
										stroke: "currentColor",
										strokeWidth: "1.5",
										strokeLinecap: "round"
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("line", {
										x1: "12",
										y1: "4",
										x2: "4",
										y2: "12",
										stroke: "currentColor",
										strokeWidth: "1.5",
										strokeLinecap: "round"
									})]
								})
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "msp-search-row",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
								className: "msp-search-icon",
								viewBox: "0 0 16 16",
								width: "15",
								height: "15",
								fill: "none",
								"aria-hidden": "true",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
									cx: "7",
									cy: "7",
									r: "4.5",
									stroke: "currentColor",
									strokeWidth: "1.5"
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("line", {
									x1: "10.5",
									y1: "10.5",
									x2: "14",
									y2: "14",
									stroke: "currentColor",
									strokeWidth: "1.5",
									strokeLinecap: "round"
								})]
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								ref: inputRef,
								className: "msp-search-input",
								type: "text",
								value: query,
								placeholder: t("panel.placeholder"),
								spellCheck: false,
								autoComplete: "off",
								autoFocus: true,
								maxLength: MAX_QUERY_CHARS,
								onChange: (event) => setQuery(event.target.value),
								onKeyDown: (event) => {
									event.stopPropagation();
									if (event.key === "Enter" && !event.nativeEvent.isComposing) flushSearch();
								}
							})]
						}),
						status.phase === "indexing" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "msp-banner msp-banner-indexing",
							children: t("panel.indexing")
						}) : status.phase === "degraded" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "msp-banner msp-banner-degraded",
							children: t("panel.degraded")
						}) : status.phase === "error" ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "msp-banner msp-banner-error",
							children: [t("panel.indexError"), status.message !== null ? `: ${status.message}` : ""]
						}) : null,
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: `msp-status${state.kind === "error" ? " msp-status-error" : ""}${searching ? " msp-status-searching" : ""}`,
							children: statusLine
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "msp-chips",
							role: "tablist",
							"aria-label": t("panel.filter"),
							children: ROLE_CHIPS.map((chip) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								role: "tab",
								"aria-selected": roleFilter === chip || void 0,
								className: `msp-chip${roleFilter === chip ? " msp-chip-active" : ""}`,
								onClick: () => setRoleFilter(chip),
								children: chip === "all" ? t("role.all") : t(`role.${chip}`)
							}, chip))
						}),
						toast !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "msp-toast",
							children: toast
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "msp-groups",
							children: [
								state.kind === "idle" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "msp-empty",
									children: t("panel.hint")
								}),
								state.kind === "done" && state.hits.length === 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "msp-empty",
									children: t("panel.notFound")
								}),
								groups.map((group) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
									className: "msp-group",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
										className: "msp-group-header",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "msp-group-title",
											title: group.sessionId,
											children: group.title !== "" ? group.title : t("session.untitled")
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "msp-group-time",
											children: relativeTime(group.time)
										})]
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
										className: "msp-hit-list",
										children: group.items.map((hit) => {
											const view = snippetView(hit);
											const key = `${hit.sessionId}:${hit.seq}`;
											const busy = busyKey === key;
											const locatable = hit.anchorKey !== "";
											const content = /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
													className: "msp-hit-text",
													children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MarkedText, {
														text: view.text,
														spans: view.spans
													})
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
													className: `msp-hit-role msp-role-${roleOf(hit)}`,
													children: t(`role.${roleOf(hit)}`)
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
													className: "msp-hit-side",
													children: [
														/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
															className: "msp-hit-time",
															children: absoluteTime(hit.time)
														}),
														hit.matchCount > 1 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
															className: "msp-hit-matches",
															children: t("panel.matches", { n: hit.matchCount })
														}) : null,
														hit.textTruncated ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
															className: "msp-hit-truncated",
															children: t("panel.textTruncated")
														}) : null
													]
												})
											] });
											return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("li", { children: locatable ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
												type: "button",
												className: `msp-hit msp-hit-${roleOf(hit)}${busy ? " msp-hit-busy" : ""}`,
												onClick: () => {
													jumpToHit(hit);
												},
												disabled: busy,
												children: content
											}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
												className: `msp-hit msp-hit-static msp-hit-${roleOf(hit)}`,
												title: t("panel.notLocatable"),
												children: content
											}) }, key);
										})
									})]
								}, group.sessionId))
							]
						})
					]
				})
			}), document.body);
		}
		// src/client/remote.ts
		/**
		* Client-side Typert Remote contribution for this plugin.
		*
		* DSH 0.2.2: generated packages export `./remote` artifacts and the Client
		* assembly $mounts them. Third-party plugins are not in that assembly, so this
		* client must $mount its own contribution — otherwise the namespace
		* (`remote.memorySearch`) is never installed.
		*
		* Codec shape in 0.2.2: `{ mode: 'strict', typeSymbol, create: () => parser }`
		* (`create` materializes the parser; Host already returns plain JSON envelopes,
		* so the parser is a passthrough). Descriptor shape matches
		* `InvocationDescriptor`: id/service/namespace/method/invocation/parameters/result.
		*/
		const json = { parse(value) {
			return value;
		} };
		function codec(typeSymbol) {
			return {
				mode: "strict",
				typeSymbol,
				create: () => json
			};
		}
		function endpoint(method, parameters) {
			return {
				id: `dsh-memory-search-plus#memorySearch/${method}`,
				service: "memorySearch",
				namespace: "memorySearch",
				method,
				invocation: { kind: "direct" },
				parameters: parameters.map((parameter) => ({
					name: parameter.name,
					wire: parameter.wire,
					source: "json",
					codec: codec(`dsh-memory-search-plus#memorySearch/${method}:${parameter.wire}`)
				})),
				result: codec(`dsh-memory-search-plus#memorySearch/${method}:result`)
			};
		}
		/** Mounted by the client `apply()` onto `ctx.remote`. */
		const MEMORY_SEARCH_REMOTE = {
			package: "dsh-memory-search-plus",
			descriptors: [
				endpoint("search", [{
					name: "request",
					wire: "request"
				}]),
				endpoint("status", []),
				endpoint("reindex", []),
				endpoint("setDbPath", [{
					name: "request",
					wire: "request"
				}])
			]
		};
		// src/client/settings.tsx
		/**
		* memory-search-plus — settings section (settings.section).
		*
		* Live index status (phase, sessions/messages, rebuild progress), the
		* index database path, and an explicit reindex action. Status is polled
		* while the page is mounted so a finished rebuild shows up without
		* navigating away.
		*/
		const STATUS_POLL_MS = 5e3;
		const STATUS_POLL_INDEXING_MS = 1e3;
		function rpcErrorMessage(payload, fallback) {
			const record = payload !== null && typeof payload === "object" ? payload : null;
			if (record?.ok !== false) return null;
			const error = record.error;
			if (typeof error === "string" && error.length > 0) return error;
			if (error !== null && typeof error === "object" && typeof error.message === "string") return error.message;
			if (typeof record.message === "string" && record.message.length > 0) return record.message;
			return fallback;
		}
		function SearchSettings({ t, remote }) {
			const [phase, setPhase] = (0, react.useState)({ kind: "loading" });
			const [rebuilding, setRebuilding] = (0, react.useState)(false);
			const [savingPath, setSavingPath] = (0, react.useState)(false);
			const [pathDraft, setPathDraft] = (0, react.useState)(null);
			const [notice, setNotice] = (0, react.useState)(null);
			const watchRebuild = (0, react.useRef)(false);
			const refresh = (0, react.useCallback)(async (silent = false) => {
				if (!silent) setPhase({ kind: "loading" });
				try {
					const payload = await callRemote(remote, "status");
					setPhase({
						kind: "status",
						status: normalizeStatus(payload)
					});
				} catch (error) {
					setPhase({
						kind: "error",
						message: error instanceof Error ? error.message : String(error)
					});
				}
			}, [remote]);
			(0, react.useEffect)(() => {
				refresh();
			}, [refresh]);
			const indexing = phase.kind === "status" && phase.status.phase === "indexing";
			const busy = rebuilding || indexing || savingPath;
			const livePath = phase.kind === "status" ? phase.status.dbPath : null;
			const defaultPath = phase.kind === "status" ? phase.status.defaultDbPath : null;
			const displayPath = pathDraft ?? livePath ?? "";
			(0, react.useEffect)(() => {
				let alive = true;
				let inFlight = false;
				const tick = async () => {
					if (!alive || inFlight) return;
					inFlight = true;
					try {
						const payload = await callRemote(remote, "status");
						if (!alive) return;
						setPhase({
							kind: "status",
							status: normalizeStatus(payload)
						});
					} catch {} finally {
						inFlight = false;
					}
				};
				const ms = busy ? STATUS_POLL_INDEXING_MS : STATUS_POLL_MS;
				const timer = window.setInterval(() => {
					tick();
				}, ms);
				if (busy) tick();
				return () => {
					alive = false;
					window.clearInterval(timer);
				};
			}, [remote, busy]);
			(0, react.useEffect)(() => {
				if (!watchRebuild.current) return;
				if (phase.kind !== "status") return;
				if (phase.status.phase === "indexing") return;
				watchRebuild.current = false;
				setRebuilding(false);
				if (phase.status.phase === "ready" || phase.status.phase === "degraded") setNotice({
					text: t("settings.reindexDone"),
					failed: false
				});
				else if (phase.status.phase === "error") setNotice({
					text: t("settings.rebuildFailed"),
					failed: true
				});
			}, [phase, t]);
			const rebuild = async () => {
				if (busy) return;
				setRebuilding(true);
				setNotice(null);
				try {
					const payload = await callRemote(remote, "reindex");
					const message = rpcErrorMessage(payload, "reindex failed");
					if (message !== null) throw new Error(message);
					const record = payload !== null && typeof payload === "object" ? payload : null;
					watchRebuild.current = true;
					setNotice({
						text: record?.started === false ? t("settings.reindexRunning") : t("settings.reindexStarted"),
						failed: false
					});
					await refresh(true);
				} catch {
					watchRebuild.current = false;
					setRebuilding(false);
					setNotice({
						text: t("settings.rebuildFailed"),
						failed: true
					});
				}
			};
			const savePath = async (nextPath) => {
				if (busy) return;
				const trimmed = nextPath.trim();
				if (trimmed.length === 0) {
					setNotice({
						text: t("settings.dbPathFailed"),
						failed: true
					});
					return;
				}
				setSavingPath(true);
				setNotice(null);
				try {
					const payload = await callRemote(remote, "setDbPath", { path: trimmed });
					const message = rpcErrorMessage(payload, t("settings.dbPathFailed"));
					if (message !== null) throw new Error(message);
					const record = payload !== null && typeof payload === "object" ? payload : null;
					setPathDraft(null);
					if (record?.unchanged === true) setNotice({
						text: t("settings.dbPathUnchanged"),
						failed: false
					});
					else {
						if (record?.started !== false) {
							watchRebuild.current = true;
							setRebuilding(true);
						}
						setNotice({
							text: t("settings.dbPathSaved"),
							failed: false
						});
					}
					await refresh(true);
				} catch (error) {
					setNotice({
						text: error instanceof Error && error.message.length > 0 ? error.message : t("settings.dbPathFailed"),
						failed: true
					});
				} finally {
					setSavingPath(false);
				}
			};
			const statusLine = () => {
				if (phase.kind === "loading") return t("settings.loading");
				if (phase.kind === "error") return `${t("settings.statusFailed")}: ${phase.message}`;
				const status = phase.status;
				if (status.phase === "error") return `${t("settings.statusFailed")}${status.message !== null ? `: ${status.message}` : ""}`;
				if (status.phase === "indexing") {
					const current = status.rebuildCurrent;
					const total = status.rebuildTotal;
					const sessions = status.indexedSessions;
					const messages = status.indexedMessages;
					if (typeof current === "number" && typeof total === "number" && total > 0) return t("settings.statusRebuildingProgress", {
						current,
						total,
						messages: messages ?? 0
					});
					if (sessions !== null && messages !== null) return t("settings.statusRebuildingCounts", {
						sessions,
						messages
					});
					return t("settings.rebuilding");
				}
				if (status.phase === "degraded") return t("panel.degraded");
				const sessions = status.indexedSessions;
				const messages = status.indexedMessages;
				if (sessions !== null && messages !== null) return t("settings.statusReady", {
					sessions,
					messages
				});
				if (sessions !== null) return t("settings.statusSessions", { sessions });
				return t("settings.statusReadyNa");
			};
			const storageLine = () => {
				if (phase.kind !== "status") return null;
				const { storageBytes, storageLimitBytes, prunedDocs, coverageSince } = phase.status;
				if (storageBytes === null && storageLimitBytes === null) return null;
				const used = ((storageBytes ?? 0) / 1048576).toFixed(1);
				const limit = storageLimitBytes === null ? "∞" : (storageLimitBytes / 1048576).toFixed(0);
				const coverage = coverageSince === null ? "" : ` · ${t("settings.coverageSince", { date: new Date(coverageSince).toLocaleDateString() })}`;
				const pruned = prunedDocs > 0 ? ` · ${t("settings.pruned", { n: prunedDocs })}` : "";
				return `${t("settings.storage", {
					used,
					limit
				})}${coverage}${pruned}`;
			};
			const phaseClass = phase.kind === "status" ? phase.status.phase : phase.kind;
			const progress = phase.kind === "status" && typeof phase.status.rebuildTotal === "number" && phase.status.rebuildTotal > 0 ? Math.min(100, Math.round(100 * (phase.status.rebuildCurrent ?? 0) / phase.status.rebuildTotal)) : null;
			const canResetDefault = defaultPath !== null && displayPath.trim() !== defaultPath;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "msp-settings",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "msp-settings-hint",
						children: t("settings.hint")
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "msp-settings-row",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: `msp-settings-status msp-settings-status-${phaseClass}`,
							children: statusLine()
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: "msp-settings-action",
							disabled: busy,
							onClick: () => {
								rebuild();
							},
							children: busy && !savingPath ? t("settings.rebuilding") : t("settings.rebuild")
						})]
					}),
					storageLine() !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "msp-settings-notice",
						children: storageLine()
					}) : null,
					progress !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "msp-settings-progress",
						role: "progressbar",
						"aria-valuemin": 0,
						"aria-valuemax": 100,
						"aria-valuenow": progress,
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { style: { width: `${progress}%` } })
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "msp-settings-path",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "msp-settings-path-label",
								children: t("settings.dbPath")
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "msp-settings-hint",
								children: t("settings.dbPathHint")
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
								className: "msp-settings-path-row",
								children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									type: "text",
									className: "msp-settings-path-input",
									value: displayPath,
									placeholder: t("settings.dbPathPlaceholder"),
									spellCheck: false,
									autoComplete: "off",
									disabled: busy,
									onChange: (event) => {
										setPathDraft(event.target.value);
									},
									onKeyDown: (event) => {
										if (event.key === "Enter") {
											event.preventDefault();
											savePath(displayPath);
										}
									}
								})
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "msp-settings-path-actions",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "msp-settings-action",
									disabled: busy || displayPath.trim().length === 0,
									onClick: () => {
										savePath(displayPath);
									},
									children: savingPath ? t("settings.dbPathSaving") : t("settings.dbPathSave")
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "msp-settings-action",
									disabled: busy || !canResetDefault,
									onClick: () => {
										if (defaultPath === null) return;
										setPathDraft(defaultPath);
										savePath(defaultPath);
									},
									children: t("settings.dbPathDefault")
								})]
							})
						]
					}),
					notice !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: `msp-settings-notice${notice.failed ? " msp-settings-notice-failed" : ""}`,
						children: notice.text
					}) : null
				]
			});
		}
		// src/client.tsx
		const NS = "memorySearch";
		const zh = {
			"pill.label": "查找聊天记录",
			"pill.fullSearch": "全文搜索聊天内容（跨会话）",
			"panel.title": "搜索聊天记录",
			"panel.placeholder": "搜索会话内容…",
			"panel.searching": "搜索中…（阶段1/2）",
			"panel.notFound": "未找到匹配",
			"panel.error": "搜索失败",
			"panel.count": "{n} 条结果",
			"panel.truncated": "结果已截断",
			"panel.matches": "{n} 处匹配",
			"panel.textTruncated": "索引预览",
			"panel.hint": "输入关键词开始搜索",
			"panel.indexing": "索引初始化中…",
			"panel.degraded": "索引降级中（内存模式，仅索引已加载会话）",
			"panel.indexError": "索引不可用",
			"panel.filter": "按角色筛选",
			"panel.close": "关闭",
			"role.all": "全部",
			"role.user": "用户",
			"role.assistant": "Agent",
			"role.tool": "工具",
			"role.other": "其他",
			"session.untitled": "未命名会话",
			"toast.anchorMissing": "目标消息已被压缩替换，已定位到会话",
			"toast.anchorPending": "会话已打开，正在定位到目标消息",
			"panel.notLocatable": "该消息不支持精准定位",
			"toast.sessionUnavailable": "目标会话不可用",
			"settings.title": "聊天记录搜索",
			"settings.hint": "本地 SQLite FTS5 有界索引：正文采用紧凑预览，超出容量时只淘汰最旧索引，原始会话不会被删除。",
			"settings.statusReady": "已索引 {sessions} 个会话 · {messages} 条消息",
			"settings.statusSessions": "已索引 {sessions} 个会话",
			"settings.statusReadyNa": "索引就绪",
			"settings.statusFailed": "状态获取失败",
			"settings.loading": "读取索引状态…",
			"settings.rebuild": "重建索引",
			"settings.rebuilding": "重建中…",
			"settings.reindexStarted": "正在重建索引…",
			"settings.reindexDone": "索引重建完成",
			"settings.rebuildFailed": "索引重建失败",
			"settings.reindexRunning": "索引重建已在进行中",
			"settings.statusRebuildingProgress": "重建中 {current}/{total} 个会话 · {messages} 条消息",
			"settings.statusRebuildingCounts": "重建中… 已索引 {sessions} 个会话 · {messages} 条消息",
			"settings.storage": "索引磁盘 {used} MiB · 逻辑预算 {limit} MiB",
			"settings.coverageSince": "覆盖自 {date}",
			"settings.pruned": "已淘汰 {n} 条旧索引",
			"settings.dbPath": "索引存放位置",
			"settings.dbPathHint": "填写目录或 .db 文件的绝对路径。保存后会把现有索引文件搬到新位置并删除旧文件。支持 ~。",
			"settings.dbPathPlaceholder": "/path/to/memory-search/index.db",
			"settings.dbPathSave": "保存路径",
			"settings.dbPathSaving": "切换中…",
			"settings.dbPathSaved": "已将索引文件移到新位置",
			"settings.dbPathUnchanged": "已是当前路径",
			"settings.dbPathFailed": "无法保存索引路径",
			"settings.dbPathDefault": "恢复默认"
		};
		const en = {
			"pill.label": "Search chat history",
			"pill.fullSearch": "full-text search across all sessions",
			"panel.title": "Search chat history",
			"panel.placeholder": "Search session content…",
			"panel.searching": "Searching… (phase 1/2)",
			"panel.notFound": "No matches found",
			"panel.error": "Search failed",
			"panel.count": "{n} results",
			"panel.truncated": "truncated",
			"panel.matches": "{n} matches",
			"panel.textTruncated": "index preview",
			"panel.hint": "Type to search",
			"panel.indexing": "Index initializing…",
			"panel.degraded": "Index degraded (in-memory mode, loaded sessions only)",
			"panel.indexError": "Index unavailable",
			"panel.filter": "Filter by role",
			"panel.close": "Close",
			"role.all": "All",
			"role.user": "User",
			"role.assistant": "Agent",
			"role.tool": "Tool",
			"role.other": "Other",
			"session.untitled": "Untitled session",
			"toast.anchorMissing": "The target message was compacted away; the session was opened instead",
			"toast.anchorPending": "Session opened; still lining up the target message",
			"panel.notLocatable": "This message cannot be located precisely",
			"toast.sessionUnavailable": "The target session is unavailable",
			"settings.title": "Chat History Search",
			"settings.hint": "Local bounded SQLite FTS5 index. Compact previews are stored; only the oldest derived index entries are evicted at the budget, never source conversations.",
			"settings.statusReady": "{sessions} sessions · {messages} messages indexed",
			"settings.statusSessions": "{sessions} sessions indexed",
			"settings.statusReadyNa": "Index ready",
			"settings.statusFailed": "Status unavailable",
			"settings.loading": "Reading index status…",
			"settings.rebuild": "Rebuild index",
			"settings.rebuilding": "Rebuilding…",
			"settings.reindexStarted": "Rebuilding index…",
			"settings.reindexDone": "Index rebuild complete",
			"settings.rebuildFailed": "Index rebuild failed",
			"settings.reindexRunning": "A rebuild is already running",
			"settings.statusRebuildingProgress": "Rebuilding {current}/{total} sessions · {messages} messages",
			"settings.statusRebuildingCounts": "Rebuilding… {sessions} sessions · {messages} messages indexed",
			"settings.storage": "Index disk {used} MiB · logical budget {limit} MiB",
			"settings.coverageSince": "coverage since {date}",
			"settings.pruned": "{n} old index entries evicted",
			"settings.dbPath": "Index database location",
			"settings.dbPathHint": "Absolute path to a directory or .db file. Saving moves the existing index files there and deletes the old ones. ~ is expanded.",
			"settings.dbPathPlaceholder": "/path/to/memory-search/index.db",
			"settings.dbPathSave": "Save path",
			"settings.dbPathSaving": "Switching…",
			"settings.dbPathSaved": "Index files moved to the new location",
			"settings.dbPathUnchanged": "Already using this path",
			"settings.dbPathFailed": "Could not save the index path",
			"settings.dbPathDefault": "Restore default"
		};
		/**
		* Required Client services. Do NOT inject `remote.memorySearch`: the loader
		* would wait forever, because that nested service is created only by
		* `ctx.remote.$mount(...)` inside apply(). Platform plugins like ui-goal can
		* inject `remote.goals` because `dsh-api-remotes` mounts them first.
		*
		* After $mount, read the face with `ctx.get('remote.memorySearch')` (bypasses
		* the inject gate) and close over it. Slot `inject()` callbacks run on the
		* renderer fiber; `ctx.remote.memorySearch` there throws
		* `cannot get property "remote.memorySearch" without inject`.
		*
		* DSH 0.2.2: navigation moved out of the session controller — `ctx.sessions`
		* no longer exposes open()/openSubagent(). Selection is owned by the
		* workspace view service (`ctx.uiWorkspace.openSession(target)`, where
		* SessionTarget = SessionId | SubagentAddress).
		*
		* `uiWorkspace` is therefore read through `ctx.get` instead of `inject`: it is
		* optional, and a deployment without the workspace UI must still get the
		* search panel (jumps degrade to a "session unavailable" toast).
		*/
		const inject = [
			"slots",
			"sessions",
			"locale",
			"remote"
		];
		/** Search hits carry plain ids; the Client API brands them as SessionId. */
		const asSessionId = (id) => id;
		function mountedMemorySearch(ctx) {
			const face = ctx.get?.("remote.memorySearch");
			if (face === void 0 || typeof face.search !== "function" || typeof face.status !== "function" || typeof face.reindex !== "function" || typeof face.setDbPath !== "function") throw new Error("memorySearch remote did not mount");
			return face;
		}
		async function apply(ctx) {
			await ctx.remote.$mount(MEMORY_SEARCH_REMOTE);
			const memorySearch = mountedMemorySearch(ctx);
			ctx.effect(() => ensureStyles(), "memory-search: styles");
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en
			}), "memory-search: locale");
			const t = ctx.locale.bind(NS);
			ctx.effect(() => {
				const onKeyDown = (event) => {
					if ((event.ctrlKey || event.metaKey) && event.shiftKey && (event.key === "F" || event.key === "f")) {
						event.preventDefault();
						toggleOverlay();
						return;
					}
					if (event.key === "Escape" && getOverlaySnapshot().open) closeOverlay();
				};
				window.addEventListener("keydown", onKeyDown, true);
				return () => window.removeEventListener("keydown", onKeyDown, true);
			}, "memory-search: shortcuts");
			ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
				name: "sidebar.footer.action",
				id: "memory-search-search",
				order: 0,
				locale: NS
			}, SearchPill));
			ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "memory-search-overlay",
				order: 100,
				locale: NS,
				inject: () => {
					const workspace = ctx.get?.("uiWorkspace");
					return {
						openSession: workspace === void 0 ? void 0 : (target) => workspace.openSession(target),
						bindingSession: (sessionId) => ctx.sessions.binding(asSessionId(sessionId)),
						resolveSubagent: (sessionId) => ctx.sessions.subagentAddress(asSessionId(sessionId)),
						remote: memorySearch
					};
				}
			}, SearchPanel));
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "memory-search-settings",
				order: 80,
				label: () => t("settings.title"),
				locale: NS,
				inject: () => ({ remote: memorySearch })
			}, SearchSettings));
		}
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map