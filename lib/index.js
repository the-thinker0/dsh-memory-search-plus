import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";
//#region src/tokenizer.ts
/**
* tokenizer — 中文分词 + 英文/数字切分 + CJK 二元组/单字。
*
* QA 契约（tests/README.md「QA 测试契约」）：
*  - Intl.Segmenter('zh', {granularity:'word'}) 中文词；J 段中文词被单字/二元组规则覆盖
*  - 英文/数字按 \p{L}+|\p{N}+ 切分，ASCII token 一律小写
*  - CJK 单字 + 相邻二元组（对每个相邻 CJK 字符对）
*  - token 不含标点/空白/FTS 元字符；不重复；空串/纯空白 → []
*/
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u;
const SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });
const isCjkOnly = (word) => {
	for (const ch of word) if (!CJK_RE.test(ch)) return false;
	return true;
};
/**
* 分词：返回去重后的 token 数组（FTS5 索引与查询侧共用）。
*/
function tokenize(input) {
	if (typeof input !== "string" || input.length === 0) return [];
	const seen = /* @__PURE__ */ new Set();
	for (const seg of SEGMENTER.segment(input)) {
		if (!seg.isWordLike) continue;
		const word = seg.segment;
		if (isCjkOnly(word)) continue;
		seen.add(word.toLowerCase());
	}
	for (const m of input.matchAll(/\p{L}+|\p{N}+/gu)) {
		const word = m[0];
		if (word === void 0 || isCjkOnly(word)) continue;
		seen.add(word.toLowerCase());
	}
	const chars = [...input];
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		if (ch === void 0 || !CJK_RE.test(ch)) continue;
		seen.add(ch);
		const next = chars[i + 1];
		if (next !== void 0 && CJK_RE.test(next)) seen.add(ch + next);
	}
	return [...seen];
}
//#endregion
//#region src/types.ts
/** Compaction checkpoint predicate (dsh 0.1.1: user/message + plugin=compact). */
function isCompactionCheckpoint(event) {
	const source = event.data?.source;
	return event.type === "user/message" && source !== void 0 && source.kind === "plugin" && source.plugin === "compact";
}
const MAX_TEXT = 4e3;
//#endregion
//#region src/search.ts
/** 排序 + 重叠/相邻合并（内部使用；客户端另有等价实现）。 */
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
* 计算 query（按空白分词、逐词非重叠贪婪）在 text 中的全部出现。
* 大小写不敏感；返回排序、合并后的字符偏移 [start, end)。
*/
function computeSpans(text, query) {
	const lower = text.toLowerCase();
	const terms = query.toLowerCase().split(/\s+/).map((t) => t.trim()).filter((t) => t.length > 0);
	if (terms.length === 0) return [];
	const out = [];
	for (const term of terms) {
		let from = 0;
		for (;;) {
			const idx = lower.indexOf(term, from);
			if (idx < 0) break;
			out.push([idx, idx + term.length]);
			from = idx + term.length;
		}
	}
	return mergeRanges(out);
}
/**
* 构造 snippet 窗口：以首个 span ±radius 为中心，延展覆盖最后一个 span；
* 返回 { snippet, spans: 相对 snippet, start: snippet 在 text 中的偏移 }。
*/
function buildSnippet(text, spans, radius = 120) {
	const first = spans[0];
	if (spans.length === 0 || first === void 0) return {
		snippet: text.slice(0, 2 * radius),
		spans: [],
		start: 0
	};
	const last = spans[spans.length - 1];
	const start = Math.max(0, first[0] - radius);
	const end = Math.min(text.length, Math.max(first[1] + radius, last[1]));
	const snippet = text.slice(start, end);
	const shifted = [];
	for (const [s, e] of spans) {
		const rs = Math.max(0, s - start);
		const re = Math.min(snippet.length, e - start);
		if (re > rs) shifted.push([rs, re]);
	}
	return {
		snippet,
		spans: shifted,
		start
	};
}
/** 事件类型 → 命中 role（客户端另有展示级映射）。 */
function hitRoleOf(type) {
	if (type === "user/message") return "user";
	if (type === "assistant/message") return "assistant";
	if (type === "tool/call" || type === "tool/result") return "tool";
	return type;
}
/**
* 从一条索引记录组装命中（阶段 2 结果）：text 截断 ≤4000、spans 为 text
* 相对偏移、snippet 由 buildSnippet 生成、matchCount = 合并后 span 数。
*/
function composeHit(record, query) {
	const text = record.text.length > 4e3 ? record.text.slice(0, MAX_TEXT) : record.text;
	const spans = computeSpans(text, query);
	return {
		sessionId: record.sessionId,
		sessionTitle: record.sessionId.slice(0, 8),
		seq: record.seq,
		type: record.type,
		role: hitRoleOf(record.type),
		time: record.time,
		anchorKey: record.anchorKey,
		text,
		snippet: buildSnippet(text, spans).snippet,
		spans,
		matchCount: spans.length
	};
}
//#endregion
//#region src/indexer.ts
/**
* indexer — SQLite FTS5 全文索引（含 node:sqlite 缺失时的内存降级）。
*
* QA 契约（tests/README.md）：
*  - createSearchIndex({ dbPath?, sqliteModule? }) → SearchIndex
*  - upsert 以 (sessionId, seq) 幂等；rebuildSessionIds 指定会话整会话重建
*    （丢弃 surface==='shadowed'，保留 current/log-only）
*  - ':memory:' 与文件路径；close 后重开同一路径数据仍在（WAL 持久化）
*  - node:sqlite 仅以 try 包裹的动态导入（禁止静态 import）；sqliteModule:null
*    或加载失败 → 内存索引降级：status.degraded=true，索引/搜索可用，不持久化
*/
const DEFAULT_DB_PATH = `${process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh")}/storages/memory-search/index.db`;
const FTS_COLUMNS = "tokens, text UNINDEXED, session_id UNINDEXED, seq UNINDEXED, type UNINDEXED, time UNINDEXED, surface UNINDEXED, anchor_key UNINDEXED";
/** INSERT 列名（不带 UNINDEXED 修饰）。 */
const FTS_COLUMNS_PLAIN = "tokens, text, session_id, seq, type, time, surface, anchor_key";
/** 同步 FTS5 查询列（不带 tokens）。 */
const HIT_COLUMNS = "session_id, seq, type, time, surface, anchor_key, text";
let SQLITE_MODULE = null;
try {
	SQLITE_MODULE = await import("node:sqlite");
} catch {
	SQLITE_MODULE = null;
}
function resolveDatabaseSync(sqliteModule) {
	if (sqliteModule === null || sqliteModule === void 0) return null;
	const ctor = sqliteModule?.DatabaseSync;
	if (typeof ctor === "function") return ctor;
	if (typeof sqliteModule === "function") return sqliteModule;
	return null;
}
function defaultDbPath() {
	return DEFAULT_DB_PATH;
}
function ensureSchema(db) {
	db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS doc_search USING fts5(${FTS_COLUMNS})`);
	db.exec("CREATE TABLE IF NOT EXISTS session_state(session_id TEXT PRIMARY KEY, max_seq INTEGER NOT NULL, dirty INTEGER NOT NULL DEFAULT 0, built_at INTEGER, docs INTEGER NOT NULL DEFAULT 0)");
	db.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)");
	db.exec(`PRAGMA user_version = 1`);
	db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(1));
}
function hydrateCounts(db, docs) {
	docs.clear();
	const rows = db.prepare("SELECT session_id, seq FROM doc_search").all();
	for (const row of rows) {
		const sessionId = row.session_id;
		const seq = row.seq;
		if (typeof sessionId !== "string" || typeof seq !== "number") continue;
		let bucket = docs.get(sessionId);
		if (bucket === void 0) {
			bucket = /* @__PURE__ */ new Map();
			docs.set(sessionId, bucket);
		}
		bucket.set(seq, true);
	}
}
function createSqliteIndex(dbPath, DatabaseSync, warn) {
	if (dbPath !== ":memory:") try {
		mkdirSync(path.dirname(dbPath), { recursive: true });
	} catch {}
	let db;
	try {
		db = new DatabaseSync(dbPath);
		db.exec("PRAGMA journal_mode=WAL");
		db.exec("PRAGMA synchronous=NORMAL");
		ensureSchema(db);
	} catch (error) {
		warn(`[memory-search] SQLite 打开/建表失败，降级为内存索引: ${error instanceof Error ? error.message : String(error)}`);
		return createMemoryIndex(warn);
	}
	const docs = /* @__PURE__ */ new Map();
	try {
		hydrateCounts(db, docs);
	} catch {
		docs.clear();
	}
	const insert = db.prepare(`INSERT INTO doc_search(${FTS_COLUMNS_PLAIN}) VALUES (?,?,?,?,?,?,?,?)`);
	const deleteOne = db.prepare("DELETE FROM doc_search WHERE session_id = ? AND seq = ?");
	const deleteAll = db.prepare("DELETE FROM doc_search WHERE session_id = ?");
	function upsertOne(record) {
		const existing = docs.get(record.sessionId);
		if (existing !== void 0 && existing.has(record.seq)) deleteOne.run(record.sessionId, record.seq);
		const tokens = tokenize(record.text).join(" ");
		insert.run(tokens, record.text, record.sessionId, record.seq, record.type, record.time, record.surface, record.anchorKey);
		let bucket = docs.get(record.sessionId);
		if (bucket === void 0) {
			bucket = /* @__PURE__ */ new Map();
			docs.set(record.sessionId, bucket);
		}
		bucket.set(record.seq, true);
	}
	function searchImpl(query, options = {}) {
		if (typeof query !== "string" || query.trim() === "") return {
			ok: true,
			hits: [],
			truncated: false
		};
		const terms = query.toLowerCase().split(/\s+/).map((t) => t.trim()).filter((t) => t.length > 0);
		if (terms.length === 0) return {
			ok: true,
			hits: [],
			truncated: false
		};
		const limit = options.limit ?? 100;
		const surface = options.surface ?? "all";
		let rows;
		try {
			const fts = tokenize(query).map((t) => `"${t}"`).join(" ");
			if (fts === "") return {
				ok: true,
				hits: [],
				truncated: false
			};
			if (surface === "all") rows = db.prepare(`SELECT ${HIT_COLUMNS} FROM doc_search WHERE doc_search MATCH ? ORDER BY surface='current' DESC, time DESC, seq DESC LIMIT ?`).all(fts, 300);
			else rows = db.prepare(`SELECT ${HIT_COLUMNS} FROM doc_search WHERE doc_search MATCH ? AND surface = ? ORDER BY surface='current' DESC, time DESC, seq DESC LIMIT ?`).all(fts, surface, 300);
		} catch (error) {
			return {
				ok: false,
				hits: [],
				truncated: false,
				error: `search failed: ${error instanceof Error ? error.message : String(error)}`
			};
		}
		const matches = rows.filter((row) => {
			const lower = (typeof row.text === "string" ? row.text : "").toLowerCase();
			return terms.every((term) => lower.includes(term));
		});
		const hits = [];
		for (const row of matches) {
			const time = typeof row.time === "number" ? row.time : 0;
			const seq = typeof row.seq === "number" ? row.seq : 0;
			const text = typeof row.text === "string" ? row.text.slice(0, MAX_TEXT) : "";
			if (text.length === 0) continue;
			hits.push(composeHit({
				sessionId: String(row.session_id ?? ""),
				seq,
				type: String(row.type ?? ""),
				time,
				anchorKey: row.anchor_key ?? null,
				text
			}, query));
		}
		hits.sort((a, b) => b.time - a.time || b.seq - a.seq);
		const truncated = hits.length > limit;
		return {
			ok: true,
			hits: hits.slice(0, limit),
			truncated
		};
	}
	return {
		ready: true,
		degraded: false,
		status() {
			let indexedDocs = 0;
			for (const bucket of docs.values()) indexedDocs += bucket.size;
			return {
				ready: true,
				indexedSessions: docs.size,
				indexedDocs,
				building: false,
				degraded: false
			};
		},
		upsertRecords(records, rebuildSessionIds = []) {
			const rebuild = new Set(rebuildSessionIds ?? []);
			const BATCH = 5e3;
			db.exec("BEGIN");
			try {
				for (const sessionId of rebuild) {
					deleteAll.run(sessionId);
					docs.delete(sessionId);
				}
				let since = 0;
				for (const record of records) {
					if (rebuild.has(record.sessionId) && record.surface === "shadowed") continue;
					upsertOne(record);
					since += 1;
					if (since % BATCH === 0) {
						db.exec("COMMIT");
						db.exec("BEGIN");
					}
				}
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {}
				throw error;
			}
		},
		removeSession(sessionId) {
			try {
				deleteAll.run(sessionId);
			} catch {}
			docs.delete(sessionId);
		},
		search: searchImpl,
		close() {
			try {
				db.close();
			} catch {}
		}
	};
}
function createMemoryIndex(warn) {
	const docs = /* @__PURE__ */ new Map();
	function status() {
		let indexedDocs = 0;
		for (const bucket of docs.values()) indexedDocs += bucket.size;
		return {
			ready: true,
			indexedSessions: docs.size,
			indexedDocs,
			building: false,
			degraded: true
		};
	}
	function searchImpl(query, options = {}) {
		if (typeof query !== "string" || query.trim() === "") return {
			ok: true,
			hits: [],
			truncated: false
		};
		const terms = query.toLowerCase().split(/\s+/).map((t) => t.trim()).filter((t) => t.length > 0);
		if (terms.length === 0) return {
			ok: true,
			hits: [],
			truncated: false
		};
		const limit = options.limit ?? 100;
		const surface = options.surface ?? "all";
		const candidates = [];
		for (const bucket of docs.values()) for (const record of bucket.values()) {
			if (surface !== "all" && record.surface !== surface) continue;
			const lower = record.text.toLowerCase();
			if (terms.every((term) => lower.includes(term))) candidates.push(record);
		}
		candidates.sort((a, b) => b.time - a.time || b.seq - a.seq);
		const hits = candidates.slice(0, 300).map((record) => composeHit(record, query));
		const truncated = hits.length > limit;
		return {
			ok: true,
			hits: hits.slice(0, limit),
			truncated
		};
	}
	return {
		ready: true,
		degraded: true,
		status,
		upsertRecords(records, rebuildSessionIds = []) {
			const rebuild = new Set(rebuildSessionIds ?? []);
			for (const sessionId of rebuild) docs.delete(sessionId);
			for (const record of records) {
				if (rebuild.has(record.sessionId) && record.surface === "shadowed") continue;
				let bucket = docs.get(record.sessionId);
				if (bucket === void 0) {
					bucket = /* @__PURE__ */ new Map();
					docs.set(record.sessionId, bucket);
				}
				bucket.set(record.seq, record);
			}
		},
		removeSession(sessionId) {
			docs.delete(sessionId);
		},
		search: searchImpl,
		close() {
			docs.clear();
		}
	};
}
function createSearchIndex(options = {}) {
	const warn = options.warn ?? ((msg) => console.warn(msg));
	const dbPath = options.dbPath ?? defaultDbPath();
	const DatabaseSync = resolveDatabaseSync(options.sqliteModule !== void 0 ? options.sqliteModule : SQLITE_MODULE);
	if (DatabaseSync === null) {
		warn("[memory-search] node:sqlite 不可用，降级为内存索引（不持久化，仅本地搜索）");
		return createMemoryIndex(warn);
	}
	return createSqliteIndex(dbPath, DatabaseSync, warn);
}
//#endregion
//#region src/extract.ts
/** trim → filter 空 → join("\n")。 */
function joinText(parts) {
	const out = [];
	for (const part of parts) {
		const trimmed = part.trim();
		if (trimmed.length > 0) out.push(trimmed);
	}
	return out.join("\n");
}
/** content 块 → 文本：text→text；reasoning→跳过；tool-call→[name, arguments]；
* tool-result→content 递归；其余/非对象→跳过。 */
function contentText(content) {
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const raw of content) {
		if (raw === null || typeof raw !== "object") continue;
		const block = raw;
		switch (block.type) {
			case "text":
				if (typeof block.text === "string") parts.push(block.text);
				break;
			case "reasoning": break;
			case "tool-call":
				parts.push(typeof block.name === "string" ? block.name : "");
				parts.push(typeof block.arguments === "string" ? block.arguments : "");
				break;
			case "tool-result": parts.push(contentText(block.content));
		}
	}
	return joinText(parts);
}
/** turn/end reason → 文本（与 dsh turnEndText 一致）。 */
function turnEndText(reason) {
	if (reason === null || typeof reason !== "object") return "";
	const rec = reason;
	const kind = rec.kind;
	if (kind === "error") {
		const error = rec.error;
		return joinText(["error", typeof error?.message === "string" ? error.message : ""]);
	}
	if (kind === "aborted") return "aborted";
	if (kind === "max-tokens" || kind === "interrupted") return String(kind);
	return "";
}
/** 单事件文本抽取。返回 "" 表示该事件应跳过索引。 */
function extractSessionEventText(event) {
	const data = event.data;
	switch (event.type) {
		case "user/message": return contentText(data?.content);
		case "assistant/message": return contentText((data?.message)?.content);
		case "tool/call": return joinText([typeof data?.name === "string" ? data.name : "", typeof data?.arguments === "string" ? data.arguments : ""]);
		case "tool/result": {
			const error = data?.error;
			return joinText([
				contentText((data?.message)?.content),
				typeof error?.name === "string" ? error.name : "",
				typeof error?.code === "string" ? error.code : ""
			]);
		}
		case "todo/write": {
			const todos = Array.isArray(data?.todos) ? data.todos : [];
			const parts = [];
			for (const todo of todos) {
				parts.push(typeof todo?.status === "string" ? todo.status : "");
				parts.push(typeof todo?.content === "string" ? todo.content : "");
			}
			return joinText(parts);
		}
		case "turn/end": return turnEndText(data?.reason);
		default: return "";
	}
}
/** 锚点键公式（消息级定位）：
*  user/message → "13:input-message"+id
*  assistant/message → "14:assistant-step"+turn+":"+step
*  tool/call → "9:tool-call"+callId
*  tool/result → "9:tool-call"+message.source.callId
*  其余 → null（可索引不可定位）。 */
function anchorKeyFor(event) {
	const data = event.data;
	switch (event.type) {
		case "user/message": return "13:input-message" + String(data?.id);
		case "assistant/message": return "14:assistant-step" + String(data?.turn) + ":" + String(data?.step);
		case "tool/call": return "9:tool-call" + String(data?.callId);
		case "tool/result": {
			const source = (data?.message)?.source;
			return "9:tool-call" + String(source?.callId);
		}
		default: return null;
	}
}
//#endregion
//#region src/index.ts
const name = "memory-search";
const inject = [];
const RECONCILE_INTERVAL_MS = 3e5;
const SERVICE_PROBE_INTERVAL_MS = 3e4;
const DEBOUNCE_MS = 300;
const RECONCILE_BATCH = 20;
/**
* memory-search 远程服务：提供 memory-search/search|status|reindex 三个
* 纯 JSON 方法（wire 命名空间默认 = serviceKey 'memorySearch'）。
*/
var MemorySearchRemoteService = class extends TypertRemoteService {
	static inject = [];
	index;
	building = false;
	started = false;
	dirtySessions = /* @__PURE__ */ new Set();
	/** sessionId → 待写增量事件（debounce 后批量落库） */
	pendingEvents = /* @__PURE__ */ new Map();
	flushTimer = null;
	closed = false;
	constructor(ctx) {
		super(ctx, "memorySearch");
		this.index = createSearchIndex();
		ctx.effect(() => {
			const subscribe = (event, listener) => {
				const raw = ctx.on;
				return raw(event, listener);
			};
			const disposers = [];
			try {
				disposers.push(subscribe("session/event", (session, rawEvent) => {
					const event = rawEvent ?? {};
					const sessionId = (session !== null && typeof session === "object" ? session.id : void 0) ?? event.sessionId;
					if (typeof sessionId !== "string" || sessionId.length === 0) return;
					this.onSessionEvent(sessionId, event);
				}));
			} catch (error) {
				console.warn(`[memory-search] session/event 订阅失败: ${error instanceof Error ? error.message : String(error)}`);
			}
			try {
				disposers.push(subscribe("session/disposed", (session) => {
					const sessionId = session !== null && typeof session === "object" ? session.id : void 0;
					if (typeof sessionId === "string") this.onSessionDisposed(sessionId);
				}));
			} catch (error) {
				console.warn(`[memory-search] session/disposed 订阅失败: ${error instanceof Error ? error.message : String(error)}`);
			}
			try {
				disposers.push(subscribe("session/created", () => {}));
			} catch {}
			const reconcileTimer = setInterval(() => {
				this.reconcile();
			}, RECONCILE_INTERVAL_MS);
			disposers.push(() => clearInterval(reconcileTimer));
			const probeTimer = setInterval(() => {
				if (this.servicesReady() && !this.started) {
					this.started = true;
					this.rebuildAll();
				}
			}, SERVICE_PROBE_INTERVAL_MS);
			disposers.push(() => clearInterval(probeTimer));
			let closePending = false;
			disposers.push(() => {
				if (closePending) return;
				closePending = true;
				if (this.flushTimer !== null) {
					clearTimeout(this.flushTimer);
					this.flushTimer = null;
				}
				this.closed = true;
				try {
					this.index.close();
				} catch {}
			});
			if (this.servicesReady() && !this.started) {
				this.started = true;
				this.rebuildAll();
			}
			return () => {
				for (const dispose of disposers) try {
					dispose();
				} catch {}
			};
		});
	}
	queryService() {
		return this.ctx.get("sessionQuery");
	}
	persistenceService() {
		return this.ctx.get("sessionPersistence");
	}
	servicesReady() {
		return this.queryService() !== void 0 && this.persistenceService() !== void 0;
	}
	async rebuildSession(sessionId) {
		const sessionQuery = this.queryService();
		if (sessionQuery === void 0) return;
		let docs = [];
		try {
			docs = await sessionQuery.filterEvents(sessionId, []);
		} catch (error) {
			console.warn(`[memory-search] filterEvents(${sessionId}) 失败: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		const anchorBySeq = /* @__PURE__ */ new Map();
		const persistence = this.persistenceService();
		if (persistence !== void 0) try {
			const { events } = await persistence.readFrom(sessionId, 0);
			for (const event of events ?? []) {
				if (event === null || typeof event !== "object") continue;
				if (typeof event.seq !== "number") continue;
				anchorBySeq.set(event.seq, anchorKeyFor(event));
			}
		} catch {}
		const records = docs.map((doc) => ({
			sessionId,
			seq: doc.seq,
			type: doc.type,
			time: doc.time,
			surface: doc.surface,
			text: doc.text,
			anchorKey: anchorBySeq.get(doc.seq) ?? null
		}));
		await this.index.upsertRecords(records, [sessionId]);
	}
	async rebuildAll() {
		if (this.building) return;
		this.building = true;
		try {
			const sessionQuery = this.queryService();
			if (sessionQuery === void 0) return;
			let sessions = [];
			try {
				sessions = await sessionQuery.listSessions();
			} catch (error) {
				console.warn(`[memory-search] listSessions 失败: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
			const ids = sessions.map((record) => record.id ?? record.header?.id).filter((id) => typeof id === "string" && id.length > 0);
			console.log(`[memory-search] 开始全量索引: ${ids.length} 个会话`);
			for (const sessionId of ids) {
				if (this.closed) return;
				await this.rebuildSession(sessionId);
			}
			const status = this.index.status();
			console.log(`[memory-search] 全量索引完成: ${status.indexedDocs} 条文档 / ${status.indexedSessions} 个会话`);
		} finally {
			this.building = false;
		}
	}
	onSessionEvent(sessionId, event) {
		if (isCompactionCheckpoint(event)) {
			this.dirtySessions.add(sessionId);
			this.rebuildSession(sessionId);
			return;
		}
		const bucket = this.pendingEvents.get(sessionId);
		if (bucket === void 0) this.pendingEvents.set(sessionId, [event]);
		else bucket.push(event);
		if (this.flushTimer === null) this.flushTimer = setTimeout(() => {
			this.flushTimer = null;
			this.flushPending();
		}, DEBOUNCE_MS);
	}
	flushPending() {
		if (this.closed) return;
		for (const [sessionId, events] of this.pendingEvents) {
			this.pendingEvents.delete(sessionId);
			const records = [];
			for (const event of events) {
				const text = extractSessionEventText(event);
				if (text.length === 0) continue;
				if (typeof event.seq !== "number") continue;
				records.push({
					sessionId,
					seq: event.seq,
					type: event.type,
					time: typeof event.time === "number" ? event.time : Date.now(),
					surface: "current",
					text,
					anchorKey: anchorKeyFor(event)
				});
			}
			if (records.length > 0) try {
				this.index.upsertRecords(records);
			} catch (error) {
				console.warn(`[memory-search] 增量写入失败(${sessionId}): ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	onSessionDisposed(sessionId) {
		this.dirtySessions.delete(sessionId);
		this.pendingEvents.delete(sessionId);
		try {
			this.index.removeSession(sessionId);
		} catch {}
	}
	async upgradeTitles(hits) {
		const sessionQuery = this.queryService();
		if (sessionQuery === void 0 || typeof sessionQuery.readTitleSnapshots !== "function") return;
		const ids = [...new Set(hits.map((hit) => hit.sessionId))];
		try {
			const observations = await sessionQuery.readTitleSnapshots(ids);
			const byId = /* @__PURE__ */ new Map();
			for (const observation of observations ?? []) {
				const sid = observation?.sessionId ?? observation?.id;
				if (typeof sid === "string" && typeof observation.title === "string" && observation.title.length > 0) byId.set(sid, observation.title);
			}
			for (const hit of hits) {
				const title = byId.get(hit.sessionId);
				if (title !== void 0) hit.sessionTitle = title;
			}
		} catch {}
	}
	async reconcile() {
		const sessionQuery = this.queryService();
		if (sessionQuery === void 0) return;
		let source = [];
		try {
			source = await sessionQuery.listSessions();
		} catch {
			return;
		}
		const sourceIds = new Set(source.map((record) => record.id ?? record.header?.id).filter((id) => typeof id === "string" && id.length > 0));
		let scanned = 0;
		for (const sessionId of sourceIds) {
			if (scanned >= RECONCILE_BATCH) break;
			scanned++;
			if (this.dirtySessions.has(sessionId)) {
				await this.rebuildSession(sessionId);
				this.dirtySessions.delete(sessionId);
			}
		}
		const status = this.index.status();
		if (status.indexedSessions > sourceIds.size + 8) console.warn(`[memory-search] reconcile: 索引会话数(${status.indexedSessions}) 显著多于源(${sourceIds.size})，待下次全量重建修正`);
	}
	async search(request) {
		const payload = request ?? {};
		const query = typeof payload.query === "string" ? payload.query : "";
		const limit = typeof payload.limit === "number" && Number.isFinite(payload.limit) && payload.limit > 0 ? Math.min(Math.floor(payload.limit), 500) : 100;
		try {
			if (!this.servicesReady()) return {
				ok: false,
				error: {
					code: "E_NOT_READY",
					message: "会话查询服务不可用"
				},
				hits: [],
				truncated: false,
				partial: false
			};
			const result = this.index.search(query, { limit });
			if (result.ok && result.hits.length > 0) await this.upgradeTitles(result.hits);
			return {
				...result,
				partial: this.building
			};
		} catch (error) {
			return {
				ok: false,
				error: {
					code: "E_INTERNAL",
					message: error instanceof Error ? error.message : String(error)
				},
				hits: [],
				truncated: false,
				partial: false
			};
		}
	}
	async status() {
		try {
			const status = this.index.status();
			return {
				ok: true,
				ready: this.servicesReady(),
				indexedSessions: status.indexedSessions,
				indexedDocs: status.indexedDocs,
				building: this.building || status.building,
				degraded: status.degraded
			};
		} catch (error) {
			return {
				ok: false,
				error: {
					code: "E_INTERNAL",
					message: error instanceof Error ? error.message : String(error)
				}
			};
		}
	}
	async reindex() {
		try {
			if (this.building) return {
				ok: true,
				started: false
			};
			this.rebuildAll();
			return {
				ok: true,
				started: true
			};
		} catch (error) {
			return {
				ok: false,
				error: {
					code: "E_INTERNAL",
					message: error instanceof Error ? error.message : String(error)
				}
			};
		}
	}
};
function applyRemoteMark(exportName, methodName) {
	const decorator = Remote(exportName);
	const initializers = [];
	decorator(void 0, {
		kind: "method",
		name: methodName,
		static: false,
		private: false,
		addInitializer(fn) {
			initializers.push(fn);
		}
	});
	const probe = Object.create(MemorySearchRemoteService.prototype);
	for (const init of initializers) init.call(probe);
}
applyRemoteMark("search", "search");
applyRemoteMark("status", "status");
applyRemoteMark("reindex", "reindex");
function apply(ctx) {
	new MemorySearchRemoteService(ctx);
}
//#endregion
export { apply, createSearchIndex, inject, name };
