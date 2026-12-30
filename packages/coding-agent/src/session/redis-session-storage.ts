import { toError } from "@oh-my-pi/pi-utils";
import { mapWithConcurrencyLimitAllSettled } from "../task/parallel";
import {
	emptyReadCover,
	IndexedSessionStorage,
	type SessionCoverItem,
	type SessionStorageBackend,
	type SessionStorageBackendScope,
	type SessionStorageChunk,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
	type SessionStorageStoredWindow,
	type SessionStorageWindowRead,
	type SessionStoredCover,
} from "./indexed-session-storage";
import { UNVERSIONED } from "./redis-window-generation";
import { decodeSpendSummary, encodeSpendSummary, type SessionSpend, SPEND_SUMMARY_CHARS } from "./session-spend";
import { STALE_STAGING_MS, utf8Parts } from "./session-staging";
import {
	canonicalSessionIdPrefixEnd,
	isCanonicalSessionIdPrefix,
	MAX_SESSION_HEADER_NESTING,
	MAX_STORED_SESSION_ID_CHARS,
	SESSION_HEADER_PREFIX_BYTES,
	type SessionAncestorCondition,
	type SessionBodyFingerprint,
	SessionReadConflictError,
	SessionStoredBytesNotUtf8Error,
	SessionCaptureReservedError,
	SessionWriteConflictError,
	sessionIdRowKey,
	storedSessionId,
} from "./session-storage";
import { eexist, enoent } from "./session-storage-errors";
import type { SessionTitleUpdate } from "./session-title-slot";

/**
 * Minimal subset of the `bun:redis` `RedisClient` surface used by
 * {@link RedisSessionStorage}. Keeping the contract narrow (and accepting any
 * client that conforms) lets callers swap in test doubles or shared clients
 * without dragging the entire Bun typings into this module.
 */
export interface RedisSessionStorageClient {
	send(command: string, args: string[]): Promise<unknown>;
	get(key: string): Promise<string | null>;
	getrange(key: string, start: number, end: number): Promise<string>;
	strlen(key: string): Promise<number>;
	set(key: string, value: string): Promise<unknown>;
	append(key: string, value: string): Promise<number>;
	scan(cursor: string, ...args: string[]): Promise<[string, string[]]>;
	hgetall(key: string): Promise<Record<string, string>>;
}

export interface RedisSessionStorageOptions {
	/** A connected `bun:redis` RedisClient (or any compatible adapter). */
	client: RedisSessionStorageClient;
	/**
	 * Key prefix applied to every Redis key this storage owns. Default `omp:sessions:`.
	 * Trailing colon is preserved verbatim — set to a project-scoped prefix to share
	 * one Redis instance between multiple agents.
	 */
	prefix?: string;
	/**
	 * Maximum number of keys returned per SCAN batch when warming the metadata index.
	 * Default 500.
	 */
	scanCount?: number;
	/**
	 * How long a journal-ns capture reservation this store makes lives on the server's clock (`expiryMs`), and how
	 * often the store renews it (`heartbeatMs`); see `CAPTURE_SCRIPT`. Default 30 s and 10 s, the SQL lease's.
	 */
	captureLease?: { expiryMs: number; heartbeatMs: number };
}

/** A write script's first reply item when a live capture reservation holds a path it would end (see `CAPTURED`). */
const CAPTURED_REPLY = -2;

/** What a journal-ns tree script answers (see `TREE_CAS_SCRIPT` and `COMMIT_MUTATION_SCRIPT`). */
export type RedisTreeReply =
	| {
			readonly kind: "ok";
			readonly trees: readonly string[];
			readonly receipts: readonly string[];
			/** A mutation commit: the body's byte length after it. */
			readonly length?: number;
	  }
	| { readonly kind: "undeclared"; readonly keys: readonly string[] }
	/** `expected` and `found` are stamps: `<revision>`, or `<revision>\n<tree ID>\n<root incarnation>`. */
	| { readonly kind: "stale"; readonly key: string; readonly expected: string; readonly found: string }
	/** A cancelled slot's receipt hash records a publication (`TREE_CAS_SCRIPT`). */
	| { readonly kind: "published"; readonly key: string }
	| { readonly kind: "moved" };

/** A journal-ns tree script's call: its writes, and the keys a pending intent named that it declares too. */
export interface RedisTreeCas {
	readonly operationId: string;
	/**
	 * Each record's expected stamp (`<revision>`, or `<revision>\n<tree ID>\n<root incarnation>` to compare the tree
	 * too; "-1": read only) and next record ("" deletes it, "=" keeps it).
	 */
	readonly trees: readonly { readonly rootKey: string; readonly expected: string; readonly next: string }[];
	/** Each child slot's next capability state ("" keeps it), and whether its receipt must record no publication. */
	readonly receipts: readonly { readonly key: string; readonly next: string; readonly unpublished: boolean }[];
	readonly extra: readonly string[];
}

/** A managed child's (or a standalone key's) body mutation as one script (see `COMMIT_MUTATION_SCRIPT`). */
export interface RedisTreeMutation {
	readonly path: string;
	readonly line: string;
	/** Each enclosing record's expected stamp as the L1 check read it (see {@link RedisTreeCas}). */
	readonly chain: readonly { readonly rootKey: string; readonly expected: string }[];
	readonly tree?: { readonly rootKey: string; readonly expected: string; readonly next: string };
	/** The child's capability state as the L1 check read it ("" for none). */
	readonly capability: string;
	readonly predecessor: { readonly length: number; readonly generation: string };
	readonly mutationId: string;
	readonly receipt: string;
	/** The capability state to record ("" for none). */
	readonly admitted: string;
	readonly extra: readonly string[];
}

/**
 * What `RedisSessionStorageBackend.journalNs()` hands the tree ledger's Redis adapter (`journal-ns/tree/redis-store.ts`):
 * the namespace and the tree scripts. Keys: `<prefix>tree:<root key>` (a record), `<prefix>receipt:<key>` (a hash of
 * `pending`, `settled` and `capability`), `<prefix>retained:<id>` and `<prefix>retained-refs:<id>`, and the hash
 * `<prefix>tree-intents` of the pending writes of each multi-key script.
 */
export interface RedisTreeBackend {
	readonly kind: "redis";
	readonly namespace: { readonly kind: "redis"; readonly database: string; readonly prefix: string };
	treeKey(rootKey: string): string;
	treeCas(input: RedisTreeCas): Promise<RedisTreeReply>;
	/**
	 * Write a retained object, only when its key is new. With `capture`, C1.1: the reservation `token` of `path` must
	 * still be held unexpired and the source must still have its key, both read in the same script as the write.
	 * The script's own answer: "ok", "exists" (a key already there), "lost" (the reservation) or "gone" (the source).
	 */
	retainedPut(
		objectId: string,
		meta: string,
		text: string,
		capture?: { readonly path: string; readonly token: string },
	): Promise<string>;
	retainedRead(objectId: string): Promise<{ readonly meta: string; readonly text: string } | undefined>;
	retainedRef(objectId: string, op: "add" | "remove" | "retire", meta: string, holder: string): Promise<string[]>;
	/** The body at `path` and its write generation, the generation read first (a write between makes them disagree). */
	bodyWithGeneration(path: string): Promise<{ readonly text: string; readonly generation: string } | undefined>;
	commitMutation(input: RedisTreeMutation, mtimeMs: number): Promise<RedisTreeReply>;
	receipt(path: string): Promise<{ readonly pending?: string; readonly settled?: string }>;
	/**
	 * C1.1: record a capture reservation of `path` (see `CAPTURE_SCRIPT`), renewed each heartbeat until
	 * `releaseCapture`. A delete, rename, full write or title edit of the path then refuses with
	 * {@link SessionCaptureReservedError}; a store that stopped renews nothing, so its reservations expire.
	 */
	reserveCapture(path: string): Promise<string>;
	releaseCapture(token: string): Promise<void>;
	/** C1.1: false once a renewal found `token`'s reservation expired; true while the store still holds it. */
	captureHeld(token: string): boolean;
}

let treeFault = "";

/** Tests only: make every tree script fail at `step` (after the writes before it) until it is cleared. */
export function __setRedisTreeFaultForTests(step: string | undefined): void {
	treeFault = step ?? "";
}

/** A tree script's reply as {@link RedisTreeReply}; `trees` and `receipts` are the counts an "ok" reply holds. */
function treeReply(reply: unknown, trees: number, receipts: number): RedisTreeReply {
	if (!Array.isArray(reply)) throw new Error(`a tree script answered ${JSON.stringify(reply)}`);
	const [kind, ...rest] = reply.map(item => (item === null || item === false ? "" : String(item)));
	switch (kind) {
		case "ok":
			return trees + receipts > 0 || rest.length === 0
				? { kind, trees: rest.slice(0, trees), receipts: rest.slice(trees, trees + receipts) }
				: { kind, trees: [], receipts: [], length: Number(rest[0]) };
		case "undeclared":
			return { kind, keys: rest };
		case "stale":
			return { kind, key: rest[0] ?? "", expected: rest[1] ?? "", found: rest[2] ?? "" };
		case "published":
			return { kind, key: rest[0] ?? "" };
		case "moved":
			return { kind };
		default:
			throw new Error(`a tree script answered ${JSON.stringify(reply)}`);
	}
}

const DEFAULT_PREFIX = "omp:sessions:";
const DEFAULT_SCAN_COUNT = 500;
/** Bytes of each part a streamed full write appends to its staging key. */
const STAGING_PART_BYTES = 1024 * 1024;
/** Most bytes one window of a chunked read (`readChunks`) fetches. */
const READ_WINDOW_BYTES = 1024 * 1024;
/**
 * The refusal Redis gives when this user may not access a key a command
 * declares, before it runs the command: Redis 7 and later, then Redis 6. A
 * script that Redis refused so ran none of its commands. A command inside a
 * running script reports an ACL failure in another form (`ERR ACL failure in
 * script…`, or on Redis 6 `ERR Error running script…`), which never matches.
 */
const KEY_REFUSAL =
	/^NOPERM (No permissions to access a key|this user has no permissions to access one of the keys used as arguments)$/;
