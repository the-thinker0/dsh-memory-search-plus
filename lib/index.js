import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
// src/types.ts
/**
* Surface-replacement predicate (DSH 0.2.2 format v4): a message event whose
* `surfaceOp` is `{ op: 'replace', startSeq, endSeq }` shadows an existing
* surface range. Compaction and tool-result pruning both land as replacements;
* there is no dedicated compaction event type in v4.
*/
function isSurfaceReplacement(event) {
	if (event === null || typeof event !== "object") return false;
	const op = event.surfaceOp;
	if (op === null || typeof op !== "object") return false;
	return op.op === "replace";
}
/** Events that rewrite the visible session surface and therefore require an
* authoritative whole-session rebuild. Used by both the live event path and
* offline reconcile so replacements that happened while the plugin was down
* cannot leave ghost hits behind. */
function requiresSurfaceRebuild(event) {
	return isSurfaceReplacement(event);
}
/** True subagent sessions (`origin === 'subagent'`; v4 header vocabulary).
* Forked user chats also carry `parentSession` and must still be indexed —
* that field is not a subagent discriminator. */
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
const MAX_TEXT = 8192;
/** Bound hostile/accidental paste-sized queries before Intl.Segmenter/FTS. */
const MAX_QUERY_CHARS = 1024;
/** Stored user/assistant preview cap. Tool payloads use the tighter cap below. */
const MAX_INDEX_TEXT_CHARS = 8192;
/** Tool/diagnostic payloads dominate chat-index growth. Keep a balanced
* head/tail preview so commands and terminal errors remain searchable. */
const MAX_TOOL_INDEX_TEXT_CHARS = 4096;
/** FTS tokenize input cap. CJK singles + bigrams are O(n) unique tokens. */
const MAX_FTS_SOURCE_CHARS = MAX_INDEX_TEXT_CHARS;
/** FTS candidate cap. Must be ≥ MAX_SEARCH_LIMIT so older time-sorted hits
* are not dropped by bm25's top-N before we sort by time. */
const RECALL_LIMIT = 2048;
/** Bounded by default because this database is a rebuildable derivative, not
* the conversation source of truth. Set DSH_MEMORY_SEARCH_MAX_INDEX_MB=0 to
* opt into an unlimited index. */
const DEFAULT_MAX_INDEX_BYTES = 1073741824;
const ADAPTER_VERSION_KEY = "adapter_version";
// src/tokenizer.ts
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
		if (token.length > 0 && /^[\p{L}\p{N}]+$/u.test(token)) seen.add(token);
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
	return collectTokens(input.length > 8192 ? input.slice(0, MAX_FTS_SOURCE_CHARS) : input, true);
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
// src/index-text.ts
const OMITTED = "\n… [middle omitted from search index] …\n";
const OPAQUE_RUN = /[A-Za-z0-9+/=_-]{512,}/gu;
function budgetFor(type) {
	return type.startsWith("tool/") || type === "turn/end" ? MAX_TOOL_INDEX_TEXT_CHARS : MAX_INDEX_TEXT_CHARS;
}
/**
* Build the searchable representation of an event.
*
* Long payloads keep both ends: tool names/commands normally occur at the
* front while compiler/runtime failures normally occur at the end. Opaque
* base64/hash-like runs are replaced after sampling so a pasted binary blob
* cannot dominate tokenization or the database.
*/
function boundIndexText(input, type) {
	if (typeof input !== "string" || input.length === 0) return {
		text: "",
		truncated: false
	};
	const budget = budgetFor(type);
	const normalized = input.replaceAll("\0", "�");
	let sampled = normalized;
	let truncated = normalized.length > budget;
	if (truncated) {
		const available = Math.max(0, budget - 40);
		const head = Math.ceil(available / 2);
		const tail = available - head;
		sampled = `${normalized.slice(0, head)}${OMITTED}${tail > 0 ? normalized.slice(-tail) : ""}`;
	}
	const scrubbed = sampled.replace(OPAQUE_RUN, "[opaque payload omitted]");
	if (scrubbed !== sampled) truncated = true;
	return {
		text: scrubbed.length > budget ? scrubbed.slice(0, budget) : scrubbed,
		truncated
	};
}
// src/db-path.ts
/**
* Index database path resolution.
*
* The live SQLite file can move; the chosen location is stored separately at
* `${DSH_HOME}/storages/memory-search/location.json` so the next startup can
* still find it. Changing the path copies the live database (and WAL sidecars)
* then deletes the old files. Resolution order:
*   1. persisted location.json
*   2. env DSH_MEMORY_SEARCH_DB
*   3. plugin config `dbPath`
*   4. `${DSH_HOME}/storages/memory-search/index.db`
*/
const INDEX_FILE_NAME = "index.db";
const LOCATION_FILE_NAME = "location.json";
const MAX_PATH_LENGTH = 4096;
const SQLITE_SUFFIXES = [
	"",
	"-wal",
	"-shm"
];
function dshHome() {
	const override = process.env.DSH_HOME;
	if (typeof override === "string" && override.trim().length > 0) return override;
	return path.join(os.homedir(), ".dsh");
}
function defaultIndexDbPath() {
	return path.join(dshHome(), "storages", "memory-search", INDEX_FILE_NAME);
}
function indexLocationFilePath() {
	return path.join(dshHome(), "storages", "memory-search", LOCATION_FILE_NAME);
}
function expandUserPath(input) {
	const trimmed = input.trim();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(os.homedir(), trimmed.slice(2));
	return trimmed;
}
function normalizeUserDbPath(input) {
	if (typeof input !== "string") return {
		ok: false,
		error: "路径必须是字符串"
	};
	const trimmed = input.trim();
	if (trimmed.length === 0) return {
		ok: false,
		error: "路径不能为空"
	};
	if (trimmed.includes("\0")) return {
		ok: false,
		error: "路径包含非法字符"
	};
	if (trimmed.length > MAX_PATH_LENGTH) return {
		ok: false,
		error: "路径过长"
	};
	const lowered = trimmed.toLowerCase();
	if (lowered === ":memory:" || lowered.startsWith("file:")) return {
		ok: false,
		error: "请指定本地文件路径"
	};
	const expanded = expandUserPath(trimmed);
	if (!path.isAbsolute(expanded)) return {
		ok: false,
		error: "请使用绝对路径"
	};
	const resolved = path.resolve(expanded);
	try {
		if (existsSync(resolved)) {
			const st = statSync(resolved);
			if (st.isDirectory()) return {
				ok: true,
				path: path.join(resolved, INDEX_FILE_NAME)
			};
			if (st.isFile()) return {
				ok: true,
				path: resolved
			};
			return {
				ok: false,
				error: "路径不是普通文件或目录"
			};
		}
	} catch {
		return {
			ok: false,
			error: "无法访问该路径"
		};
	}
	if (trimmed.endsWith("/") || trimmed.endsWith("\\") || trimmed.endsWith(path.sep)) return {
		ok: true,
		path: path.join(resolved, INDEX_FILE_NAME)
	};
	const ext = path.extname(resolved).toLowerCase();
	if (ext === ".db" || ext === ".sqlite" || ext === ".sqlite3") return {
		ok: true,
		path: resolved
	};
	return {
		ok: true,
		path: path.join(resolved, INDEX_FILE_NAME)
	};
}
function readPersistedDbPath() {
	const file = indexLocationFilePath();
	try {
		if (!existsSync(file)) return void 0;
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (typeof parsed.dbPath !== "string") return void 0;
		const normalized = normalizeUserDbPath(parsed.dbPath);
		return normalized.ok ? normalized.path : void 0;
	} catch {
		return;
	}
}
function writePersistedDbPath(dbPath) {
	const file = indexLocationFilePath();
	mkdirSync(path.dirname(file), { recursive: true });
	if (path.resolve(dbPath) === path.resolve(defaultIndexDbPath())) {
		try {
			unlinkSync(file);
		} catch {}
		return;
	}
	writeFileSync(file, `${JSON.stringify({ dbPath: path.resolve(dbPath) }, null, 2)}\n`, "utf8");
}
function ensureIndexDbDirectory(dbPath) {
	try {
		mkdirSync(path.dirname(dbPath), { recursive: true });
		return {
			ok: true,
			path: dbPath
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error)
		};
	}
}
function sameIndexPath(left, right) {
	return path.resolve(left) === path.resolve(right);
}
function indexSidecarPaths(dbPath) {
	const resolved = path.resolve(dbPath);
	return SQLITE_SUFFIXES.map((suffix) => `${resolved}${suffix}`);
}
function ioError(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* Copy the SQLite main file and WAL/SHM sidecars to `toPath`. Source files
* are left in place until the caller has opened and verified the destination.
* Stale destination sidecars are removed so a leftover `-wal` cannot replay
* against a different main file.
*/
function copyIndexDatabase(fromPath, toPath) {
	const from = path.resolve(fromPath);
	const to = path.resolve(toPath);
	const prepared = ensureIndexDbDirectory(to);
	if (!prepared.ok) return prepared;
	if (from === to) return {
		ok: true,
		path: to,
		copied: false
	};
	try {
		let copiedMain = false;
		for (const suffix of SQLITE_SUFFIXES) {
			const src = `${from}${suffix}`;
			const dest = `${to}${suffix}`;
			if (existsSync(src)) {
				copyFileSync(src, dest);
				if (suffix === "") copiedMain = true;
			} else if (suffix !== "" && existsSync(dest)) unlinkSync(dest);
		}
		if (copiedMain && !existsSync(to)) return {
			ok: false,
			error: "复制后未找到目标数据库文件"
		};
		return {
			ok: true,
			path: to,
			copied: copiedMain
		};
	} catch (error) {
		return {
			ok: false,
			error: ioError(error)
		};
	}
}
function indexDatabaseFileExists(dbPath) {
	return existsSync(path.resolve(dbPath));
}
function removeIndexDatabaseFiles(dbPath) {
	const remaining = [];
	for (const file of indexSidecarPaths(dbPath)) try {
		if (existsSync(file)) unlinkSync(file);
	} catch {
		if (existsSync(file)) remaining.push(file);
	}
	return remaining;
}
function resolveIndexDbPath(options = {}) {
	const persisted = readPersistedDbPath();
	if (persisted !== void 0) return persisted;
	const env = process.env.DSH_MEMORY_SEARCH_DB;
	if (typeof env === "string" && env.trim().length > 0) {
		const normalized = normalizeUserDbPath(env);
		if (normalized.ok) return normalized.path;
	}
	const config = options.configPath;
	if (typeof config === "string" && config.trim().length > 0) {
		const normalized = normalizeUserDbPath(config);
		if (normalized.ok) return normalized.path;
	}
	return defaultIndexDbPath();
}
// src/search.ts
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
function literalSearchTerms(query) {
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
	const tokens = literalSearchTerms(q);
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
* 从一条索引记录组装命中（阶段 2 结果）：text 截断 ≤8192、spans 为 text
* 相对偏移、snippet 由 buildSnippet 生成、matchCount = 合并后 span 数。
*/
function composeHit(record, query) {
	const text = record.text.length > 8192 ? record.text.slice(0, MAX_TEXT) : record.text;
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
		matchCount: spans.length,
		textTruncated: record.textTruncated === true
	};
}
// src/indexer.ts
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
* schema v3：contentless/detail-none FTS 只存 postings，正文与元数据位于
* docs；默认容量有界；查询自适应 top-k；大写入用可恢复 cooperative 微批。
*/
const FTS_SCHEMA = "CREATE VIRTUAL TABLE ftsevents USING fts5(tokens, content='', contentless_delete=1, detail=none)";
const DOCS_SCHEMA = "CREATE TABLE docs(rowid INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, time INTEGER NOT NULL, surface TEXT NOT NULL, anchor_key TEXT, text TEXT NOT NULL, text_truncated INTEGER NOT NULL DEFAULT 0, stored_bytes INTEGER NOT NULL DEFAULT 0, UNIQUE(session_id, seq))";
const HIT_COLUMNS = "d.session_id, d.seq, d.type, d.time, d.surface, d.anchor_key, d.text, d.text_truncated";
const STORAGE_TARGET_RATIO = .85;
const PRUNE_BATCH_SIZE = 2e3;
const SEARCH_CACHE_ENTRIES = 64;
/** One chronological FTS docid bucket per minute. Dense docids keep posting
* deltas compact while 65,536 slots absorb large multi-session imports. */
const TIME_BUCKET_MS = 6e4;
const TIME_ROWID_SCALE = 65536;
let SQLITE_MODULE = null;
try {
	SQLITE_MODULE = await import("node:sqlite");
} catch {
	SQLITE_MODULE = null;
}
var UnsupportedSchemaVersionError = class extends Error {
	constructor(version) {
		super(`unsupported future schema version ${version}`);
		this.name = "UnsupportedSchemaVersionError";
	}
};
/**
* Transient contention/locking failures (another process holds the database)
* are healthy behavior, not corruption: they must never trigger the
* destructive "backup as corrupt and rebuild" path. Exported for fault-path
* unit tests.
*/
function isTransientSqliteError(error) {
	if (!(error instanceof Error)) return false;
	const code = String(error.code ?? "").toUpperCase();
	if (code.includes("SQLITE_BUSY") || code.includes("SQLITE_LOCKED")) return true;
	const message = error.message.toLowerCase();
	return message.includes("database is locked") || message.includes("database table is locked") || message.includes("sqlite_busy") || message.includes("sqlite_locked");
}
/** Disk-full / permission / read-only: the file is not corrupt. Renaming it
* to `.bak` would discard a healthy index and can make a full disk worse. */
function isNonCorruptOpenError(error) {
	if (isTransientSqliteError(error)) return true;
	if (!(error instanceof Error)) return false;
	const code = String(error.code ?? "").toUpperCase();
	if (code.includes("SQLITE_FULL") || code.includes("SQLITE_READONLY") || code.includes("SQLITE_AUTH") || code === "ENOSPC" || code === "EACCES" || code === "EPERM" || code === "EROFS") return true;
	const message = error.message.toLowerCase();
	return message.includes("database or disk is full") || message.includes("disk is full") || message.includes("no space left") || message.includes("permission denied") || message.includes("read-only") || message.includes("readonly") || message.includes("sqlite_full") || message.includes("sqlite_readonly");
}
/** Maps a wall-clock `time` column onto the same minute bucket the live
* allocator uses: epoch-adjacent minutes (CAST=0) share bucket 1 with the
* first real minute, because bucket 0 is reserved unused. Crowding checks
* and rowid assignment must use this expression together or UNIQUE collides. */
const LEGACY_TIME_BUCKET_SQL = `(CASE WHEN CAST(time/${TIME_BUCKET_MS} AS INTEGER)>0 THEN CAST(time/${TIME_BUCKET_MS} AS INTEGER) ELSE 1 END)`;
/** One chronological FTS docid bucket per minute; dense docids keep posting
* lists ordered by recency so `ORDER BY rowid DESC` streams top-k without a
* sorter. Adjacent buckets are only used as overflow (see below). */
const ROWID_SPILL_BUCKETS = 8;
/**
* Pure core of chronological rowid allocation: probe the home minute bucket
* outward from the event's millisecond position, then spill to adjacent
* buckets when the whole home bucket is occupied (>65k events sharing one
* minute — bulk imports, zeroed/skewed clocks). Spilling keeps writes
* succeeding with approximately correct chronology; final hits are re-sorted
* by exact time/seq in JS regardless. Exported for fault-path unit tests.
*/
function probeChronologicalRowid(isFree, time, spillBuckets = ROWID_SPILL_BUCKETS) {
	const maxBucket = Math.floor(Number.MAX_SAFE_INTEGER / TIME_ROWID_SCALE) - 1;
	const millis = Math.max(1, Math.trunc(time));
	const homeBucket = Math.min(maxBucket, Math.floor(millis / TIME_BUCKET_MS));
	const preferred = millis % TIME_BUCKET_MS;
	for (let offset = 0; offset <= spillBuckets; offset++) {
		const candidates = offset === 0 ? [homeBucket] : [homeBucket + offset, homeBucket - offset];
		for (const bucket of candidates) {
			if (bucket < 1 || bucket > maxBucket) continue;
			const base = bucket * TIME_ROWID_SCALE;
			for (let step = 0; step < TIME_ROWID_SCALE; step++) {
				const rowid = base + (preferred + step) % TIME_ROWID_SCALE;
				if (isFree(rowid)) return rowid;
			}
		}
	}
	throw new Error(`chronological rowid space exhausted around minute ${homeBucket}`);
}
function resolveDatabaseSync(sqliteModule) {
	if (sqliteModule === null || sqliteModule === void 0) return null;
	const ctor = sqliteModule?.DatabaseSync;
	if (typeof ctor === "function") return ctor;
	if (typeof sqliteModule === "function") return sqliteModule;
	return null;
}
function applySqlitePragmas(db) {
	db.exec("PRAGMA busy_timeout=3000");
	db.exec("PRAGMA auto_vacuum=INCREMENTAL");
	db.exec("PRAGMA journal_mode=WAL");
	db.exec("PRAGMA synchronous=NORMAL");
	db.exec("PRAGMA temp_store=MEMORY");
	db.exec("PRAGMA cache_size=-16000");
	db.exec("PRAGMA secure_delete=FAST");
	try {
		db.exec("PRAGMA mmap_size=268435456");
	} catch {}
}
function defaultDbPath() {
	return resolveIndexDbPath();
}
function tableExists(db, name) {
	return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE name = ?").get(name) !== void 0;
}
function createV3Tables(db, suffix = "") {
	const docs = `docs${suffix}`;
	const fts = `ftsevents${suffix}`;
	db.exec(DOCS_SCHEMA.replace("CREATE TABLE docs(", `CREATE TABLE ${docs}(`));
	db.exec(FTS_SCHEMA.replace("CREATE VIRTUAL TABLE ftsevents ", `CREATE VIRTUAL TABLE ${fts} `));
}
/** Preserve searchable rows during the one-time v1/v2 upgrade. The migration
* is one transaction and does not need to reread/decompress every DSH log.
* Returns `true` when a crowded legacy distribution forced an empty-v3 fresh
* rebuild instead of a rowid-preserving copy. */
function migrateLegacySchema(db) {
	const columns = new Set(db.prepare("PRAGMA table_info(ftsevents)").all().map((row) => String(row.name ?? "")));
	for (const column of [
		"tokens",
		"text",
		"session_id",
		"seq",
		"type",
		"time",
		"surface",
		"anchor_key"
	]) if (!columns.has(column)) throw new Error(`incompatible legacy ftsevents schema: missing ${column}`);
	db.exec("DROP TABLE IF EXISTS docs_v3");
	db.exec("DROP TABLE IF EXISTS ftsevents_v3");
	createV3Tables(db, "_v3");
	const crowded = db.prepare(`SELECT MAX(c) AS n FROM (SELECT COUNT(*) AS c FROM ftsevents GROUP BY ${LEGACY_TIME_BUCKET_SQL})`).get();
	if (Number(crowded?.n ?? 0) > TIME_ROWID_SCALE) {
		db.exec("DROP TABLE ftsevents");
		db.exec("ALTER TABLE ftsevents_v3 RENAME TO ftsevents");
		db.exec("ALTER TABLE docs_v3 RENAME TO docs");
		db.exec("DELETE FROM session_state");
		return true;
	}
	db.exec("DROP TABLE IF EXISTS temp.rowid_map_v3");
	db.exec("CREATE TEMP TABLE rowid_map_v3(old_rowid INTEGER PRIMARY KEY,new_rowid INTEGER NOT NULL UNIQUE)");
	db.exec(`INSERT INTO rowid_map_v3(old_rowid,new_rowid) SELECT rowid,${LEGACY_TIME_BUCKET_SQL}*${TIME_ROWID_SCALE}+(ROW_NUMBER() OVER (PARTITION BY ${LEGACY_TIME_BUCKET_SQL} ORDER BY CAST(time AS INTEGER),CAST(seq AS INTEGER),session_id,rowid)-1) FROM ftsevents`);
	db.exec(`INSERT INTO docs_v3(rowid,session_id,seq,type,time,surface,anchor_key,text,text_truncated,stored_bytes) SELECT m.new_rowid,f.session_id,CAST(f.seq AS INTEGER),f.type,CAST(f.time AS INTEGER),f.surface,f.anchor_key,f.text,CASE WHEN length(text) >= ${MAX_INDEX_TEXT_CHARS} THEN 1 ELSE 0 END,length(CAST(text AS BLOB))+length(CAST(tokens AS BLOB))+128 FROM ftsevents f JOIN rowid_map_v3 m ON m.old_rowid=f.rowid`);
	db.exec("INSERT INTO ftsevents_v3(rowid,tokens) SELECT m.new_rowid,f.tokens FROM ftsevents f JOIN rowid_map_v3 m ON m.old_rowid=f.rowid");
	db.exec("DROP TABLE rowid_map_v3");
	db.exec("DROP TABLE ftsevents");
	db.exec("ALTER TABLE ftsevents_v3 RENAME TO ftsevents");
	db.exec("ALTER TABLE docs_v3 RENAME TO docs");
	db.exec("DROP TABLE IF EXISTS event_keys");
	return false;
}
function validateV3Schema(db) {
	const docsColumns = new Set(db.prepare("PRAGMA table_info(docs)").all().map((row) => String(row.name ?? "")));
	for (const column of [
		"rowid",
		"session_id",
		"seq",
		"type",
		"time",
		"surface",
		"anchor_key",
		"text",
		"text_truncated",
		"stored_bytes"
	]) if (!docsColumns.has(column)) throw new Error(`incompatible docs schema: missing ${column}`);
	const ftsColumns = db.prepare("PRAGMA table_info(ftsevents)").all();
	if (ftsColumns.length !== 1 || ftsColumns[0]?.name !== "tokens") throw new Error("incompatible v3 ftsevents schema");
	const definition = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ftsevents'").get()?.sql ?? "").toLowerCase();
	if (!definition.includes("content=''".toLowerCase()) || !definition.includes("contentless_delete=1") || !definition.includes("detail=none")) throw new Error("ftsevents must be contentless-delete with detail=none");
}
function ensureSchema(db) {
	const versionRow = db.prepare("PRAGMA user_version").get();
	const existingVersion = Number(versionRow?.user_version ?? 0);
	if (Number.isFinite(existingVersion) && existingVersion > 3) throw new UnsupportedSchemaVersionError(existingVersion);
	let migratedLegacy = false;
	db.exec("BEGIN");
	try {
		db.exec("CREATE TABLE IF NOT EXISTS session_state(session_id TEXT PRIMARY KEY, max_seq INTEGER NOT NULL DEFAULT -1, dirty INTEGER NOT NULL DEFAULT 0, built_at INTEGER, docs INTEGER NOT NULL DEFAULT 0)");
		db.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)");
		if (!tableExists(db, "ftsevents")) createV3Tables(db);
		else if (existingVersion < 3 || !tableExists(db, "docs")) {
			const freshRebuild = migrateLegacySchema(db);
			migratedLegacy = true;
			if (freshRebuild) db.prepare("INSERT INTO meta(key,value) VALUES('state_coverage_version','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
		}
		validateV3Schema(db);
		const stateColumns = new Set(db.prepare("PRAGMA table_info(session_state)").all().map((row) => String(row.name ?? "")));
		const metaColumns = new Set(db.prepare("PRAGMA table_info(meta)").all().map((row) => String(row.name ?? "")));
		for (const column of [
			"session_id",
			"max_seq",
			"dirty",
			"built_at",
			"docs"
		]) if (!stateColumns.has(column)) throw new Error(`incompatible session_state schema: missing ${column}`);
		for (const column of ["key", "value"]) if (!metaColumns.has(column)) throw new Error(`incompatible meta schema: missing ${column}`);
		db.exec("CREATE INDEX IF NOT EXISTS docs_time_idx ON docs(time DESC, seq DESC, rowid DESC)");
		db.exec("DROP INDEX IF EXISTS docs_session_idx");
		db.exec("DROP INDEX IF EXISTS docs_surface_time_idx");
		db.exec("DROP INDEX IF EXISTS docs_type_time_idx");
		db.exec("DROP TABLE IF EXISTS event_keys");
		db.exec("INSERT INTO ftsevents(ftsevents, rank) VALUES('secure-delete', 1)");
		db.exec("INSERT INTO ftsevents(ftsevents, rank) VALUES('automerge', 4)");
		db.exec("INSERT INTO ftsevents(ftsevents, rank) VALUES('crisismerge', 16)");
		db.exec("INSERT INTO ftsevents(ftsevents, rank) VALUES('deletemerge', 10)");
		const rowidLayout = db.prepare("SELECT value FROM meta WHERE key='rowid_layout_version'").get();
		const docsPresent = Number(db.prepare("SELECT COUNT(*) AS n FROM docs").get()?.n ?? 0) > 0;
		if (existingVersion >= 3 && docsPresent && rowidLayout?.value !== "3") throw new Error("v3 index is missing its chronological rowid layout marker");
		db.prepare("INSERT INTO meta(key,value) VALUES('rowid_layout_version','3') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
		if (db.prepare("SELECT value FROM meta WHERE key='state_coverage_version'").get()?.value !== "2") {
			db.prepare("INSERT INTO session_state(session_id, max_seq, dirty, built_at, docs) SELECT d.session_id, MAX(d.seq), 0, ?, COUNT(*) FROM docs d LEFT JOIN session_state s ON s.session_id = d.session_id WHERE s.session_id IS NULL GROUP BY d.session_id").run(Date.now());
			db.exec("UPDATE session_state SET docs=(SELECT COUNT(*) FROM docs d WHERE d.session_id=session_state.session_id)");
			db.prepare("INSERT INTO meta(key, value) VALUES('state_coverage_version', '2') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
		}
		db.exec(`PRAGMA user_version = 3`);
		db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(3));
		if (migratedLegacy) db.prepare("INSERT INTO meta(key,value) VALUES('migration_vacuum_pending','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw error;
	}
}
/** Finish the only unbounded maintenance operation in schema v3. Legacy
* migration copied rows before dropping the old FTS table, so a one-time
* VACUUM removes that temporary high-water mark and converts the file to
* incremental auto-vacuum. The durable marker retries after interruption. */
function finishLegacyMigrationCompaction(db, warn) {
	if (db.prepare("SELECT value FROM meta WHERE key='migration_vacuum_pending'").get()?.value !== "1") return;
	try {
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		db.exec("PRAGMA auto_vacuum=INCREMENTAL");
		db.exec("VACUUM");
		db.prepare("UPDATE meta SET value='0' WHERE key='migration_vacuum_pending'").run();
	} catch (error) {
		warn(`[memory-search] v3 迁移已完成，但一次性文件压实失败；下次启动重试: ${error instanceof Error ? error.message : String(error)}`);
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
/** Corrupt indexes are rebuildable caches. Retain only the newest backup set
* so repeated recovery cannot silently consume unbounded disk or preserve
* deleted private text forever. */
function pruneOldBackups(dbPath) {
	const dir = path.dirname(dbPath);
	const prefix = `${path.basename(dbPath)}.bak-`;
	let names;
	try {
		names = readdirSync(dir).filter((name) => name.startsWith(prefix));
	} catch {
		return;
	}
	const generations = [...new Set(names.map((name) => name.slice(prefix.length).split("-")[0]).filter(Boolean))].sort((a, b) => Number(b) - Number(a));
	for (const old of generations.slice(1)) for (const name of names) if (name === `${prefix}${old}` || name.startsWith(`${prefix}${old}-`)) try {
		unlinkSync(path.join(dir, name));
	} catch {}
}
function physicalStorageBytes(dbPath) {
	if (dbPath === ":memory:") return 0;
	let total = 0;
	for (const file of [
		dbPath,
		`${dbPath}-wal`,
		`${dbPath}-shm`
	]) try {
		total += statSync(file).size;
	} catch {}
	return total;
}
function createSqliteIndex(dbPath, DatabaseSync, warn, maxIndexBytes) {
	if (dbPath !== ":memory:") try {
		mkdirSync(path.dirname(dbPath), { recursive: true });
	} catch {}
	let db;
	try {
		db = new DatabaseSync(dbPath);
		applySqlitePragmas(db);
		ensureSchema(db);
		finishLegacyMigrationCompaction(db, warn);
		if (dbPath !== ":memory:") pruneOldBackups(dbPath);
	} catch (error) {
		closeSqlite(db);
		db = void 0;
		if (error instanceof UnsupportedSchemaVersionError) {
			warn(`[memory-search] ${error.message}；未修改数据库，暂时降级为内存索引`);
			return createMemoryIndex(warn, maxIndexBytes);
		}
		if (isNonCorruptOpenError(error)) {
			warn(`[memory-search] SQLite 打开遇到瞬时锁冲突或环境限制（${error instanceof Error ? error.message : String(error)}）；未修改数据库文件，暂时降级为内存索引，下次启动自动重试`);
			return createMemoryIndex(warn, maxIndexBytes);
		}
		if (dbPath !== ":memory:") try {
			warn(`[memory-search] SQLite 打开失败，坏库已备份为 ${backupSqliteFiles(dbPath)}（含 wal/shm），重建文件库`);
			db = new DatabaseSync(dbPath);
			applySqlitePragmas(db);
			ensureSchema(db);
			finishLegacyMigrationCompaction(db, warn);
			pruneOldBackups(dbPath);
		} catch (retryError) {
			closeSqlite(db);
			warn(`[memory-search] SQLite 打开/建表失败（备份重建也失败），降级为内存索引: ${retryError instanceof Error ? retryError.message : String(retryError)}（原错误: ${error instanceof Error ? error.message : String(error)}）`);
			return createMemoryIndex(warn, maxIndexBytes);
		}
		else {
			warn(`[memory-search] 内存库打开/建表失败，降级为内存索引: ${error instanceof Error ? error.message : String(error)}`);
			return createMemoryIndex(warn, maxIndexBytes);
		}
	}
	if (db === void 0) return createMemoryIndex(warn, maxIndexBytes);
	const sqlite = db;
	const selectState = sqlite.prepare("SELECT session_id, max_seq, dirty, built_at, docs FROM session_state WHERE session_id = ?");
	const insertState = db.prepare("INSERT INTO session_state(session_id, max_seq, dirty, built_at, docs) VALUES (?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET max_seq=excluded.max_seq, dirty=excluded.dirty, built_at=excluded.built_at, docs=excluded.docs");
	const deleteState = db.prepare("DELETE FROM session_state WHERE session_id = ?");
	const listStateIds = db.prepare("SELECT session_id FROM session_state");
	const insertDoc = db.prepare("INSERT INTO docs(rowid,session_id,seq,type,time,surface,anchor_key,text,text_truncated,stored_bytes) VALUES (?,?,?,?,?,?,?,?,?,?)");
	const insertFts = db.prepare("INSERT INTO ftsevents(rowid,tokens) VALUES (?,?)");
	const selectKey = db.prepare("SELECT rowid, stored_bytes FROM docs WHERE session_id = ? AND seq = ?");
	const selectRowid = db.prepare("SELECT 1 AS present FROM docs WHERE rowid = ?");
	const listSessionKeys = db.prepare("SELECT rowid, stored_bytes FROM docs WHERE session_id = ?");
	const deleteFtsRow = db.prepare("DELETE FROM ftsevents WHERE rowid = ?");
	const deleteDocRow = db.prepare("DELETE FROM docs WHERE rowid = ?");
	const listOldestDocs = db.prepare("SELECT rowid, session_id, stored_bytes, time FROM docs ORDER BY time ASC, rowid ASC LIMIT ?");
	const sumStoredBytes = db.prepare("SELECT COALESCE(SUM(stored_bytes),0) AS n FROM docs");
	const minIndexedTime = db.prepare("SELECT MIN(time) AS n FROM docs");
	const readMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
	const writeMeta = db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
	const listAllStateRows = db.prepare("SELECT session_id, max_seq, dirty, built_at, docs FROM session_state");
	const countState = db.prepare("SELECT COUNT(*) AS c FROM session_state");
	/** 兼容旧库（session_state 空但 ftsevents 有行）时一次性物化（启动一次，价格可接受）。 */
	function materializeStateOnce() {
		const states = countState.get();
		if (states !== void 0 && Number(states.c) > 0) return;
		const docs = sqlite.prepare("SELECT session_id, seq FROM docs").all();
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
	let liveStoredBytes = Number(sumStoredBytes.get()?.n ?? 0);
	if (!Number.isFinite(liveStoredBytes) || liveStoredBytes < 0) liveStoredBytes = 0;
	let prunedDocs = Number(readMeta.get("pruned_docs")?.value ?? 0);
	if (!Number.isFinite(prunedDocs) || prunedDocs < 0) prunedDocs = 0;
	let generation = 0;
	const searchCache = /* @__PURE__ */ new Map();
	let cacheBatchDepth = 0;
	let pendingCacheInvalidation = false;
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
			if (typeof rowid === "number" || typeof rowid === "bigint") {
				deleteFtsRow.run(rowid);
				deleteDocRow.run(rowid);
			}
			const bytes = Number(row.stored_bytes ?? 0);
			if (Number.isFinite(bytes) && bytes > 0) liveStoredBytes = Math.max(0, liveStoredBytes - bytes);
		}
	}
	function allocateChronologicalRowid(time) {
		return probeChronologicalRowid((rowid) => selectRowid.get(rowid) === void 0, time);
	}
	function upsertOne(record) {
		const key = selectKey.get(record.sessionId, record.seq);
		const rowid = key?.rowid;
		const replaced = typeof rowid === "number" || typeof rowid === "bigint";
		if (replaced) {
			deleteFtsRow.run(rowid);
			deleteDocRow.run(rowid);
			const previousBytes = Number(key?.stored_bytes ?? 0);
			if (Number.isFinite(previousBytes) && previousBytes > 0) liveStoredBytes = Math.max(0, liveStoredBytes - previousBytes);
		}
		if (!replaced) docCountBySession.set(record.sessionId, (docCountBySession.get(record.sessionId) ?? 0) + 1);
		if (record.seq > (maxSeqBySession.get(record.sessionId) ?? -1)) maxSeqBySession.set(record.sessionId, record.seq);
		const bounded = boundIndexText(record.text, record.type);
		const textTruncated = bounded.truncated || record.textTruncated === true;
		const text = bounded.text;
		const tokens = tokenize(text).join(" ");
		const storedBytes = Buffer.byteLength(text, "utf8") + Buffer.byteLength(tokens, "utf8") + 128;
		const newRowid = allocateChronologicalRowid(record.time);
		insertDoc.run(newRowid, record.sessionId, record.seq, record.type, record.time, record.surface, record.anchorKey, text, textTruncated ? 1 : 0, storedBytes);
		insertFts.run(newRowid, tokens);
		liveStoredBytes += storedBytes;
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
		if (raw === void 0) return 100;
		if (!Number.isFinite(raw) || raw <= 0) return 100;
		return Math.min(200, Math.max(1, Math.floor(raw)));
	}
	function cloneResult(result) {
		return {
			...result,
			hits: result.hits.map((hit) => ({
				...hit,
				spans: hit.spans.map(([start, end]) => [start, end])
			}))
		};
	}
	function cacheResult(key, result) {
		if (!result.ok) return;
		if (searchCache.has(key)) searchCache.delete(key);
		searchCache.set(key, cloneResult(result));
		while (searchCache.size > SEARCH_CACHE_ENTRIES) {
			const oldest = searchCache.keys().next().value;
			if (typeof oldest !== "string") break;
			searchCache.delete(oldest);
		}
	}
	function invalidateSearchCache() {
		if (cacheBatchDepth > 0) {
			pendingCacheInvalidation = true;
			return;
		}
		generation += 1;
		searchCache.clear();
	}
	/** Enforce a logical payload budget using recency eviction. Physical SQLite
	* pages remain reusable even when an older non-incremental-vacuum database
	* cannot shrink immediately. Source conversations are never deleted. */
	function enforceStorageBudget() {
		if (maxIndexBytes === null || maxIndexBytes <= 0 || liveStoredBytes <= maxIndexBytes) return;
		const target = Math.floor(maxIndexBytes * STORAGE_TARGET_RATIO);
		let removed = 0;
		try {
			while (liveStoredBytes > target) {
				const rows = listOldestDocs.all(PRUNE_BATCH_SIZE);
				if (rows.length === 0) break;
				let batchBytes = 0;
				let batchRemoved = 0;
				const batchAffected = /* @__PURE__ */ new Map();
				const nextPrunedDocs = () => prunedDocs + batchRemoved;
				sqlite.exec("BEGIN");
				try {
					for (const row of rows) {
						const rowid = row.rowid;
						if (typeof rowid !== "number" && typeof rowid !== "bigint") continue;
						deleteFtsRow.run(rowid);
						deleteDocRow.run(rowid);
						const sid = typeof row.session_id === "string" ? row.session_id : "";
						if (sid !== "") batchAffected.set(sid, (batchAffected.get(sid) ?? 0) + 1);
						const bytes = Number(row.stored_bytes ?? 0);
						if (Number.isFinite(bytes) && bytes > 0) batchBytes += bytes;
						batchRemoved += 1;
						if (liveStoredBytes - batchBytes <= target) break;
					}
					for (const [sessionId, count] of batchAffected) sqlite.prepare("UPDATE session_state SET docs=MAX(0,docs-?) WHERE session_id=?").run(count, sessionId);
					writeMeta.run("pruned_docs", String(nextPrunedDocs()));
					sqlite.exec("COMMIT");
				} catch (error) {
					try {
						sqlite.exec("ROLLBACK");
					} catch {}
					throw error;
				}
				if (batchRemoved <= 0 || batchBytes <= 0) break;
				liveStoredBytes = Math.max(0, liveStoredBytes - batchBytes);
				for (const [sessionId, count] of batchAffected) docCountBySession.set(sessionId, Math.max(0, (docCountBySession.get(sessionId) ?? 0) - count));
				prunedDocs += batchRemoved;
				removed += batchRemoved;
				if (rows.length < PRUNE_BATCH_SIZE) break;
			}
		} finally {
			if (removed > 0) invalidateSearchCache();
		}
		if (removed === 0) return;
		warn(`[memory-search] 索引达到 ${(maxIndexBytes ?? 0) >= 1048576 ? `${Math.round((maxIndexBytes ?? 0) / 1048576)} MiB` : `${maxIndexBytes ?? 0} bytes`} 逻辑预算，已淘汰 ${removed} 条最旧派生文档；原始会话未删除`);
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
		const terms = literalSearchTerms(normalizedQuery);
		if (terms.length === 0) return {
			ok: true,
			hits: [],
			truncated: false
		};
		const limit = normalizeLimit(options.limit);
		const surface = options.surface ?? "all";
		const role = parseSearchRole(options.role);
		const cacheKey = `${generation}\u0000${normalizedQuery}\u0000${surface}\u0000${role}\u0000${limit}`;
		const cached = searchCache.get(cacheKey);
		if (cached !== void 0) {
			searchCache.delete(cacheKey);
			searchCache.set(cacheKey, cached);
			return cloneResult(cached);
		}
		const hits = [];
		let exhausted = false;
		let scanned = 0;
		try {
			const fts = buildFtsQuery(normalizedQuery);
			if (fts === "") return {
				ok: true,
				hits: [],
				truncated: false
			};
			const types = typesForRole(role);
			let sql = `SELECT ${HIT_COLUMNS} FROM ftsevents JOIN docs d ON d.rowid=ftsevents.rowid WHERE ftsevents MATCH ?`;
			const fixedParams = [fts];
			if (surface !== "all") {
				sql += " AND d.surface = ?";
				fixedParams.push(surface);
			}
			if (types !== null) {
				if (types.length === 1) {
					sql += " AND d.type = ?";
					fixedParams.push(types[0]);
				} else {
					sql += ` AND d.type IN (${types.map(() => "?").join(",")})`;
					fixedParams.push(...types);
				}
			}
			sql += " ORDER BY ftsevents.rowid DESC LIMIT ? OFFSET ?";
			const statement = sqlite.prepare(sql);
			let candidateBudget = Math.min(RECALL_LIMIT, Math.max(128, limit * 2));
			const deadline = Date.now() + 100;
			while (scanned < candidateBudget && hits.length <= limit) {
				const requested = candidateBudget - scanned;
				const rows = statement.all(...fixedParams, requested, scanned);
				if (rows.length < requested) exhausted = true;
				scanned += rows.length;
				for (const row of rows) {
					const text = typeof row.text === "string" ? row.text : "";
					const lower = text.toLowerCase();
					if (!terms.every((term) => lower.includes(term))) continue;
					const time = typeof row.time === "number" ? row.time : 0;
					const seq = typeof row.seq === "number" ? row.seq : 0;
					hits.push(composeHit({
						sessionId: String(row.session_id ?? ""),
						seq,
						type: String(row.type ?? ""),
						time,
						anchorKey: row.anchor_key ?? null,
						text: text.slice(0, MAX_TEXT),
						textTruncated: Number(row.text_truncated ?? 0) === 1
					}, normalizedQuery));
					if (hits.length > limit) break;
				}
				if (exhausted || hits.length > limit) break;
				if (candidateBudget >= 2048 || Date.now() >= deadline) break;
				candidateBudget = Math.min(RECALL_LIMIT, candidateBudget * 2);
			}
		} catch (error) {
			return {
				ok: false,
				hits: [],
				truncated: false,
				error: `search failed: ${error instanceof Error ? error.message : String(error)}`
			};
		}
		hits.sort((a, b) => b.time - a.time || b.seq - a.seq);
		const result = {
			ok: true,
			hits: hits.slice(0, limit),
			truncated: hits.length > limit || !exhausted
		};
		cacheResult(cacheKey, result);
		return cloneResult(result);
	}
	try {
		enforceStorageBudget();
	} catch (error) {
		warn(`[memory-search] 启动容量维护失败，将在后续写入重试: ${error instanceof Error ? error.message : String(error)}`);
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
				degraded: false,
				storageBytes: physicalStorageBytes(dbPath),
				storageLimitBytes: maxIndexBytes,
				prunedDocs,
				coverageSince: (() => {
					const value = minIndexedTime.get()?.n;
					return typeof value === "number" && Number.isFinite(value) ? value : null;
				})()
			};
		},
		upsertRecords(records, rebuildSessionIds = []) {
			const rebuildIds = rebuildSessionIds ?? [];
			validateRecords(records, rebuildIds);
			const rebuild = new Set(rebuildIds);
			const preserveDirty = new Set(rebuildIds.filter((sessionId) => Number(selectState.get(sessionId)?.dirty ?? 0) === 1));
			const affected = new Set(rebuild);
			for (const record of records) affected.add(record.sessionId);
			const mapSnapshot = /* @__PURE__ */ new Map();
			for (const sessionId of affected) mapSnapshot.set(sessionId, {
				max: maxSeqBySession.get(sessionId),
				docs: docCountBySession.get(sessionId)
			});
			const bytesSnapshot = liveStoredBytes;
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
				for (const sessionId of affected) refreshState(sessionId, preserveDirty.has(sessionId) ? 1 : 0);
				db.exec("COMMIT");
				invalidateSearchCache();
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
				liveStoredBytes = bytesSnapshot;
				throw error;
			}
			try {
				enforceStorageBudget();
			} catch (error) {
				warn(`[memory-search] 索引容量维护失败，将在后续写入重试: ${error instanceof Error ? error.message : String(error)}`);
			}
		},
		removeSession(sessionId) {
			if (typeof sessionId !== "string" || sessionId.length === 0) return;
			const bytesSnapshot = liveStoredBytes;
			db.exec("BEGIN");
			try {
				deleteSessionRows(sessionId);
				deleteState.run(sessionId);
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {}
				liveStoredBytes = bytesSnapshot;
				throw error;
			}
			maxSeqBySession.delete(sessionId);
			docCountBySession.delete(sessionId);
			invalidateSearchCache();
		},
		search: searchImpl,
		close() {
			try {
				db.close();
			} catch {}
		},
		/** Bounded FTS merge + checkpoint + incremental vacuum. Unlike `optimize`,
		* merge has a page-work budget and is suitable for periodic idle work. */
		optimize() {
			try {
				enforceStorageBudget();
			} catch {}
			try {
				db.exec("INSERT INTO ftsevents(ftsevents, rank) VALUES('merge', 64)");
			} catch {}
			try {
				db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			} catch {}
			try {
				db.exec("PRAGMA incremental_vacuum(256)");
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
		},
		beginBatch() {
			cacheBatchDepth += 1;
		},
		endBatch() {
			if (cacheBatchDepth > 0) cacheBatchDepth -= 1;
			if (cacheBatchDepth === 0 && pendingCacheInvalidation) {
				pendingCacheInvalidation = false;
				generation += 1;
				searchCache.clear();
			}
		},
		getMeta(key) {
			try {
				const row = readMeta.get(key);
				return row === void 0 ? void 0 : String(row.value ?? "");
			} catch {
				return;
			}
		},
		setMeta(key, value) {
			writeMeta.run(key, value);
		}
	};
}
function createMemoryIndex(warn, maxIndexBytes) {
	const docs = /* @__PURE__ */ new Map();
	/** Process-local adapter meta (the fallback persists nothing). */
	const meta = /* @__PURE__ */ new Map();
	const state = /* @__PURE__ */ new Map();
	/** Mirrors the SQLite stored_bytes accounting (text + tokens + row overhead)
	* so the degraded path honors the same logical budget as the file index.
	* Without this bound a large history could OOM the host process. */
	const bytesBySession = /* @__PURE__ */ new Map();
	let liveStoredBytes = 0;
	let prunedDocsTotal = 0;
	function estimateStoredBytes(text) {
		const tokens = tokenize(text).join(" ");
		return Buffer.byteLength(text, "utf8") + Buffer.byteLength(tokens, "utf8") + 128;
	}
	function trackInsert(sessionId, seq, bytes) {
		let sessionBytes = bytesBySession.get(sessionId);
		if (sessionBytes === void 0) {
			sessionBytes = /* @__PURE__ */ new Map();
			bytesBySession.set(sessionId, sessionBytes);
		}
		sessionBytes.set(seq, bytes);
		liveStoredBytes += bytes;
	}
	function removeDoc(sessionId, seq) {
		const sessionBytes = bytesBySession.get(sessionId);
		const bytes = sessionBytes?.get(seq);
		if (sessionBytes !== void 0 && bytes !== void 0) {
			sessionBytes.delete(seq);
			liveStoredBytes -= bytes;
			if (sessionBytes.size === 0) bytesBySession.delete(sessionId);
		}
	}
	/** Same policy as the file-backed index: once the logical budget is exceeded,
	* evict oldest derived docs down to the target ratio; source sessions are
	* untouched and a later rebuild refills everything. */
	function enforceStorageBudget() {
		if (maxIndexBytes === null || maxIndexBytes <= 0 || liveStoredBytes <= maxIndexBytes) return;
		const target = Math.floor(maxIndexBytes * STORAGE_TARGET_RATIO);
		const flat = [];
		for (const [sessionId, bucket] of docs) for (const [seq, record] of bucket) flat.push({
			sessionId,
			seq,
			time: record.time
		});
		flat.sort((a, b) => a.time - b.time);
		let removed = 0;
		for (const item of flat) {
			if (liveStoredBytes <= target) break;
			const bucket = docs.get(item.sessionId);
			if (bucket === void 0 || !bucket.has(item.seq)) continue;
			removeDoc(item.sessionId, item.seq);
			bucket.delete(item.seq);
			if (bucket.size === 0) docs.delete(item.sessionId);
			refreshState(item.sessionId);
			removed += 1;
		}
		if (removed > 0) {
			prunedDocsTotal += removed;
			warn(`[memory-search] 内存降级索引达到 ${Math.round(maxIndexBytes / 1048576)} MiB 预算，已淘汰 ${removed} 条最旧派生文档；原始会话未删除`);
		}
	}
	function status() {
		let indexedDocs = 0;
		for (const row of state.values()) indexedDocs += row.docs;
		let coverageSince = null;
		for (const bucket of docs.values()) for (const record of bucket.values()) if (coverageSince === null || record.time < coverageSince) coverageSince = record.time;
		return {
			ready: true,
			indexedSessions: state.size,
			indexedDocs,
			building: false,
			degraded: true,
			storageBytes: liveStoredBytes,
			storageLimitBytes: maxIndexBytes,
			prunedDocs: prunedDocsTotal,
			coverageSince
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
		const terms = literalSearchTerms(normalizedQuery);
		if (terms.length === 0) return {
			ok: true,
			hits: [],
			truncated: false
		};
		const rawLimit = options.limit;
		const limit = rawLimit === void 0 || !Number.isFinite(rawLimit) || rawLimit <= 0 ? 100 : Math.min(200, Math.max(1, Math.floor(rawLimit)));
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
		const candidatesHit = candidates.slice(0, limit + 1).map((record) => composeHit(record, normalizedQuery));
		return {
			ok: true,
			hits: candidatesHit.slice(0, limit),
			truncated: candidatesHit.length > limit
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
			const preserveDirty = new Set(rebuildIds.filter((sessionId) => state.get(sessionId)?.dirty === 1));
			for (const sessionId of rebuild) {
				const existing = docs.get(sessionId);
				if (existing !== void 0) for (const seq of existing.keys()) removeDoc(sessionId, seq);
				docs.delete(sessionId);
				bytesBySession.delete(sessionId);
				state.set(sessionId, {
					sessionId,
					maxSeq: -1,
					dirty: preserveDirty.has(sessionId) ? 1 : 0,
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
				const bounded = boundIndexText(record.text, record.type);
				if (bucket.has(record.seq)) removeDoc(record.sessionId, record.seq);
				const stored = {
					...record,
					text: bounded.text,
					textTruncated: bounded.truncated || record.textTruncated === true
				};
				bucket.set(record.seq, stored);
				trackInsert(record.sessionId, record.seq, estimateStoredBytes(stored.text));
				refreshState(record.sessionId);
			}
			enforceStorageBudget();
		},
		removeSession(sessionId) {
			const bucket = docs.get(sessionId);
			if (bucket !== void 0) for (const seq of bucket.keys()) removeDoc(sessionId, seq);
			docs.delete(sessionId);
			state.delete(sessionId);
		},
		search: searchImpl,
		close() {
			docs.clear();
			state.clear();
			bytesBySession.clear();
			liveStoredBytes = 0;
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
		},
		beginBatch() {},
		endBatch() {},
		getMeta(key) {
			return meta.get(key);
		},
		setMeta(key, value) {
			meta.set(key, value);
		}
	};
}
/**
* Production write path for large rebuilds. Each SQLite transaction stays
* small enough to bound event-loop stalls; a persistent dirty marker makes
* the non-atomic multi-batch replacement crash-recoverable and idempotent.
* Direct `upsertRecords()` remains atomic for small batches and unit callers.
*/
async function upsertRecordsCooperatively(index, records, rebuildSessionIds = [], batchSize = 256) {
	const size = Number.isFinite(batchSize) ? Math.max(1, Math.floor(batchSize)) : 256;
	if (records.length <= size) {
		await index.upsertRecords(records, rebuildSessionIds);
		return;
	}
	index.beginBatch();
	try {
		for (const sessionId of rebuildSessionIds) index.markSessionDirty(sessionId);
		for (let offset = 0; offset < records.length; offset += size) {
			const first = offset === 0;
			await index.upsertRecords(records.slice(offset, offset + size), first ? rebuildSessionIds : []);
			for (const sessionId of rebuildSessionIds) index.markSessionDirty(sessionId);
			await new Promise((resolve) => {
				setImmediate(resolve);
			});
		}
		for (const sessionId of rebuildSessionIds) index.clearSessionDirty(sessionId);
	} finally {
		index.endBatch();
	}
}
function configuredMaxIndexBytes(override) {
	if (override === null || override === 0) return null;
	if (typeof override === "number" && Number.isFinite(override) && override > 0) return Math.max(1, Math.floor(override));
	const raw = process.env.DSH_MEMORY_SEARCH_MAX_INDEX_MB;
	if (raw === "0") return null;
	if (raw !== void 0) {
		const mb = Number(raw);
		if (Number.isFinite(mb) && mb > 0) return Math.floor(Math.min(16384, Math.max(64, mb)) * 1048576);
	}
	return DEFAULT_MAX_INDEX_BYTES;
}
function createSearchIndex(options = {}) {
	const warn = options.warn ?? ((msg) => console.warn(msg));
	const dbPath = options.dbPath ?? defaultDbPath();
	const DatabaseSync = resolveDatabaseSync(options.sqliteModule !== void 0 ? options.sqliteModule : SQLITE_MODULE);
	if (DatabaseSync === null) {
		warn("[memory-search] node:sqlite 不可用，降级为内存索引（不持久化，仅本地搜索）");
		return createMemoryIndex(warn, configuredMaxIndexBytes(options.maxIndexBytes));
	}
	return createSqliteIndex(dbPath, DatabaseSync, warn, configuredMaxIndexBytes(options.maxIndexBytes));
}
// src/extract.ts
/**
* extract — 事件文本抽取与锚点键（DSH 0.2.2 format v4）。
*
* 索引范围（ADR-12）：会话可见正文与工具文字——
*  - user/message → contentText(data.content)（仅 source.kind === 'user' 的真人发言）
*  - assistant/message → contentText(data.message.content)
*  - tool/call、tool/result → 有界工具预览；turn/step 边界、request/header 跳过。
*
* 锚点键（与 dsh-client-ui-conversation 的 conversationContextKey 一致：
* `${kind.length}:${kind}${id}`，kind/id 由 chat node definition 决定）：
*  - user/message → "13:input-message" + String(data.id)（UserMessage.id）
*  - assistant/message → "14:assistant-step" + turn + ":" + step
*  - tool/call → "9:tool-call" + callId（tool/call 是 log-only 事件，其节点键即该值）
*  - tool/result → "9:tool-call" + String(data.message.source.callId)
*  - 其余 → null（可索引不可定位）。
*
* Surface 折叠（v4）：只有 SurfaceEventType（system/developer/user/assistant/
* tool-result）事件携带 surfaceOp：`'append'` 或
* `{ op: 'replace', startSeq, endSeq }`；`tool/call` 恒为 log-only。
* 压缩/裁剪都以 replace 表达，因此 replace 事件触发整会话重建。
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
/** content 块 → 文本（v4 ContentBlock: text/reasoning/image/file/tool-call/
* tool-addition/tool-removal）：text→text；reasoning 跳过；tool-call→[name,
* arguments]；其余→跳过（image/file 无正文；tool-addition/removal 是工具曝光
* 控制，不属于对话内容）。防御兼容旧格式的 tool-result 递归块。 */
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
/** 真人发言判定（v4）：`user/message` 的 data.source.kind === 'user' 严格相等。
* v4 中注入上下文由各生产者声明自己的 kind（instructions/catalog/snapshot/
* notice/relay/recall 等，不再是统一的 'plugin'），因此任何非 'user' 的 kind
* 都被排除。缺 source 的旧日志按真人发言处理（防御）。 */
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
*  - tool/call（工具名 + 参数）、tool/result（输出 + 错误名/码）
*  - 注入上下文、turn/step 边界、request/header 等不进入索引。 */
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
/** 锚点键公式（消息级定位；与 dsh-client-ui-conversation 的
* conversationContextKey(kind,id) = `${kind.length}:${kind}${id}` 一致）：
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
			const message = data?.message;
			const callId = (message?.source)?.callId ?? message?.toolCallId;
			return callId === void 0 || callId === null ? null : "9:tool-call" + String(callId);
		}
		default: return null;
	}
}
/**
* Local equivalent of dsh foldSurface for a raw session log (format v4):
* a surface `replace` (startSeq..endSeq) plus `sourceEventSeqs` mark the old
* range shadowed; `tool/call` stays log-only; everything else is current.
* Lets rebuild skip the second `filterEvents` persistence read, which
* serializes on the same session id.
*/
function foldRawEventSurfaces(events) {
	let maxSeq = -1;
	for (const event of events) if (event !== null && typeof event === "object" && Number.isSafeInteger(event.seq)) maxSeq = Math.max(maxSeq, event.seq);
	const ranges = [];
	const replaced = /* @__PURE__ */ new Set();
	for (const event of events) {
		if (event === null || typeof event !== "object") continue;
		const replacement = isSurfaceReplacement(event);
		if (replacement) {
			const rec = event.surfaceOp;
			if (Number.isSafeInteger(rec.startSeq) && Number.isSafeInteger(rec.endSeq)) {
				const lo = Math.min(rec.startSeq, rec.endSeq);
				const hi = Math.max(rec.startSeq, rec.endSeq);
				if (lo >= 0 && hi <= maxSeq) ranges.push([lo, hi]);
			}
		}
		if (!replacement) continue;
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
* Build index rows from a raw event log (readSession / sessionPersistence read).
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
		const bounded = boundIndexText(text, event.type);
		records.push({
			sessionId,
			seq: event.seq,
			type: event.type,
			time: typeof event.time === "number" && Number.isFinite(event.time) ? event.time : Date.now(),
			surface: eventSurface,
			text: bounded.text,
			textTruncated: bounded.truncated,
			anchorKey: anchorKeyFor(event)
		});
	}
	return records;
}
// src/index.ts
const name = "memory-search";
const inject = [];
const RECONCILE_INTERVAL_MS = 3e5;
const MAINTENANCE_INTERVAL_MS = 18e5;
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
		matchCount: 0,
		textTruncated: false
	});
	return hits;
}
/**
* DSH 0.2.2 句柄式持久化读取：open(id,'read') → read(fromSeq) → close()。
* 句柄必须释放，否则持续占用后端资源；close 失败不掩盖读取结果。
* @param persistence - ctx.sessionPersistence 的窄接口。
* @param sessionId - 目标会话 id。
* @param fromSeq - 起始逻辑 seq（0 = 全量）。
* @returns 读到的连续事件切片（升序）。
*/
async function readPersistedEvents(persistence, sessionId, fromSeq) {
	const handle = await persistence.open(sessionId, "read");
	try {
		const result = await handle.read(fromSeq);
		return Array.isArray(result?.events) ? result.events : [];
	} finally {
		try {
			await handle.close();
		} catch {}
	}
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
* memory-search 远程服务：memory-search/search|status|reindex|setDbPath 纯 JSON 方法
* （wire 命名空间默认 = serviceKey 'memorySearch'）。
*/
var MemorySearchRemoteService = class extends TypertRemoteService {
	static inject = [];
	index;
	dbPath;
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
	constructor(ctx, config = {}) {
		super(ctx, "memorySearch");
		this.dbPath = resolveIndexDbPath(typeof config.dbPath === "string" ? { configPath: config.dbPath } : {});
		this.index = createSearchIndex({ dbPath: this.dbPath });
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
			const maintenanceTimer = setInterval(() => {
				if (this.closed || this.building || this.rebuildingAll) return;
				try {
					this.index.optimize();
				} catch (error) {
					console.warn(`[memory-search] 空闲维护失败: ${error instanceof Error ? error.message : String(error)}`);
				}
			}, MAINTENANCE_INTERVAL_MS);
			disposers.push(() => clearInterval(maintenanceTimer));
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
	/**
	* Record the rows' semantics version after a successful full rebuild. Rows
	* written by an older adapter may disagree with the current fold rules (e.g.
	* the pre-v4 `sourceEventSeqs` reading), so only a rebuild may claim them.
	*/
	recordAdapterVersion() {
		try {
			this.index.setMeta(ADAPTER_VERSION_KEY, "2");
		} catch (error) {
			console.warn(`[memory-search] 适配器版本标记写入失败（下次启动会再重建一次）: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	adapterVersionCurrent() {
		try {
			return this.index.getMeta(ADAPTER_VERSION_KEY) === "2";
		} catch {
			return false;
		}
	}
	async startup() {
		if (this.starting || this.closed) return;
		this.starting = true;
		try {
			const status = this.index.status();
			if (status.indexedDocs === 0 && status.indexedSessions === 0) {
				const ok = await this.rebuildAll();
				this.started = ok;
				if (ok) this.recordAdapterVersion();
				if (!ok) console.warn("[memory-search] 首次全量重建未完成（listSessions 失败或服务未就绪，等待探针重试）");
			} else if (!this.adapterVersionCurrent()) {
				console.log("[memory-search] 索引由旧适配器写入，重建一次以对齐当前表面折叠规则");
				const ok = await this.rebuildAll();
				this.started = ok;
				if (ok) this.recordAdapterVersion();
				if (!ok) console.warn("[memory-search] 升级重建未完成（等待后续探针重试）");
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
	*  1. 优先 sessionPersistence.open(id, 'read') + handle.read(0)（DSH 0.2.2 的
	*     句柄式存储读；detached 物理后缀读，历史持久化会话全量日志一次到手，
	*     成本最低）；读完必须 close 释放句柄；
	*  2. 为空（活的会话尚无持久化日志）→ 回退 sessionQuery.readSession
	*     （live-preferred，含未持久化尾部；仅对少量活跃会话触发）；
	*  3. 仍失败 → 锚点 null（可搜索不跳转，不致命）。
	*/
	async loadRawEvents(sessionId) {
		const persistence = this.persistenceService();
		if (persistence !== void 0) try {
			const events = await readPersistedEvents(persistence, sessionId, 0);
			if (events.length > 0) return events;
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
	* Fast rebuild: one persistence read (handle open+read / readSession). Surface is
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
				await upsertRecordsCooperatively(this.index, records, [sessionId]);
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
			if (!this.closed && !this.disposedSessions.has(sessionId)) await this.flushPending();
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
			const boundedText = boundIndexText(text, event.type);
			bucket.records.push({
				sessionId,
				seq,
				type: event.type,
				time: typeof event.time === "number" && Number.isFinite(event.time) ? event.time : Date.now(),
				surface: "current",
				text: boundedText.text,
				textTruncated: boundedText.truncated,
				anchorKey: anchorKeyFor(event)
			});
			bucket.textChars += boundedText.text.length;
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
			this.runBackground("flush pending", () => this.flushPending());
		}, DEBOUNCE_MS);
	}
	async flushPending() {
		if (this.closed) return;
		for (const [sessionId, batch] of this.pendingEvents) {
			if (this.rebuildingSessions.has(sessionId)) continue;
			this.pendingEvents.delete(sessionId);
			try {
				if (batch.records.length > 0) await upsertRecordsCooperatively(this.index, batch.records);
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
					events = await readPersistedEvents(persistence, sessionId, row.maxSeq + 1);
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
						await upsertRecordsCooperatively(this.index, records);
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
		const limit = typeof payload.limit === "number" && Number.isFinite(payload.limit) && payload.limit > 0 ? Math.min(Math.floor(payload.limit), 200) : 100;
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
				storageBytes: status.storageBytes ?? null,
				storageLimitBytes: status.storageLimitBytes ?? null,
				prunedDocs: status.prunedDocs ?? 0,
				coverageSince: status.coverageSince ?? null,
				rebuildCurrent: this.rebuildProgress?.current ?? null,
				rebuildTotal: this.rebuildProgress?.total ?? null,
				dbPath: this.dbPath,
				defaultDbPath: defaultIndexDbPath()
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
	async setDbPath(request) {
		try {
			if (this.closed) return {
				ok: false,
				error: {
					code: "E_NOT_READY",
					message: "索引服务已关闭"
				}
			};
			if (this.building || this.rebuildingAll || this.starting || this.reconciling) return {
				ok: false,
				error: {
					code: "E_BUSY",
					message: "索引正在构建，请稍后再改路径"
				}
			};
			const raw = request !== null && typeof request === "object" ? request.path : request;
			if (typeof raw !== "string") return {
				ok: false,
				error: {
					code: "E_INVALID",
					message: "请提供路径"
				}
			};
			const normalized = normalizeUserDbPath(raw);
			if (!normalized.ok) return {
				ok: false,
				error: {
					code: "E_INVALID",
					message: normalized.error
				}
			};
			if (normalized.path === this.dbPath) return {
				ok: true,
				dbPath: this.dbPath,
				started: false,
				unchanged: true,
				moved: false
			};
			const prepared = ensureIndexDbDirectory(normalized.path);
			if (!prepared.ok) return {
				ok: false,
				error: {
					code: "E_IO",
					message: `无法创建目录: ${prepared.error}`
				}
			};
			const previousPath = this.dbPath;
			const previousIndex = this.index;
			const wasDegraded = previousIndex.degraded;
			let previousDocs = 0;
			let previousSessions = 0;
			try {
				const previousStatus = previousIndex.status();
				previousDocs = previousStatus.indexedDocs;
				previousSessions = previousStatus.indexedSessions;
			} catch {}
			if (this.flushTimer !== null) {
				clearTimeout(this.flushTimer);
				this.flushTimer = null;
			}
			this.pendingEvents.clear();
			try {
				previousIndex.optimize();
			} catch {}
			try {
				previousIndex.close();
			} catch {}
			const copied = copyIndexDatabase(previousPath, normalized.path);
			if (!copied.ok) {
				this.index = createSearchIndex({ dbPath: previousPath });
				this.started = false;
				this.starting = false;
				this.runBackground("startup after failed db copy", () => this.startup());
				return {
					ok: false,
					error: {
						code: "E_IO",
						message: `无法复制索引: ${copied.error}`
					}
				};
			}
			const next = createSearchIndex({ dbPath: normalized.path });
			const nextStatus = next.status();
			const destMissing = !wasDegraded && previousDocs > 0 && !next.degraded ? nextStatus.indexedDocs !== previousDocs || nextStatus.indexedSessions !== previousSessions : false;
			if (next.degraded && !wasDegraded || destMissing) {
				try {
					next.close();
				} catch {}
				this.index = createSearchIndex({ dbPath: previousPath });
				this.started = false;
				this.starting = false;
				this.runBackground("startup after failed db move", () => this.startup());
				return {
					ok: false,
					error: {
						code: "E_IO",
						message: destMissing ? "新路径的索引文件无法使用（文档数不一致），已保持原位置" : "无法在该路径打开索引，已保持原位置"
					}
				};
			}
			try {
				writePersistedDbPath(normalized.path);
			} catch (error) {
				try {
					next.close();
				} catch {}
				this.index = createSearchIndex({ dbPath: previousPath });
				this.started = false;
				this.starting = false;
				this.runBackground("startup after failed db persist", () => this.startup());
				return {
					ok: false,
					error: {
						code: "E_IO",
						message: error instanceof Error ? error.message : String(error)
					}
				};
			}
			if (!sameIndexPath(resolveIndexDbPath(), normalized.path) || !wasDegraded && previousDocs > 0 && !indexDatabaseFileExists(normalized.path)) {
				try {
					writePersistedDbPath(previousPath);
				} catch {}
				try {
					next.close();
				} catch {}
				this.index = createSearchIndex({ dbPath: previousPath });
				this.started = false;
				this.starting = false;
				this.runBackground("startup after db path resolve mismatch", () => this.startup());
				return {
					ok: false,
					error: {
						code: "E_IO",
						message: "新路径写入后无法解析到该位置，已保持原文件"
					}
				};
			}
			let moved = false;
			if (!sameIndexPath(previousPath, normalized.path)) {
				moved = copied.copied;
				const leftovers = removeIndexDatabaseFiles(previousPath);
				if (leftovers.length > 0) console.warn(`[memory-search] 索引已可用，但旧文件删除未完成: ${leftovers.join(", ")}`);
			}
			this.dbPath = normalized.path;
			this.index = next;
			this.started = false;
			this.starting = false;
			this.runBackground("startup after db path change", () => this.startup());
			return {
				ok: true,
				dbPath: this.dbPath,
				started: true,
				unchanged: false,
				moved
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
applyRemoteMark("setDbPath", "setDbPath");
function apply(ctx, config = {}) {
	new MemorySearchRemoteService(ctx, config);
}
export { apply, applyParentTitles, applyTitleObservations, createSearchIndex, inject, name, partitionListedSessions, reindexConcurrency, upgradeTitlesWith, upsertRecordsCooperatively };
