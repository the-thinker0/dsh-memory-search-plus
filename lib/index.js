import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import os from "node:os";
//#region src/types.ts
/** Compaction checkpoint predicate (dsh 0.1.1: user/message + plugin=compact). */
function isCompactionCheckpoint(event) {
	if (event === null || typeof event !== "object") return false;
	const candidate = event;
	const source = candidate.data?.source;
	return candidate.type === "user/message" && source !== void 0 && source.kind === "plugin" && source.plugin === "compact";
}
/** Events that rewrite the visible session surface and therefore require an
* authoritative whole-session rebuild. Used by both the live event path and
* offline reconcile so compactions that happened while the plugin was down
* cannot leave ghost hits behind. */
function requiresSurfaceRebuild(event) {
	if (event === null || typeof event !== "object") return false;
	return isCompactionCheckpoint(event) || event.type === "compaction/prune";
}
/** True subagent sessions (`origin === 'subagent'`). Forked user chats also
* carry `parentSession` and must still be indexed — that field is not a
* subagent discriminator. */
function isSubagentOrigin(origin) {
	if (origin === "subagent") return true;
	if (origin !== null && typeof origin === "object" && origin.kind === "subagent") return true;
	return false;
}
function isSubagentSession(session) {
	if (session === null || typeof session !== "object") return false;
	const rec = session;
	return isSubagentOrigin(rec.origin) || isSubagentOrigin(rec.header?.origin);
}
const MAX_TEXT = 4e3;
/** Bound hostile/accidental paste-sized queries before Intl.Segmenter/FTS. */
const MAX_QUERY_CHARS = 1024;
/** Stored per-doc text cap. Kept tight so long tool/terminal dumps cannot
* balloon the FTS row; snippet rendering only needs ~4000 chars. */
const MAX_INDEX_TEXT_CHARS = 8192;
/** FTS tokenize input cap. CJK singles + bigrams are O(n) unique tokens. */
const MAX_FTS_SOURCE_CHARS = 4096;
/** FTS candidate cap. Must be ≥ MAX_SEARCH_LIMIT so older time-sorted hits
* are not dropped by bm25's top-N before we sort by time. */
const RECALL_LIMIT = 1e4;
const DEFAULT_SEARCH_LIMIT = 1e4;
const MAX_SEARCH_LIMIT = 1e4;
//#endregion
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
* 分词核心：索引侧与查询侧共用（includeSingles 区分）。
*  - Segmenter('zh') 词（非纯 CJK，小写化；纯 CJK 词由单字/二元组规则覆盖）
*  - 英文/数字 run：\p{L}+ | \p{N}+（小写化）
*  - CJK 单字（可关）+ 相邻二元组（对每个相邻 CJK 字符对）
*  - token 不含标点/空白/FTS 元字符；不重复；空串/纯空白 → []
*/
function collectTokens(input, includeCjkSingles) {
	const seen = /* @__PURE__ */ new Set();
	const add = (token) => {
		if (token.length > 0) seen.add(token);
	};
	for (const seg of SEGMENTER.segment(input)) {
		if (!seg.isWordLike) continue;
		const word = seg.segment;
		if (isCjkOnly(word)) continue;
		add(word.toLowerCase());
	}
	for (const m of input.matchAll(/\p{L}+|\p{N}+/gu)) {
		const word = m[0];
		if (word === void 0 || isCjkOnly(word)) continue;
		add(word.toLowerCase());
	}
	const chars = [...input];
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		if (ch === void 0 || !CJK_RE.test(ch)) continue;
		if (includeCjkSingles) add(ch);
		const next = chars[i + 1];
		if (next !== void 0 && CJK_RE.test(next)) add(ch + next);
	}
	return [...seen];
}
/**
* 索引侧分词：词 + 二元组 + 单字（保 1 字查询召回，FTS tokens 列写入）。
*/
function tokenize(input) {
	if (typeof input !== "string" || input.length === 0) return [];
	return collectTokens(input.length > 4096 ? input.slice(0, MAX_FTS_SOURCE_CHARS) : input, true);
}
/**
* 查询侧分词：词 + 二元组，**去除 CJK 单字**——防止高频单字候选膨胀
* （QA 实测含单体 p95 65ms@100k → 1M 外推 651ms 超 300ms 预算；船长/QA 裁定）。
* 例外：查询本身为单个 CJK 字符时（如 "聊"），保留该单字以维持 1 字查询召回。
*/
function queryTokens(input) {
	if (typeof input !== "string") return [];
	const trimmed = input.trim();
	if (trimmed.length === 0) return [];
	const chars = [...trimmed];
	const filtered = collectTokens(input, chars.length === 1 && CJK_RE.test(chars[0]));
	if (filtered.length === 0) return collectTokens(input, true);
	return filtered;
}
function buildFtsQuery(input) {
	return queryTokens(typeof input === "string" ? input : "").slice(0, 32).map((token) => `"${token}"`).join(" ");
}
//#endregion
//#region src/search.ts
/**
* 排序 + 重叠合并（契约 §5.2/ADR-4：`next.start < prev.end` 才合并，相邻不合并）。
* 内部使用；客户端另有等价实现。
*/
function mergeRanges(ranges) {
	if (ranges.length === 0) return [];
	const sorted = ranges.map(([start, end]) => start <= end ? [start, end] : [end, start]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged = [];
	for (const [start, end] of sorted) {
		const last = merged[merged.length - 1];
		if (last !== void 0 && start < last[1]) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);
	}
	return merged;
}
/** 单个 needle 在 haystack 中的全部出现：大小写不敏感、字符偏移、非重叠贪婪。 */
function greedySpans(haystack, needle) {
	const out = [];
	if (needle.length === 0) return out;
	let from = 0;
	for (;;) {
		const idx = haystack.indexOf(needle, from);
		if (idx < 0) break;
		out.push([idx, idx + needle.length]);
		from = idx + needle.length;
	}
	return out;
}
/** Display-oriented fallback terms. Unlike whitespace splitting, this treats
* punctuation as a separator, matching the tokenizer/FTS behavior for input
* such as `search, chat`. A CJK run stays intact so highlights remain useful
* phrases rather than a pile of overlapping single-character ranges. */
function displayTerms(query) {
	return [...query.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)].map((match) => match[0]).filter((term) => term.length > 0);
}
/**
* 计算 query 在 text 中的全部出现（契约 §5.2 步骤 3 / ADR-4）：
*  - V-primary：先做整串（trim 后）连续子串定位（短语/单关键词，大小写不敏感、
*    字符偏移、非重叠贪婪）；
*  - V-fallback：整串无命中且多 token（词间空白导致不连续）时，逐 token 定位，
*    全部区间按 start 排序后仅合并重叠区间（相邻不合并）。
* 返回排序后的 [start, end) 字符偏移。
*/
function computeSpans(text, query) {
	const lower = text.toLowerCase();
	const q = query.trim();
	if (q.length === 0) return [];
	const primary = greedySpans(lower, q.toLowerCase());
	if (primary.length > 0) return primary;
	const tokens = displayTerms(q);
	if (tokens.length === 0) return [];
	const out = [];
	for (const token of tokens) for (const span of greedySpans(lower, token)) out.push(span);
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
	return "other";
}
/** Coerce an RPC/option value; unknown → `all` (do not fail the query). */
function parseSearchRole(raw) {
	return raw === "user" || raw === "assistant" || raw === "tool" || raw === "all" ? raw : "all";
}
/** Event types included in a speaker filter; `null` means no type constraint. */
function typesForRole(role) {
	switch (role) {
		case "user": return ["user/message"];
		case "assistant": return ["assistant/message"];
		case "tool": return ["tool/call", "tool/result"];
		default: return null;
	}
}
function typeMatchesRole(type, role) {
	const types = typesForRole(role);
	return types === null || types.includes(type);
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
*
* 架构修正（t11 采纳 REVIEW-architect）：
*  - L1：表名 ftsevents（契约 §4.2）；
*  - L2：查询侧统一 buildFtsQuery（单字全含，≤32 token）；
*  - L5：批次单事务（每会话"同事务先删后插"保持；实测按会话边界提交
*    1000 次 ≈ 62ms/次 → 单事务 3.73s @100k 行，L5 修订）;
*  - L6：docs/sessions 计数由 session_state 物化（移除启动全表 hydrateCounts；
*        兼容旧库一次物化）；
*  - L7：truncated = 命中数 >= limit（契约 §5.4 边界语义）；
*  - H2 扩展：sessionState/markSessionDirty/clearSessionDirty/listSessionIds
*    （持久水印 + 脏标记，SearchIndex 附加 API，非破坏性）。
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
function applySqlitePragmas(db) {
	db.exec("PRAGMA journal_mode=WAL");
	db.exec("PRAGMA synchronous=NORMAL");
	db.exec("PRAGMA temp_store=MEMORY");
	db.exec("PRAGMA cache_size=-16000");
	try {
		db.exec("PRAGMA mmap_size=268435456");
	} catch {}
}
function defaultDbPath() {
	return DEFAULT_DB_PATH;
}
function ensureSchema(db) {
	const versionRow = db.prepare("PRAGMA user_version").get();
	const existingVersion = Number(versionRow?.user_version ?? 0);
	if (Number.isFinite(existingVersion) && existingVersion > 2) throw new Error(`unsupported future schema version ${existingVersion}`);
	db.exec("BEGIN");
	try {
		db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ftsevents USING fts5(${FTS_COLUMNS})`);
		db.exec("CREATE TABLE IF NOT EXISTS session_state(session_id TEXT PRIMARY KEY, max_seq INTEGER NOT NULL DEFAULT -1, dirty INTEGER NOT NULL DEFAULT 0, built_at INTEGER, docs INTEGER NOT NULL DEFAULT 0)");
		db.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)");
		db.exec("CREATE TABLE IF NOT EXISTS event_keys(session_id TEXT NOT NULL, seq INTEGER NOT NULL, rowid INTEGER NOT NULL, PRIMARY KEY(session_id, seq)) WITHOUT ROWID");
		const ftsColumns = new Set(db.prepare("PRAGMA table_info(ftsevents)").all().map((row) => String(row.name ?? "")));
		const stateColumns = new Set(db.prepare("PRAGMA table_info(session_state)").all().map((row) => String(row.name ?? "")));
		const metaColumns = new Set(db.prepare("PRAGMA table_info(meta)").all().map((row) => String(row.name ?? "")));
		const keyColumns = new Set(db.prepare("PRAGMA table_info(event_keys)").all().map((row) => String(row.name ?? "")));
		for (const column of [
			"tokens",
			"text",
			"session_id",
			"seq",
			"type",
			"time",
			"surface",
			"anchor_key"
		]) if (!ftsColumns.has(column)) throw new Error(`incompatible ftsevents schema: missing ${column}`);
		for (const column of [
			"session_id",
			"max_seq",
			"dirty",
			"built_at",
			"docs"
		]) if (!stateColumns.has(column)) throw new Error(`incompatible session_state schema: missing ${column}`);
		for (const column of ["key", "value"]) if (!metaColumns.has(column)) throw new Error(`incompatible meta schema: missing ${column}`);
		for (const column of [
			"session_id",
			"seq",
			"rowid"
		]) if (!keyColumns.has(column)) throw new Error(`incompatible event_keys schema: missing ${column}`);
		if (db.prepare("SELECT value FROM meta WHERE key='event_keys_version'").get()?.value !== "1") {
			db.exec("DELETE FROM event_keys");
			db.exec("INSERT OR REPLACE INTO event_keys(session_id, seq, rowid) SELECT session_id, CAST(seq AS INTEGER), rowid FROM ftsevents");
			db.prepare("INSERT INTO meta(key, value) VALUES('event_keys_version', '1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
		}
		if (db.prepare("SELECT value FROM meta WHERE key='state_coverage_version'").get()?.value !== "1") {
			db.prepare("INSERT INTO session_state(session_id, max_seq, dirty, built_at, docs) SELECT k.session_id, MAX(k.seq), 0, ?, COUNT(*) FROM event_keys k LEFT JOIN session_state s ON s.session_id = k.session_id WHERE s.session_id IS NULL GROUP BY k.session_id").run(Date.now());
			db.prepare("INSERT INTO meta(key, value) VALUES('state_coverage_version', '1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
		}
		db.exec(`PRAGMA user_version = 2`);
		db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(2));
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw error;
	}
}
function rowToState(row, sessionId) {
	if (row === void 0) return void 0;
	return {
		sessionId,
		maxSeq: typeof row.max_seq === "number" ? row.max_seq : -1,
		dirty: typeof row.dirty === "number" ? row.dirty : 0,
		builtAt: typeof row.built_at === "number" ? row.built_at : null,
		docs: typeof row.docs === "number" ? row.docs : 0
	};
}
function closeSqlite(db) {
	if (db === void 0) return;
	try {
		db.close();
	} catch {}
}
/** 主库 + WAL sidecar 一起改名，避免新文件回放旧 -wal/-shm。 */
function backupSqliteFiles(dbPath) {
	const backupPath = `${dbPath}.bak-${Date.now()}`;
	renameSync(dbPath, backupPath);
	for (const suffix of ["-wal", "-shm"]) {
		const src = `${dbPath}${suffix}`;
		if (!existsSync(src)) continue;
		try {
			renameSync(src, `${backupPath}${suffix}`);
		} catch {}
	}
	return backupPath;
}
function createSqliteIndex(dbPath, DatabaseSync, warn) {
	if (dbPath !== ":memory:") try {
		mkdirSync(path.dirname(dbPath), { recursive: true });
	} catch {}
	let db;
	try {
		db = new DatabaseSync(dbPath);
		applySqlitePragmas(db);
		ensureSchema(db);
	} catch (error) {
		closeSqlite(db);
		db = void 0;
		if (dbPath !== ":memory:") try {
			warn(`[memory-search] SQLite 打开失败，坏库已备份为 ${backupSqliteFiles(dbPath)}（含 wal/shm），重建文件库`);
			db = new DatabaseSync(dbPath);
			applySqlitePragmas(db);
			ensureSchema(db);
		} catch (retryError) {
			closeSqlite(db);
			warn(`[memory-search] SQLite 打开/建表失败（备份重建也失败），降级为内存索引: ${retryError instanceof Error ? retryError.message : String(retryError)}（原错误: ${error instanceof Error ? error.message : String(error)}）`);
			return createMemoryIndex(warn);
		}
		else {
			warn(`[memory-search] 内存库打开/建表失败，降级为内存索引: ${error instanceof Error ? error.message : String(error)}`);
			return createMemoryIndex(warn);
		}
	}
	if (db === void 0) return createMemoryIndex(warn);
	const sqlite = db;
	const selectState = sqlite.prepare("SELECT session_id, max_seq, dirty, built_at, docs FROM session_state WHERE session_id = ?");
	const insertState = db.prepare("INSERT INTO session_state(session_id, max_seq, dirty, built_at, docs) VALUES (?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET max_seq=excluded.max_seq, dirty=excluded.dirty, built_at=excluded.built_at, docs=excluded.docs");
	const deleteState = db.prepare("DELETE FROM session_state WHERE session_id = ?");
	const listStateIds = db.prepare("SELECT session_id FROM session_state");
	const insert = db.prepare(`INSERT INTO ftsevents(${FTS_COLUMNS_PLAIN}) VALUES (?,?,?,?,?,?,?,?)`);
	const selectKey = db.prepare("SELECT rowid FROM event_keys WHERE session_id = ? AND seq = ?");
	const insertKey = db.prepare("INSERT OR REPLACE INTO event_keys(session_id, seq, rowid) VALUES (?,?,?)");
	const deleteKey = db.prepare("DELETE FROM event_keys WHERE session_id = ? AND seq = ?");
	const listSessionKeys = db.prepare("SELECT rowid FROM event_keys WHERE session_id = ?");
	const deleteSessionKeys = db.prepare("DELETE FROM event_keys WHERE session_id = ?");
	const deleteFtsRow = db.prepare("DELETE FROM ftsevents WHERE rowid = ?");
	const listAllStateRows = db.prepare("SELECT session_id, max_seq, dirty, built_at, docs FROM session_state");
	const countState = db.prepare("SELECT COUNT(*) AS c FROM session_state");
	/** 兼容旧库（session_state 空但 ftsevents 有行）时一次性物化（启动一次，价格可接受）。 */
	function materializeStateOnce() {
		const states = countState.get();
		if (states !== void 0 && Number(states.c) > 0) return;
		const docs = sqlite.prepare("SELECT session_id, seq FROM event_keys").all();
		if (docs.length === 0) return;
		const perSession = /* @__PURE__ */ new Map();
		for (const row of docs) {
			const sid = row.session_id;
			const seq = row.seq;
			if (typeof sid !== "string" || typeof seq !== "number") continue;
			let entry = perSession.get(sid);
			if (entry === void 0) {
				entry = {
					maxSeq: -1,
					docs: 0
				};
				perSession.set(sid, entry);
			}
			entry.maxSeq = Math.max(entry.maxSeq, seq);
			entry.docs += 1;
		}
		for (const [sid, entry] of perSession) insertState.run(sid, entry.maxSeq, 0, Date.now(), entry.docs);
	}
	materializeStateOnce();
	/**
	* 内存会话状态（与 session_state 同源，同事务写回）：
	*  - maxSeqBySession：upsert 幂等判定（FTS5 UNINDEXED 列不可索引，逐条
	*    SELECT 存在性 = 全表扫描 → 批量增量 O(N²)，实测挂起/分钟级）；
	*  - docCountBySession：refreshState 物化计数（原实现每会话 COUNT/MAX 全表
	*    扫描，1000 会话 × 100k 行 ≈ 10⁸ 行访问 ≈ 60s）。
	* 两者在每次 mutation 的同一事务内更新，避免任何按会话的全表聚合。
	*/
	const maxSeqBySession = /* @__PURE__ */ new Map();
	const docCountBySession = /* @__PURE__ */ new Map();
	for (const row of listAllStateRows.all()) if (typeof row.session_id === "string") {
		if (typeof row.max_seq === "number") maxSeqBySession.set(row.session_id, row.max_seq);
		if (typeof row.docs === "number") docCountBySession.set(row.session_id, row.docs);
	}
	function readState(sessionId) {
		return rowToState(selectState.get(sessionId), sessionId);
	}
	/** 重物化某会话的 session_state 行（max_seq/docs 取内存增量状态，无全表扫描）。 */
	function refreshState(sessionId, dirty) {
		const maxSeq = maxSeqBySession.get(sessionId) ?? -1;
		const docs = docCountBySession.get(sessionId) ?? 0;
		if (maxSeq >= 0) maxSeqBySession.set(sessionId, maxSeq);
		else maxSeqBySession.delete(sessionId);
		const prev = selectState.get(sessionId);
		const prevBuiltAt = prev !== void 0 && typeof prev.built_at === "number" ? prev.built_at : Date.now();
		const prevDirty = prev !== void 0 && typeof prev.dirty === "number" ? prev.dirty : 0;
		insertState.run(sessionId, maxSeq, dirty === 1 ? 1 : prevDirty, prevBuiltAt, docs);
	}
	function deleteSessionRows(sessionId) {
		const keys = listSessionKeys.all(sessionId);
		for (const row of keys) {
			const rowid = row.rowid;
			if (typeof rowid === "number" || typeof rowid === "bigint") deleteFtsRow.run(rowid);
		}
		deleteSessionKeys.run(sessionId);
	}
	function indexText(text) {
		return text.length > 8192 ? text.slice(0, MAX_INDEX_TEXT_CHARS) : text;
	}
	function upsertOne(record) {
		const rowid = selectKey.get(record.sessionId, record.seq)?.rowid;
		const replaced = typeof rowid === "number" || typeof rowid === "bigint";
		if (replaced) {
			deleteFtsRow.run(rowid);
			deleteKey.run(record.sessionId, record.seq);
		}
		if (!replaced) docCountBySession.set(record.sessionId, (docCountBySession.get(record.sessionId) ?? 0) + 1);
		if (record.seq > (maxSeqBySession.get(record.sessionId) ?? -1)) maxSeqBySession.set(record.sessionId, record.seq);
		const text = indexText(record.text);
		const tokens = tokenize(text).join(" ");
		const inserted = insert.run(tokens, text, record.sessionId, record.seq, record.type, record.time, record.surface, record.anchorKey);
		insertKey.run(record.sessionId, record.seq, inserted.lastInsertRowid);
	}
	function validateRecords(records, rebuildSessionIds) {
		for (const sessionId of rebuildSessionIds) if (typeof sessionId !== "string" || sessionId.length === 0) throw new TypeError("rebuild session id must be a non-empty string");
		for (const record of records) {
			if (record === null || typeof record !== "object") throw new TypeError("index record must be an object");
			if (typeof record.sessionId !== "string" || record.sessionId.length === 0) throw new TypeError("index record sessionId must be a non-empty string");
			if (!Number.isSafeInteger(record.seq) || record.seq < 0) throw new TypeError("index record seq must be a non-negative safe integer");
			if (typeof record.type !== "string" || typeof record.text !== "string") throw new TypeError("index record type/text must be strings");
			if (!Number.isFinite(record.time)) throw new TypeError("index record time must be finite");
			if (![
				"current",
				"shadowed",
				"log-only"
			].includes(record.surface)) throw new TypeError(`invalid index record surface: ${String(record.surface)}`);
			if (record.anchorKey !== null && typeof record.anchorKey !== "string") throw new TypeError("index record anchorKey must be a string or null");
		}
	}
	function normalizeLimit(raw) {
		if (raw === void 0) return DEFAULT_SEARCH_LIMIT;
		if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SEARCH_LIMIT;
		return Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(raw)));
	}
	function searchImpl(query, options = {}) {
		if (typeof query !== "string" || query.trim() === "") return {
			ok: true,
			hits: [],
			truncated: false
		};
		const normalizedQuery = query.trim();
		if (normalizedQuery.length > 1024) return {
			ok: false,
			hits: [],
			truncated: false,
			error: `query exceeds ${MAX_QUERY_CHARS} characters`
		};
		const terms = tokenize(normalizedQuery).map((term) => term.toLowerCase());
		if (terms.length === 0) return {
			ok: true,
			hits: [],
			truncated: false
		};
		const limit = normalizeLimit(options.limit);
		const surface = options.surface ?? "all";
		const role = parseSearchRole(options.role);
		let rows;
		try {
			const fts = buildFtsQuery(normalizedQuery);
			if (fts === "") return {
				ok: true,
				hits: [],
				truncated: false
			};
			const types = typesForRole(role);
			let sql = `SELECT ${HIT_COLUMNS} FROM ftsevents WHERE ftsevents MATCH ?`;
			const params = [fts];
			if (surface !== "all") {
				sql += " AND surface = ?";
				params.push(surface);
			}
			if (types !== null) {
				if (types.length === 1) {
					sql += " AND type = ?";
					params.push(types[0]);
				} else {
					sql += ` AND type IN (${types.map(() => "?").join(",")})`;
					params.push(...types);
				}
			}
			sql += " ORDER BY time DESC LIMIT ?";
			params.push(RECALL_LIMIT);
			rows = sqlite.prepare(sql).all(...params);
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
		matches.sort((a, b) => {
			const sa = a.surface === "current" ? 1 : 0;
			const sb = b.surface === "current" ? 1 : 0;
			if (sa !== sb) return sb - sa;
			const ta = typeof a.time === "number" ? a.time : 0;
			const tb = typeof b.time === "number" ? b.time : 0;
			if (ta !== tb) return tb - ta;
			const qa = typeof a.seq === "number" ? a.seq : 0;
			return (typeof b.seq === "number" ? b.seq : 0) - qa;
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
			}, normalizedQuery));
		}
		hits.sort((a, b) => b.time - a.time || b.seq - a.seq);
		return {
			ok: true,
			hits: hits.slice(0, limit),
			truncated: hits.length >= limit
		};
	}
	return {
		ready: true,
		degraded: false,
		status() {
			let indexedDocs = 0;
			let indexedSessions = 0;
			for (const row of listAllStateRows.all()) {
				if (typeof row.session_id !== "string") continue;
				indexedSessions += 1;
				indexedDocs += typeof row.docs === "number" ? row.docs : 0;
			}
			return {
				ready: true,
				indexedSessions,
				indexedDocs,
				building: false,
				degraded: false
			};
		},
		upsertRecords(records, rebuildSessionIds = []) {
			const rebuildIds = rebuildSessionIds ?? [];
			validateRecords(records, rebuildIds);
			const rebuild = new Set(rebuildIds);
			const affected = new Set(rebuild);
			for (const record of records) affected.add(record.sessionId);
			const mapSnapshot = /* @__PURE__ */ new Map();
			for (const sessionId of affected) mapSnapshot.set(sessionId, {
				max: maxSeqBySession.get(sessionId),
				docs: docCountBySession.get(sessionId)
			});
			db.exec("BEGIN");
			try {
				for (const sessionId of rebuild) {
					deleteSessionRows(sessionId);
					deleteState.run(sessionId);
					maxSeqBySession.delete(sessionId);
					docCountBySession.delete(sessionId);
				}
				for (const record of records) {
					if (rebuild.has(record.sessionId) && record.surface === "shadowed") continue;
					upsertOne(record);
				}
				for (const sessionId of affected) refreshState(sessionId, 0);
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {}
				for (const [sessionId, previous] of mapSnapshot) {
					if (previous.max === void 0) maxSeqBySession.delete(sessionId);
					else maxSeqBySession.set(sessionId, previous.max);
					if (previous.docs === void 0) docCountBySession.delete(sessionId);
					else docCountBySession.set(sessionId, previous.docs);
				}
				throw error;
			}
		},
		removeSession(sessionId) {
			if (typeof sessionId !== "string" || sessionId.length === 0) return;
			db.exec("BEGIN");
			try {
				deleteSessionRows(sessionId);
				deleteState.run(sessionId);
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {}
				throw error;
			}
			maxSeqBySession.delete(sessionId);
			docCountBySession.delete(sessionId);
		},
		search: searchImpl,
		close() {
			try {
				db.close();
			} catch {}
		},
		/** FTS5 段合并 + WAL 截断：压实 token 段并回收 sidecar，主文件 free pages
		* 留给 SQLite 复用（不做 VACUUM 全库重写，避免百 MB 级重建后再阻塞主线程）。 */
		optimize() {
			try {
				db.exec("INSERT INTO ftsevents(ftsevents) VALUES('optimize')");
			} catch {}
			try {
				db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			} catch {}
		},
		sessionState(sessionId) {
			return readState(sessionId);
		},
		markSessionDirty(sessionId) {
			try {
				const prev = selectState.get(sessionId);
				if (prev === void 0) insertState.run(sessionId, -1, 1, null, 0);
				else insertState.run(sessionId, prev.max_seq, 1, prev.built_at, prev.docs);
			} catch {}
		},
		clearSessionDirty(sessionId) {
			try {
				const prev = selectState.get(sessionId);
				if (prev !== void 0) insertState.run(sessionId, prev.max_seq, 0, prev.built_at, prev.docs);
			} catch {}
		},
		advanceSessionWatermark(sessionId, maxSeq) {
			if (typeof sessionId !== "string" || sessionId.length === 0) return;
			if (!Number.isSafeInteger(maxSeq) || maxSeq < -1) return;
			const previous = maxSeqBySession.get(sessionId);
			if (maxSeq > (previous ?? -1)) maxSeqBySession.set(sessionId, maxSeq);
			try {
				refreshState(sessionId, 0);
			} catch (error) {
				if (previous === void 0) maxSeqBySession.delete(sessionId);
				else maxSeqBySession.set(sessionId, previous);
				throw error;
			}
		},
		listSessionIds() {
			try {
				return listStateIds.all().map((row) => row.session_id).filter((sid) => typeof sid === "string");
			} catch {
				return [];
			}
		}
	};
}
function createMemoryIndex(warn) {
	const docs = /* @__PURE__ */ new Map();
	const state = /* @__PURE__ */ new Map();
	function status() {
		let indexedDocs = 0;
		for (const row of state.values()) indexedDocs += row.docs;
		return {
			ready: true,
			indexedSessions: state.size,
			indexedDocs,
			building: false,
			degraded: true
		};
	}
	function refreshState(sessionId) {
		const bucket = docs.get(sessionId);
		if (bucket === void 0 || bucket.size === 0) {
			state.delete(sessionId);
			return;
		}
		let maxSeq = -1;
		for (const seq of bucket.keys()) maxSeq = Math.max(maxSeq, seq);
		const prev = state.get(sessionId);
		state.set(sessionId, {
			sessionId,
			maxSeq: Math.max(prev?.maxSeq ?? -1, maxSeq),
			dirty: prev?.dirty ?? 0,
			builtAt: prev?.builtAt ?? Date.now(),
			docs: bucket.size
		});
	}
	function searchImpl(query, options = {}) {
		if (typeof query !== "string" || query.trim() === "") return {
			ok: true,
			hits: [],
			truncated: false
		};
		const normalizedQuery = query.trim();
		if (normalizedQuery.length > 1024) return {
			ok: false,
			hits: [],
			truncated: false,
			error: `query exceeds ${MAX_QUERY_CHARS} characters`
		};
		const terms = tokenize(normalizedQuery).map((term) => term.toLowerCase());
		if (terms.length === 0) return {
			ok: true,
			hits: [],
			truncated: false
		};
		const rawLimit = options.limit;
		const limit = rawLimit === void 0 || !Number.isFinite(rawLimit) || rawLimit <= 0 ? DEFAULT_SEARCH_LIMIT : Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(rawLimit)));
		const surface = options.surface ?? "all";
		const role = parseSearchRole(options.role);
		const candidates = [];
		for (const bucket of docs.values()) for (const record of bucket.values()) {
			if (surface !== "all" && record.surface !== surface) continue;
			if (!typeMatchesRole(record.type, role)) continue;
			const lower = record.text.toLowerCase();
			if (terms.every((term) => lower.includes(term))) candidates.push(record);
		}
		candidates.sort((a, b) => b.time - a.time || b.seq - a.seq);
		const candidatesHit = candidates.slice(0, RECALL_LIMIT).map((record) => composeHit(record, normalizedQuery));
		return {
			ok: true,
			hits: candidatesHit.slice(0, limit),
			truncated: candidatesHit.length >= limit
		};
	}
	return {
		ready: true,
		degraded: true,
		status,
		upsertRecords(records, rebuildSessionIds = []) {
			const rebuildIds = rebuildSessionIds ?? [];
			for (const sessionId of rebuildIds) if (typeof sessionId !== "string" || sessionId.length === 0) throw new TypeError("rebuild session id must be a non-empty string");
			for (const record of records) {
				if (record === null || typeof record !== "object") throw new TypeError("index record must be an object");
				if (typeof record.sessionId !== "string" || record.sessionId.length === 0) throw new TypeError("index record sessionId must be a non-empty string");
				if (!Number.isSafeInteger(record.seq) || record.seq < 0) throw new TypeError("index record seq must be a non-negative safe integer");
				if (typeof record.type !== "string" || typeof record.text !== "string") throw new TypeError("index record type/text must be strings");
				if (!Number.isFinite(record.time)) throw new TypeError("index record time must be finite");
				if (![
					"current",
					"shadowed",
					"log-only"
				].includes(record.surface)) throw new TypeError(`invalid index record surface: ${String(record.surface)}`);
				if (record.anchorKey !== null && typeof record.anchorKey !== "string") throw new TypeError("index record anchorKey must be a string or null");
			}
			const rebuild = new Set(rebuildIds);
			for (const sessionId of rebuild) {
				docs.delete(sessionId);
				state.set(sessionId, {
					sessionId,
					maxSeq: -1,
					dirty: 0,
					builtAt: Date.now(),
					docs: 0
				});
			}
			for (const record of records) {
				if (rebuild.has(record.sessionId) && record.surface === "shadowed") continue;
				let bucket = docs.get(record.sessionId);
				if (bucket === void 0) {
					bucket = /* @__PURE__ */ new Map();
					docs.set(record.sessionId, bucket);
				}
				bucket.set(record.seq, {
					...record,
					text: record.text.length > 8192 ? record.text.slice(0, MAX_INDEX_TEXT_CHARS) : record.text
				});
				refreshState(record.sessionId);
			}
		},
		removeSession(sessionId) {
			docs.delete(sessionId);
			state.delete(sessionId);
		},
		search: searchImpl,
		close() {
			docs.clear();
			state.clear();
		},
		optimize() {},
		sessionState(sessionId) {
			return state.get(sessionId);
		},
		markSessionDirty(sessionId) {
			const prev = state.get(sessionId);
			state.set(sessionId, {
				sessionId,
				maxSeq: prev?.maxSeq ?? -1,
				dirty: 1,
				builtAt: prev?.builtAt ?? null,
				docs: prev?.docs ?? 0
			});
		},
		clearSessionDirty(sessionId) {
			const prev = state.get(sessionId);
			if (prev !== void 0) state.set(sessionId, {
				...prev,
				dirty: 0
			});
		},
		advanceSessionWatermark(sessionId, maxSeq) {
			if (typeof sessionId !== "string" || sessionId.length === 0) return;
			if (!Number.isSafeInteger(maxSeq) || maxSeq < -1) return;
			const prev = state.get(sessionId);
			const bucket = docs.get(sessionId);
			state.set(sessionId, {
				sessionId,
				maxSeq: Math.max(prev?.maxSeq ?? -1, maxSeq),
				dirty: prev?.dirty ?? 0,
				builtAt: prev?.builtAt ?? Date.now(),
				docs: bucket?.size ?? 0
			});
		},
		listSessionIds() {
			return [...state.keys()];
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
/**
* extract — 事件文本抽取与锚点键。
*
* v1 索引范围（ADR-12，用户验收裁定）：只索引会话可见正文——
*  - user/message → contentText(data.content)
*  - assistant/message → contentText(data.message.content)
*  - 其余类型（tool 调用/输出、todo、turn 统计等运行痕迹）→ ""（跳过索引）。
* 锚点键公式（消息级定位，与 dsh-client-ui-conversation chat projection 的
* conversationContextKey(kind,id)=`${kind.length}:${kind}${id}` 一致）：
*  - user/message → "13:input-message"+id
*  - assistant/message → "14:assistant-step"+turn+":"+step
*  - 其余 → null。
* joinText = trim → filter(Boolean) → join("\n")。
*/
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
/** 真人发言判定（用户验收实测裁定）：`user/message` 且 `source.kind === 'user'`
* 严格相等。实测注入消息的 source 形状（全部排除）：
*  - {kind:'subagent-settled', form:'notice'}  子代理完成通知
*  - {kind:'plugin', plugin:'dsh-agent-teams'} 团队消息
*  - {kind:'plugin', plugin:'@deepseek-ai/dsh-system-prompt'} 系统上下文快照
*  - {kind:'skill-catalog'} / {kind:'plugin', plugin:'user-approval'} 等
* 缺 source 的旧日志按真人发言处理（防御）。 */
function isHumanUserMessage(event) {
	if (event.type !== "user/message") return false;
	const source = event.data?.source;
	if (source === null || source === void 0 || typeof source !== "object") return true;
	return source.kind === "user";
}
/** 单事件文本抽取。返回 "" 表示该事件应跳过索引。
*
* 索引范围（ADR-12 按用户验收两轮修订）：会话可见正文 + 工具文字——
*  - user/message 且 source.kind==='user'（人发给 Agent 的可见文字；含 steering）
*  - assistant/message（Agent 最终展示的可见文字，含正文中的代码块/Markdown/报错）
*  - tool/call（工具名 + 参数）、tool/result（输出 + 错误名/码）——用户裁定纳入
*    （筛选标签「工具」，命中行黄色左标）
*  - 注入上下文、todo、turn 统计等**不进入索引**。 */
function extractSessionEventText(event) {
	const data = event.data;
	switch (event.type) {
		case "user/message":
			if (!isHumanUserMessage(event)) return "";
			return contentText(data?.content);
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
		default: return "";
	}
}
/** 锚点键公式（消息级定位）：
*  user/message → "13:input-message"+id
*  assistant/message → "14:assistant-step"+turn+":"+step
*  tool/call → "9:tool-call"+callId
*  tool/result → "9:tool-call"+message.source.callId
*  其余 → null（可索引不可定位）。
*  L3：id/turn/step/callId/source.callId 缺失时返回 null（不生成 '...undefined' 伪锚点）。 */
function anchorKeyFor(event) {
	const data = event.data;
	switch (event.type) {
		case "user/message": return data?.id === void 0 || data?.id === null ? null : "13:input-message" + String(data.id);
		case "assistant/message": {
			const turn = data?.turn;
			const step = data?.step;
			if (turn === void 0 || turn === null || step === void 0 || step === null) return null;
			return "14:assistant-step" + String(turn) + ":" + String(step);
		}
		case "tool/call": return data?.callId === void 0 || data?.callId === null ? null : "9:tool-call" + String(data.callId);
		case "tool/result": {
			const callId = ((data?.message)?.source)?.callId;
			return callId === void 0 || callId === null ? null : "9:tool-call" + String(callId);
		}
		default: return null;
	}
}
/**
* Local equivalent of dsh `foldSurface` for a raw session log:
* `surfaceOp.replace` / `sourceEventSeqs` mark the old range shadowed;
* `tool/call` stays log-only (even inside a replaced range); everything
* else is current. Lets rebuild skip the second `filterEvents` persistence
* read, which serializes on the same session id.
*/
function foldRawEventSurfaces(events) {
	let maxSeq = -1;
	for (const event of events) if (event !== null && typeof event === "object" && Number.isSafeInteger(event.seq)) maxSeq = Math.max(maxSeq, event.seq);
	const ranges = [];
	const replaced = /* @__PURE__ */ new Set();
	for (const event of events) {
		if (event === null || typeof event !== "object") continue;
		const op = event.surfaceOp;
		if (op !== null && typeof op === "object") {
			const rec = op;
			if (rec.op === "replace" && Number.isSafeInteger(rec.start) && Number.isSafeInteger(rec.end)) {
				const lo = Math.min(rec.start, rec.end);
				const hi = Math.max(rec.start, rec.end);
				if (lo >= 0 && hi <= maxSeq) ranges.push([lo, hi]);
			}
		}
		const seqs = event.sourceEventSeqs;
		if (Array.isArray(seqs)) {
			for (const seq of seqs) if (typeof seq === "number" && Number.isSafeInteger(seq)) replaced.add(seq);
		}
	}
	const inReplacedRange = (seq) => {
		if (replaced.has(seq)) return true;
		for (const [lo, hi] of ranges) if (seq >= lo && seq <= hi) return true;
		return false;
	};
	const surfaces = /* @__PURE__ */ new Map();
	for (const event of events) {
		if (event === null || typeof event !== "object") continue;
		if (!Number.isSafeInteger(event.seq) || event.seq < 0) continue;
		const seq = event.seq;
		if (event.type === "tool/call") {
			surfaces.set(seq, "log-only");
			continue;
		}
		surfaces.set(seq, inReplacedRange(seq) ? "shadowed" : "current");
	}
	return surfaces;
}
/**
* Build index rows from a raw event log (readFrom / readSession).
* Used by the fast rebuild path so we do not also call filterEvents —
* those two persistence reads serialize on the same session id.
* Surfaces are folded from the log unless an explicit override is passed
* (incremental live events are always `current`).
*/
function buildIndexRecordsFromEvents(sessionId, events, surface) {
	const folded = surface === void 0 ? foldRawEventSurfaces(events) : null;
	const records = [];
	for (const event of events) {
		if (event === null || typeof event !== "object") continue;
		if (!Number.isSafeInteger(event.seq) || event.seq < 0) continue;
		const eventSurface = folded?.get(event.seq) ?? surface ?? "current";
		if (eventSurface === "shadowed") continue;
		const text = extractSessionEventText(event);
		if (text.length === 0) continue;
		const bounded = text.length > 8192 ? text.slice(0, MAX_INDEX_TEXT_CHARS) : text;
		records.push({
			sessionId,
			seq: event.seq,
			type: event.type,
			time: typeof event.time === "number" && Number.isFinite(event.time) ? event.time : Date.now(),
			surface: eventSurface,
			text: bounded,
			anchorKey: anchorKeyFor(event)
		});
	}
	return records;
}
//#endregion
//#region src/index.ts
const name = "memory-search";
const inject = [];
const RECONCILE_INTERVAL_MS = 3e5;
const SERVICE_PROBE_INTERVAL_MS = 3e4;
const DEBOUNCE_MS = 300;
const RECONCILE_BATCH = 20;
const MAX_PENDING_RECORDS_PER_SESSION = 5e3;
const MAX_PENDING_TEXT_CHARS_PER_SESSION = 8e6;
const TITLE_LOOKUP_TIMEOUT_MS = 1500;
const SESSION_GRAPH_TTL_MS = 6e4;
const SESSION_GRAPH_TIMEOUT_MS = 2e3;
/** H3：重建并发度（env 可配；默认 8，clamp 1..16）。 */
function reindexConcurrency() {
	const raw = Number(process.env.DSH_MEMORY_SEARCH_REINDEX_CONCURRENCY);
	if (!Number.isFinite(raw) || raw <= 0) return 8;
	return Math.min(16, Math.max(1, Math.floor(raw)));
}
/**
* 按真实形状解析 readTitleSnapshots 观察结果：
* `[{sessionId, status, value?: {title?: {title?}}}]`，规则（ARCHITECTURE §0 事实表）：
* `status === 'fulfilled' && value.title?.title` 为字符串且非空 → 替换 hit.sessionTitle；
* rejected / 缺 value / 空标题 → 保留回退（会话 id 前 8 位）；单条 rejected 不抛错。
* 旧扁平形状（{sessionId, title}）防御兼容保留（QA 测试锁定）。
*/
function applyTitleObservations(hits, observations) {
	const byId = /* @__PURE__ */ new Map();
	for (const raw of observations ?? []) {
		if (raw === null || typeof raw !== "object") continue;
		const observation = raw;
		const sid = observation.sessionId;
		if (typeof sid !== "string" || sid.length === 0) continue;
		const nested = observation.value?.title?.title;
		if (observation.status === "fulfilled" && typeof nested === "string" && nested.length > 0) {
			byId.set(sid, nested);
			continue;
		}
		if (typeof observation.title === "string" && observation.title.length > 0) byId.set(sid, observation.title);
	}
	for (const hit of hits) {
		const title = byId.get(hit.sessionId);
		if (title !== void 0) hit.sessionTitle = title;
	}
}
/**
* 子代理会话通常无自身标题。命中仍是 id 前 8 位回退时，用已缓存的父标题修饰为
* 「父标题 › 子id前8位」。不查询 listSessions——那条路径在搜索热路径上可达十几秒。
*/
function applyParentTitles(hits, parentBySession, titleBySession) {
	for (const hit of hits) {
		const fallback = hit.sessionId.slice(0, 8);
		if (!hit.sessionTitle.startsWith(fallback)) continue;
		const parent = parentBySession.get(hit.sessionId);
		if (parent === void 0) continue;
		const parentTitle = titleBySession.get(parent);
		if (parentTitle !== void 0 && parentTitle.length > 0) hit.sessionTitle = `${parentTitle} › ${hit.sessionTitle}`;
	}
}
function parentSessionOf(session) {
	if (session === null || typeof session !== "object") return void 0;
	const rec = session;
	if (typeof rec.parentSession === "string" && rec.parentSession.length > 0) return rec.parentSession;
	const nested = rec.header?.parentSession;
	if (typeof nested === "string" && nested.length > 0) return nested;
}
function sessionListId(record) {
	const id = record.header?.id;
	return typeof id === "string" && id.length > 0 ? id : void 0;
}
/** Forked user chats have `parentSession` too. Only `origin === 'subagent'` is skipped. */
function partitionListedSessions(sessions) {
	const indexable = [];
	const skipped = [];
	const seen = /* @__PURE__ */ new Set();
	for (const record of sessions) {
		const id = sessionListId(record);
		if (id === void 0 || seen.has(id)) continue;
		seen.add(id);
		if (isSubagentSession(record)) skipped.push(id);
		else indexable.push(id);
	}
	return {
		indexableIds: indexable,
		subagentIds: skipped,
		listed: sessions.length
	};
}
function titleProbeHits(ids) {
	const hits = [];
	for (const id of ids) hits.push({
		sessionId: id,
		sessionTitle: id.slice(0, 8),
		seq: 0,
		type: "user/message",
		role: "user",
		time: 0,
		anchorKey: null,
		text: "",
		snippet: "",
		spans: [],
		matchCount: 0
	});
	return hits;
}
/**
* RPC 层标题升级入口：readTitleSnapshots 拒绝/异常时保留回退（id 前 8 位）。
*/
async function upgradeTitlesWith(hits, readTitleSnapshots, timeoutMs = TITLE_LOOKUP_TIMEOUT_MS) {
	if (hits.length === 0 || typeof readTitleSnapshots !== "function") return;
	const ids = [...new Set(hits.map((hit) => hit.sessionId))];
	const deadline = Number.isFinite(timeoutMs) ? Math.min(1e4, Math.max(1, timeoutMs)) : TITLE_LOOKUP_TIMEOUT_MS;
	let timer;
	try {
		applyTitleObservations(hits, await Promise.race([readTitleSnapshots(ids), new Promise((resolve) => {
			timer = setTimeout(() => resolve([]), deadline);
		})]));
	} catch {} finally {
		if (timer !== void 0) clearTimeout(timer);
	}
}
/**
* memory-search 远程服务：memory-search/search|status|reindex 三个纯 JSON 方法
* （wire 命名空间默认 = serviceKey 'memorySearch'）。
*/
var MemorySearchRemoteService = class extends TypertRemoteService {
	static inject = [];
	index;
	building = false;
	rebuildingAll = false;
	reconciling = false;
	started = false;
	/** 全量重建进度（settings 轮询用）；空闲为 null。 */
	rebuildProgress = null;
	/** 防止 constructor 与 30s 探针重叠进入 startup。 */
	starting = false;
	dirtySessions = /* @__PURE__ */ new Set();
	/** 重建期间被 disposed 的会话：upsert 前再检查，避免删后写回。 */
	disposedSessions = /* @__PURE__ */ new Set();
	/** sessionId → 已抽取、已限长的增量记录与原始 seq 水印。避免在 debounce
	* 期间保留可能很大的完整事件对象。 */
	pendingEvents = /* @__PURE__ */ new Map();
	flushTimer = null;
	closed = false;
	/** 搜索热路径标题/父会话图缓存。listSessions 很贵，绝不能跟在每次 search 后面。 */
	titleBySession = /* @__PURE__ */ new Map();
	parentBySession = /* @__PURE__ */ new Map();
	subagentSessions = /* @__PURE__ */ new Set();
	sessionGraphAt = 0;
	sessionGraphInflight = null;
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
					if (isSubagentSession(session)) {
						this.subagentSessions.add(sessionId);
						return;
					}
					this.subagentSessions.delete(sessionId);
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
				disposers.push(subscribe("session/created", (session) => {
					const sessionId = session !== null && typeof session === "object" ? session.id : void 0;
					if (typeof sessionId !== "string") return;
					this.disposedSessions.delete(sessionId);
					if (isSubagentSession(session)) this.subagentSessions.add(sessionId);
					else this.subagentSessions.delete(sessionId);
					const parent = parentSessionOf(session);
					if (parent !== void 0) this.parentBySession.set(sessionId, parent);
					else this.parentBySession.delete(sessionId);
				}));
			} catch {}
			const reconcileTimer = setInterval(() => {
				this.runBackground("reconcile", () => this.reconcile());
			}, RECONCILE_INTERVAL_MS);
			disposers.push(() => clearInterval(reconcileTimer));
			const probeTimer = setInterval(() => {
				if (this.servicesReady() && !this.started) this.runBackground("startup probe", () => this.startup());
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
			if (this.servicesReady() && !this.started) this.runBackground("startup", () => this.startup());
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
	/** Fire-and-forget work must still terminate its rejection chain. */
	runBackground(label, task) {
		task().catch((error) => {
			console.warn(`[memory-search] ${label} 后台任务失败: ${error instanceof Error ? error.message : String(error)}`);
		});
	}
	async startup() {
		if (this.starting || this.closed) return;
		this.starting = true;
		try {
			const status = this.index.status();
			if (status.indexedDocs === 0 && status.indexedSessions === 0) {
				const ok = await this.rebuildAll();
				this.started = ok;
				if (!ok) console.warn("[memory-search] 首次全量重建未完成（listSessions 失败或服务未就绪，等待探针重试）");
			} else {
				const ok = await this.reconcile();
				this.started = ok;
				if (!ok) console.warn("[memory-search] reconcile 未完成（服务未就绪或 listSessions 失败，等待探针重试）");
			}
		} catch (error) {
			this.started = false;
			console.warn(`[memory-search] startup 失败（等待后续重试）: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.starting = false;
		}
	}
	/** 正在重建的会话（并发守卫：同会话只跑一个重建，避免重复删除+重插）。 */
	rebuildingSessions = /* @__PURE__ */ new Set();
	/**
	* 锚点键原始事件来源（按实测读取成本选择，ARCHITECTURE §8：filterEvents 串行
	* 288s/109 会话，读取路径是建库瓶颈，必须避免每会话二次全量读）：
	*  1. 优先 sessionPersistence.readFrom(id, 0)——detached 物理后缀读（无 replay
	*     校验/无准备缓存），历史持久化会话全量日志一次到手，成本最低；船长实测
	*     32,898 条事件会话全量可取（{meta, events}，events 为 {type,seq,time,data}，
	*     无 surface 字段——surface 以 filterEvents 为事实源，此处仅取锚点）；
	*  2. 为空（活的会话尚无持久化日志）→ 回退 sessionQuery.readSession
	*     （live-preferred，含未持久化尾部；仅对少量活跃会话触发）；
	*  3. 仍失败 → 锚点 null（可搜索不跳转，不致命）。
	*/
	async loadRawEvents(sessionId) {
		const persistence = this.persistenceService();
		if (persistence !== void 0) try {
			const { events } = await persistence.readFrom(sessionId, 0);
			if (Array.isArray(events) && events.length > 0) return events;
		} catch {}
		const sessionQuery = this.queryService();
		if (sessionQuery !== void 0 && typeof sessionQuery.readSession === "function") try {
			const events = (await sessionQuery.readSession(sessionId))?.events;
			if (Array.isArray(events) && events.length > 0) return events;
		} catch {}
		return [];
	}
	retainDirty(sessionId) {
		if (this.closed || this.disposedSessions.has(sessionId)) return;
		this.dirtySessions.add(sessionId);
		try {
			this.index.markSessionDirty(sessionId);
		} catch (error) {
			console.warn(`[memory-search] ${sessionId} dirty 标记持久化失败: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	/**
	* Fast rebuild: one persistence read (readFrom / readSession). Surface is
	* folded locally from surfaceOp/sourceEventSeqs so compacted sessions do
	* not pay a second filterEvents load on the same per-id queue.
	* filterEvents is only the fallback when the raw log is empty.
	*/
	async collectRebuildRecords(sessionId) {
		const rawEvents = await this.loadRawEvents(sessionId);
		if (this.disposedSessions.has(sessionId) || this.closed) return {
			records: [],
			maxSeq: -1
		};
		let maxSeq = -1;
		for (const event of rawEvents) if (Number.isSafeInteger(event.seq)) maxSeq = Math.max(maxSeq, event.seq);
		if (rawEvents.length > 0) {
			const records = buildIndexRecordsFromEvents(sessionId, rawEvents);
			for (const record of records) maxSeq = Math.max(maxSeq, record.seq);
			return {
				records,
				maxSeq
			};
		}
		const sessionQuery = this.queryService();
		if (sessionQuery === void 0) {
			this.retainDirty(sessionId);
			return null;
		}
		let docs = [];
		try {
			const result = await sessionQuery.filterEvents(sessionId, []);
			if (!Array.isArray(result)) throw new TypeError("filterEvents returned a non-array payload");
			docs = result;
		} catch (error) {
			this.retainDirty(sessionId);
			console.warn(`[memory-search] filterEvents(${sessionId}) 失败: ${error instanceof Error ? error.message : String(error)}`);
			return null;
		}
		const anchorBySeq = /* @__PURE__ */ new Map();
		const skipUserInjection = /* @__PURE__ */ new Set();
		for (const event of rawEvents) {
			if (event === null || typeof event !== "object") continue;
			if (typeof event.seq !== "number") continue;
			anchorBySeq.set(event.seq, anchorKeyFor(event));
			if (event.type === "user/message" && !isHumanUserMessage(event)) skipUserInjection.add(event.seq);
		}
		const records = [];
		for (const doc of docs) {
			if (skipUserInjection.has(doc.seq)) continue;
			if (doc.surface === "shadowed") continue;
			records.push({
				sessionId,
				seq: doc.seq,
				type: doc.type,
				time: doc.time,
				surface: doc.surface,
				text: doc.text,
				anchorKey: anchorBySeq.get(doc.seq) ?? null
			});
		}
		for (const doc of docs) if (Number.isSafeInteger(doc.seq)) maxSeq = Math.max(maxSeq, doc.seq);
		return {
			records,
			maxSeq
		};
	}
	async rebuildSession(sessionId) {
		if (this.rebuildingSessions.has(sessionId)) return false;
		if (this.disposedSessions.has(sessionId)) return true;
		if (this.closed) return false;
		this.rebuildingSessions.add(sessionId);
		try {
			for (let pass = 0; pass < 3; pass++) {
				this.dirtySessions.delete(sessionId);
				if (this.disposedSessions.has(sessionId)) return true;
				if (this.closed) return false;
				const collected = await this.collectRebuildRecords(sessionId);
				if (collected === null) return false;
				if (this.disposedSessions.has(sessionId)) return true;
				if (this.closed) return false;
				const { records, maxSeq } = collected;
				await this.index.upsertRecords(records, [sessionId]);
				if (this.disposedSessions.has(sessionId)) {
					try {
						this.index.removeSession(sessionId);
					} catch {}
					return true;
				}
				if (this.closed) return false;
				this.index.advanceSessionWatermark(sessionId, maxSeq);
				if (!this.dirtySessions.has(sessionId)) {
					this.index.clearSessionDirty(sessionId);
					return true;
				}
				this.index.markSessionDirty(sessionId);
				console.warn(`[memory-search] ${sessionId} 重建完成但期间再次变脏，重跑第 ${pass + 2} 遍`);
			}
			this.retainDirty(sessionId);
			console.warn(`[memory-search] ${sessionId} 连续 3 遍重建仍未收敛，保留 dirty 交 reconcile 处理`);
			return false;
		} catch (error) {
			this.retainDirty(sessionId);
			console.warn(`[memory-search] rebuildSession(${sessionId}) 失败（保留状态供后续重试）: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		} finally {
			this.rebuildingSessions.delete(sessionId);
			if (!this.closed && !this.disposedSessions.has(sessionId)) this.flushPending();
		}
	}
	/**
	* 并发构建会话列表（每会话一次 raw log + 同事务 upsert）。
	* 期间 this.building=true：search 可查已索引部分并返回 partial:true，
	* 已建会话不重复读（断点续建依赖 session_state 行）。
	* 单会话失败记录 warn 并保留 dirty（下次 probe/reconcile 续建）。
	*/
	async buildSessions(ids) {
		if (ids.length === 0) return true;
		if (this.building || this.closed) return false;
		this.building = true;
		let completed = 0;
		let failed = 0;
		try {
			const CONCURRENCY = reindexConcurrency();
			let cursor = 0;
			const worker = async () => {
				for (;;) {
					if (this.closed) return;
					const sessionId = ids[cursor++];
					if (sessionId === void 0) return;
					try {
						if (!await this.rebuildSession(sessionId)) failed++;
					} catch (error) {
						console.warn(`[memory-search] ${sessionId} 重建任务异常: ${error instanceof Error ? error.message : String(error)}`);
						failed++;
					}
					completed++;
					this.rebuildProgress = {
						current: completed,
						total: ids.length
					};
					if (completed % 10 === 0) console.log(`[memory-search] 构建进度: ${completed}/${ids.length} 个会话`);
					await new Promise((resolve) => {
						setImmediate(resolve);
					});
				}
			};
			await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker()));
			return failed === 0 && !this.closed;
		} finally {
			this.building = false;
		}
	}
	/** @returns false 当 listSessions 失败或服务未就绪（startup 据此不把 started 钉死）。 */
	async rebuildAll(options) {
		if (this.building || this.closed) {
			if (options?.alreadyClaimed === true) this.rebuildingAll = false;
			return false;
		}
		if (this.rebuildingAll && options?.alreadyClaimed !== true) return false;
		this.rebuildingAll = true;
		try {
			const sessionQuery = this.queryService();
			if (sessionQuery === void 0) return false;
			let sessions = [];
			try {
				const result = await sessionQuery.listSessions();
				if (!Array.isArray(result)) throw new TypeError("listSessions returned a non-array payload");
				sessions = result;
				this.ingestSessionGraph(sessions);
			} catch (error) {
				console.warn(`[memory-search] listSessions 失败: ${error instanceof Error ? error.message : String(error)}`);
				return false;
			}
			const { indexableIds: ids, subagentIds } = partitionListedSessions(sessions);
			const sourceIds = new Set(ids);
			let consistent = true;
			for (const indexedId of this.index.listSessionIds()) {
				if (sourceIds.has(indexedId)) continue;
				try {
					this.index.removeSession(indexedId);
				} catch (error) {
					consistent = false;
					console.warn(`[memory-search] 删除孤儿会话 ${indexedId} 失败: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			for (const id of ids) this.disposedSessions.delete(id);
			if (ids.length === 0) return consistent;
			this.rebuildProgress = {
				current: 0,
				total: ids.length
			};
			console.log(`[memory-search] 开始全量索引: ${ids.length} 个会话（来源 ${sessions.length}，子代理跳过 ${subagentIds.length}），并发 ${reindexConcurrency()}（平台读取路径实测 109 会话/49,595 文档串行 288s，并行+断点续建后分钟级）`);
			const built = await this.buildSessions(ids);
			const status = this.index.status();
			console.log(`[memory-search] 全量索引${built && consistent ? "完成" : "部分完成"}: ${status.indexedDocs} 条文档 / ${status.indexedSessions} 个会话`);
			if (!this.closed) try {
				this.index.optimize();
			} catch (error) {
				console.warn(`[memory-search] 索引瘦身失败: ${error instanceof Error ? error.message : String(error)}`);
			}
			return built && consistent;
		} finally {
			this.rebuildProgress = null;
			this.rebuildingAll = false;
		}
	}
	onSessionEvent(sessionId, event) {
		if (this.subagentSessions.has(sessionId)) return;
		if (requiresSurfaceRebuild(event)) {
			this.pendingEvents.delete(sessionId);
			this.disposedSessions.delete(sessionId);
			this.index.markSessionDirty(sessionId);
			this.dirtySessions.add(sessionId);
			this.runBackground(`rebuildSession(${sessionId})`, () => this.rebuildSession(sessionId));
			return;
		}
		this.disposedSessions.delete(sessionId);
		if (!Number.isSafeInteger(event.seq) || event.seq < 0) return;
		const seq = event.seq;
		let bucket = this.pendingEvents.get(sessionId);
		if (bucket === void 0) {
			bucket = {
				records: [],
				maxSeq: seq,
				textChars: 0
			};
			this.pendingEvents.set(sessionId, bucket);
		} else bucket.maxSeq = Math.max(bucket.maxSeq, seq);
		const text = extractSessionEventText(event);
		if (text.length > 0) {
			const boundedText = text.length > 8192 ? text.slice(0, MAX_INDEX_TEXT_CHARS) : text;
			bucket.records.push({
				sessionId,
				seq,
				type: event.type,
				time: typeof event.time === "number" && Number.isFinite(event.time) ? event.time : Date.now(),
				surface: "current",
				text: boundedText,
				anchorKey: anchorKeyFor(event)
			});
			bucket.textChars += boundedText.length;
		}
		if (bucket.records.length > MAX_PENDING_RECORDS_PER_SESSION || bucket.textChars > MAX_PENDING_TEXT_CHARS_PER_SESSION) {
			this.pendingEvents.delete(sessionId);
			this.index.markSessionDirty(sessionId);
			this.dirtySessions.add(sessionId);
			this.runBackground(`rebuildSession(${sessionId})`, () => this.rebuildSession(sessionId));
			return;
		}
		if (this.flushTimer === null) this.flushTimer = setTimeout(() => {
			this.flushTimer = null;
			this.flushPending();
		}, DEBOUNCE_MS);
	}
	flushPending() {
		if (this.closed) return;
		for (const [sessionId, batch] of this.pendingEvents) {
			if (this.rebuildingSessions.has(sessionId)) continue;
			this.pendingEvents.delete(sessionId);
			try {
				if (batch.records.length > 0) this.index.upsertRecords(batch.records);
				this.index.advanceSessionWatermark(sessionId, batch.maxSeq);
			} catch (error) {
				this.index.markSessionDirty(sessionId);
				this.dirtySessions.add(sessionId);
				this.runBackground(`rebuildSession(${sessionId})`, () => this.rebuildSession(sessionId));
				console.warn(`[memory-search] 增量写入失败(${sessionId})，已转整会话重建: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	onSessionDisposed(sessionId) {
		this.disposedSessions.add(sessionId);
		this.dirtySessions.delete(sessionId);
		this.pendingEvents.delete(sessionId);
		this.titleBySession.delete(sessionId);
		this.parentBySession.delete(sessionId);
		this.subagentSessions.delete(sessionId);
		try {
			this.index.removeSession(sessionId);
		} catch {}
	}
	ingestSessionGraph(sessions) {
		for (const rec of sessions) {
			const id = rec?.header?.id;
			if (typeof id !== "string" || id.length === 0) continue;
			const parent = rec?.header?.parentSession;
			if (typeof parent === "string" && parent.length > 0) this.parentBySession.set(id, parent);
			else this.parentBySession.delete(id);
			if (isSubagentSession(rec)) this.subagentSessions.add(id);
			else this.subagentSessions.delete(id);
		}
		this.sessionGraphAt = Date.now();
	}
	refreshSessionGraph() {
		if (this.sessionGraphInflight !== null) return;
		if (Date.now() - this.sessionGraphAt < SESSION_GRAPH_TTL_MS) return;
		const sessionQuery = this.queryService();
		if (sessionQuery === void 0) return;
		this.sessionGraphInflight = this.loadSessionGraph(sessionQuery).finally(() => {
			this.sessionGraphInflight = null;
		});
		this.runBackground("session graph", () => this.sessionGraphInflight ?? Promise.resolve());
	}
	async loadSessionGraph(sessionQuery) {
		let timer;
		try {
			const sessions = await Promise.race([sessionQuery.listSessions(), new Promise((resolve) => {
				timer = setTimeout(() => resolve(null), SESSION_GRAPH_TIMEOUT_MS);
			})]);
			if (Array.isArray(sessions)) this.ingestSessionGraph(sessions);
		} catch {} finally {
			if (timer !== void 0) clearTimeout(timer);
		}
	}
	rememberTitles(hits) {
		for (const hit of hits) {
			const fallback = hit.sessionId.slice(0, 8);
			if (hit.sessionTitle.length > 0 && hit.sessionTitle !== fallback) this.titleBySession.set(hit.sessionId, hit.sessionTitle);
		}
	}
	applyCachedSessionTitles(hits) {
		for (const hit of hits) {
			const cached = this.titleBySession.get(hit.sessionId);
			if (cached !== void 0) hit.sessionTitle = cached;
		}
	}
	async upgradeTitles(hits) {
		const sessionQuery = this.queryService();
		if (sessionQuery === void 0 || typeof sessionQuery.readTitleSnapshots !== "function") return;
		this.applyCachedSessionTitles(hits);
		applyParentTitles(hits, this.parentBySession, this.titleBySession);
		const missing = /* @__PURE__ */ new Set();
		for (const hit of hits) {
			if (!this.titleBySession.has(hit.sessionId)) missing.add(hit.sessionId);
			const parent = this.parentBySession.get(hit.sessionId);
			if (parent !== void 0 && !this.titleBySession.has(parent)) missing.add(parent);
		}
		if (missing.size > 0) {
			const read = async (ids) => await sessionQuery.readTitleSnapshots(ids);
			const probes = titleProbeHits(missing);
			await upgradeTitlesWith(probes, read);
			this.rememberTitles(probes);
			this.applyCachedSessionTitles(hits);
			applyParentTitles(hits, this.parentBySession, this.titleBySession);
			this.rememberTitles(hits);
		}
		this.refreshSessionGraph();
	}
	async reconcile() {
		if (this.reconciling || this.rebuildingAll) return this.started;
		this.reconciling = true;
		try {
			const sessionQuery = this.queryService();
			const persistence = this.persistenceService();
			if (sessionQuery === void 0 || persistence === void 0 || this.closed) return false;
			let source = [];
			try {
				const result = await sessionQuery.listSessions();
				if (!Array.isArray(result)) return false;
				source = result;
				this.ingestSessionGraph(source);
			} catch {
				return false;
			}
			const partitioned = partitionListedSessions(source);
			const subagentIds = new Set(partitioned.subagentIds);
			const sourceIds = new Set(partitioned.indexableIds);
			let complete = true;
			for (const indexedId of this.index.listSessionIds()) if (!sourceIds.has(indexedId)) {
				if (subagentIds.has(indexedId)) {
					try {
						this.index.removeSession(indexedId);
					} catch {
						complete = false;
					}
					continue;
				}
				try {
					this.index.removeSession(indexedId);
				} catch {
					complete = false;
				}
			}
			const needsBuild = [];
			const remaining = [];
			for (const sessionId of sourceIds) {
				const row = this.index.sessionState(sessionId);
				if (row === void 0 || row.dirty === 1) needsBuild.push(sessionId);
				else remaining.push(sessionId);
			}
			if (needsBuild.length > 0) {
				console.log(`[memory-search] 续建 ${needsBuild.length} 个会话（并发 ${reindexConcurrency()}）`);
				if (!await this.buildSessions(needsBuild)) complete = false;
			}
			let scanned = 0;
			for (const sessionId of remaining) {
				if (this.closed) return false;
				if (scanned >= RECONCILE_BATCH) break;
				scanned++;
				const row = this.index.sessionState(sessionId);
				if (row === void 0) continue;
				let events = [];
				try {
					const result = await persistence.readFrom(sessionId, row.maxSeq + 1);
					if (!Array.isArray(result?.events)) {
						complete = false;
						continue;
					}
					events = result.events;
				} catch {
					complete = false;
					continue;
				}
				if (events.length > 0) {
					if (events.some((event) => requiresSurfaceRebuild(event))) {
						this.retainDirty(sessionId);
						if (!await this.rebuildSession(sessionId)) complete = false;
						continue;
					}
					const records = [];
					let maxRawSeq = row.maxSeq;
					for (const event of events) {
						if (event === null || typeof event !== "object") continue;
						if (!Number.isSafeInteger(event.seq) || event.seq < 0) continue;
						maxRawSeq = Math.max(maxRawSeq, event.seq);
						const text = extractSessionEventText(event);
						if (text.length === 0) continue;
						records.push({
							sessionId,
							seq: event.seq,
							type: event.type,
							time: typeof event.time === "number" && Number.isFinite(event.time) ? event.time : Date.now(),
							surface: "current",
							text,
							anchorKey: anchorKeyFor(event)
						});
					}
					let writeSucceeded = true;
					if (records.length > 0) try {
						this.index.upsertRecords(records);
					} catch {
						writeSucceeded = false;
						complete = false;
					}
					if (writeSucceeded) try {
						this.index.advanceSessionWatermark(sessionId, maxRawSeq);
					} catch {
						complete = false;
					}
				}
			}
			return complete;
		} finally {
			this.reconciling = false;
		}
	}
	async search(request) {
		const payload = request ?? {};
		const query = typeof payload.query === "string" ? payload.query : "";
		const role = parseSearchRole(payload.role);
		const limit = typeof payload.limit === "number" && Number.isFinite(payload.limit) && payload.limit > 0 ? Math.min(Math.floor(payload.limit), MAX_SEARCH_LIMIT) : DEFAULT_SEARCH_LIMIT;
		try {
			if (query.length > 1024) return {
				ok: false,
				error: {
					code: "E_QUERY_TOO_LONG",
					message: `搜索词不能超过 ${MAX_QUERY_CHARS} 个字符`
				},
				hits: [],
				truncated: false,
				partial: this.building || this.rebuildingAll
			};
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
			const result = this.index.search(query, {
				limit,
				role
			});
			if (result.ok && result.hits.length > 0) await this.upgradeTitles(result.hits);
			return {
				...result,
				partial: this.building || this.rebuildingAll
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
				building: this.building || this.rebuildingAll || status.building,
				degraded: status.degraded,
				rebuildCurrent: this.rebuildProgress?.current ?? null,
				rebuildTotal: this.rebuildProgress?.total ?? null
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
			if (this.building || this.rebuildingAll) return {
				ok: true,
				started: false
			};
			if (!this.servicesReady()) return {
				ok: false,
				error: {
					code: "E_NOT_READY",
					message: "会话查询服务不可用"
				}
			};
			this.rebuildingAll = true;
			this.runBackground("manual reindex", () => this.rebuildAll({ alreadyClaimed: true }));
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
export { apply, applyParentTitles, applyTitleObservations, createSearchIndex, inject, name, partitionListedSessions, reindexConcurrency, upgradeTitlesWith };