/** Redis 6's reply to `EVAL_RO`, a command Redis 7 added. */
const NO_EVAL_RO = /^ERR unknown command [`']EVAL_RO[`']/i;

/**
 * Whether Redis refused this user `command` itself before running it: `NOPERM … permissions to run the
 * '<command>' command` (Redis 6 adds "or its subcommand"). A command that a running script calls is refused
 * in another form (see {@link KEY_REFUSAL}), or under its own name.
 */
function commandRefused(message: string, command: string): boolean {
	return (
		message.startsWith("NOPERM ") &&
		message.toLowerCase().includes(`permissions to run the '${command.toLowerCase()}' command`)
	);
}

/** Whether Redis refused `command`, or a key it declares, before running it: the script ran none of its commands. */
function refusedAtDispatch(error: unknown, command: string): boolean {
	const message = toError(error).message;
	return KEY_REFUSAL.test(message) || commandRefused(message, command);
}

// The operator's mark of a prefix's path index, `<prefix>path-index`: absent
// while the index is off, `filling:<token>` while the enabling step with that
// token fills it, `done:<token>` once that step recorded its fill. Every
// script that writes a file takes the base's keys first and, from a client
// whose user may access them (see `#write`), the derived keys (the id rows, the
// path set and the size hash) and the mark last. Each script reads the mark
// itself before its first write: while it is absent, and from a client that
// passes only the base's keys, it writes only the base's keys, as a build
// without the index does; while the prefix is filling or done it keeps every
// derived key in the same script. Its reply ends with 1 when it found the mark
// (filling or done), else 0: the mark the client last saw (`#indexSeen`). A
// read trusts the derived keys only where the mark reads `done:` in the same
// script. A mark of another type fails the script's GET, before any write.
function indexMode(baseKeys: number, keyCount = "#KEYS"): string {
	return `local INDEXED = false
if ${keyCount} > ${baseKeys} then
	local mark = redis.call("GET", KEYS[${keyCount}])
	INDEXED = mark ~= false
end`;
}

/** Whether the mark in KEYS[n] reads `done:`: the test of a read that trusts the derived keys. */
function indexDone(n: number): string {
	return `local function index_done()
	local mark = redis.call("GET", KEYS[${n}])
	return mark ~= false and string.sub(mark, 1, 5) == "done:"
end`;
}

// The id rows: the hash `<prefix>ids` maps each stored file whose header names
// a session id to that id; `<prefix>id:<id>` is a score-zero sorted set of
// that id's paths, and the sorted set `<prefix>id:` holds every id that has a
// path, in byte order. While the prefix is filling or enabled, every script
// that writes a file checks each actual metadata/index command and key type
// before its first write, runs its native file command first, and then
// publishes every row in the same script.
//
// Permission preflights. Redis 7 and later check each actual command/key tuple
// with `redis.acl_check_cmd`. Redis 6 has no dry-run call; its first-argument
// ACL rules check the actual key, so a probe there runs that command on the
// actual key and writes nothing: HSET and ZADD with valid arity and invalid
// syntax (they fail their own syntax check after the ACL check, before they
// read the key), and HDEL and ZREM of a field or member proven absent. A probe
// name is ordinary data, never reserved: it starts at `<probe base>:permission-probe`
// and takes another "." while a read proves nothing about its absence. Each
// absence proof reads only what the operation reads anyway (HGET of the hash,
// ZSCORE of the path set), or reads nothing:
// - a hash field: HGET of that hash;
// - a path-set member: ZSCORE of the path set (`may_paths` reads it too);
// - a member of `<prefix>id:<id>`: HGET of the id hash, by invariant I1;
// - a member of the id order: none, by invariant I2.
// Invariants of a filling or enabled prefix, given the enabling precondition
// in docs/session.md (only this build writes it, the enabling step began from
// no derived key, and no other client writes the derived keys): I1, a path is a member of
// `<prefix>id:<id>` exactly when the id hash maps it to that id; I2, every id
// in the id order is a stored id key (`sessionIdKey`, Lua `string.lower`),
// which has no ASCII capital letter; I3, an id is in the id order exactly when
// its sorted set has a member. Each script keeps them, since it publishes the
// id hash, the per-id sorted sets and the id order together, after every
// preflight passed. ZCARD of a per-id key reads its type and member count.
function idRows(probeBase: string): string {
	return `local PROBE = ${probeBase} .. ":permission-probe"
local checked = {}
local function first(command, key)
	local keys = checked[command]
	if not keys then
		keys = {}
		checked[command] = keys
	end
	if keys[key] then return false end
	keys[key] = true
	return true
end
local function syntax_refused(probe, expected)
	if type(probe) ~= "table" or not probe.err or
		not string.find(string.lower(probe.err), expected, 1, true) then
		error(type(probe) == "table" and probe.err or "Unexpected permission probe reply")
	end
end
local function removal_probe(command, key, absent)
	local probe = redis.pcall(command, key, absent)
	if type(probe) == "table" and probe.err then error(probe.err) end
end
local function acl(command, ...)
	if not redis.acl_check_cmd(command, ...) then
		error({err = "NOPERM this user has no permissions to run the '" .. command .. "' command this script runs"})
	end
end
local function may(command, ...)
	if redis.acl_check_cmd then return acl(command, ...) end
	local key = ...
	if command == "HSET" then
		if first(command, key) then syntax_refused(redis.pcall("HSET", key, "", "", ""), "wrong number of arg") end
	elseif command == "ZADD" then
		if first(command, key) then syntax_refused(redis.pcall("ZADD", key, "NX", "XX", 0, ""), "xx and nx options") end
	elseif command == "HDEL" then
		if first(command, key) then
			local field = PROBE
			while redis.call("HGET", key, field) do field = field .. "." end
			removal_probe("HDEL", key, field)
		end
	elseif command == "ZREM" then
		error("A ZREM preflight needs its absence proof")
	end
end
local function may_zrem(key, member, candidate, absent)
	if redis.acl_check_cmd then return acl("ZREM", key, member) end
	if not first("ZREM", key) then return end
	while not absent(candidate) do candidate = candidate .. "." end
	removal_probe("ZREM", key, candidate)
end
local function may_zrem_path(paths, path)
	may_zrem(paths, path, PROBE, function(member) return not redis.call("ZSCORE", paths, member) end)
end
local id_counts = {}
local function plan_member(ids, order, id, path, present)
	local key = order .. id
	local state = id_counts[key]
	if not state then
		state = {order = order, id = id, count = redis.call("ZCARD", key), members = {}}
		id_counts[key] = state
	end
	local before = state.members[path]
	if before == nil then before = redis.call("HGET", ids, path) == id end
	if before ~= present then state.count = state.count + (present and 1 or -1) end
	state.members[path] = present
end
local function may_unlist(ids, order, path, id)
	may_zrem(order .. id, path, PROBE, function(member) return redis.call("HGET", ids, member) ~= id end)
	plan_member(ids, order, id, path, false)
end
local function ids_ready()
	for _, state in pairs(id_counts) do
		if state.count == 0 then
			may_zrem(state.order, state.id, "ID-ORDER-PERMISSION-PROBE", function(member)
				return string.find(member, "%u") ~= nil
			end)
		end
	end
end
local function id_read(ids, order, path, id)
	if not INDEXED then return false end
	local old = redis.call("HGET", ids, path)
	redis.call("ZCARD", order)
	if old == id or (not old and id == "") then return old end
	if id ~= "" then
		may("HSET", ids, path, id)
		may("ZADD", order, "0", id)
		may("ZADD", order .. id, "0", path)
		plan_member(ids, order, id, path, true)
	else
		may("HDEL", ids, path)
	end
	if old then may_unlist(ids, order, path, old) end
	return old
end
local function id_offer(order, path, old, id)
	if not INDEXED or id == "" or old == id then return end
	redis.call("ZADD", order .. id, 0, path)
	redis.call("ZADD", order, 0, id)
end
local function id_unlist(order, path, id)
	if not INDEXED then return end
	redis.call("ZREM", order .. id, path)
	if redis.call("ZCARD", order .. id) == 0 then redis.call("ZREM", order, id) end
end
local function id_settle(ids, order, path, old, id)
	if not INDEXED or old == id or (not old and id == "") then return end
	if id == "" then
		redis.call("HDEL", ids, path)
	else
		redis.call("HSET", ids, path, id)
	end
	if old then id_unlist(order, path, old) end
end`;
}

// The caller preflighted every command and key in publish. Complete this
// idempotent publication after a native file mutation: Lua keeps earlier writes
// on error. Never repeat SET, APPEND or RENAME or require an undo grant. A fill
// uses the same completion for its preflighted rows, without changing any file.
// The original error still reaches the caller. Unmarked writes, appends, moves
// and unlinks pass legacy: their metadata publication runs once, in the base's
// command order, and a failure keeps exactly the base's earlier writes.
const COMPLETE_WRITE = `local function complete_write(publish, legacy)
	if legacy then return publish() end
	local ok, err = pcall(publish)
	if not ok then
		publish()
		error(err)
	end
end`;

// The path index: the sorted set `<prefix>paths` holds every stored file's
// path (score 0, so it orders by bytes, and a directory is one bounded
// `ZRANGEBYLEX`), and the hash `<prefix>sizes` each path's byte length. The
// scripts that write a file keep both, in the script that changes its bytes:
// a full write, the swap of a staged one and an append, a move and a delete;
// the enabling step's fill gives them the files written before (FILL_INDEX_SCRIPT).
// `may_paths` checks actual-key type/ACL permissions before any publication.
// `path_offer` and `path_settle` run after the native file mutation, in that
// same script, after every index and metadata command passed its preflight.
const PATH_INDEX = `local function may_paths(paths, sizes, path)
	if not INDEXED then
		return
	end
	may("ZADD", paths, "0", path)
	may("HSET", sizes, path, "")
	may("HDEL", sizes, path)
	redis.call("ZSCORE", paths, path)
	redis.call("HGET", sizes, path)
end
local function path_offer(paths, sizes, path)
	if not INDEXED then
		return
	end
	redis.call("ZADD", paths, 0, path)
	redis.call("HDEL", sizes, path)
end
local function path_settle(sizes, path, size)
	if not INDEXED then
		return
	end
	redis.call("HSET", sizes, path, size)
end`;

// The session header a script reads, by the rule `storedSessionHeader`
// gives: `header_line` gives the header line of `head` (its first line, or
// its second past a title slot line, which `title_slot` tells as
// `parseTitleSlotLine` does), or nil when `head` holds no whole one; its
// caller passes at most the first SESSION_HEADER_PREFIX_BYTES bytes, the
// window every store measures in bytes. `header_id` gives the id that line
// names, folded as `sessionIdKey` folds it (Redis's `string.lower` folds ASCII
// alone), or "" for none and for one that gets no row (`sessionIdRowKey`):
// empty, longer than MAX_STORED_SESSION_ID_CHARS UTF-16 units, or holding a
// U+0000 or a lone surrogate. `decode_line` decodes a line as `JSON.parse`
// does, or gives nil where it would throw, and nil too for a line nested more
// than MAX_SESSION_HEADER_NESTING levels, which gets no row on any store.
// `cjson` takes what `JSON.parse` refuses (`NaN`, `Infinity`, hex numbers,
// `1.`, `01`, a raw control character in a string, and anything after a raw
// NUL, where it stops reading), and refuses a lone surrogate escape, which
// `JSON.parse` takes. Its `decode_invalid_numbers(false)` turns away only some
// of those, and changes the setting of every script on the server for as long
// as it runs, so the line is read first: outside a string every byte must be
// JSON's whitespace (space, tab, CR, LF), a bracket, a brace, a colon, a comma,
// or part of a word that is `true`, `false`, `null` or a JSON number
// (`json_word`); a string holds no byte below 0x20; the brackets and braces
// open count the nesting. Each lone surrogate escape becomes a "\\u0000"
// escape, so the title slot's text never keeps the header from its row, and
// an id that held one holds a U+0000, which gets no row.
const HEADER = `local function surrogate(line, at)
	local escape = string.sub(line, at, at + 5)
	if string.find(escape, "^\\\\u[dD][89abAB]%x%x$") then
		return 1
	elseif string.find(escape, "^\\\\u[dD][c-fC-F]%x%x$") then
		return 2
	end
	return 0
end
local function json_word(word)
	if word == "true" or word == "false" or word == "null" then
		return true
	end
	local int = string.match(word, "^%-?%d+")
	if not int or string.find(int, "^%-?0%d") then
		return false
	end
	local rest = string.sub(word, #int + 1)
	local frac = string.match(rest, "^%.%d+")
	if frac then
		rest = string.sub(rest, #frac + 1)
	end
	local exp = string.match(rest, "^[eE][%+%-]?%d+")
	if exp then
		rest = string.sub(rest, #exp + 1)
	end
	return rest == ""
end
local function decode_line(line)
	local out = {}
	local from = 1
	local at = 1
	local depth = 0
	local size = #line
	while at <= size do
		local byte = string.byte(line, at)
		if byte == 34 then
			at = at + 1
			while true do
				byte = string.byte(line, at)
				if not byte or byte < 32 then
					return nil
				elseif byte == 34 then
					break
				elseif byte == 92 then
					local kind = surrogate(line, at)
					if kind == 1 and surrogate(line, at + 6) == 2 then
						at = at + 12
					elseif kind ~= 0 then
						out[#out + 1] = string.sub(line, from, at - 1)
						out[#out + 1] = "\\\\u0000"
						at = at + 6
						from = at
					else
						at = at + 2
					end
				else
					at = at + 1
				end
			end
			at = at + 1
		else
			local word = string.match(line, "^[%w%.%+%-]+", at)
			if word then
				if not json_word(word) then
					return nil
				end
				at = at + #word
			elseif byte == 91 or byte == 123 then
				depth = depth + 1
				if depth > ${MAX_SESSION_HEADER_NESTING} then
					return nil
				end
				at = at + 1
			elseif byte == 93 or byte == 125 then
				depth = depth - 1
				at = at + 1
			elseif byte == 44 or byte == 58 or byte == 32 or byte == 9 or byte == 10 or byte == 13 then
				at = at + 1
			else
				return nil
			end
		end
	end
	if from > 1 then
		out[#out + 1] = string.sub(line, from)
		line = table.concat(out)
	end
	local ok, entry = pcall(cjson.decode, line)
	if ok then
		return entry
	end
	return nil
end
local function title_slot(line)
	local entry = decode_line(line)
	return type(entry) == "table" and entry.type == "title" and entry.v == 1
		and type(entry.title) == "string" and type(entry.updatedAt) == "string" and type(entry.pad) == "string"
		and (entry.source == nil or entry.source == "auto" or entry.source == "user")
end
local function header_line(head)
	local first = string.find(head, "\\n", 1, true)
	if not first then
		return nil
	end
	local line = string.sub(head, 1, first - 1)
	if not title_slot(line) then
		return line
	end
	local second = string.find(head, "\\n", first + 1, true)
	if not second then
		return nil
	end
	return string.sub(head, first + 1, second - 1)
end
local function header_id(line)
	local entry = decode_line(line)
	if type(entry) ~= "table" or entry.type ~= "session" or type(entry.id) ~= "string" then
		return ""
	end
	if string.find(entry.id, "\\0", 1, true) then
		return ""
	end
	local units = 0
	for i = 1, #entry.id do
		local byte = string.byte(entry.id, i)
		if byte < 128 or byte >= 192 then
			units = units + (byte >= 240 and 2 or 1)
		end
	end
	if units > ${MAX_STORED_SESSION_ID_CHARS} then
		return ""
	end
	return string.lower(entry.id)
end`;

// The spend summary a writer publishes with a write of its journal (session-spend.ts), kept in the generation hash,
// a base key every write script writes, under the field SPEND .. path (a path holds no NUL, so no path's own field
// is one): `<summary> <the generation value the write gave the path>`. A write given one sets it as its last write.
// A whole write also deletes the path's field just before it changes the bytes, after every check that can refuse
// it; an append given none leaves it, the length it adds unbinding it. A title update and a move carry a bound field
// to the generation they give; a delete deletes it. A field is bound while its summary decodes, its size is the
// key's length, its generation value is the one the generation hash holds, and that value's mtime is the one the
// meta hash holds (`bound_spend`, and `readSpend` by the same rule). So a script that fails after its APPEND or SET
// leaves no field bound to the bytes it stored, and a write by a build that keeps no field changes the length, the
// mtime or the generation, unless a build without generations sets bytes of the same length and the very mtime
// recorded.
const SPEND_FIELD = `local SPEND = string.char(0) .. "spend" .. string.char(0)`;

// C1.1: the journal-ns capture reservations of a path are the field CAPT .. path of the generation hash, a JSON object
// of each reservation's token and its expiry in milliseconds of the server's clock, which the store that made it
// renews each heartbeat (CAPTURE_SCRIPT). `captured` is true while one has not expired; a value it cannot read holds
// too. A delete, a rename, a full write and a title edit of a path check it in their own script, before their first
// write, and write nothing when it is true.
const CAPTURED = `local CAPT = string.char(0) .. "capt" .. string.char(0)
local function server_ms()
	local now = redis.call("TIME")
	return tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
end
local function captured(generation, path)
	local raw = redis.call("HGET", generation, CAPT .. path)
	if not raw then return false end
	local ok, held = pcall(cjson.decode, raw)
	if not ok or type(held) ~= "table" then return true end
	local now = server_ms()
	for _, expires in pairs(held) do
		if not tonumber(expires) or tonumber(expires) > now then return true end
	end
	return false
end`;

// KEYS[1] is the generation hash; ARGV the operation ("reserve", "renew" or "release"), the path, the token and the
// expiry in milliseconds. A reservation, and a renewal of a token still held, set the token's expiry to the server's
// clock plus that expiry; a release removes the token. Each drops the expired ones, and the field once none is left.
// Returns 1, or 0 for a renewal of a token no longer held (it expired), which writes nothing.
const CAPTURE_SCRIPT = `-- OMP_CAPTURE
${CAPTURED}
local field = CAPT .. ARGV[2]
local held = {}
local raw = redis.call("HGET", KEYS[1], field)
if raw then
	local ok, decoded = pcall(cjson.decode, raw)
	if ok and type(decoded) == "table" then held = decoded end
end
local now = server_ms()
local kept = {}
local count = 0
for token, expires in pairs(held) do
	if tonumber(expires) and tonumber(expires) > now then
		kept[token] = tonumber(expires)
		count = count + 1
	end
end
if ARGV[1] == "renew" and not kept[ARGV[3]] then return 0 end
if ARGV[1] == "release" then
	if kept[ARGV[3]] then count = count - 1 end
	kept[ARGV[3]] = nil
else
	if not kept[ARGV[3]] then count = count + 1 end
	kept[ARGV[3]] = now + tonumber(ARGV[4])
end
if count == 0 then
	redis.call("HDEL", KEYS[1], field)
else
	redis.call("HSET", KEYS[1], field, cjson.encode(kept))
end
return 1`;

// `bound_spend` gives the summary text of the spend field (SPEND_FIELD) of `path` while it is bound, else nil:
// `file` is the path's file key, `meta` the meta hash and `generation` the generation hash. It only reads them, its
// STRLEN through `redis.pcall`, so a key of another type leaves the field unbound instead of failing the script.
const BOUND_SPEND = `${SPEND_FIELD}
local SPEND_TEXT = "^(s1:" .. string.rep("[0-9a-f]", 16) .. ":(" .. string.rep("[0-9a-f]", 12) .. ")) (.+)$"
local function bound_spend(file, meta, generation, path)
	local field = redis.call("HGET", generation, SPEND .. path)
	if not field then return nil end
	local summary, size, value = string.match(field, SPEND_TEXT)
	if not summary or value ~= redis.call("HGET", generation, path) then return nil end
	if string.match(value, "^%S+ (.*)$") ~= redis.call("HGET", meta, path) then return nil end
	if redis.pcall("STRLEN", file) ~= tonumber(size, 16) then return nil end
	return summary
end`;

// Every script that writes a session's mtime keeps its write generation, the
// value `<token> <mtime>` under its path in the generation hash: a full write
// or a move gives it the new token its caller passes, an append or a title
// update keeps the token (see HELD_TOKEN), and a delete removes it. A
// chunked read compares the generation at each window (READ_WINDOW_SCRIPT).
//
// KEYS[1] is the file key, KEYS[2] the meta hash, KEYS[3] the title hash,
// KEYS[4] the generation hash, KEYS[5] the id hash, KEYS[6] the id order
// (see idRows), KEYS[7] the path set and KEYS[8] the size hash (see
// PATH_INDEX); ARGV the content, the session's path, its mtime, "1" with its
// title metadata (else "0" and ""), the size the write expects the key to have
// ("" for any, -1 for none), the new generation's token, the id the content's
// header names ("" for none), the spend summary ("" for none; see
// SPEND_FIELD), then the optional previous body's digest and title metadata.
// Further KEYS are ancestor file keys, one per ARGV group of path, length,
// digest and title metadata. The script compares them before writing the
// descendant. On success it returns {1, length, index mark} (see indexMode). A
// failed comparison writes nothing and returns {0, size or -1, index mark},
// with a one-based ancestor index inserted before the mark when an ancestor
// changed. On a filling or enabled prefix every actual metadata/index type and
// command is checked before SET. An unmarked prefix keeps the base's hash reads
// and SET/metadata order, including errors.
const WRITE_FULL_SCRIPT = `-- OMP_WRITE_FULL
local ancestors = math.floor((#ARGV - 11) / 4)
local write_keys = #KEYS - ancestors
${indexMode(4, "write_keys")}
${idRows("KEYS[write_keys]")}
${COMPLETE_WRITE}
${PATH_INDEX}
${SPEND_FIELD}
${CAPTURED}
local function title_fields(raw)
	if raw == "" then return end
	local ok, value = pcall(cjson.decode, raw)
	if not ok or type(value) ~= "table" or type(value.updatedAt) ~= "string" or value.updatedAt == "" then
		return
	end
	local title = type(value.title) == "string" and value.title or nil
	local source = (value.source == "auto" or value.source == "user") and value.source or nil
	return value.updatedAt, title, source
end
local function same_title(raw, expected)
	if raw == expected then return true end
	local at, title, source = title_fields(raw)
	local expected_at, expected_title, expected_source = title_fields(expected)
	return at == expected_at and title == expected_title and source == expected_source
end
local expected = ARGV[6]
if expected ~= "" then
	local actual = -1
	if redis.call("EXISTS", KEYS[1]) == 1 then
		actual = redis.call("STRLEN", KEYS[1])
	end
	if actual ~= tonumber(expected) then
		return {0, actual, INDEXED and 1 or 0}
	end
	if ARGV[10] and ARGV[10] ~= "" then
		local body = redis.call("GET", KEYS[1])
		local title = redis.call("HGET", KEYS[3], ARGV[2]) or ""
		if not body or redis.sha1hex(body) ~= ARGV[10] or not same_title(title, ARGV[11]) then
			return {0, actual, INDEXED and 1 or 0}
		end
	end
end
for i = 1, ancestors do
	local at = 12 + (i - 1) * 4
	local body = redis.call("GET", KEYS[write_keys + i])
	local size = body and string.len(body) or -1
	if size ~= tonumber(ARGV[at + 1]) or redis.sha1hex(body) ~= ARGV[at + 2] or
		not same_title(redis.call("HGET", KEYS[3], ARGV[at]) or "", ARGV[at + 3]) then
		return {0, size, i, INDEXED and 1 or 0}
	end
end
if captured(KEYS[4], ARGV[2]) then
	return {${CAPTURED_REPLY}, 0, INDEXED and 1 or 0}
end
redis.call("HGET", KEYS[2], ARGV[2])
redis.call("HGET", KEYS[3], ARGV[2])
redis.call("HGET", KEYS[4], ARGV[2])
local spent = redis.call("HGET", KEYS[4], SPEND .. ARGV[2])
if INDEXED then
	may("SET", KEYS[1], "")
	may("HSET", KEYS[2], ARGV[2], ARGV[3])
	may(ARGV[4] == "1" and "HSET" or "HDEL", KEYS[3], ARGV[2], ARGV[5])
	may("HSET", KEYS[4], ARGV[2], ARGV[7] .. " " .. ARGV[3])
	if spent then may("HDEL", KEYS[4], SPEND .. ARGV[2]) end
	if ARGV[9] ~= "" then may("HSET", KEYS[4], SPEND .. ARGV[2], ARGV[9]) end
end
may_paths(KEYS[7], KEYS[8], ARGV[2])
local old = id_read(KEYS[5], KEYS[6], ARGV[2], ARGV[8])
ids_ready()
if spent then redis.call("HDEL", KEYS[4], SPEND .. ARGV[2]) end
redis.call("SET", KEYS[1], ARGV[1])
complete_write(function()
id_offer(KEYS[6], ARGV[2], old, ARGV[8])
path_offer(KEYS[7], KEYS[8], ARGV[2])
path_settle(KEYS[8], ARGV[2], string.len(ARGV[1]))
redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
if ARGV[4] == "1" then
	redis.call("HSET", KEYS[3], ARGV[2], ARGV[5])
else
	redis.call("HDEL", KEYS[3], ARGV[2])
end
redis.call("HSET", KEYS[4], ARGV[2], ARGV[7] .. " " .. ARGV[3])
id_settle(KEYS[5], KEYS[6], ARGV[2], old, ARGV[8])
end, not INDEXED)
if ARGV[9] ~= "" then
	redis.call("HSET", KEYS[4], SPEND .. ARGV[2], ARGV[9] .. " " .. ARGV[7] .. " " .. ARGV[3])
end
return {1, string.len(ARGV[1]), INDEXED and 1 or 0}`;

// One part of a streamed full write: appended to the write's staging key,
// which then expires ARGV[2] ms later, so a killed writer's key goes.
const STAGE_PART_SCRIPT = `-- OMP_STAGE_PART
local size = redis.call("APPEND", KEYS[1], ARGV[1])
redis.call("PEXPIRE", KEYS[1], ARGV[2])
return size`;

// One script, so the size check, the swap of the staging key (KEYS[1]) over
// the file key, and its mtime, title, generation, id row and path index run
// with no other client's command between. KEYS[6] is the id hash and KEYS[7]
// the id order (see idRows), KEYS[8] the path set and KEYS[9] the size hash
// (see PATH_INDEX). ARGV[5] is the expected size ("" for none, "-1" for no key),
// ARGV[6] the body's byte length, ARGV[7] the new generation's token, ARGV[8]
// the id the body's header names ("" for none), ARGV[9] the spend summary
// ("" for none; see SPEND_FIELD). Returns {1, size, the mark}
// (see indexMode) once swapped; {0, actual, the mark} when the size check
// refuses, and {-1, staged, the mark} when the staging key does not hold the
// body (it expired), both after deleting the staging key, the only write before
// they return. On a filling or enabled prefix every actual metadata/index
// command is preflighted before publication, and a nonempty publish validates
// RENAME without changing its source and proves PERSIST on its destination
// before renaming. An unmarked prefix keeps the base's publish/error order.
const WRITE_STAGED_SCRIPT = `-- OMP_WRITE_STAGED
${indexMode(5)}
${idRows("KEYS[#KEYS]")}
${COMPLETE_WRITE}
${PATH_INDEX}
${SPEND_FIELD}
${CAPTURED}
local expected = ARGV[5]
if expected ~= "" then
	local actual = -1
	if redis.call("EXISTS", KEYS[2]) == 1 then
		actual = redis.call("STRLEN", KEYS[2])
	end
	if actual ~= tonumber(expected) then
		redis.call("DEL", KEYS[1])
		return {0, actual, INDEXED and 1 or 0}
	end
end
local staged = redis.call("STRLEN", KEYS[1])
if staged ~= tonumber(ARGV[6]) then
	redis.call("DEL", KEYS[1])
	return {-1, staged, INDEXED and 1 or 0}
end
if captured(KEYS[5], ARGV[1]) then
	redis.call("DEL", KEYS[1])
	return {${CAPTURED_REPLY}, 0, INDEXED and 1 or 0}
end
redis.call("HGET", KEYS[3], ARGV[1])
redis.call("HGET", KEYS[4], ARGV[1])
redis.call("HGET", KEYS[5], ARGV[1])
local spent = redis.call("HGET", KEYS[5], SPEND .. ARGV[1])
if INDEXED then
	if staged == 0 then
		may("SET", KEYS[2], "")
	else
		may("RENAME", KEYS[1], KEYS[2])
		may("PERSIST", KEYS[2])
	end
	may("HSET", KEYS[3], ARGV[1], ARGV[2])
	may(ARGV[3] == "1" and "HSET" or "HDEL", KEYS[4], ARGV[1], ARGV[4])
	may("HSET", KEYS[5], ARGV[1], ARGV[7] .. " " .. ARGV[2])
	if spent then may("HDEL", KEYS[5], SPEND .. ARGV[1]) end
	if ARGV[9] ~= "" then may("HSET", KEYS[5], SPEND .. ARGV[1], ARGV[9]) end
end
may_paths(KEYS[8], KEYS[9], ARGV[1])
local old = id_read(KEYS[6], KEYS[7], ARGV[1], ARGV[8])
ids_ready()
-- RENAME source source proves source existence and its Redis 6 first-argument
-- command grant without changing it. Both native keys are declared in EVAL.
-- PERSIST destination is the first forward mutation: after it, RENAME cannot
-- fail for ACL, missing source, type, expiry or Redis 6's initial OOM check.
-- It also proves the identical PERSIST after the rename, with no undo grant.
if INDEXED and staged > 0 then
	redis.call("RENAME", KEYS[1], KEYS[1])
	redis.call("PERSIST", KEYS[2])
end
if spent then redis.call("HDEL", KEYS[5], SPEND .. ARGV[1]) end
if staged == 0 then
	redis.call("SET", KEYS[2], "")
else
	redis.call("RENAME", KEYS[1], KEYS[2])
end
complete_write(function()
if staged > 0 then redis.call("PERSIST", KEYS[2]) end
id_offer(KEYS[7], ARGV[1], old, ARGV[8])
path_offer(KEYS[8], KEYS[9], ARGV[1])
path_settle(KEYS[9], ARGV[1], staged)
redis.call("HSET", KEYS[3], ARGV[1], ARGV[2])
if ARGV[3] == "1" then
	redis.call("HSET", KEYS[4], ARGV[1], ARGV[4])
else
	redis.call("HDEL", KEYS[4], ARGV[1])
end
redis.call("HSET", KEYS[5], ARGV[1], ARGV[7] .. " " .. ARGV[2])
id_settle(KEYS[6], KEYS[7], ARGV[1], old, ARGV[8])
end, not INDEXED)
if ARGV[9] ~= "" then
	redis.call("HSET", KEYS[5], SPEND .. ARGV[1], ARGV[9] .. " " .. ARGV[7] .. " " .. ARGV[2])
end
return {1, staged, INDEXED and 1 or 0}`;

// The token a session's generation holds: the one the generation hash holds,
// while the mtime recorded beside it is the one the meta hash holds; nil when
// not, because a write that keeps no generation (an earlier version's)
// changed the session since. An append or a title update keeps it, or takes
// the new token it was passed, before it sets the new mtime.
const HELD_TOKEN = `local function held_token(meta, generation, path)
	local held = redis.call("HGET", generation, path)
	if held then
		local token, mtime = string.match(held, "^(%S+) (.*)$")
		if token and mtime == redis.call("HGET", meta, path) then
			return token
		end
	end
	return nil
end`;

// The U+FFFD characters `text` holds as UTF-8 (the bytes EF BF BD), counted by
// plain finds: one scan of the bytes, and no copy of them. A client compares
// the count with the one in the text it decoded (`checkStoredText`), as it
// compares the byte length: stored bytes that are not UTF-8 decode to U+FFFD
// characters the bytes do not hold, and a U+FFFD the bytes hold to exactly one.
const REPLACEMENTS = `local REPLACEMENT = string.char(239, 191, 189)
local function replacements(text)
	local count = 0
	local at = string.find(text, REPLACEMENT, 1, true)
	while at do
		count = count + 1
		at = string.find(text, REPLACEMENT, at + 3, true)
	end
	return count
end`;

// KEYS[1] is the file key, KEYS[2] the meta hash, KEYS[3] the generation
// hash, KEYS[4] the title hash, KEYS[5] the id hash, KEYS[6] the id order
// (see idRows), KEYS[7] the path set and KEYS[8] the size hash (see
// PATH_INDEX); ARGV the line, the session's path, its mtime, the new
// generation's token, the id the line's header names ("" for none) and the
// spend summary ("" for none; see SPEND_FIELD). An
// append that creates the key first deletes the title metadata its path may
// hold for no body (one an older build's title update stored after the
// session there was removed), so the session it starts shows no title it
// never had. The id row rule: an append onto no bytes (no key, or an empty
// one) starts the file, so it sets the path's row to the id its caller read;
// one that starts inside the header window (${SESSION_HEADER_PREFIX_BYTES}
// bytes) onto bytes that hold no whole header line, and completes it, sets
// the row to the id that line names (see HEADER), wherever it starts. Bytes
// with two newlines hold the whole header line (a title slot's and the
// header's end one each), so only bytes with fewer are parsed. On a filling or
// enabled prefix every actual metadata/index command is preflighted before
// APPEND, the first mutation, and title cleanup and publication follow it.
// An unmarked prefix reads only the held token, clears a missing body's title
// before APPEND, and publishes metadata once, as the base does. Returns
// {the key's byte length after the append, the mark} (see indexMode).
const APPEND_SCRIPT = `-- OMP_APPEND
${indexMode(4)}
${HELD_TOKEN}
${idRows("KEYS[#KEYS]")}
${COMPLETE_WRITE}
${PATH_INDEX}
${SPEND_FIELD}
${HEADER}
local token = held_token(KEYS[2], KEYS[3], ARGV[2]) or ARGV[4]
if INDEXED then
	redis.call("HGET", KEYS[2], ARGV[2])
	redis.call("HGET", KEYS[4], ARGV[2])
end
local function append_id()
	if not INDEXED then return nil end
	local size = redis.call("STRLEN", KEYS[1])
	if size == 0 then return ARGV[5] end
	if size > ${SESSION_HEADER_PREFIX_BYTES} then return nil end
	local before = redis.call("GETRANGE", KEYS[1], 0, size - 1)
	local first = string.find(before, "\\n", 1, true)
	if (first and string.find(before, "\\n", first + 1, true)) or header_line(before) then return nil end
	local line = header_line(string.sub(before .. ARGV[1], 1, ${SESSION_HEADER_PREFIX_BYTES}))
	return line and header_id(line) or nil
end
local id = append_id()
if INDEXED then
	may("APPEND", KEYS[1], "")
	may("HSET", KEYS[2], ARGV[2], ARGV[3])
	may("HSET", KEYS[3], ARGV[2], token .. " " .. ARGV[3])
	if ARGV[6] ~= "" then may("HSET", KEYS[3], SPEND .. ARGV[2], ARGV[6]) end
end
local missing = redis.call("EXISTS", KEYS[1]) == 0
if missing then
	if INDEXED then
		may("HDEL", KEYS[4], ARGV[2])
	else
		redis.call("HDEL", KEYS[4], ARGV[2])
	end
end
may_paths(KEYS[7], KEYS[8], ARGV[2])
local old = false
if id then
	old = id_read(KEYS[5], KEYS[6], ARGV[2], id)
end
ids_ready()
local grown = redis.call("APPEND", KEYS[1], ARGV[1])
complete_write(function()
if INDEXED and missing then redis.call("HDEL", KEYS[4], ARGV[2]) end
if id then id_offer(KEYS[6], ARGV[2], old, id) end
path_offer(KEYS[7], KEYS[8], ARGV[2])
path_settle(KEYS[8], ARGV[2], grown)
redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
redis.call("HSET", KEYS[3], ARGV[2], token .. " " .. ARGV[3])
if id then
	id_settle(KEYS[5], KEYS[6], ARGV[2], old, id)
end
end, not INDEXED)
if ARGV[6] ~= "" then
	redis.call("HSET", KEYS[3], SPEND .. ARGV[2], ARGV[6] .. " " .. token .. " " .. ARGV[3])
end
return {grown, INDEXED and 1 or 0}`;

// The tree scripts' shared part. ARGV[1] is the fault step a test names (`__setRedisTreeFaultForTests`; "" for none):
// the script fails with OMP_TREE_FAULT at that step, after the writes before it, as a script error does (Redis does
// not roll a script's earlier writes back). `resolve` rolls forward every pending intent of the tree-intents hash
// `intents` that names a key this call declared, before the script reads anything; one that also names a key the
// call did not declare is answered with the keys to declare, and nothing is written.
const TREE_COMMON = `local FAULT = ARGV[1]
local function step(name)
	if FAULT == name then error({err = "OMP_TREE_FAULT " .. name}) end
end
local function apply(w)
	if w.op == "set" then
		redis.call("SET", w.key, w.value)
	elseif w.op == "del" then
		redis.call("DEL", w.key)
	else
		redis.call("HSET", w.key, w.field, w.value)
	end
end
-- JSON.stringify writes a lone surrogate as a \\uD8xx-\\uDFxx escape, which cjson refuses: a record naming one (a
-- producer ID, a key) is read with those escapes as \\u0000. Only the fields a script compares are read this way.
local function decoded(value)
	local ok, result = pcall(cjson.decode, value)
	if ok then return result end
	return cjson.decode((string.gsub(value, "\\\\[uU][dD][89a-fA-F]%x%x", "\\\\u0000")))
end
local function resolve(intents)
	local declared = {}
	for i = 1, #KEYS do declared[KEYS[i]] = true end
	local all = redis.call("HGETALL", intents)
	local missing, todo = {}, {}
	for i = 1, #all, 2 do
		local writes = cjson.decode(all[i + 1])
		local touches, whole = false, true
		for _, w in ipairs(writes) do
			if declared[w.key] then touches = true else whole = false end
		end
		if touches and whole then
			todo[#todo + 1] = {all[i], writes}
		elseif touches then
			for _, w in ipairs(writes) do
				if not declared[w.key] then missing[#missing + 1] = w.key end
			end
		end
	end
	if #missing > 0 then return missing end
	for _, t in ipairs(todo) do
		for _, w in ipairs(t[2]) do apply(w) end
		redis.call("HDEL", intents, t[1])
	end
	return nil
end
-- A record against the stamp a commit expects: "<revision>", or "<revision>\\n<tree ID>\\n<root incarnation>" to
-- compare the tree too (a reused root key holds another tree at the same revision). Returns the record's own stamp
-- when it is not the expected one, nil when it is.
local function stale_against(value, want)
	local cut = string.find(want, "\\n", 1, true)
	local expected = tonumber(cut and string.sub(want, 1, cut - 1) or want)
	if not value then
		if expected == 0 then return nil end
		return "0"
	end
	local record = decoded(value)
	local found = tonumber(record.revision)
	local tree = tostring(record.treeId) .. "\\n" .. tostring((record.root or {}).incarnation)
	if found ~= expected or (cut and string.sub(want, cut + 1) ~= tree) then return tostring(found) .. "\\n" .. tree end
	return nil
end
local function commit_writes(intents, id, writes)
	if #writes == 0 then return end
	step("before-intent")
	redis.call("HSET", intents, id, cjson.encode(writes))
	step("after-intent")
	for index, w in ipairs(writes) do
		apply(w)
		if index == 1 then step("after-first-update") end
	end
	step("after-updates")
	redis.call("HDEL", intents, id)
end`;

// KEYS[1] is the tree-intents hash, then NT tree record keys, NR receipt hashes and NX keys only declared (named by a
// pending intent). ARGV[1] the fault step, ARGV[2] the operation ID, ARGV[3..5] NT, NR and NX; per tree key its
// expected stamp ("-1": read only; see stale_against) and its next record ("" deletes it, "=" keeps it); per receipt
// its next capability state ("" keeps it) and "1" when the slot must record no publication (a cancellation: no
// pending and no settled receipt), else "". A capability state of another producer's live capability is kept.
// Returns {"undeclared", keys...}, {"stale", key, expected, found}, {"published", receipt key}, or {"ok", each tree
// record ("" when missing), each receipt's capability ("" when none)} after the writes. A call with no writes is the
// tree's read.
const TREE_CAS_SCRIPT = `-- OMP_TREE_CAS
${TREE_COMMON}
local NT, NR = tonumber(ARGV[3]), tonumber(ARGV[4])
local missing = resolve(KEYS[1])
if missing then return {"undeclared", unpack(missing)} end
for i = 1, NT do
	local want = ARGV[4 + 2 * i]
	if want ~= "-1" then
		local found = stale_against(redis.call("GET", KEYS[1 + i]), want)
		if found then return {"stale", KEYS[1 + i], want, found} end
	end
end
for j = 1, NR do
	local receipt = KEYS[1 + NT + j]
	if ARGV[5 + 2 * NT + 2 * j] == "1" and
		(redis.call("HEXISTS", receipt, "pending") == 1 or redis.call("HEXISTS", receipt, "settled") == 1) then
		return {"published", receipt}
	end
end
local writes = {}
for i = 1, NT do
	local next = ARGV[5 + 2 * i]
	if next == "" then
		writes[#writes + 1] = {op = "del", key = KEYS[1 + i]}
	elseif next ~= "=" then
		writes[#writes + 1] = {op = "set", key = KEYS[1 + i], value = next}
	end
end
for j = 1, NR do
	local next = ARGV[4 + 2 * NT + 2 * j]
	if next ~= "" then
		local held = redis.call("HGET", KEYS[1 + NT + j], "capability")
		local kept = false
		if held then
			local h, n = decoded(held), decoded(next)
			kept = h.capabilityId ~= n.capabilityId and h.state == "admitted"
		end
		if not kept then writes[#writes + 1] = {op = "hset", key = KEYS[1 + NT + j], field = "capability", value = next} end
	end
end
commit_writes(KEYS[1], ARGV[2], writes)
local reply = {"ok"}
for i = 1, NT do reply[#reply + 1] = redis.call("GET", KEYS[1 + i]) or "" end
for j = 1, NR do reply[#reply + 1] = redis.call("HGET", KEYS[1 + NT + j], "capability") or "" end
return reply`;

// The append's script body with its keys and arguments renamed AK and AA, so a tree script can run it as a function
// over the slices of its own KEYS and ARGV that are the append's.
const APPEND_BODY = APPEND_SCRIPT.slice(APPEND_SCRIPT.indexOf("\n") + 1)
	.replace(/\bKEYS\b/g, "AK")
	.replace(/\bARGV\b/g, "AA");

// KEYS: the append's keys (its base four, then, while it keeps the index, the derived keys and the mark), the
// tree-intents hash, the child's receipt hash, the NC chain record keys, the tree write's record key (NW = 1), then
// NX keys only declared (named by a pending intent). ARGV[1] the fault step, ARGV[2..4] NX, NC and NW, ARGV[5] the
// mutation ID, ARGV[6] the capability state the L1 check read ("" for none), ARGV[7] and ARGV[8] the predecessor's
// byte length and write generation ("" for none; see HELD_TOKEN), ARGV[9] the settled receipt, ARGV[10] the
// capability state to record ("" for none); then each chain record's expected stamp (see stale_against), the tree
// write's expected stamp and next record ("" deletes it), and the append's six arguments (see APPEND_SCRIPT). After
// every pending intent naming its keys is rolled forward: each chain record and the capability state must be as the
// L1 check read them (revision and tree), the tree write's record as its caller read it, and the body the predecessor
// (its length and its generation). The receipt is pending before the append and settled after
// the tree write, so a script that fails between leaves it pending. Returns {"undeclared", keys...}, {"stale", key,
// expected, found}, {"moved"}, or {"ok", the body's byte length}, each with the mark last (see indexMode), as every
// write script's reply ends.
const COMMIT_MUTATION_SCRIPT = `-- OMP_COMMIT_MUTATION
${TREE_COMMON}
local NX, NC, NW = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local NA = #KEYS - 2 - NC - NW - NX
local INTENTS, RECEIPT = KEYS[NA + 1], KEYS[NA + 2]
local AK, AA = {}, {}
for i = 1, NA do AK[i] = KEYS[i] end
for i = 1, 6 do AA[i] = ARGV[10 + NC + 2 * NW + i] end
local MARK = 0
if NA > 4 and redis.call("GET", AK[NA]) then MARK = 1 end
local missing = resolve(INTENTS)
if missing then
	missing[#missing + 1] = MARK
	return {"undeclared", unpack(missing)}
end
for i = 1, NC + NW do
	local want = ARGV[10 + i]
	local found = stale_against(redis.call("GET", KEYS[NA + 2 + i]), want)
	if found then return {"stale", KEYS[NA + 2 + i], want, found, MARK} end
end
if (redis.call("HGET", RECEIPT, "capability") or "") ~= ARGV[6] then return {"stale", RECEIPT, "", "", MARK} end
if redis.call("STRLEN", AK[1]) ~= tonumber(ARGV[7]) or (redis.call("HGET", AK[3], AA[2]) or "") ~= ARGV[8] then
	return {"moved", MARK}
end
redis.call("HSET", RECEIPT, "pending", ARGV[5])
step("after-pending")
local function append_body()
${APPEND_BODY}
end
local appended = append_body()
step("after-body")
if NW == 1 then
	local next = ARGV[10 + NC + 2]
	if next == "" then redis.call("DEL", KEYS[NA + 3 + NC]) else redis.call("SET", KEYS[NA + 3 + NC], next) end
end
if ARGV[10] ~= "" then redis.call("HSET", RECEIPT, "capability", ARGV[10]) end
redis.call("HSET", RECEIPT, "settled", ARGV[9])
redis.call("HDEL", RECEIPT, "pending")
return {"ok", appended[1], appended[2]}`;

// KEYS[1] is a retained object's hash, KEYS[2] the generation hash and KEYS[3] the source's file key. ARGV[1] the
// object's identity (origin key, incarnation, record boundary and proof), ARGV[2] its text, ARGV[3] the capture
// reservation's token ("" for a write that holds none) and ARGV[4] the source's path. With a token, C1.1: the
// reservation must still hold that token unexpired on the server's clock and the source must still have its key,
// both read in this script, which writes nothing otherwise. Writes both fields at once, only when the object is new.
// Returns {"ok"}, {"exists"}, {"lost"} (the reservation) or {"gone"} (the source).
const RETAINED_PUT_SCRIPT = `-- OMP_RETAINED_PUT
${CAPTURED}
if ARGV[3] ~= "" then
	local raw = redis.call("HGET", KEYS[2], CAPT .. ARGV[4])
	if not raw then return {"lost"} end
	local ok, held = pcall(cjson.decode, raw)
	if not ok or type(held) ~= "table" then return {"lost"} end
	local expires = held[ARGV[3]]
	if not expires then return {"lost"} end
	if tonumber(expires) and tonumber(expires) <= server_ms() then return {"lost"} end
	if redis.call("EXISTS", KEYS[3]) == 0 then return {"gone"} end
end
if redis.call("EXISTS", KEYS[1]) == 1 then return {"exists"} end
redis.call("HSET", KEYS[1], "meta", ARGV[1], "text", ARGV[2])
return {"ok"}`;

// KEYS[1] is a retained object's hash, KEYS[2] its references (a hash of holders). ARGV[1] the operation ("add",
// "remove", "retire"), ARGV[2] the identity the reference names, ARGV[3] the holder. An addition or a retirement
// needs the object with exactly that identity ({"missing"} otherwise); a retirement needs no holder ({"referenced",
// holders...} otherwise) and removes the object.
const RETAINED_REF_SCRIPT = `-- OMP_RETAINED_REF
if ARGV[1] == "remove" then
	redis.call("HDEL", KEYS[2], ARGV[3])
	return {"removed"}
end
if redis.call("HGET", KEYS[1], "meta") ~= ARGV[2] then return {"missing"} end
if ARGV[1] == "add" then
	redis.call("HSET", KEYS[2], ARGV[3], "1")
	return {"added"}
end
local holders = redis.call("HKEYS", KEYS[2])
if #holders > 0 then return {"referenced", unpack(holders)} end
redis.call("DEL", KEYS[1])
return {"retired"}`;

// KEYS[1] is the meta hash, KEYS[2] the title hash, KEYS[3] the generation
// hash and KEYS[4] the file key; a wide call also declares the derived keys
// and mark. Returns {0, mark}, and writes nothing, when the file key is
// missing: a store whose index still lists a session another store removed
// stores no title for a body that is gone. On a filling or enabled prefix,
// all three hashes and their actual HSET permissions are checked before the
// first write. An unmarked prefix keeps the base's metadata write order. A
// spend field bound before the update (see SPEND_FIELD) is bound to the
// generation it gives, as its last write.
const UPDATE_TITLE_SCRIPT = `-- OMP_UPDATE_TITLE
${indexMode(4)}
${HELD_TOKEN}
${idRows("KEYS[1]")}
${BOUND_SPEND}
${CAPTURED}
if redis.call("EXISTS", KEYS[4]) == 0 then
	return {0, INDEXED and 1 or 0}
end
if captured(KEYS[3], ARGV[1]) then
	return {${CAPTURED_REPLY}, INDEXED and 1 or 0}
end
local token = held_token(KEYS[1], KEYS[3], ARGV[1]) or ARGV[4]
redis.call("HGET", KEYS[2], ARGV[1])
local carried = bound_spend(KEYS[4], KEYS[1], KEYS[3], ARGV[1])
if INDEXED then
	may("HSET", KEYS[1], ARGV[1], ARGV[2])
	may("HSET", KEYS[2], ARGV[1], ARGV[3])
	may("HSET", KEYS[3], ARGV[1], token .. " " .. ARGV[2])
	if carried then may("HSET", KEYS[3], SPEND .. ARGV[1], carried) end
end
redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
redis.call("HSET", KEYS[2], ARGV[1], ARGV[3])
redis.call("HSET", KEYS[3], ARGV[1], token .. " " .. ARGV[2])
if carried then redis.call("HSET", KEYS[3], SPEND .. ARGV[1], carried .. " " .. token .. " " .. ARGV[2]) end
return {1, INDEXED and 1 or 0}`;

// One script, so the value, its title metadata, its mtime and its generation
// come from one read: no client's write lands between them. KEYS[2] is the
// title hash, KEYS[3] the meta hash, KEYS[4] the generation hash, and ARGV[1]
// the session's path in them. Returns {the value, its title metadata or nil,
// its mtime or nil, its generation (its held token, see `HELD_TOKEN`, else
// `UNVERSIONED`), its byte length, the U+FFFD characters it holds (see
// `REPLACEMENTS`)}; nil when the key is missing. The value's byte length and
// that mtime are the path's row as a scoped read gives it (SCOPE_ROWS_SCRIPT),
// so a read that refreshes the path needs no other read.
// An optional ARGV[2] caps only a refreshing loader read: at or above that size, return {false, size, title, mtime}
// instead of the bytes. It uses exactly the legacy GET/HGET commands and declared keys, with their errors unchanged.
const READ_FULL_SCRIPT = `-- OMP_READ_FULL
${HELD_TOKEN}
${REPLACEMENTS}
local text = redis.call("GET", KEYS[1])
if not text then
	return false
end
local title = redis.call("HGET", KEYS[2], ARGV[1])
local mtime = redis.call("HGET", KEYS[3], ARGV[1])
if ARGV[2] and #text >= tonumber(ARGV[2]) then
	return {false, #text, title, mtime}
end
local generation = held_token(KEYS[3], KEYS[4], ARGV[1]) or "${UNVERSIONED}"
return {text, title, mtime, generation, #text, replacements(text)}`;

// One script, so both windows and the title metadata come from one read.
// KEYS[2] is the title hash and ARGV[1] the session's path in it; ARGV[2] is
// the head's byte count and ARGV[3] the tail's, each 0 for none. Returns
// {head, tail, title metadata or nil}; nil when the key is missing, which
// reads as two empty windows and no title: title metadata without a body is
// no session's.
const READ_SLICES_SCRIPT = `-- OMP_READ_SLICES
if redis.call("EXISTS", KEYS[1]) == 0 then
	return false
end
local head = ""
local prefix = tonumber(ARGV[2])
if prefix > 0 then
	head = redis.call("GETRANGE", KEYS[1], 0, prefix - 1)
end
local tail = ""
local suffix = tonumber(ARGV[3])
if suffix > 0 then
	tail = redis.call("GETRANGE", KEYS[1], -suffix, -1)
end
return {head, tail, redis.call("HGET", KEYS[2], ARGV[1])}`;

// The continuation bytes (10xxxxxx), at most three and none before byte
// floor, that run back from byte at to the byte that begins their character;
// 0 when byte at begins one, or when no such byte is found.
const BACK_TO_START = `local function back_to_start(at, floor)
	local probe = redis.call("GETRANGE", KEYS[1], math.max(floor, at - 3), at)
	local back = 0
	while back < 3 and #probe - back > 1 do
		local byte = string.byte(probe, #probe - back)
		if byte < 128 or byte >= 192 then
			break
		end
		back = back + 1
	end
	if back > 0 and string.byte(probe, #probe - back) >= 192 then
		return back
	end
	return 0
end`;

// One script, so the size, the title metadata and the bytes of the window
// that title picks come from one read: no client's write lands between them.
// KEYS[2] is the title hash and ARGV[5] the session's path in it. A client
// whose user may access the derived keys also passes the size hash (KEYS[3])
// and the mark (KEYS[4]): only where the mark reads `done:` does the size come
// from the size hash, else from STRLEN. A session whose title hash value is
// metadata by the rule `decodeTitleMeta` reads it
// with (a JSON object whose `updatedAt` is a string that is not empty) takes
// the titled window: from byte ARGV[3], at most ARGV[4] bytes ("" for the
// rest). One without (no value, or one that rule reads as none: malformed or
// without a time) takes the bytes GETRANGE gives from byte ARGV[1] through
// its last byte, as Redis storage's reads from an offset always took them:
// ARGV[2] is the most bytes to read ("" for the rest, through byte -1; "0"
// for none), each end counted from the end when negative, then clamped to
// the value. The bytes it returns start and end between characters, so they
// decode to a string and encode back to the same bytes: from the byte that
// begins the character the window's first byte is in, through the
// continuation bytes that end the character its last byte is in (at most
// three each way, and none where the bytes are not UTF-8). Returns {size,
// those bytes, the title metadata or nil, the bytes they start before the
// window, the window's byte length}; nil when the key is missing.
const READ_FROM_SCRIPT = `-- OMP_READ_FROM
${BACK_TO_START}
if redis.call("EXISTS", KEYS[1]) == 0 then
	return false
end
${indexDone(4)}
local size = false
if #KEYS > 2 and index_done() then
	size = redis.call("HGET", KEYS[3], ARGV[5])
end
size = tonumber(size or redis.call("STRLEN", KEYS[1]))
local title = redis.call("HGET", KEYS[2], ARGV[5])
local titled = false
if title then
	local decoded, meta = pcall(cjson.decode, title)
	titled = decoded and type(meta) == "table" and type(meta.updatedAt) == "string" and #meta.updatedAt > 0
end
local first = 0
local stop = 0
if titled then
	first = tonumber(ARGV[3])
	stop = size
	if ARGV[4] ~= "" then
		stop = math.min(first + tonumber(ARGV[4]), size)
	end
elseif ARGV[2] ~= "0" then
	local from = tonumber(ARGV[1])
	local last = -1
	if ARGV[2] ~= "" then
		last = from + tonumber(ARGV[2]) - 1
	end
	if from >= 0 or last >= 0 or from <= last then
		if from < 0 then
			from = math.max(0, size + from)
		end
		if last < 0 then
			last = math.max(0, size + last)
		end
		last = math.min(last, size - 1)
		if from <= last then
			first = from
			stop = last + 1
		end
	end
end
local text = ""
local before = 0
local length = 0
if first < stop then
	before = back_to_start(first, 0)
	length = stop - first
	local after = 0
	local rest = redis.call("GETRANGE", KEYS[1], stop, stop + 2)
	while after < #rest do
		local byte = string.byte(rest, after + 1)
		if byte < 128 or byte >= 192 then
			break
		end
		after = after + 1
	end
	text = redis.call("GETRANGE", KEYS[1], first - before, stop + after - 1)
end
return {size, text, title, before, length}`;

// One window of a chunked read: the key's size, the session's generation, and
// from byte ARGV[1] at most ARGV[2] bytes, up to ARGV[3], the size the read's
// first window saw ("" for the first window, which reads up to the size it
// finds). KEYS[2] is the meta hash, KEYS[3] the generation hash, KEYS[4] the
// title hash; ARGV[4] is the session's path in them. A client whose user may
// access the derived keys also passes the size hash (KEYS[5]) and the mark
// (KEYS[6]): only where the mark reads `done:` does the size come from the
// size hash, else from STRLEN. The generation is its
// held token (see
// `HELD_TOKEN`), and `UNVERSIONED` when it holds none (a write that keeps no
// generation, an earlier version's, came after the last one that did):
// every write moves the mtime or the token, except an append or a title
// update made while the token holds, and an earlier version's write that
// sets the very mtime recorded, or that sets the bytes and the mtime in two
// commands with this window between
// them: a full write or an append of a release before v17.1.0 (commit
// 4bc68b45e25 made them one script), or a move onto the session by a build
// whose move is not one script (every upstream release through v19.1.1; this
// fork's since commit 3b60887237b is). Without a token the window also
// returns its SHA-1, which the check at the read's end (CHECK_WINDOWS_SCRIPT)
// compares; with one, "". A window starts and ends between characters, so
// its bytes decode to a string and encode back to the same bytes: a first
// window from inside a character starts at the byte that begins it (a later
// one starts where the last one ended), and a window that stops short of the
// read's end ends before the character its next byte continues, never as
// nothing (each backs over at most three continuation bytes, and not at all
// where the bytes are not UTF-8). Returns {size, generation, the window's
// byte length, its SHA-1 or "", the window, the bytes it starts before
// ARGV[1], the title metadata or nil, the mtime or nil, the U+FFFD characters
// the window holds (see `REPLACEMENTS`)}, the title and the
// mtime read by the first window only (the read's start record gives them,
// with the size: the path's row as a scoped read gives it; a later window's
// reply has nil for both); {size} alone when the key is shorter than ARGV[3]
// now, and nil when it is missing.
const READ_WINDOW_SCRIPT = `-- OMP_READ_WINDOW
${HELD_TOKEN}
${BACK_TO_START}
${REPLACEMENTS}
if redis.call("EXISTS", KEYS[1]) == 0 then
	return false
end
${indexDone(6)}
local size = false
if #KEYS > 4 and index_done() then
	size = redis.call("HGET", KEYS[5], ARGV[4])
end
size = tonumber(size or redis.call("STRLEN", KEYS[1]))
local stop = size
if ARGV[3] ~= "" then
	stop = tonumber(ARGV[3])
	if size < stop then
		return {size}
	end
end
local generation = held_token(KEYS[2], KEYS[3], ARGV[4]) or "${UNVERSIONED}"
local title = false
local mtime = false
if ARGV[3] == "" then
	title = redis.call("HGET", KEYS[4], ARGV[4])
	mtime = redis.call("HGET", KEYS[2], ARGV[4])
end
local first = tonumber(ARGV[1])
if first >= stop then
	return {size, generation, 0, "", "", 0, title, mtime, 0}
end
local start = first
if first > 0 and ARGV[3] == "" then
	start = first - back_to_start(first, 0)
end
local last = math.min(start + tonumber(ARGV[2]), stop) - 1
if last + 1 < stop then
	last = last - back_to_start(last + 1, start + 1)
end
local text = redis.call("GETRANGE", KEYS[1], start, last)
local digest = ""
if generation == "${UNVERSIONED}" then
	digest = redis.sha1hex(text)
end
return {size, generation, string.len(text), digest, text, first - start, title, mtime, replacements(text)}`;

// What the store holds of the session at KEYS[1] for a read from byte ARGV[2] with its first ARGV[3] bytes, in one
// script (SessionStorageBackend.readCover): {its length, the title metadata the hash KEYS[3] holds for the path
// ARGV[1] or nil, its time in the hash KEYS[2] or nil, the SHA-1 of its first ARGV[3] bytes ("" when none are asked
// for), the SHA-1 of its bytes from ARGV[2] on}, by redis.sha1hex, so none of its bytes leave the server; nil when
// the key is missing. With ARGV[4] "1" (a read a generation named), while the generation hash KEYS[4] holds the
// path's token: {its length, the title, the time, "", "", the token}, and no byte is hashed.
const READ_COVER_SCRIPT = `-- OMP_READ_COVER
${HELD_TOKEN}
if redis.call("EXISTS", KEYS[1]) == 0 then
	return false
end
local length = redis.call("STRLEN", KEYS[1])
if ARGV[4] == "1" then
	local token = held_token(KEYS[2], KEYS[4], ARGV[1])
	if token then
		return {length, redis.call("HGET", KEYS[3], ARGV[1]), redis.call("HGET", KEYS[2], ARGV[1]), "", "", token}
	end
end
local from = tonumber(ARGV[2])
local head = tonumber(ARGV[3])
local lead = ""
if head > 0 then
	lead = redis.sha1hex(redis.call("GETRANGE", KEYS[1], 0, head - 1))
end
local rest = ""
if from < length then
	rest = redis.call("GETRANGE", KEYS[1], from, -1)
end
return {length, redis.call("HGET", KEYS[3], ARGV[1]), redis.call("HGET", KEYS[2], ARGV[1]), lead, redis.sha1hex(rest)}`;

// The check at the end of a chunked read that found no generation, in one
// script, so it compares one state of the key: 1 when the key holds, from
// byte ARGV[4] on, the windows the read yielded, given as each one's byte
// length and SHA-1 in order (ARGV[5], ARGV[6], then the next window's), and
// its title hash (KEYS[2]) holds for the path ARGV[1] the title metadata the
// first window found (ARGV[2] "1" and the value ARGV[3]) or none (ARGV[2]
// "0"); 0 when it does not, or is gone.
const CHECK_WINDOWS_SCRIPT = `-- OMP_CHECK_WINDOWS
if redis.call("EXISTS", KEYS[1]) == 0 then
	return 0
end
local title = redis.call("HGET", KEYS[2], ARGV[1])
if (title ~= false) ~= (ARGV[2] == "1") or (title and title ~= ARGV[3]) then
	return 0
end
local at = tonumber(ARGV[4])
for i = 5, #ARGV, 2 do
	local length = tonumber(ARGV[i])
	local text = redis.call("GETRANGE", KEYS[1], at, at + length - 1)
	if string.len(text) ~= length or redis.sha1hex(text) ~= ARGV[i + 1] then
		return 0
	end
	at = at + length
end
return 1`;

// The spend fields (see SPEND_FIELD) of the paths ARGV, in one read: KEYS[1] is
// the generation hash, KEYS[2] the meta hash, then each path's file key in
// ARGV's order. Returns, for each path whose key exists, the path, the key's
// length (nil for a key of another type), its spend field, its generation
// value and its mtime (each nil for none) in turn: `readSpend` decides from
// them whether the field is bound. It reads no byte of any key.
const READ_SPEND_SCRIPT = `-- OMP_READ_SPEND
${SPEND_FIELD}
local found = {}
for i, path in ipairs(ARGV) do
	local key = KEYS[i + 2]
	if redis.call("EXISTS", key) == 1 then
		local length = redis.pcall("STRLEN", key)
		found[#found + 1] = path
		found[#found + 1] = type(length) == "number" and length or false
		found[#found + 1] = redis.call("HGET", KEYS[1], SPEND .. path)
		found[#found + 1] = redis.call("HGET", KEYS[1], path)
		found[#found + 1] = redis.call("HGET", KEYS[2], path)
	end
end
return found`;

// One script, so the key, its mtime, its title, its generation, its id row
// and its path index move together: no client's write to either path can land
// between them. KEYS are the source and destination file keys, the meta hash,
// the title hash, the generation hash, the id hash and the id order (see
// idRows), the path set and the size hash (see PATH_INDEX); ARGV the source
// and destination paths, the destination's mtime, "1" when a taken
// destination leaves everything as it was (returns {0, the mark}), and the
// destination's new generation token. A destination title the source has none
// for is deleted, and so is a destination's id row. The destination's row is
// the id the moved bytes' header names (see HEADER), read here, not the
// source's id in the hash: legacy data can hold a stale hint. On a filling or
// enabled prefix every actual metadata/index write is checked before RENAME.
// An unmarked prefix keeps the base's RENAME/metadata order, including errors.
// A move returns {1, the mark} (see indexMode). A source spend field bound
// before the move (see SPEND_FIELD) goes to the destination, bound to the
// generation the move gives it, as its last write; the source's goes, and
// so does a replaced destination's.
const MOVE_SCRIPT = `-- OMP_MOVE
${indexMode(5)}
${idRows("KEYS[#KEYS]")}
${COMPLETE_WRITE}
${PATH_INDEX}
${HEADER}
${BOUND_SPEND}
${CAPTURED}
if ARGV[4] == "1" and redis.call("EXISTS", KEYS[2]) == 1 then
	return {0, INDEXED and 1 or 0}
end
if ARGV[1] ~= ARGV[2] and (captured(KEYS[5], ARGV[1]) or captured(KEYS[5], ARGV[2])) then
	return {${CAPTURED_REPLY}, INDEXED and 1 or 0}
end
local title = redis.call("HGET", KEYS[4], ARGV[1])
redis.call("HGET", KEYS[3], ARGV[1])
redis.call("HGET", KEYS[5], ARGV[1])
local carried = bound_spend(KEYS[1], KEYS[3], KEYS[5], ARGV[1])
local src_spent = redis.call("HGET", KEYS[5], SPEND .. ARGV[1])
local dst_spent = redis.call("HGET", KEYS[5], SPEND .. ARGV[2])
if INDEXED then
	may("RENAME", KEYS[1], KEYS[2])
	may("HDEL", KEYS[3], ARGV[1])
	may("HSET", KEYS[3], ARGV[2], ARGV[3])
	may("HDEL", KEYS[4], ARGV[1])
	may(title and "HSET" or "HDEL", KEYS[4], ARGV[2], title or "")
	may("HDEL", KEYS[5], ARGV[1])
	may("HSET", KEYS[5], ARGV[2], ARGV[5] .. " " .. ARGV[3])
	if carried then may("HSET", KEYS[5], SPEND .. ARGV[2], carried) end
	if src_spent or dst_spent then may("HDEL", KEYS[5], SPEND .. ARGV[1]) end
end
may_paths(KEYS[8], KEYS[9], ARGV[2])
if INDEXED and ARGV[1] ~= ARGV[2] then
	may_zrem_path(KEYS[8], ARGV[1])
	may("HDEL", KEYS[9], ARGV[1])
end
-- A missing source fails the RENAME, here before any write, with the error the RENAME gives.
if INDEXED and redis.call("EXISTS", KEYS[1]) == 0 then
	redis.call("RENAME", KEYS[1], KEYS[2])
end
local moved = ARGV[1] ~= ARGV[2]
local held = false
local moving = ""
local replaced = false
if moved and INDEXED then
	local line = header_line(redis.call("GETRANGE", KEYS[1], 0, ${SESSION_HEADER_PREFIX_BYTES - 1}))
	moving = line and header_id(line) or ""
	held = id_read(KEYS[6], KEYS[7], ARGV[1], "")
	replaced = id_read(KEYS[6], KEYS[7], ARGV[2], moving)
	if moving ~= "" and moving ~= held then
		may_unlist(KEYS[6], KEYS[7], ARGV[1], moving)
	end
end
ids_ready()
redis.call("RENAME", KEYS[1], KEYS[2])
complete_write(function()
id_offer(KEYS[7], ARGV[2], replaced, moving)
if moved and INDEXED then redis.call("HDEL", KEYS[9], ARGV[1]) end
path_offer(KEYS[8], KEYS[9], ARGV[2])
if INDEXED then
	path_settle(KEYS[9], ARGV[2], redis.call("STRLEN", KEYS[2]))
end
if moved and INDEXED then
	redis.call("ZREM", KEYS[8], ARGV[1])
end
redis.call("HDEL", KEYS[3], ARGV[1])
redis.call("HSET", KEYS[3], ARGV[2], ARGV[3])
redis.call("HDEL", KEYS[4], ARGV[1])
if title then
	redis.call("HSET", KEYS[4], ARGV[2], title)
else
	redis.call("HDEL", KEYS[4], ARGV[2])
end
redis.call("HDEL", KEYS[5], ARGV[1])
redis.call("HSET", KEYS[5], ARGV[2], ARGV[5] .. " " .. ARGV[3])
if moved and INDEXED then
	id_settle(KEYS[6], KEYS[7], ARGV[1], held, "")
	if moving ~= "" and moving ~= held then
		id_unlist(KEYS[7], ARGV[1], moving)
	end
	id_settle(KEYS[6], KEYS[7], ARGV[2], replaced, moving)
end
end, not INDEXED)
if moved and src_spent then redis.call("HDEL", KEYS[5], SPEND .. ARGV[1]) end
if carried then
	redis.call("HSET", KEYS[5], SPEND .. ARGV[2], carried .. " " .. ARGV[5] .. " " .. ARGV[3])
elseif dst_spent then
	redis.call("HDEL", KEYS[5], SPEND .. ARGV[2])
end
return {1, INDEXED and 1 or 0}`;

/**
 * How many times a done-index directory delete repeats its read-only discovery (REMOVE_SCRIPT's `{0, paths, mark}`)
 * while the directory keeps changing: a directory that changed before each of 1 + REMOVE_REPEATS scripts in a row
 * fails the delete with an error that names it, and nothing is written (see `remove`).
 */
const REMOVE_REPEATS = 5;

// The delete declares every file key before mutating it. Only a done index
// collects the directory again inside the script; a child absent from KEYS
// returns a read-only retry with that complete path list. Without a done
// index, only the explicit paths are deleted, as in the base. Every deleted
// file key passes the command's declared-key ACL check.
// KEYS are the three base hashes, the five derived keys for a wide call, then
// the declared file keys. ARGV[1] is the file-key prefix, ARGV[2..3] are
// directory bounds (empty for no directory), ARGV[4] counts the declarations,
// and ARGV[5..] are explicit paths. DEL uses bounded chunks with the same
// original first key, preserving Redis 6 first-argument grants without read
// or undo grants.
// Returns {1, the number of paths it deleted, the mark}, or the read-only
// retry as {0, paths, the mark} (see indexMode).
// Only an unmarked non-directory unlink keeps the base's DEL-before-metadata
// failures. Directory deletion keeps the declared-key/preflight exception on
// every prefix, even when it has no mark. Each deleted path's spend field
// (see SPEND_FIELD) goes in the HDEL of its generation.
const REMOVE_SCRIPT = `-- OMP_REMOVE
local INDEXED = false
local INDEX_DONE = false
local declared_count = tonumber(ARGV[4])
local wide = #KEYS == declared_count + 8
if wide then
	local mark = redis.call("GET", KEYS[8])
	INDEXED = mark ~= false
	INDEX_DONE = INDEXED and string.sub(mark, 1, 5) == "done:"
end
local legacy = not INDEXED and ARGV[2] == ""
${idRows("KEYS[wide and 8 or 3]")}
${COMPLETE_WRITE}
${SPEND_FIELD}
${CAPTURED}
local prefix = ARGV[1]
local paths = {}
local seen = {}
local function add(path)
	if not seen[path] then
		seen[path] = true
		paths[#paths + 1] = path
	end
end
for i = 5, #ARGV do
	add(ARGV[i])
end
if INDEX_DONE and ARGV[2] ~= "" then
	for _, path in ipairs(redis.call("ZRANGEBYLEX", KEYS[6], ARGV[2], ARGV[3])) do
		add(path)
	end
end
local declared = {}
for i = (wide and 9 or 4), #KEYS do declared[KEYS[i]] = true end
for _, path in ipairs(paths) do
	if not declared[prefix .. path] then return {0, paths, INDEXED and 1 or 0} end
end
for _, path in ipairs(paths) do
	if captured(KEYS[3], path) then return {${CAPTURED_REPLY}, path, INDEXED and 1 or 0} end
end
if #paths > 0 then
	redis.call("HGET", KEYS[1], paths[1])
	redis.call("HGET", KEYS[2], paths[1])
	redis.call("HGET", KEYS[3], paths[1])
	if not legacy then
		may("HDEL", KEYS[1], paths[1])
		may("HDEL", KEYS[2], paths[1])
		may("HDEL", KEYS[3], paths[1])
	end
	if INDEXED then
		redis.call("HGET", KEYS[7], paths[1])
		redis.call("ZSCORE", KEYS[6], paths[1])
		may("HDEL", KEYS[7], paths[1])
		may_zrem_path(KEYS[6], paths[1])
	end
end
local olds = {}
for i, path in ipairs(paths) do
	olds[i] = id_read(KEYS[4], KEYS[5], path, "")
end
ids_ready()
local deletes = {}
for first = 1, #paths, 500 do
	local command = {"DEL", prefix .. paths[1]}
	for i = first, math.min(first + 499, #paths) do
		if i ~= 1 then command[#command + 1] = prefix .. paths[i] end
	end
	if not legacy then may(unpack(command)) end
	deletes[#deletes + 1] = command
end
-- No mutation has run. All file-key patterns were checked by EVAL dispatch;
-- every DEL below has the identical command/first argument on Redis 6.
if #deletes > 0 then redis.call(unpack(deletes[1])) end
complete_write(function()
for i = 2, #deletes do redis.call(unpack(deletes[i])) end
for i, path in ipairs(paths) do
	redis.call("HDEL", KEYS[1], path)
	redis.call("HDEL", KEYS[2], path)
	redis.call("HDEL", KEYS[3], path, SPEND .. path, CAPT .. path)
	id_settle(KEYS[4], KEYS[5], path, olds[i], "")
	if INDEXED then redis.call("HDEL", KEYS[7], path) end
	if INDEXED then
		redis.call("ZREM", KEYS[6], path)
	end
end
end, legacy)
return {1, #paths, INDEXED and 1 or 0}`;

// The files of `ids`, each an id of the id order `order` (see idRows): each
// file's path, size (from the size hash `sizes`, else STRLEN) and mtime (from
// the meta hash `meta`, "" for none) in turn, each file key `prefix` .. path; a
// path whose key is gone is left out. Its caller reads it only where the mark
// reads `done:` in the same script.
const ID_FILES = `local function id_files(order, meta, sizes, prefix, ids)
	local found = {}
	for _, id in ipairs(ids) do
		for _, path in ipairs(redis.call("ZRANGE", order .. id, 0, -1)) do
			local key = prefix .. path
			if redis.call("EXISTS", key) == 1 then
				found[#found + 1] = path
				found[#found + 1] = redis.call("HGET", sizes, path) or redis.call("STRLEN", key)
				found[#found + 1] = redis.call("HGET", meta, path) or ""
			end
		end
	end
	return found
end`;

// The files of the ids from the id order (see idRows), in one script, so the
// paths and their sizes and mtimes come from one read. KEYS[1] is the id order,
// KEYS[2] the meta hash, KEYS[3] the size hash and KEYS[4] the mark; ARGV[1]
// the file-key prefix, then either "id" and one id, or "range" and the bounds
// of a ZRANGEBYLEX of the id order. Returns false, reading no id row, unless
// the mark reads `done:`; else the files of those ids (see ID_FILES).
const ID_PATHS_SCRIPT = `-- OMP_ID_PATHS
${indexDone(4)}
${ID_FILES}
if not index_done() then
	return false
end
local ids
if ARGV[2] == "id" then
	ids = {ARGV[3]}
else
	ids = redis.call("ZRANGEBYLEX", KEYS[1], ARGV[3], ARGV[4])
end
return id_files(KEYS[1], KEYS[2], KEYS[3], ARGV[1], ids)`;

// The enabling step's start. KEYS are the id hash, the id order, the path set,
// the size hash and the mark; ARGV[1] a fresh token. A prefix with a mark keeps
// it: the step goes on with the token of a fill still `filling:`, or finds the
// index done. A prefix without one first deletes every derived key (each id's
// set, from the id order, then the rest), so a set a disabled index left is
// never trusted, then marks the prefix `filling:<token>`. From then on every
// writer keeps the derived keys. Returns the mark.
const ENABLE_INDEX_SCRIPT = `-- OMP_ENABLE_INDEX
local mark = redis.call("GET", KEYS[5])
if mark then
	return mark
end
for _, id in ipairs(redis.call("ZRANGE", KEYS[2], 0, -1)) do
	redis.call("DEL", KEYS[2] .. id)
end
redis.call("DEL", KEYS[1], KEYS[2], KEYS[3], KEYS[4])
redis.call("SET", KEYS[5], "filling:" .. ARGV[1])
return "filling:" .. ARGV[1]`;

// One batch of the enabling step's fill, for files written before the prefix
// was marked: KEYS as ENABLE_INDEX_SCRIPT's; ARGV[1] the step's token, ARGV[2]
// the file-key prefix, ARGV[3..] paths. It writes nothing and returns -2 when
// another step finished this same token, or -1 unless the mark still reads
// `filling:<token>`. A step overtaken by disabling or a later token changes
// nothing. It reads the derived keys' types before its first write. Each path whose key exists
// joins the path set with its key's length, and, where it has no id row and
// its header (its first ${SESSION_HEADER_PREFIX_BYTES} bytes, see HEADER)
// names an id, gets that row; a row a writer set since the mark stays. One
// script, so no write of a path lands between the read of its bytes and its
// rows. Returns the number of paths it found.
const FILL_INDEX_SCRIPT = `-- OMP_FILL_INDEX
local INDEXED = true
${idRows("KEYS[5]")}
${COMPLETE_WRITE}
${HEADER}
local mark = redis.call("GET", KEYS[5])
if mark == "done:" .. ARGV[1] then
	return -2
elseif mark ~= "filling:" .. ARGV[1] then
	return -1
end
redis.call("HLEN", KEYS[1])
redis.call("ZCARD", KEYS[2])
redis.call("ZCARD", KEYS[3])
redis.call("HLEN", KEYS[4])
local entries = {}
for i = 3, #ARGV do
	local path = ARGV[i]
	local key = ARGV[2] .. path
	if redis.call("EXISTS", key) == 1 then
		local id = ""
		if not redis.call("HGET", KEYS[1], path) then
			local line = header_line(redis.call("GETRANGE", key, 0, ${SESSION_HEADER_PREFIX_BYTES - 1}))
			id = line and header_id(line) or ""
		end
		local old = id ~= "" and id_read(KEYS[1], KEYS[2], path, id) or false
		local size = redis.call("STRLEN", key)
		may("ZADD", KEYS[3], 0, path)
		may("HSET", KEYS[4], path, size)
		entries[#entries + 1] = {path, id, old, size}
	end
end
ids_ready()
complete_write(function()
for _, entry in ipairs(entries) do
	local path, id, old, size = unpack(entry)
	id_offer(KEYS[2], path, old, id)
	id_settle(KEYS[1], KEYS[2], path, old, id)
	redis.call("ZADD", KEYS[3], 0, path)
	redis.call("HSET", KEYS[4], path, size)
end
end)
return #entries`;

// The enabling step's end: KEYS[1] is the mark and ARGV[1] the step's token.
// Marks the prefix `done:<token>` only while it still reads `filling:<token>`.
// Returns 1 then or when another step finished this same token, else 0 and writes nothing.
const FINISH_INDEX_SCRIPT = `-- OMP_FINISH_INDEX
local mark = redis.call("GET", KEYS[1])
if mark == "done:" .. ARGV[1] then
	return 1
elseif mark ~= "filling:" .. ARGV[1] then
	return 0
end
redis.call("SET", KEYS[1], "done:" .. ARGV[1])
return 1`;

// The disabling step: KEYS as ENABLE_INDEX_SCRIPT's. Deletes the mark and
// every derived key in one script, so no read after it trusts the index and
// no batch or end of an earlier enabling step changes anything after it.
const DISABLE_INDEX_SCRIPT = `-- OMP_DISABLE_INDEX
if redis.call("TYPE", KEYS[2])["ok"] == "zset" then
	for _, id in ipairs(redis.call("ZRANGE", KEYS[2], 0, -1)) do
		redis.call("DEL", KEYS[2] .. id)
	end
end
redis.call("DEL", KEYS[5], KEYS[1], KEYS[2], KEYS[3], KEYS[4])
return 1`;

// Every indexed path, size and mtime from one snapshot: one read of the path
// set, one of the size hash and one of the mtime hash, with no command per
// indexed path. Only a missing size row needs a key read, which also leaves
// out an extra path a failed script left after its key went (see PATH_INDEX).
// KEYS are the path set, the size hash, the meta hash and the mark; ARGV[1]
// the file-key prefix. Returns false, reading nothing more, unless the mark
// reads `done:`: the caller then reads the keys as a build without the index
// does (`#scanRows`).
const LOAD_INDEX_SCRIPT = `-- OMP_LOAD_INDEX
${indexDone(4)}
if not index_done() then
	return false
end
local paths = redis.call("ZRANGE", KEYS[1], 0, -1)
local function fields(key)
	local values = redis.call("HGETALL", key)
	local found = {}
	for i = 1, #values, 2 do
		found[values[i]] = values[i + 1]
	end
	return found
end
local sizes = fields(KEYS[2])
local times = fields(KEYS[3])
local found = {}
for _, path in ipairs(paths) do
	local size = sizes[path]
	if not size and redis.call("EXISTS", ARGV[1] .. path) == 1 then
		size = redis.call("STRLEN", ARGV[1] .. path)
	end
	if size then
		found[#found + 1] = path
		found[#found + 1] = size
		found[#found + 1] = times[path] or ""
	end
end
return found`;

// A scoped read in one script, so the rows come from one read: KEYS[1] is the
// meta hash, followed by the path set (KEYS[2]), the size hash (KEYS[3]), the
// mark (KEYS[4]), the id hash (KEYS[5]) and the id order (KEYS[6]). ARGV[1]
// is the file-key prefix, ARGV[2] the number n of directories, ARGV[3] an id
// whose files the read also finds ("" for none), ARGV[4..3+2n] the bounds of
// one ZRANGEBYLEX of the path set per directory, then explicit paths. Only
// where the mark reads `done:` are the directories read, from the path set,
// with each size from the size hash (STRLEN for a path without a size row,
// which also leaves out a path whose key is gone), an explicit path's size
// from the size hash too, and the id's files from the id rows (see ID_FILES),
// so the mark is read in the script that reads the rows at every call. Each
// explicit path whose key exists gets its size (else from STRLEN) and mtime.
// Returns {1 when the directories were read, else 2 while the prefix is
// filling and 0 while it has no mark, the rows: path, size and mtime ("" for
// none) in turn, each path once, the id's files or nil}; without 1 the caller
// reads the directories as a build without the index does (`#scanRows`), and
// the id's files are nil, as ID_PATHS_SCRIPT answers. A user
// that may not GET the mark gets {-1, {}, nil} and reads the scope as a user
// limited to the base's keys does; any other GET error, such as a mark of another
// type, fails the script with that error's text, before any read of the rows.
const SCOPE_ROWS_SCRIPT = `-- OMP_SCOPE_ROWS
${ID_FILES}
local mark = redis.pcall("GET", KEYS[4])
if type(mark) == "table" and mark.err then
	-- GET is optional index access; a user denied it can still read the legacy scope.
	if string.find(mark.err, "NOPERM", 1, true)
		or string.find(mark.err, "The user executing the script can't run this command", 1, true) then
		return {-1, {}, false}
	end
	error(mark.err)
end
local done = mark ~= false and string.sub(mark, 1, 5) == "done:"
local found = {}
local seen = {}
local function row(path, size)
	seen[path] = true
	found[#found + 1] = path
	found[#found + 1] = size
	found[#found + 1] = redis.call("HGET", KEYS[1], path) or ""
end
local explicit = 4 + 2 * tonumber(ARGV[2])
if done then
	for i = 4, explicit - 1, 2 do
		for _, path in ipairs(redis.call("ZRANGEBYLEX", KEYS[2], ARGV[i], ARGV[i + 1])) do
			local size = redis.call("HGET", KEYS[3], path)
			if not size and redis.call("EXISTS", ARGV[1] .. path) == 1 then
				size = redis.call("STRLEN", ARGV[1] .. path)
			end
			if size and not seen[path] then
				row(path, size)
			end
		end
	end
end
for i = explicit, #ARGV do
	local key = ARGV[1] .. ARGV[i]
	if not seen[ARGV[i]] and redis.call("EXISTS", key) == 1 then
		row(ARGV[i], (done and redis.call("HGET", KEYS[3], ARGV[i])) or redis.call("STRLEN", key))
	end
end
local id_rows = false
if done and ARGV[3] ~= "" then
	id_rows = id_files(KEYS[6], KEYS[1], KEYS[3], ARGV[1], {ARGV[3]})
end
return {done and 1 or (mark and 2 or 0), found, id_rows}`;

/** Explicit paths one {@link SCOPE_ROWS_SCRIPT} call reads. */
const PATH_ROWS_BATCH = 500;

/** Keep distinct prefixes in input order, omitting those covered by another prefix. */
function outermostPrefixes(prefixes: readonly string[]): string[] {
	return [...new Set(prefixes)].filter(
		(prefix, _, all) => !all.some(other => other !== prefix && prefix.startsWith(other)),
	);
}

/**
 * The mtime a script returns for a path: its meta hash value, or "" or nil for none, which takes `fallbackMtimeMs`,
 * the time of the read, as a whole `loadIndex` gives it.
 */
function storedMtime(raw: unknown, fallbackMtimeMs: number): number {
	const text = String(raw ?? "");
	const mtimeMs = text === "" ? Number.NaN : Number(text);
	return Number.isFinite(mtimeMs) ? mtimeMs : fallbackMtimeMs;
}

/**
 * The whole read of `path` that a {@link READ_FULL_SCRIPT} reply with the session's bytes gives: its text, which must
 * be the stored bytes ({@link checkStoredText}), its title metadata and mtime, its stored byte length (`size`), and
 * what it covered from byte 0 with no head ({@link SessionStorageFullRead.cover}), as {@link READ_COVER_SCRIPT}
 * gives it of the same read: the generation that names the session (a `"v"` item), as a chunked read's cover is
 * named, or for a session no generation names (an earlier version wrote it last) the SHA-1 of its bytes (an `"r"`
 * item).
 */
function wholeRead(path: string, reply: unknown[]): SessionStorageFullRead {
	const text = String(reply[0]);
	const size = Number(reply[4]);
	checkStoredText(path, text, Buffer.byteLength(text, "utf8"), size, reply[5]);
	const title = decodeTitleMeta(reply[1]);
	const generation = String(reply[3]);
	const item: SessionCoverItem =
		generation === UNVERSIONED
			? { kind: "r", at: 0, digest: new Bun.CryptoHasher("sha1").update(text, "utf8").digest("hex") }
			: { kind: "v", at: 0, digest: generation };
	return {
		text,
		title,
		mtimeMs: storedMtime(reply[2], Date.now()),
		size,
		cover: { from: 0, head: 0, size, title, items: [item], complete: true },
	};
}

/**
 * Fail with {@link SessionStoredBytesNotUtf8Error} unless `text`, as this client decoded a reply's bytes of `path`,
 * and whose UTF-8 encoding is `bytes` long, is those bytes: `length` bytes that hold `replacements` U+FFFD
 * characters, as the server counted them (`REPLACEMENTS`). The client decodes stored bytes that are not UTF-8 to
 * U+FFFD characters, so where the bytes hold any, the text holds more U+FFFD characters than the bytes did, or
 * another byte length. A U+FFFD the session holds passes, and no read takes the bytes again to tell it from a byte
 * that is not UTF-8. A whole read and each window of a chunked read check their text so, warm or cold.
 */
function checkStoredText(path: string, text: string, bytes: number, length: unknown, replacements: unknown): void {
	if (bytes !== Number(length) || replacementCount(text) !== Number(replacements)) {
		throw new SessionStoredBytesNotUtf8Error(path);
	}
}

/** The U+FFFD characters `text` holds. */
function replacementCount(text: string): number {
	let count = 0;
	for (let at = text.indexOf("\uFFFD"); at !== -1; at = text.indexOf("\uFFFD", at + 1)) count++;
	return count;
}

/**
 * The bytes of a window's `text` of `path`, as the client decoded it, which must be the `length` bytes holding
 * `replacements` U+FFFD characters that the server read ({@link checkStoredText}): encoded once, for the check and
 * for the caller.
 */
function windowBytes(path: string, text: string, length: number, replacements: unknown): Buffer {
	const bytes = Buffer.from(text, "utf8");
	checkStoredText(path, text, bytes.byteLength, length, replacements);
	return bytes;
}

/**
 * The index entries of rows a script returns ({@link ID_PATHS_SCRIPT}, {@link LOAD_INDEX_SCRIPT},
 * {@link SCOPE_ROWS_SCRIPT}): path, size and mtime in turn (see {@link storedMtime}).
 */
function indexEntries(reply: unknown): SessionStorageIndexEntry[] {
	const found = Array.isArray(reply) ? reply : [];
	const fallbackMtimeMs = Date.now();
	const entries: SessionStorageIndexEntry[] = [];
	for (let i = 0; i + 2 < found.length; i += 3) {
		entries.push({
			path: String(found[i]),
			size: Number(found[i + 1]),
			mtimeMs: storedMtime(found[i + 2], fallbackMtimeMs),
		});
	}
	return entries;
}

/** A `SCAN MATCH` glob for the keys starting with `prefix`, its glob characters escaped. */
function keysStartingWith(prefix: string): string {
	return `${prefix.replace(/[*?[\]\\]/g, "\\$&")}*`;
}

/** The inclusive start and exclusive end of a UTF-8 path prefix, in Redis's byte order. */
function pathPrefixBounds(prefix: string): [string, string] {
	prefix = prefix.toWellFormed();
	for (let end = prefix.length; end > 0;) {
		let at = end - 1;
		const unit = prefix.charCodeAt(at);
		if (unit >= 0xdc00 && unit <= 0xdfff) at--;
		const point = prefix.codePointAt(at)!;
		if (point < 0x10ffff) {
			const next = point === 0xd7ff ? 0xe000 : point + 1;
			return [`[${prefix}`, `(${prefix.slice(0, at)}${String.fromCodePoint(next)}`];
		}
		end = at;
	}
	return [prefix === "" ? "-" : `[${prefix}`, "+"];
}

function encodeTitleMeta(title: SessionTitleUpdate): string {
	return JSON.stringify(title);
}

/**
 * The title metadata a value of the title hash holds, as a script returns it (nil as null): none when malformed or
 * without a time, as a SQL store's row without a title time has none. An empty title with a time is a clear.
 * `READ_FROM_SCRIPT` picks its window by the same rule.
 */
function decodeTitleMeta(raw: unknown): SessionTitleUpdate | undefined {
	if (typeof raw !== "string" || !raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const record = parsed as Record<string, unknown>;
		if (typeof record.updatedAt !== "string" || record.updatedAt.length === 0) return undefined;
		const source = record.source === "auto" || record.source === "user" ? record.source : undefined;
		return {
			title: typeof record.title === "string" ? record.title : undefined,
			source,
			updatedAt: record.updatedAt,
		};
	} catch {
		return undefined;
	}
}

/**
 * The conflict a write script reports as `{0, actual, mark}`: `actual` is the
 * session's byte length, or -1 when it has none; a reply that carries no
 * number there (NaN) reads as none too.
 */
function sizeConflict(path: string, expectedSize: number | null, actual: number): SessionWriteConflictError {
	return new SessionWriteConflictError(path, expectedSize, actual === -1 || !Number.isFinite(actual) ? null : actual);
}

/**
 * The status and size of a write script's `{status, size, mark}` reply (a move's reply starts with its status
 * too), each NaN where the reply has no number there.
 */
function writeReply(result: unknown): [status: number, size: number] {
	return Array.isArray(result) ? [Number(result[0]), Number(result[1])] : [Number.NaN, Number.NaN];
}

/** The summary text a write script keeps for `spend` (see `SPEND_FIELD`): "" for none, and for one it cannot hold. */
function spendArg(spend: SessionSpend | undefined): string {
	return (spend && encodeSpendSummary(spend)) ?? "";
}

/**
 * The cost a path's spend field publishes, from what {@link READ_SPEND_SCRIPT} returns for it: the key's `length`,
 * the `field`, the path's `generation` value and its `mtime`. Defined only while the field is bound (see
 * `SPEND_FIELD`): its summary decodes, its size is `length`, the generation value it names is `generation`, and that
 * value's mtime is `mtime`. A path with no stored mtime has none; nothing here reads the clock.
 */
function boundSpend(length: unknown, field: unknown, generation: unknown, mtime: unknown): number | undefined {
	if (typeof length !== "number" || typeof field !== "string") return undefined;
	if (typeof generation !== "string" || typeof mtime !== "string") return undefined;
	if (field.slice(SPEND_SUMMARY_CHARS) !== ` ${generation}`) return undefined;
	const spend = decodeSpendSummary(field.slice(0, SPEND_SUMMARY_CHARS));
	if (spend === undefined || spend.size !== length) return undefined;
	return /^\S+ (.*)$/s.exec(generation)?.[1] === mtime ? spend.cost : undefined;
}

/**
 * Redis-backed implementation of {@link SessionStorage}. Each session JSONL
 * file maps to a Redis STRING key, with per-key metadata (mtime, title, and
 * the write generation a chunked read checks) tracked in sibling HASHes. This
 * process keeps only a metadata index (`size`, `mtimeMs`) in memory so
 * synchronous `existsSync` / `statSync` / `listFilesSync` calls remain
 * available without mirroring full content, for the paths it loaded (a scoped
 * `refresh` or `load`, or a `refresh()` of every key); every read takes the title
 * metadata in the script that reads the bytes. A full rewrite streams its body
 * in parts to a staging key of its own and swaps it in (see
 * `writeFullStream`), and a chunked read (`readChunks`), which the check
 * after a failed publish and the loaders of long sessions take, fetches the
 * stored text in windows of at most {@link READ_WINDOW_BYTES}, so neither
 * holds the body as one value.
 */
export class RedisSessionStorage extends IndexedSessionStorage {
	/** Always set: the Redis backend reads a session window by window. */
	declare readonly readChunks: NonNullable<IndexedSessionStorage["readChunks"]>;
	/**
	 * Open the store and return the ready-to-use storage, with no key loaded:
	 * refresh or load the directory a session manager writes in before passing
	 * the storage into `SessionManager.create()`, so its synchronous lookups
	 * (session resume, recent sessions, EPERM-backup recovery) and writes
	 * answer for that directory.
	 */
	static async create(options: RedisSessionStorageOptions): Promise<RedisSessionStorage> {
		const storage = new RedisSessionStorage(new RedisSessionStorageBackend(options));
		await storage.initialize();
		return storage;
	}

	/**
	 * The operator's step that enables the path index of `options.prefix`. Run it only once every writer of the
	 * prefix runs a build that keeps the index. Grant its index keys to every writer's Redis user, then restart
	 * every writer process or drain every operation begun before the grant; only then enable (docs/session.md).
	 * An older build does not keep the index. It marks the prefix filling, after which every
	 * writer keeps the derived keys; fills them for the keys stored before, a SCAN batch at a time; then
	 * records the fill as done, and only then do reads use the index. Running it again goes on with a fill
	 * that stopped. It rejects, recording nothing more, where a disabling step or a later enabling step
	 * overtook it.
	 */
	static async enablePathIndex(options: RedisSessionStorageOptions): Promise<void> {
		await new RedisSessionStorageBackend(options).enablePathIndex();
	}

	/**
	 * The operator's step that disables the path index of `options.prefix`, before an older build writes the
	 * prefix again: it deletes the mark and every derived key in one script, so from its next read every client
	 * reads the prefix by SCAN, writers stop keeping the index, and no earlier enabling step changes anything.
	 */
	static async disablePathIndex(options: RedisSessionStorageOptions): Promise<void> {
		await new RedisSessionStorageBackend(options).disablePathIndex();
	}
}

class RedisSessionStorageBackend implements SessionStorageBackend {
	readonly comparesSessionBody = true;
	readonly #client: RedisSessionStorageClient;
	readonly #prefix: string;
	readonly #scanCount: number;
	/**
	 * Whether the mark this client last read, in a script that declared the derived keys and the mark, was filling
	 * or done: each write script's reply and the scope read's report it, and a whole or id read that returns rows
	 * found it done. While it is, a write that Redis refuses before running it writes nothing and fails (see
	 * `#write`). It starts false, and a later reply that finds no mark makes it false again.
	 */
	#indexSeen = false;
	/**
	 * The command that runs read scripts: `EVAL`, as the base sends them, until Redis refuses it to this user and
	 * runs the script with `EVAL_RO` (Redis 7 and later, for a user whose key grant is read-only); see `#evalRead`.
	 */
	#readCommand: "EVAL" | "EVAL_RO" = "EVAL";
	readonly #captureLease: { expiryMs: number; heartbeatMs: number };
	/**
	 * Each capture reservation this store made, by token: its path, its renewal timer (see `CAPTURE_SCRIPT`) and the
	 * local clock at its last successful renewal, which is when it was recorded until one succeeds. The field lives
	 * `expiryMs` past each renewal on the server's clock, so once that long has passed here with no renewal through,
	 * this store no longer holds the reservation.
	 */
	readonly #captureBeats = new Map<
		string,
		{ path: string; timer: ReturnType<typeof setInterval>; lastRenewMs: number }
	>();
	/** The tokens a renewal found expired (see `CAPTURE_SCRIPT`): their captures end with a refusal. */
	readonly #captureLost = new Set<string>();

	constructor(options: RedisSessionStorageOptions) {
		this.#client = options.client;
		this.#prefix = options.prefix ?? DEFAULT_PREFIX;
		this.#scanCount = options.scanCount ?? DEFAULT_SCAN_COUNT;
		const lease = options.captureLease ?? { expiryMs: 30_000, heartbeatMs: 10_000 };
		if (!(lease.heartbeatMs > 0 && lease.expiryMs > lease.heartbeatMs)) {
			throw new Error(
				`RedisSessionStorage: captureLease.expiryMs must exceed captureLease.heartbeatMs, which must be positive (got ${JSON.stringify(lease)})`,
			);
		}
		this.#captureLease = lease;
	}

	/** Run `CAPTURE_SCRIPT` for `op` on `path`'s reservation `token`; true unless a renewal found it expired. */
	async #capture(op: "reserve" | "renew" | "release", path: string, token: string): Promise<boolean> {
		const reply = await this.#client.send("EVAL", [
			CAPTURE_SCRIPT,
			"1",
			this.#generationKey(),
			op,
			path,
			token,
			String(this.#captureLease.expiryMs),
		]);
		return Number(reply) === 1;
	}

	/** {@link SessionStorageBackend.scopeReads}: a directory by one bounded lexicographic set read, a path by its key. */
	readonly scopeReads = "range";

	/**
	 * {@link SessionStorageBackend.readsStoredRows}: a whole read gives the session's stored byte length and mtime
	 * with its bytes ({@link READ_FULL_SCRIPT}), and the first window of a chunked read its size and mtime
	 * ({@link READ_WINDOW_SCRIPT}), each from the script that reads the bytes.
	 */
	readonly readsStoredRows = true;

	/** Opening a store neither enables nor fills the derived index; marked-prefix writes maintain it. */
	async init(): Promise<void> {}

	/**
	 * Runs write `script` with `wide`, unless `tryWide` is false: this call's base keys, every derived key and the
	 * mark. The reply ends with the mark the script found (see `indexMode`), which becomes `#indexSeen`. Where Redis
	 * refuses a declared key before running the script, it runs the base-key `narrow` variant, as a build without
	 * the index writes, only while the mark this client last saw was absent: the refused attempt is one extra
	 * command, and a user narrowed to the base's keys on a prefix nobody enabled keeps the base's answer. While that
	 * mark was filling or done it writes nothing and fails with a `NOPERM` error that names the prefix and says to
	 * restart the writer: a base-key write would leave the index without the file, and the refusal alone cannot
	 * tell that prefix from one disabled since (docs/session.md gives the order that avoids it). Any other error
	 * propagates, so no script publishes twice. Refusals are not remembered: the next operation tries the wide keys
	 * again, so a grant takes effect at once.
	 */
	async #write(
		script: string,
		wide: string[],
		narrow: string[],
		argv: string[],
		tryWide = true,
	): Promise<{ reply: unknown; refused: boolean }> {
		if (tryWide) {
			try {
				const reply = await this.#client.send("EVAL", [script, String(wide.length), ...wide, ...argv]);
				if (Array.isArray(reply)) this.#indexSeen = Number(reply.at(-1)) === 1;
				return { reply, refused: false };
			} catch (err) {
				if (!KEY_REFUSAL.test(toError(err).message)) throw err;
				if (this.#indexSeen) {
					throw new Error(
						`NOPERM this writer last read the path index of ${this.#prefix} as filling or enabled, and Redis now refuses its user the index's keys, so it wrote nothing. Restart the writer; to narrow writers to the base's keys, run the disabling step, restart every writer, then narrow (docs/session.md).`,
						{ cause: err },
					);
				}
			}
		}
		return {
			reply: await this.#client.send("EVAL", [script, String(narrow.length), ...narrow, ...argv]),
			refused: true,
		};
	}

	/**
	 * Runs read-only `script` with `wide`, unless `tryWide` is false: the base's keys, every derived key and the
	 * mark. Where Redis refuses that before running the script, it runs the base-key `narrow` variant whatever mark
	 * this client last saw, since a read publishes nothing; with no `narrow` the reply is undefined, and the caller
	 * reads as a build without the index does. Both attempts go through `#evalRead`.
	 */
	async #read(
		script: string,
		wide: string[],
		narrow: string[] | null,
		argv: string[],
		tryWide = true,
	): Promise<{ reply: unknown; refused: boolean }> {
		if (tryWide) {
			try {
				return { reply: await this.#evalRead(script, wide, argv, false), refused: false };
			} catch (err) {
				if (!refusedAtDispatch(err, this.#readCommand)) throw err;
			}
		}
		if (narrow === null) return { reply: undefined, refused: true };
		return { reply: await this.#evalRead(script, narrow, argv, true), refused: true };
	}

	/**
	 * Runs read-only `script` over `keys` with `#readCommand`. Where Redis refuses this user that command, or (with
	 * `keyRefusal`) one of `keys`, before running the script, the other command runs it once and, when Redis runs
	 * it, becomes `#readCommand`: `EVAL_RO` (Redis 7 and later) runs a read script for a user whose key grant is
	 * read-only (`%R~`), which `EVAL` refuses, and `EVAL` runs one for a user that may not run `EVAL_RO`. Where that
	 * attempt is refused too, or Redis has no `EVAL_RO` (Redis 6), the first refusal propagates. A wide read retries
	 * a refused command only, never a refused key, so a user limited to the base's keys still reaches its base-key
	 * variant after one refusal.
	 */
	async #evalRead(script: string, keys: string[], argv: string[], keyRefusal: boolean): Promise<unknown> {
		const command = this.#readCommand;
		const args = [script, String(keys.length), ...keys, ...argv];
		try {
			return await this.#client.send(command, args);
		} catch (err) {
			const message = toError(err).message;
			if (!commandRefused(message, command) && !(keyRefusal && KEY_REFUSAL.test(message))) throw err;
			const other = command === "EVAL" ? "EVAL_RO" : "EVAL";
			try {
				const reply = await this.#client.send(other, args);
				this.#readCommand = other;
				return reply;
			} catch (retry) {
				if (refusedAtDispatch(retry, other) || NO_EVAL_RO.test(toError(retry).message)) throw err;
				throw retry;
			}
		}
	}

	/** {@link RedisSessionStorage.enablePathIndex}. */
	async enablePathIndex(): Promise<void> {
		const keys = this.#indexKeys();
		const mark = String(
			await this.#client.send("EVAL", [ENABLE_INDEX_SCRIPT, String(keys.length), ...keys, crypto.randomUUID()]),
		);
		if (mark.startsWith("done:")) return;
		const token = mark.startsWith("filling:") ? mark.slice("filling:".length) : "";
		if (!token) throw new Error(`RedisSessionStorage: ${this.#markKey()} holds ${JSON.stringify(mark)}, no mark`);
		const filePrefix = this.#fileKey("");
		const pattern = keysStartingWith(filePrefix);
		let cursor = "0";
		do {
			const [next, found] = await this.#client.scan(cursor, "MATCH", pattern, "COUNT", String(this.#scanCount));
			cursor = next;
			if (found.length === 0) continue;
			const filled = await this.#client.send("EVAL", [
				FILL_INDEX_SCRIPT,
				String(keys.length),
				...keys,
				token,
				filePrefix,
				...found.map(key => key.slice(filePrefix.length)),
			]);
			if (Number(filled) === -2) return;
			if (Number(filled) < 0) throw this.#overtaken();
		} while (cursor !== "0");
		const finished = await this.#client.send("EVAL", [FINISH_INDEX_SCRIPT, "1", this.#markKey(), token]);
		if (Number(finished) !== 1) throw this.#overtaken();
	}

	#overtaken(): Error {
		return new Error(
			`RedisSessionStorage: a disabling or later enabling step overtook the path index fill of ${this.#prefix}`,
		);
	}

	/** {@link RedisSessionStorage.disablePathIndex}. */
	async disablePathIndex(): Promise<void> {
		const keys = this.#indexKeys();
		await this.#client.send("EVAL", [DISABLE_INDEX_SCRIPT, String(keys.length), ...keys]);
	}

	/**
	 * Every path, size and mtime of the whole store or of `scope`. Where the path index is done, the whole list is
	 * one script, with no per-path command unless its size row is missing, and a scope is one script too, with a
	 * bounded `ZRANGEBYLEX` per directory (also on Redis 6, unlike `ZRANGE … BYLEX`). Else, and for a user limited
	 * to the base's keys, the keys are read as a build without the index reads them (`#scanRows`), after the
	 * marker-checking or dispatch-refused script.
	 */
	async loadIndex(scope?: SessionStorageBackendScope): Promise<SessionStorageIndexEntry[]> {
		const filePrefix = this.#fileKey("");
		if (!scope) {
			const { reply } = await this.#read(
				LOAD_INDEX_SCRIPT,
				[this.#pathsKey(), this.#sizesKey(), this.#metaKey(), this.#markKey(), this.#idsKey(), this.#idOrderKey()],
				null,
				[filePrefix],
			);
			if (!Array.isArray(reply)) return this.#scanRows([""]);
			this.#indexSeen = true;
			return indexEntries(reply);
		}
		return (await this.#scopeRows(scope, "")).rows;
	}

	/**
	 * {@link SessionStorageBackend.loadIndexAndFindPathsById}: the rows of `scope` and the files of `id`'s rows from
	 * one script ({@link SCOPE_ROWS_SCRIPT}), which reads the mark at every call: where it reads `done:` the
	 * directories come from the path set and the files from the id rows; else the directories are read as
	 * {@link loadIndex} reads them, and `found` is `undefined`, as {@link findPathsById} answers there. An id that
	 * gets no row ({@link sessionIdRowKey}) finds none, as {@link findPathsById} answers it.
	 */
	async loadIndexAndFindPathsById(
		scope: SessionStorageBackendScope,
		id: string,
		fallbackDirs: readonly string[],
	): Promise<{ rows: SessionStorageIndexEntry[]; found: SessionStorageIndexEntry[] | undefined }> {
		const key = sessionIdRowKey(id);
		if (key === undefined) return { rows: (await this.#scopeRows(scope, "")).rows, found: [] };
		return this.#scopeRows(scope, key, fallbackDirs);
	}

	/**
	 * The rows of `scope`, and the files of `id` ("" for none) from the same fresh mark decision. Directory
	 * fallback scans non-overlapping prefixes; a refused multi-path read shares one discovery walk and measures
	 * only scoped files. A refused capability probe is retried by the next operation.
	 */
	async #scopeRows(
		scope: SessionStorageBackendScope,
		id: string,
		fallbackDirs: readonly string[] = [],
	): Promise<{ rows: SessionStorageIndexEntry[]; found: SessionStorageIndexEntry[] | undefined }> {
		if (scope.dirs.length === 0 && scope.paths.length === 0 && id === "") return { rows: [], found: undefined };
		const filePrefix = this.#fileKey("");
		const dirs = outermostPrefixes(scope.dirs);
		const fallbackPrefixes = [...dirs, ...fallbackDirs];
		const bounds = dirs.flatMap(dir => pathPrefixBounds(dir));
		const entries: SessionStorageIndexEntry[] = [];
		let found: SessionStorageIndexEntry[] | undefined;
		let read = false;
		for (let start = 0; start === 0 || start < scope.paths.length; start += PATH_ROWS_BATCH) {
			const first = start === 0;
			const count = first ? dirs.length : 0;
			const rows = await this.#read(
				SCOPE_ROWS_SCRIPT,
				[this.#metaKey(), this.#pathsKey(), this.#sizesKey(), this.#markKey(), this.#idsKey(), this.#idOrderKey()],
				null,
				[
					filePrefix,
					String(count),
					first ? id : "",
					...(count > 0 ? bounds : []),
					...scope.paths.slice(start, start + PATH_ROWS_BATCH),
				],
			);
			const [flag, scoped, idRows] = Array.isArray(rows.reply) ? rows.reply : [0, [], null];
			if (rows.refused || Number(flag) === -1) {
				const paths = new Set(scope.paths);
				const scanPrefixes = scope.paths.every(file => fallbackPrefixes.some(dir => file.startsWith(dir)))
					? fallbackPrefixes
					: scope.paths.length === 1 && fallbackPrefixes.length === 0
						? scope.paths
						: [""];
				return {
					rows: await this.#scanRows(
						scanPrefixes,
						file => paths.has(file) || fallbackPrefixes.some(dir => file.startsWith(dir)),
					),
					found: undefined,
				};
			}
			this.#indexSeen = Number(flag) !== 0;
			if (first) {
				read = Number(flag) === 1;
				if (Array.isArray(idRows)) found = indexEntries(idRows);
			}
			for (const entry of indexEntries(scoped)) entries.push(entry);
		}
		if (!read && fallbackPrefixes.length > 0) {
			const known = new Set(entries.map(entry => entry.path));
			for (const entry of await this.#scanRows(fallbackPrefixes, file => !known.has(file))) entries.push(entry);
		}
		return { rows: entries, found };
	}

	/**
	 * The rows under `dirs` (key prefixes), keeping the legacy whole meta read and client commands. `keep`
	 * filters discovered paths before any STRLEN, so a refused scoped read never measures an unrelated file.
	 */
	async #scanRows(dirs: readonly string[], keep?: (path: string) => boolean): Promise<SessionStorageIndexEntry[]> {
		const filePrefix = this.#fileKey("");
		const meta: Record<string, string> = (await this.#client.hgetall(this.#metaKey())) ?? {};
		const keys = new Set<string>();
		const prefixes = outermostPrefixes(dirs);
		for (const dir of prefixes) {
			for (const key of await this.#scanFileKeys(this.#fileKey(dir))) {
				if (!keep || keep(key.slice(filePrefix.length))) keys.add(key);
			}
		}
		const fallbackMtimeMs = Date.now();
		return Promise.all(
			[...keys].map(async key => {
				const path = key.slice(filePrefix.length);
				const size = await this.#client.strlen(key);
				const raw = meta[path];
				const mtimeMs = raw === undefined ? Number.NaN : Number(raw);
				return { path, size, mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : fallbackMtimeMs };
			}),
		);
	}

	/**
	 * {@link READ_FULL_SCRIPT}: the session's text, which a reply of bytes that are not UTF-8 fails with
	 * {@link SessionStoredBytesNotUtf8Error}, with its title, mtime, stored byte length and cover ({@link wholeRead}).
	 */
	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const reply = await this.#evalRead(
			READ_FULL_SCRIPT,
			[this.#fileKey(path), this.#titleMetaKey(), this.#metaKey(), this.#generationKey()],
			[path],
			true,
		);
		if (!Array.isArray(reply)) return null;
		return wholeRead(path, reply);
	}

	/** The same read and grants as `readFull`, with a size-only reply when a cached-small path grew large. */
	async readFullCapped(
		path: string,
		maxBytes: number,
	): Promise<SessionStorageFullRead | { size: number; mtimeMs: number } | null> {
		const reply = await this.#evalRead(
			READ_FULL_SCRIPT,
			[this.#fileKey(path), this.#titleMetaKey(), this.#metaKey(), this.#generationKey()],
			[path, String(maxBytes)],
			true,
		);
		if (!Array.isArray(reply)) return null;
		if (reply[0] === null || reply[0] === false) {
			return { size: Number(reply[1]), mtimeMs: storedMtime(reply[3], Date.now()) };
		}
		return wholeRead(path, reply);
	}

	async readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		const reply = await this.#evalRead(
			READ_SLICES_SCRIPT,
			[this.#fileKey(path), this.#titleMetaKey()],
			[path, String(prefixBytes), String(suffixBytes)],
			true,
		);
		if (!Array.isArray(reply)) return ["", "", undefined];
		return [String(reply[0] ?? ""), String(reply[1] ?? ""), decodeTitleMeta(reply[2])];
	}

	/** Head reads retain the slice script's distinction between an empty body and an absent key. */
	async readHeads(
		paths: readonly string[],
		prefixBytes: number,
	): Promise<Map<string, { head: string; title: SessionStorageReadTitle }>> {
		const { results } = await mapWithConcurrencyLimitAllSettled([...paths], 16, async path => {
			const reply = await this.#evalRead(
				READ_SLICES_SCRIPT,
				[this.#fileKey(path), this.#titleMetaKey()],
				[path, String(prefixBytes), "0"],
				true,
			);
			return Array.isArray(reply) ? { head: String(reply[0] ?? ""), title: decodeTitleMeta(reply[2]) } : undefined;
		});
		const heads = new Map<string, { head: string; title: SessionStorageReadTitle }>();
		for (let i = 0; i < paths.length; i++) {
			const result = results[i];
			if (result?.status === "rejected") throw result.reason;
			if (result?.status === "fulfilled" && result.value !== undefined) heads.set(paths[i], result.value);
		}
		return heads;
	}

	/** Redis replies already keep a leading U+FEFF, so both head views share the same bounded reads. */
	readStoredHeads(
		paths: readonly string[],
		prefixBytes: number,
	): Promise<Map<string, { head: string; title: SessionStorageReadTitle }>> {
		return this.readHeads(paths, prefixBytes);
	}

	/**
	 * The window the script picks by the title it reads with it, which starts
	 * and ends between characters so its text encodes back to its bytes, cut
	 * back to the window's own bytes: for a session with title metadata the
	 * window `titled` names; for one without, the bytes GETRANGE gives from
	 * `offset` (`READ_FROM_SCRIPT`), as Redis storage's reads from an offset
	 * always have: a negative offset counts from the end.
	 */
	async readFrom(
		path: string,
		offset: number,
		maxBytes: number | undefined,
		titled: SessionStorageStoredWindow,
	): Promise<SessionStorageWindowRead | null> {
		const { reply: result } = await this.#read(
			READ_FROM_SCRIPT,
			[
				this.#fileKey(path),
				this.#titleMetaKey(),
				this.#sizesKey(),
				this.#markKey(),
				this.#idsKey(),
				this.#idOrderKey(),
				this.#pathsKey(),
			],
			[this.#fileKey(path), this.#titleMetaKey()],
			[
				String(offset),
				maxBytes === undefined ? "" : String(maxBytes),
				String(titled.start),
				titled.maxBytes === undefined ? "" : String(titled.maxBytes),
				path,
			],
		);
		if (!Array.isArray(result)) return null;
		const before = Number(result[3]);
		const bytes = Buffer.from(String(result[1]), "utf-8").subarray(before, before + Number(result[4]));
		return { bytes, size: Number(result[0]), title: decodeTitleMeta(result[2]) };
	}

	/**
	 * The read's start record, with the title metadata, the size and the mtime its first window read,
	 * then the stored bytes from `fromByte`, a window of at most
	 * {@link READ_WINDOW_BYTES} per script (`READ_WINDOW_SCRIPT`), each window
	 * one chunk. A window starts and ends between characters, so its text
	 * decodes and encodes back to its bytes; a read from inside a character
	 * fetches that character whole and yields its bytes from `fromByte` on. A
	 * window whose stored bytes are not UTF-8 fails the read with
	 * {@link SessionStoredBytesNotUtf8Error} ({@link checkStoredText}).
	 *
	 * The read stops at the size its first window saw, so an append made
	 * meanwhile is left out. Each later window fails the read with
	 * {@link SessionReadConflictError}, before it yields anything, when the key
	 * is gone or shorter than that size. When the first window found the
	 * session's generation token, a later window at another generation fails
	 * it too: a full write, a move or a delete gives the session a new token
	 * whatever bytes it leaves, and a write of an earlier version takes the
	 * token away (with the exceptions `READ_WINDOW_SCRIPT` names), so the
	 * windows the read yields come from the session as its first window saw
	 * it, title included (a title update keeps the token but no byte), and a
	 * read that its consumer stops early needs no check.
	 *
	 * When the first window found none (an earlier version wrote the session
	 * last), the read runs as it did before generations: a later window that
	 * finds a token (this version wrote since) fails it, an earlier version's
	 * append does not, and once the bytes the read yielded come from more than
	 * one window, one script at its end (`CHECK_WINDOWS_SCRIPT`) checks that
	 * the key holds them still, by each window's byte length and SHA-1, with
	 * the title the first window read. That check runs when the read ends, and
	 * also when its consumer closes it before that (a `break` out of its loop),
	 * whose `return()` then rejects with the conflict; a read that fails runs
	 * none. Such a read does not see an earlier version's rewrite to more bytes
	 * that keeps the windows it read and the title.
	 *
	 * With `maxBytes` the read yields at most that many bytes from `fromByte`:
	 * it stops there, or at the size when that is sooner, and a window that
	 * reaches the stop asks for at most 3 bytes past it. A window ends before
	 * a character its next byte continues, so those bytes keep the stop's last
	 * character whole for the text the script returns, and the read cuts its
	 * byte view at the stop; no window starts past the stop. A read of no
	 * bytes asks its only window for a byte past any session's end, so the
	 * script reads the size, the generation and the title and no byte. The
	 * checks above compare the windows as fetched, those bytes included.
	 *
	 * With `headBytes` ({@link SessionStorage.readChunksWithHead}) one window
	 * first reads the session's first `headBytes` bytes (fewer where a
	 * character would be cut) with its generation, and the start record gives
	 * them (`head`) only when the read's first window finds that generation: a
	 * full write between the two fails the read with
	 * {@link SessionReadConflictError}, and the later windows hold to the same
	 * generation as above, so the head and the bytes come from one session. A
	 * session no generation names (an earlier version wrote it last) gives no
	 * head, and its reader reads it whole.
	 */
	async *readChunks(
		path: string,
		fromByte: number,
		maxBytes?: number,
		headBytes?: number,
	): AsyncGenerator<SessionStorageChunk> {
		const key = this.#fileKey(path);
		const base = [key, this.#metaKey(), this.#generationKey(), this.#titleMetaKey()];
		const wide = [...base, this.#sizesKey(), this.#markKey(), this.#idsKey(), this.#idOrderKey(), this.#pathsKey()];
		// The size, the generation and the title metadata (as the title hash holds it) the first window saw.
		let first: { stop: number; generation: string; title: unknown } | undefined;
		// The end check's arguments: the byte the first window starts at, then each window's byte length and SHA-1.
		const windows: string[] = [];
		let failed = false;
		// A read with no limit: what it covers, which a check of what the store still holds compares (readCover): the
		// SHA-1 of the bytes it yields from its first byte on (`rest`), or the generation that names the session.
		const cover = maxBytes === undefined ? emptyReadCover(Math.max(0, Math.trunc(fromByte)), 0) : undefined;
		// A session no generation names (an earlier version wrote it last): its read hashes the bytes it yields; a
		// session a generation names is covered by that generation and its size, and its read hashes nothing.
		let rest: Bun.CryptoHasher | undefined;
		// Whether the read reached the stop its first window set.
		let ended = false;
		// Whether this read's first window found this user limited to the base's keys: the rest go narrow at once.
		let refused = false;
		try {
			// The session's first bytes and the generation they were read at, for a read asked for them.
			let head: { bytes: Uint8Array; generation: string } | undefined;
			if (headBytes !== undefined) {
				const window = await this.#read(
					READ_WINDOW_SCRIPT,
					wide,
					base,
					["0", String(Math.max(1, Math.min(READ_WINDOW_BYTES, Math.trunc(headBytes)))), "", path],
					true,
				);
				refused = window.refused;
				if (!Array.isArray(window.reply)) throw enoent(path);
				const generation = String(window.reply[1]);
				const bytes = windowBytes(path, String(window.reply[4]), Number(window.reply[2]), window.reply[8]);
				if (generation !== UNVERSIONED) head = { bytes: bytes.subarray(0, Number(window.reply[2])), generation };
			}
			let at = Math.max(0, Math.trunc(fromByte));
			// The byte a read with a limit yields none from.
			const limit = maxBytes === undefined ? undefined : at + maxBytes;
			// Where the read stops: the size its first window saw, or the limit when that is sooner.
			let stop: number;
			do {
				const window = await this.#read(
					READ_WINDOW_SCRIPT,
					wide,
					base,
					[
						// A window can only be asked to start at the limit when there is none to read.
						String(limit !== undefined && at >= limit ? Number.MAX_SAFE_INTEGER : at),
						String(limit === undefined ? READ_WINDOW_BYTES : Math.min(READ_WINDOW_BYTES, limit - at + 3)),
						first === undefined ? "" : String(first.stop),
						path,
					],
					!refused,
				);
				refused ||= window.refused;
				const reply = window.reply;
				if (!Array.isArray(reply)) {
					if (first === undefined) throw enoent(path);
					throw new SessionReadConflictError(path);
				}
				const size = Number(reply[0]);
				const generation = String(reply[1]);
				if (first === undefined) {
					// A full write since the head was read: the head is another session's.
					if (head && generation !== head.generation) throw new SessionReadConflictError(path);
					first = { stop: size, generation, title: reply[6] };
					const title = decodeTitleMeta(first.title);
					if (cover) {
						cover.size = size;
						cover.title = title;
						if (generation === UNVERSIONED) rest = new Bun.CryptoHasher("sha1");
					}
					yield {
						title,
						stored: { size, mtimeMs: storedMtime(reply[7], Date.now()) },
						...(head ? { head: head.bytes } : {}),
						...(cover ? { cover } : {}),
					};
				} else if (size < first.stop || generation !== first.generation) {
					// Without a token at either window both read `UNVERSIONED`, and the check at the read's end decides.
					throw new SessionReadConflictError(path);
				}
				stop = limit === undefined ? first.stop : Math.min(first.stop, limit);
				const length = Number(reply[2]);
				if (length === 0) {
					ended = true;
					return;
				}
				// Only a first window from inside a character starts before `at`.
				const before = Number(reply[5]);
				if (windows.length === 0) windows.push(String(at - before));
				windows.push(String(length), String(reply[3]));
				const bytes = windowBytes(path, String(reply[4]), length, reply[8]);
				// The window's bytes from `at` up to the stop: a window toward a limit can hold up to 3 bytes past it.
				const end = Math.min(bytes.byteLength, before + stop - at);
				at += length - before;
				if (end > before) {
					const out = before > 0 || end < bytes.byteLength ? bytes.subarray(before, end) : bytes;
					rest?.update(out);
					yield out;
				}
			} while (at < stop);
			ended = true;
		} catch (err) {
			failed = true;
			throw err;
		} finally {
			// Without a token, more than one window: at the read's end, or where its consumer closed it, unless failing.
			if (!failed && first?.generation === UNVERSIONED && windows.length > 3) {
				await this.#confirmWindows(path, key, first.title, windows);
			}
			// What the read covered names its snapshot once the read reached its stop and its check passed.
			if (!failed && ended && cover && first) {
				cover.items.push(
					rest
						? { kind: "r", at: cover.from, digest: rest.digest("hex") }
						: { kind: "v", at: 0, digest: first.generation },
				);
				cover.complete = true;
			}
		}
	}

	/**
	 * Fail with {@link SessionReadConflictError} unless `key` still holds the
	 * windows a {@link readChunks} of `path` yielded, and the title hash the
	 * `title` its first window read (a value, or none): `windows` is the byte
	 * the first one starts at, then each one's byte length and SHA-1.
	 */
	async #confirmWindows(path: string, key: string, title: unknown, windows: string[]): Promise<void> {
		const held = await this.#evalRead(
			CHECK_WINDOWS_SCRIPT,
			[key, this.#titleMetaKey()],
			[path, typeof title === "string" ? "1" : "0", typeof title === "string" ? title : "", ...windows],
			true,
		);
		if (Number(held) !== 1) throw new SessionReadConflictError(path);
	}

	/**
	 * {@link SessionStorageBackend.readCover}: {@link READ_COVER_SCRIPT}, one script whose server takes the SHA-1 of
	 * the session's first `headBytes` bytes and of its bytes from `fromByte` on, the items a {@link readChunks} with
	 * no limit covers; with `byRevision`, while a generation names the session, that generation alone (a `"v"` item).
	 */
	async readCover(
		path: string,
		fromByte: number,
		headBytes: number,
		byRevision?: boolean,
	): Promise<(SessionStoredCover & { mtimeMs: number }) | null> {
		const from = Math.max(0, Math.trunc(fromByte));
		const head = Math.max(0, Math.trunc(headBytes));
		const reply = await this.#evalRead(
			READ_COVER_SCRIPT,
			[this.#fileKey(path), this.#metaKey(), this.#titleMetaKey(), this.#generationKey()],
			[path, String(from), String(head), byRevision ? "1" : ""],
			true,
		);
		if (!Array.isArray(reply)) return null;
		const items: SessionCoverItem[] = [];
		if (typeof reply[5] === "string" && reply[5] !== "") {
			items.push({ kind: "v", at: 0, digest: reply[5] });
		} else {
			if (head > 0) items.push({ kind: "h", at: 0, digest: String(reply[3]) });
			items.push({ kind: "r", at: from, digest: String(reply[4]) });
		}
		return {
			size: Number(reply[0]),
			mtimeMs: storedMtime(reply[2], Date.now()),
			title: decodeTitleMeta(reply[1]),
			items,
		};
	}

	/**
	 * {@link WRITE_FULL_SCRIPT}: with `spend`, the script keeps its summary in the path's spend field, bound to the
	 * generation it gives (see `SPEND_FIELD`); without one it deletes the field.
	 */
	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		spend?: SessionSpend,
		expectedBody?: SessionBodyFingerprint,
		expectedAncestors?: readonly SessionAncestorCondition[],
	): Promise<void> {
		const base = [this.#fileKey(path), this.#metaKey(), this.#titleMetaKey(), this.#generationKey()];
		const ancestorKeys = expectedAncestors?.map(ancestor => this.#fileKey(ancestor.path)) ?? [];
		const { reply: result } = await this.#write(
			WRITE_FULL_SCRIPT,
			[...base, ...this.#indexKeys(), ...ancestorKeys],
			[...base, ...ancestorKeys],
			[
				content,
				path,
				String(mtimeMs),
				title ? "1" : "0",
				title ? encodeTitleMeta(title) : "",
				expectedSize === undefined ? "" : String(expectedSize ?? -1),
				crypto.randomUUID(),
				storedSessionId(content) ?? "",
				spendArg(spend),
				expectedBody?.digest ?? "",
				expectedBody?.title ? encodeTitleMeta(expectedBody.title) : "",
				...(expectedAncestors?.flatMap(({ path, size, fingerprint }) => [
					path,
					String(size),
					fingerprint.digest,
					fingerprint.title ? encodeTitleMeta(fingerprint.title) : "",
				]) ?? []),
			],
		);
		const [status, size] = writeReply(result);
		if (status === CAPTURED_REPLY) throw new SessionCaptureReservedError(path);
		if ((expectedSize === undefined && !ancestorKeys.length) || status === 1) return;
		const ancestor =
			Array.isArray(result) && result.length === 4 ? expectedAncestors?.[Number(result[2]) - 1] : undefined;
		throw sizeConflict(ancestor?.path ?? path, ancestor?.size ?? expectedSize ?? null, size);
	}

	/**
	 * {@link writeFull} from a stream. Each part of at most
	 * {@link STAGING_PART_BYTES}, ending on a character boundary, is appended
	 * to a staging key of this write's alone, `<prefix>staging:<path>#<random
	 * UUID>`, which expires {@link STALE_STAGING_MS} after its last part, so a
	 * killed writer's goes; then one script checks the session's size, checks
	 * that the staging key holds the whole body, renames it over the file key
	 * and sets the mtime, title, generation and id row. No other write knows
	 * the staging key, so none can rename it, and no listing sees it (they scan
	 * file keys). A failure deletes the staging key; on an unmarked prefix a
	 * metadata failure can leave the published body, as in the base. `spend`
	 * as {@link writeFull} takes it, kept by the swap's script.
	 */
	async writeFullStream(
		path: string,
		chunks: AsyncIterable<Uint8Array>,
		byteLength: number,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		spend?: SessionSpend,
	): Promise<void> {
		const staging = `${this.#prefix}staging:${path}#${crypto.randomUUID()}`;
		let result: unknown;
		try {
			let staged = 0;
			// The body's head, as much of it as the id row rule reads (see storedSessionId).
			let head = "";
			for await (const part of utf8Parts(chunks, STAGING_PART_BYTES)) {
				await this.#client.send("EVAL", [STAGE_PART_SCRIPT, "1", staging, part.text, String(STALE_STAGING_MS)]);
				staged += part.byteLength;
				if (head.length < SESSION_HEADER_PREFIX_BYTES) {
					head += part.text.slice(0, SESSION_HEADER_PREFIX_BYTES - head.length);
				}
			}
			if (staged !== byteLength) {
				throw new Error(`RedisSessionStorage: a full write of ${path} streamed ${staged} bytes, not ${byteLength}`);
			}
			const base = [staging, this.#fileKey(path), this.#metaKey(), this.#titleMetaKey(), this.#generationKey()];
			({ reply: result } = await this.#write(WRITE_STAGED_SCRIPT, [...base, ...this.#indexKeys()], base, [
				path,
				String(mtimeMs),
				title ? "1" : "0",
				title ? encodeTitleMeta(title) : "",
				expectedSize === undefined ? "" : String(expectedSize ?? -1),
				String(byteLength),
				crypto.randomUUID(),
				storedSessionId(head) ?? "",
				spendArg(spend),
			]));
		} catch (err) {
			try {
				await this.#client.send("DEL", [staging]);
			} catch {
				// The write's own failure is the one to report; the staging key expires.
			}
			throw err;
		}
		const [status, size] = writeReply(result);
		if (status === 1) return;
		if (status === CAPTURED_REPLY) throw new SessionCaptureReservedError(path);
		if (status === 0) throw sizeConflict(path, expectedSize ?? null, size);
		throw new Error(
			`RedisSessionStorage: the staging key of a full write of ${path} held ${size} bytes, not ${byteLength}`,
		);
	}

	/**
	 * An append onto no bytes starts the file, so its script sets the path's id
	 * row from the line's header, which every append passes: only the script
	 * knows, as it runs, whether the key held bytes before it (another writer
	 * may have emptied it since this store last looked). With `spend`, the
	 * script keeps its summary in the path's spend field, bound to the
	 * generation it gives, as its last write (see `SPEND_FIELD`); without one
	 * it leaves the field, which the longer key no longer matches.
	 */
	async append(
		path: string,
		line: string,
		mtimeMs: number,
		_expectedSize?: number,
		spend?: SessionSpend,
	): Promise<void> {
		const base = [this.#fileKey(path), this.#metaKey(), this.#generationKey(), this.#titleMetaKey()];
		await this.#write(APPEND_SCRIPT, [...base, ...this.#indexKeys()], base, [
			line,
			path,
			String(mtimeMs),
			crypto.randomUUID(),
			storedSessionId(line) ?? "",
			spendArg(spend),
		]);
	}

	/** Rejects with `ENOENT`, storing nothing, when the store holds no session at `path`. */
	async updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		const base = [this.#metaKey(), this.#titleMetaKey(), this.#generationKey(), this.#fileKey(path)];
		const { reply: updated } = await this.#write(UPDATE_TITLE_SCRIPT, [...base, ...this.#indexKeys()], base, [
			path,
			String(mtimeMs),
			encodeTitleMeta(title),
			crypto.randomUUID(),
		]);
		const [status] = writeReply(updated);
		if (status === CAPTURED_REPLY) throw new SessionCaptureReservedError(path);
		if (status !== 1) throw enoent(path);
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
	}

	/**
	 * {@link SessionStorageBackend.readSpend}: one read script ({@link READ_SPEND_SCRIPT}) for all of `paths`, over
	 * the base's keys only (each file key, the generation and meta hashes), through `#evalRead`, so a user whose key
	 * grant is read-only reads it too. A path's cost is its spend field's while the field is bound to the key's
	 * length, its generation value and its mtime (see {@link boundSpend}); a path whose key is missing is left out.
	 * It reads no byte of any key.
	 */
	async readSpend(paths: readonly string[]): Promise<Map<string, number | undefined>> {
		const spends = new Map<string, number | undefined>();
		const unique = [...new Set(paths)];
		if (unique.length === 0) return spends;
		const reply = await this.#evalRead(
			READ_SPEND_SCRIPT,
			[this.#generationKey(), this.#metaKey(), ...unique.map(path => this.#fileKey(path))],
			unique,
			true,
		);
		const rows = Array.isArray(reply) ? reply : [];
		for (let i = 0; i + 4 < rows.length; i += 5) {
			spends.set(String(rows[i]), boundSpend(rows[i + 1], rows[i + 2], rows[i + 3], rows[i + 4]));
		}
		return spends;
	}

	/**
	 * Delete `paths` and, with `dir` and a done index, every indexed key under it, all in one script
	 * ({@link REMOVE_SCRIPT}) that declares each file key it deletes. Without a done index it deletes only `paths`.
	 * A done-index script reads the directory again and, finding a key it was not given, writes nothing and
	 * returns the paths it found: a read-only discovery, after which the delete sends the script again declaring
	 * them, at most {@link REMOVE_REPEATS} times. A directory that changed before each of the first script and
	 * those repeats fails with an error that names it, having written nothing. A script Redis refused before
	 * running it, for a user limited to the base's keys, is no discovery: its base-key variant runs in its place
	 * while this client last saw no mark (see `#write`).
	 */
	async remove(paths: string[], dir?: string): Promise<void> {
		if (paths.length === 0 && dir === undefined) return;
		const base = [this.#metaKey(), this.#titleMetaKey(), this.#generationKey()];
		const filePrefix = this.#fileKey("");
		const indexKeys = this.#indexKeys();
		const bounds = dir === undefined ? ["", ""] : pathPrefixBounds(dir);
		const declared = new Set(paths.map(path => this.#fileKey(path)));
		let tryWide = true;
		for (let discoveries = 1; ; discoveries++) {
			const files = [...declared];
			const { reply, refused } = await this.#write(
				REMOVE_SCRIPT,
				[...base, ...indexKeys, ...files],
				[...base, ...files],
				[filePrefix, ...bounds, String(files.length), ...paths],
				tryWide,
			);
			if (Array.isArray(reply) && Number(reply[0]) === CAPTURED_REPLY) {
				throw new SessionCaptureReservedError(String(reply[1]));
			}
			if (!Array.isArray(reply) || Number(reply[0]) !== 0) return;
			if (discoveries > REMOVE_REPEATS) {
				throw new Error(
					`RedisSessionStorage: the directory ${dir} changed before each of ${discoveries} delete scripts in a row; nothing was deleted`,
				);
			}
			for (const path of reply[1] as string[]) declared.add(this.#fileKey(path));
			// This operation's dispatch-refused capability stays narrow, as a
			// chunked read does. The next operation tries the wide keys again.
			tryWide &&= !refused;
		}
	}

	async move(src: string, dst: string, mtimeMs: number, noReplace = false): Promise<void> {
		const base = [
			this.#fileKey(src),
			this.#fileKey(dst),
			this.#metaKey(),
			this.#titleMetaKey(),
			this.#generationKey(),
		];
		const { reply: moved } = await this.#write(MOVE_SCRIPT, [...base, ...this.#indexKeys()], base, [
			src,
			dst,
			String(mtimeMs),
			noReplace ? "1" : "0",
			crypto.randomUUID(),
		]);
		const [status] = writeReply(moved);
		if (status === CAPTURED_REPLY) throw new SessionCaptureReservedError(src);
		if (status !== 1) throw eexist(dst);
	}

	/**
	 * The stored files whose id row names `id`, in lower case: the members of
	 * its set, with their sizes and mtimes; none for an id no row holds
	 * ({@link sessionIdRowKey}).
	 */
	async findPathsById(id: string): Promise<SessionStorageIndexEntry[] | undefined> {
		const key = sessionIdRowKey(id);
		return key === undefined ? [] : this.#idPaths(["id", key]);
	}

	/**
	 * The stored files whose id starts with `prefix`, by one `ZRANGEBYLEX` of
	 * the id order from `prefix` up to its {@link canonicalSessionIdPrefixEnd};
	 * `undefined` for a `prefix` that is no lower-case prefix of a canonical id
	 * ({@link isCanonicalSessionIdPrefix}), as the SQL store answers it.
	 */
	async findPathsByIdPrefix(prefix: string): Promise<SessionStorageIndexEntry[] | undefined> {
		if (!isCanonicalSessionIdPrefix(prefix)) return undefined;
		const end = canonicalSessionIdPrefixEnd(prefix);
		return this.#idPaths(["range", `[${prefix}`, end === undefined ? "+" : `(${end}`]);
	}

	/** The files `ID_PATHS_SCRIPT` finds for `select` (its arguments after the file-key prefix), as index entries. */
	async #idPaths(select: string[]): Promise<SessionStorageIndexEntry[] | undefined> {
		const { reply } = await this.#read(
			ID_PATHS_SCRIPT,
			[this.#idOrderKey(), this.#metaKey(), this.#sizesKey(), this.#markKey(), this.#idsKey(), this.#pathsKey()],
			null,
			[this.#fileKey(""), ...select],
		);
		if (!Array.isArray(reply)) return undefined;
		this.#indexSeen = true;
		return indexEntries(reply);
	}

	/** Every file key starting with `keyPrefix`. */
	async #scanFileKeys(keyPrefix: string): Promise<Set<string>> {
		const pattern = keysStartingWith(keyPrefix);
		const keys = new Set<string>();
		let cursor = "0";
		do {
			const [next, batch] = await this.#client.scan(cursor, "MATCH", pattern, "COUNT", String(this.#scanCount));
			cursor = next;
			for (const key of batch) keys.add(key);
		} while (cursor !== "0");
		return keys;
	}

	#fileKey(path: string): string {
		return `${this.#prefix}file:${path}`;
	}

	#metaKey(): string {
		return `${this.#prefix}meta`;
	}

	#titleMetaKey(): string {
		return `${this.#prefix}title`;
	}

	/**
	 * The hash of each session's write generation, `<token> <mtime>` (see `WRITE_FULL_SCRIPT`), and of each one's
	 * spend field (see `SPEND_FIELD`).
	 */
	#generationKey(): string {
		return `${this.#prefix}generation`;
	}

	/** The hash of each stored file's id, by path; see `idRows`. */
	#idsKey(): string {
		return `${this.#prefix}ids`;
	}

	/** The sorted set of every id that has a path, also the prefix of each id's score-zero paths; see `idRows`. */
	#idOrderKey(): string {
		return `${this.#prefix}id:`;
	}

	/** The sorted set of stored paths, all with score 0; see `PATH_INDEX`. */
	#pathsKey(): string {
		return `${this.#prefix}paths`;
	}

	/** The hash of each path's byte size; see `PATH_INDEX`. */
	#sizesKey(): string {
		return `${this.#prefix}sizes`;
	}

	/** The operator's mark of the path index: absent, `filling:<token>` or `done:<token>`; see `indexMode`. */
	#markKey(): string {
		return `${this.#prefix}path-index`;
	}

	/** The derived keys and the mark, in the order every script that keeps them takes them. */
	#indexKeys(): string[] {
		return [this.#idsKey(), this.#idOrderKey(), this.#pathsKey(), this.#sizesKey(), this.#markKey()];
	}

	/** {@link SessionStorageBackend.journalNs}: the tree ledger's keys and scripts under this store's prefix. */
	journalNs(): RedisTreeBackend {
		const prefix = this.#prefix;
		const client = this.#client;
		const intents = `${prefix}tree-intents`;
		const treeKey = (rootKey: string) => `${prefix}tree:${rootKey}`;
		const receiptKey = (path: string) => `${prefix}receipt:${path}`;
		const retainedKey = (objectId: string) => `${prefix}retained:${objectId}`;
		const strings = (reply: unknown): string[] => (Array.isArray(reply) ? reply.map(String) : []);
		return {
			kind: "redis",
			namespace: { kind: "redis", database: "", prefix },
			treeKey,
			async treeCas(input) {
				const keys = [
					intents,
					...input.trees.map(tree => treeKey(tree.rootKey)),
					...input.receipts.map(receipt => receiptKey(receipt.key)),
					...input.extra,
				];
				const argv = [
					treeFault,
					input.operationId,
					String(input.trees.length),
					String(input.receipts.length),
					String(input.extra.length),
					...input.trees.flatMap(tree => [tree.expected, tree.next]),
					...input.receipts.flatMap(receipt => [receipt.next, receipt.unpublished ? "1" : ""]),
				];
				const reply = await client.send("EVAL", [TREE_CAS_SCRIPT, String(keys.length), ...keys, ...argv]);
				return treeReply(reply, input.trees.length, input.receipts.length);
			},
			retainedPut: async (objectId, meta, text, capture) => {
				const keys = [retainedKey(objectId), this.#generationKey(), this.#fileKey(capture?.path ?? "")];
				const argv = [meta, text, capture?.token ?? "", capture?.path ?? ""];
				const reply = await client.send("EVAL", [RETAINED_PUT_SCRIPT, "3", ...keys, ...argv]);
				return Array.isArray(reply) ? String(reply[0]) : String(reply);
			},
			async retainedRead(objectId) {
				const stored = await client.hgetall(retainedKey(objectId));
				return stored.meta === undefined || stored.text === undefined
					? undefined
					: { meta: stored.meta, text: stored.text };
			},
			async retainedRef(objectId, op, meta, holder) {
				const keys = [retainedKey(objectId), `${prefix}retained-refs:${objectId}`];
				return strings(await client.send("EVAL", [RETAINED_REF_SCRIPT, "2", ...keys, op, meta, holder]));
			},
			bodyWithGeneration: async path => {
				const generation = await client.send("HGET", [this.#generationKey(), path]);
				const text = await client.get(this.#fileKey(path));
				return text === null ? undefined : { text, generation: typeof generation === "string" ? generation : "" };
			},
			commitMutation: async (input, mtimeMs) => {
				const base = [this.#fileKey(input.path), this.#metaKey(), this.#generationKey(), this.#titleMetaKey()];
				const tail = [
					intents,
					receiptKey(input.path),
					...input.chain.map(entry => treeKey(entry.rootKey)),
					...(input.tree ? [treeKey(input.tree.rootKey)] : []),
					...input.extra,
				];
				const argv = [
					treeFault,
					String(input.extra.length),
					String(input.chain.length),
					input.tree ? "1" : "0",
					input.mutationId,
					input.capability,
					String(input.predecessor.length),
					input.predecessor.generation,
					input.receipt,
					input.admitted,
					...input.chain.map(entry => entry.expected),
					...(input.tree ? [input.tree.expected, input.tree.next] : []),
					input.line,
					input.path,
					String(mtimeMs),
					crypto.randomUUID(),
					storedSessionId(input.line) ?? "",
					"",
				];
				const { reply } = await this.#write(
					COMMIT_MUTATION_SCRIPT,
					[...base, ...this.#indexKeys(), ...tail],
					[...base, ...tail],
					argv,
				);
				// The reply's last element is the mark (#write reads it).
				return treeReply(Array.isArray(reply) ? reply.slice(0, -1) : reply, 0, 0);
			},
			async receipt(path) {
				const stored = await client.hgetall(receiptKey(path));
				return {
					...(stored.pending === undefined ? {} : { pending: stored.pending }),
					...(stored.settled === undefined ? {} : { settled: stored.settled }),
				};
			},
			reserveCapture: async path => {
				const token = crypto.randomUUID();
				await this.#capture("reserve", path, token);
				const timer = setInterval(() => {
					this.#capture("renew", path, token)
						.then(renewed => {
							// C1.1: the script refuses a renewal of a reservation that expired; the capture ends there.
							if (!renewed) this.#captureLost.add(token);
							else {
								const beat = this.#captureBeats.get(token);
								if (beat) beat.lastRenewMs = Date.now();
							}
						})
						.catch(() => {
							// A renewal that fails records no renewal, so the reservation lapses with its expiry.
						});
				}, this.#captureLease.heartbeatMs);
				timer.unref?.();
				this.#captureBeats.set(token, { path, timer, lastRenewMs: Date.now() });
				return token;
			},
			releaseCapture: async token => {
				const held = this.#captureBeats.get(token);
				if (!held) return;
				clearInterval(held.timer);
				this.#captureBeats.delete(token);
				this.#captureLost.delete(token);
				await this.#capture("release", held.path, token);
			},
			captureHeld: token => {
				if (this.#captureLost.has(token)) return false;
				const beat = this.#captureBeats.get(token);
				// A renewal that failed, and one that never ran, both leave the field to expire: this store holds the
				// reservation only while a renewal has succeeded within its expiry.
				return beat === undefined || Date.now() - beat.lastRenewMs < this.#captureLease.expiryMs;
			},
		};
	}
}
