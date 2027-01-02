import { toError } from "@oh-my-pi/pi-utils";
import { mapWithConcurrencyLimitAllSettled } from "../task/parallel";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageBackendScope,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
	type SessionStorageStoredWindow,
	type SessionStorageWindowRead,
} from "./indexed-session-storage";
import { SessionStoredBytesNotUtf8Error, SessionWriteConflictError } from "./session-storage";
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
	 * one Redis instance between multiple agents. Redis glob characters in the prefix
	 * (`*`, `?`, `[`, `]`, `\`) are literal, so `project[qa]:` owns only `project[qa]:` keys.
	 */
	prefix?: string;
	/**
	 * Maximum number of keys returned per SCAN batch when warming the metadata index.
	 * Default 500.
	 */
	scanCount?: number;
}

const DEFAULT_PREFIX = "omp:sessions:";
const DEFAULT_SCAN_COUNT = 500;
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
// whose user may access them (see `#write`), the derived keys (the path set
// and the size hash) and the mark last. Each script reads the mark itself
// before its first write: while it is absent, and from a client that passes
// only the base's keys, it writes only the base's keys, as a build without the
// index does; while the prefix is filling or done it keeps every derived key
// in the same script. Its reply ends with 1 when it found the mark (filling or
// done), else 0: the mark the client last saw (`#indexSeen`). A read trusts
// the derived keys only where the mark reads `done:` in the same script. A
// mark of another type fails the script's GET, before any write.
function indexMode(baseKeys: number): string {
	return `local INDEXED = false
if #KEYS > ${baseKeys} then
	local mark = redis.call("GET", KEYS[#KEYS])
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

// Permission preflights. While the prefix is filling or enabled, every script
// that writes a file checks each actual metadata/index command and key type
// before its first write, runs its native file command first, and then
// publishes every row in the same script. Redis 7 and later check each actual
// command/key tuple with `redis.acl_check_cmd`. Redis 6 has no dry-run call;
// its first-argument ACL rules check the actual key, so a probe there runs
// that command on the actual key and writes nothing: HSET and ZADD with valid
// arity and invalid syntax (they fail their own syntax check after the ACL
// check, before they read the key), and HDEL and ZREM of a field or member
// proven absent. A probe name is ordinary data, never reserved: it starts at
// `<probe base>:permission-probe` and takes another "." while a read shows it
// taken. That read is one the operation makes anyway: HGET of the hash, or
// ZSCORE of the path set.
function permissionChecks(probeBase: string): string {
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
local function removal_probe(command, key, read)
	local absent = PROBE
	while redis.call(read, key, absent) do absent = absent .. "." end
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
		if first(command, key) then removal_probe("HDEL", key, "HGET") end
	elseif command == "ZREM" then
		if first(command, key) then removal_probe("ZREM", key, "ZSCORE") end
	end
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
// scripts that write a file keep both, in the script that changes its bytes: a
// full write, an append, a move and a delete; the enabling step's fill gives
// them the files written before (FILL_INDEX_SCRIPT). `may_paths` checks
// actual-key type/ACL permissions before any publication. `path_offer` and
// `path_settle` run after the native file mutation, in that same script, after
// every index and metadata command passed its preflight.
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

// KEYS[1] is the file key, KEYS[2] the meta hash, KEYS[3] the title hash,
// KEYS[4] the path set and KEYS[5] the size hash (see PATH_INDEX); ARGV the
// content, the session's path, its mtime, "1" with its title metadata (else
// "0" and "") and the size the write expects the key to have ("" for any, -1
// for none). Returns {1, the content's byte length, the mark} (see indexMode);
// a size other than the expected writes nothing and returns {0, the size or
// -1, the mark}. On a filling or enabled prefix every actual metadata/index
// type and command is checked before SET. An unmarked prefix keeps the base's
// SET/metadata order, including errors.
const WRITE_FULL_SCRIPT = `-- OMP_WRITE_FULL
${indexMode(3)}
${permissionChecks("KEYS[#KEYS]")}
${COMPLETE_WRITE}
${PATH_INDEX}
local expected = ARGV[6]
if expected ~= "" then
	local actual = -1
	if redis.call("EXISTS", KEYS[1]) == 1 then
		actual = redis.call("STRLEN", KEYS[1])
	end
	if actual ~= tonumber(expected) then
		return {0, actual, INDEXED and 1 or 0}
	end
end
redis.call("HGET", KEYS[2], ARGV[2])
redis.call("HGET", KEYS[3], ARGV[2])
if INDEXED then
	may("SET", KEYS[1], "")
	may("HSET", KEYS[2], ARGV[2], ARGV[3])
	may(ARGV[4] == "1" and "HSET" or "HDEL", KEYS[3], ARGV[2], ARGV[5])
end
may_paths(KEYS[4], KEYS[5], ARGV[2])
redis.call("SET", KEYS[1], ARGV[1])
complete_write(function()
path_offer(KEYS[4], KEYS[5], ARGV[2])
path_settle(KEYS[5], ARGV[2], string.len(ARGV[1]))
redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
if ARGV[4] == "1" then
	redis.call("HSET", KEYS[3], ARGV[2], ARGV[5])
else
	redis.call("HDEL", KEYS[3], ARGV[2])
end
end, not INDEXED)
return {1, string.len(ARGV[1]), INDEXED and 1 or 0}`;

// KEYS[1] is the file key, KEYS[2] the meta hash, KEYS[3] the title hash,
// KEYS[4] the path set and KEYS[5] the size hash (see PATH_INDEX); ARGV the
// line, the session's path and its mtime. An append that creates the key first
// deletes the title metadata its path may hold for no body (one an older
// build's title update stored after the session there was removed), so the
// session it starts shows no title it never had. A meta hash of another type
// fails the script before the line is stored. On a filling or enabled prefix
// every actual metadata/index command is preflighted before APPEND, the first
// mutation, and title cleanup and publication follow it. An unmarked prefix
// clears a missing body's title before APPEND, and publishes metadata once, as
// the base does. Returns {the key's byte length after the append, the mark}
// (see indexMode).
const APPEND_SCRIPT = `-- OMP_APPEND
${indexMode(3)}
${permissionChecks("KEYS[#KEYS]")}
${COMPLETE_WRITE}
${PATH_INDEX}
redis.call("HGET", KEYS[2], ARGV[2])
if INDEXED then
	redis.call("HGET", KEYS[3], ARGV[2])
	may("APPEND", KEYS[1], "")
	may("HSET", KEYS[2], ARGV[2], ARGV[3])
end
local missing = redis.call("EXISTS", KEYS[1]) == 0
if missing then
	if INDEXED then
		may("HDEL", KEYS[3], ARGV[2])
	else
		redis.call("HDEL", KEYS[3], ARGV[2])
	end
end
may_paths(KEYS[4], KEYS[5], ARGV[2])
local grown = redis.call("APPEND", KEYS[1], ARGV[1])
complete_write(function()
if INDEXED and missing then redis.call("HDEL", KEYS[3], ARGV[2]) end
path_offer(KEYS[4], KEYS[5], ARGV[2])
path_settle(KEYS[5], ARGV[2], grown)
redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
end, not INDEXED)
return {grown, INDEXED and 1 or 0}`;

// KEYS[1] is the meta hash, KEYS[2] the title hash and KEYS[3] the file key; a
// wide call also declares the derived keys and mark. Returns {0, mark}, and
// writes nothing, when the file key is missing: a store whose index still
// lists a session another store removed stores no title for a body that is
// gone. The title hash's type is checked before the first write, and on a
// filling or enabled prefix so are both hashes' actual HSET permissions.
const UPDATE_TITLE_SCRIPT = `-- OMP_UPDATE_TITLE
${indexMode(3)}
${permissionChecks("KEYS[1]")}
if redis.call("EXISTS", KEYS[3]) == 0 then
	return {0, INDEXED and 1 or 0}
end
redis.call("HGET", KEYS[2], ARGV[1])
if INDEXED then
	may("HSET", KEYS[1], ARGV[1], ARGV[2])
	may("HSET", KEYS[2], ARGV[1], ARGV[3])
end
redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
redis.call("HSET", KEYS[2], ARGV[1], ARGV[3])
return {1, INDEXED and 1 or 0}`;

// The U+FFFD characters `text` holds as UTF-8 (the bytes EF BF BD), counted by
// plain finds: one scan of the bytes, and no copy of them. A client compares
// the count with the one in the text it decoded (`checkStoredText`), as it
// compares the byte length: stored bytes that are not UTF-8 decode to U+FFFD
// characters the bytes do not hold, and a U+FFFD the bytes hold to exactly one.
// It runs no Redis command.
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

/**
 * Lua: `utf8_bad(s, from, to)` is 1 when a character of `s` that starts at a byte from `from` through `to` (the
 * last byte when nil) is not UTF-8 or runs past the end of `s`, else 0. A window read with the bytes that follow
 * it passes its own last byte as `to`, so a character it ends inside is checked against the bytes that complete it.
 * `char_start(s, at)` is where the character that holds byte `at` begins: `at`, or the byte that leads the
 * continuation bytes (10xxxxxx) at most three back; nil when no byte of `s` leads them. Used for the title metadata
 * and the head and tail windows, which are short; the whole value and its windows are checked by their U+FFFD count
 * (`REPLACEMENTS`). No Redis command.
 */
const UTF8_BAD = `local function utf8_bad(s, from, to)
	local n = #s
	local i = from
	to = to or n
	while i <= to do
		local at = string.find(s, "[\\128-\\255]", i)
		if not at or at > to then return 0 end
		i = at
		local b = string.byte(s, i)
		local need
		if b >= 194 and b <= 223 then need = 1
		elseif b >= 224 and b <= 239 then need = 2
		elseif b >= 240 and b <= 244 then need = 3
		else return 1 end
		local last = i + need
		if last > n then return 1 end
		for j = i + 1, last do
			local c = string.byte(s, j)
			if c < 128 or c > 191 then return 1 end
		end
		local c = string.byte(s, i + 1)
		if (b == 224 and c < 160) or (b == 237 and c > 159) or (b == 240 and c < 144) or (b == 244 and c > 143) then
			return 1
		end
		i = i + need + 1
	end
	return 0
end
local function char_start(s, at)
	if at > #s then return at end
	local i = at
	while i >= 1 and i > at - 4 do
		local b = string.byte(s, i)
		if b < 128 or b >= 192 then return i end
		i = i - 1
	end
	return nil
end`;

// One script, so the value, its title metadata and its mtime come from one
// read: no client's write lands between them. KEYS[2] is the title hash, KEYS[3]
// the meta hash, and ARGV[1] the session's path in both. Returns {the value, its
// title metadata or nil, its mtime or nil, its byte length, the U+FFFD
// characters it holds (see `REPLACEMENTS`)}; nil when the key is missing. The
// value's byte length and that mtime are the path's row as a scoped read gives
// it (SCOPE_ROWS_SCRIPT), so a read that refreshes the path needs no other read.
// It uses exactly the base's GET/HGET commands and declared keys, with their
// errors unchanged.

const READ_FULL_SCRIPT = `-- OMP_READ_FULL
${REPLACEMENTS}
${UTF8_BAD}
local text = redis.call("GET", KEYS[1])
if not text then
	return false
end
local title = redis.call("HGET", KEYS[2], ARGV[1])
local mtime = redis.call("HGET", KEYS[3], ARGV[1])
return {text, title, mtime, #text, replacements(text), utf8_bad(title or "", 1)}`;

// One script, so both windows and the title metadata come from one read.
// KEYS[2] is the title hash and ARGV[1] the session's path in it; ARGV[2] is
// the head's byte count and ARGV[3] the tail's, each 0 for none. Returns
// {head, tail, title metadata or nil, and a `utf8_bad` flag of each of the
// three}; nil when the key is missing, read as two empty windows and no title:
// title metadata without a body is no session's.
const READ_SLICES_SCRIPT = `-- OMP_READ_SLICES
${UTF8_BAD}
if redis.call("EXISTS", KEYS[1]) == 0 then
	return false
end
local head = ""
local head_bad = 0
local prefix = tonumber(ARGV[2])
if prefix > 0 then
	-- Up to three bytes past the window complete a character the window ends inside.
	local wide = redis.call("GETRANGE", KEYS[1], 0, prefix + 2)
	head = string.sub(wide, 1, prefix)
	head_bad = utf8_bad(wide, 1, prefix)
end
local tail = ""
local tail_bad = 0
local suffix = tonumber(ARGV[3])
if suffix > 0 then
	-- Up to three bytes before the window hold the byte that leads a character the window starts inside.
	local wide = redis.call("GETRANGE", KEYS[1], -(suffix + 3), -1)
	local at = math.max(#wide - suffix, 0) + 1
	tail = string.sub(wide, at)
	local from = char_start(wide, at)
	if from then tail_bad = utf8_bad(wide, from) else tail_bad = 1 end
end
local title = redis.call("HGET", KEYS[2], ARGV[1])
return {head, tail, title, head_bad, tail_bad, utf8_bad(title or "", 1)}`;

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
// window, the window's byte length, the byte length of those bytes, the U+FFFD
// characters they hold (see `REPLACEMENTS`)}; nil when the key is missing.
const READ_FROM_SCRIPT = `-- OMP_READ_FROM
${REPLACEMENTS}
${UTF8_BAD}
-- The continuation bytes (10xxxxxx), at most three, that run back from byte at to the byte that begins their
-- character; 0 when byte at begins one, or when no such byte is found.
local function back_to_start(at)
	local probe = redis.call("GETRANGE", KEYS[1], math.max(0, at - 3), at)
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
end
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
	before = back_to_start(first)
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
return {size, text, title, before, length, #text, replacements(text), utf8_bad(title or "", 1)}`;

// One script, so the key, its mtime, its title and its path index move
// together: no client's write to either path can land between them. KEYS are
// the source and destination file keys, the meta hash, the title hash, the
// path set and the size hash (see PATH_INDEX); ARGV the source and destination
// paths, the destination's mtime, and "1" when a taken destination leaves
// everything as it was (returns {0, the mark}). A destination title the source
// has none for is deleted. On a filling or enabled prefix every actual
// metadata/index write is checked before RENAME. An unmarked prefix keeps the
// base's RENAME/metadata order, including errors. A move returns {1, the mark}
// (see indexMode).
const MOVE_SCRIPT = `-- OMP_MOVE
${indexMode(4)}
${permissionChecks("KEYS[#KEYS]")}
${COMPLETE_WRITE}
${PATH_INDEX}
if ARGV[4] == "1" and redis.call("EXISTS", KEYS[2]) == 1 then
	return {0, INDEXED and 1 or 0}
end
local title = redis.call("HGET", KEYS[4], ARGV[1])
redis.call("HGET", KEYS[3], ARGV[1])
local moved = ARGV[1] ~= ARGV[2]
if INDEXED then
	may("RENAME", KEYS[1], KEYS[2])
	may("HDEL", KEYS[3], ARGV[1])
	may("HSET", KEYS[3], ARGV[2], ARGV[3])
	may("HDEL", KEYS[4], ARGV[1])
	may(title and "HSET" or "HDEL", KEYS[4], ARGV[2], title or "")
end
may_paths(KEYS[5], KEYS[6], ARGV[2])
if INDEXED and moved then
	may("ZREM", KEYS[5], ARGV[1])
	may("HDEL", KEYS[6], ARGV[1])
end
redis.call("RENAME", KEYS[1], KEYS[2])
complete_write(function()
if moved and INDEXED then redis.call("HDEL", KEYS[6], ARGV[1]) end
path_offer(KEYS[5], KEYS[6], ARGV[2])
if INDEXED then
	path_settle(KEYS[6], ARGV[2], redis.call("STRLEN", KEYS[2]))
end
if moved and INDEXED then
	redis.call("ZREM", KEYS[5], ARGV[1])
end
redis.call("HDEL", KEYS[3], ARGV[1])
redis.call("HSET", KEYS[3], ARGV[2], ARGV[3])
redis.call("HDEL", KEYS[4], ARGV[1])
if title then
	redis.call("HSET", KEYS[4], ARGV[2], title)
else
	redis.call("HDEL", KEYS[4], ARGV[2])
end
end, not INDEXED)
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
// KEYS are the two base hashes, the three index keys for a wide call, then
// the declared file keys. ARGV[1] is the file-key prefix, ARGV[2..3] are
// directory bounds (empty for no directory), ARGV[4] counts the declarations,
// and ARGV[5..] are explicit paths. DEL uses bounded chunks with the same
// original first key, preserving Redis 6 first-argument grants without read
// or undo grants.
// Returns {1, the number of paths it deleted, the mark}, or the read-only
// retry as {0, paths, the mark} (see indexMode).
// Only an unmarked non-directory unlink keeps the base's DEL-before-metadata
// failures. Directory deletion keeps the declared-key/preflight exception on
// every prefix, even when it has no mark.
const REMOVE_SCRIPT = `-- OMP_REMOVE
local INDEXED = false
local INDEX_DONE = false
local declared_count = tonumber(ARGV[4])
local wide = #KEYS == declared_count + 5
if wide then
	local mark = redis.call("GET", KEYS[5])
	INDEXED = mark ~= false
	INDEX_DONE = INDEXED and string.sub(mark, 1, 5) == "done:"
end
local legacy = not INDEXED and ARGV[2] == ""
${permissionChecks("KEYS[wide and 5 or 2]")}
${COMPLETE_WRITE}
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
	for _, path in ipairs(redis.call("ZRANGEBYLEX", KEYS[3], ARGV[2], ARGV[3])) do
		add(path)
	end
end
local declared = {}
for i = (wide and 6 or 3), #KEYS do declared[KEYS[i]] = true end
for _, path in ipairs(paths) do
	if not declared[prefix .. path] then return {0, paths, INDEXED and 1 or 0} end
end
if #paths > 0 then
	redis.call("HGET", KEYS[1], paths[1])
	redis.call("HGET", KEYS[2], paths[1])
	if not legacy then
		may("HDEL", KEYS[1], paths[1])
		may("HDEL", KEYS[2], paths[1])
	end
	if INDEXED then
		redis.call("HGET", KEYS[4], paths[1])
		redis.call("ZSCORE", KEYS[3], paths[1])
		may("HDEL", KEYS[4], paths[1])
		may("ZREM", KEYS[3], paths[1])
	end
end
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
	if INDEXED then
		redis.call("HDEL", KEYS[4], path)
		redis.call("ZREM", KEYS[3], path)
	end
end
end, legacy)
return {1, #paths, INDEXED and 1 or 0}`;

// The enabling step's start. KEYS are the path set, the size hash and the
// mark; ARGV[1] a fresh token. A prefix with a mark keeps it: the step goes on
// with the token of a fill still `filling:`, or finds the index done. A prefix
// without one first deletes the set and the hash, so one a disabled index left
// is never trusted, then marks the prefix `filling:<token>`. From then on every
// writer keeps both. Returns the mark.
const ENABLE_INDEX_SCRIPT = `-- OMP_ENABLE_INDEX
local mark = redis.call("GET", KEYS[3])
if mark then
	return mark
end
redis.call("DEL", KEYS[1], KEYS[2])
redis.call("SET", KEYS[3], "filling:" .. ARGV[1])
return "filling:" .. ARGV[1]`;

// One batch of the enabling step's fill, for files written before the prefix
// was marked: KEYS as ENABLE_INDEX_SCRIPT's; ARGV[1] the step's token, ARGV[2]
// the file-key prefix, ARGV[3..] paths. It writes nothing and returns -2 when
// another step finished this same token, or -1 unless the mark still reads
// `filling:<token>`. A step overtaken by disabling or a later token changes
// nothing. It reads the derived keys' types before its first write. Each path
// whose key exists joins the path set with its key's length. One script, so no
// write of a path lands between the read of its size and its rows. Returns the
// number of paths it found.
const FILL_INDEX_SCRIPT = `-- OMP_FILL_INDEX
${permissionChecks("KEYS[3]")}
${COMPLETE_WRITE}
local mark = redis.call("GET", KEYS[3])
if mark == "done:" .. ARGV[1] then
	return -2
elseif mark ~= "filling:" .. ARGV[1] then
	return -1
end
redis.call("ZCARD", KEYS[1])
redis.call("HLEN", KEYS[2])
local entries = {}
for i = 3, #ARGV do
	local path = ARGV[i]
	local key = ARGV[2] .. path
	if redis.call("EXISTS", key) == 1 then
		local size = redis.call("STRLEN", key)
		may("ZADD", KEYS[1], 0, path)
		may("HSET", KEYS[2], path, size)
		entries[#entries + 1] = {path, size}
	end
end
complete_write(function()
for _, entry in ipairs(entries) do
	redis.call("ZADD", KEYS[1], 0, entry[1])
	redis.call("HSET", KEYS[2], entry[1], entry[2])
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

// The disabling step: KEYS[1..3] as ENABLE_INDEX_SCRIPT's, then the keys that
// builds with session id rows and write numbers keep under the same mark and
// that nothing here reads: the hash `<prefix>ids`, the sorted set
// `<prefix>id:` of ids, each of which also ends the name of a set of its own
// (`<prefix>id:<id>`), and the hash `<prefix>generation`. Deletes them all in
// one script, so no read after it trusts the index and no batch or end of an
// earlier enabling step changes anything after it.
const DISABLE_INDEX_SCRIPT = `-- OMP_DISABLE_INDEX
if redis.call("TYPE", KEYS[5])["ok"] == "zset" then
	for _, id in ipairs(redis.call("ZRANGE", KEYS[5], 0, -1)) do
		redis.call("DEL", KEYS[5] .. id)
	end
end
redis.call("DEL", unpack(KEYS))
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
// meta hash, followed by the path set (KEYS[2]), the size hash (KEYS[3]) and
// the mark (KEYS[4]). ARGV[1] is the file-key prefix, ARGV[2] the number n of
// directories, ARGV[3..2+2n] the bounds of one ZRANGEBYLEX of the path set per
// directory, then explicit paths. Only where the mark reads `done:` are the
// directories read, from the path set, with each size from the size hash
// (STRLEN for a path without a size row, which also leaves out a path whose
// key is gone), and an explicit path's size from the size hash too, so the
// mark is read in the script that reads the rows at every call. Each explicit
// path whose key exists gets its size (else from STRLEN) and mtime. Returns {1
// when the directories were read, else 2 while the prefix is filling and 0
// while it has no mark, the rows: path, size and mtime ("" for none) in turn,
// each path once}; without 1 the caller reads the directories as a build
// without the index does (`#scanRows`). A user that may not GET the mark gets
// {-1, {}} and reads the scope as a user limited to the base's keys does; any
// other GET error, such as a mark of another type, fails the script with that
// error's text, before any read of the rows.
const SCOPE_ROWS_SCRIPT = `-- OMP_SCOPE_ROWS
local mark = redis.pcall("GET", KEYS[4])
if type(mark) == "table" and mark.err then
	-- GET is optional index access; a user denied it can still read the legacy scope.
	if string.find(mark.err, "NOPERM", 1, true)
		or string.find(mark.err, "The user executing the script can't run this command", 1, true) then
		return {-1, {}}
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
local explicit = 3 + 2 * tonumber(ARGV[2])
if done then
	for i = 3, explicit - 1, 2 do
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
return {done and 1 or (mark and 2 or 0), found}`;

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
 * The index entries of rows a script returns ({@link LOAD_INDEX_SCRIPT}, {@link SCOPE_ROWS_SCRIPT}): path, size and
 * mtime in turn (see {@link storedMtime}).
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
 * without a time. An empty title with a time is a clear. `READ_FROM_SCRIPT` picks its window by the same rule.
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

/**
 * Throw {@link SessionStoredBytesNotUtf8Error} when a script's `utf8_bad` ({@link UTF8_BAD}) found bytes that are not
 * UTF-8 in any window it read: the title metadata, a head, a tail.
 */
function checkStoredWindows(path: string, ...bad: unknown[]): void {
	if (bad.some(flag => Number(flag) === 1)) throw new SessionStoredBytesNotUtf8Error(path);
}

/**
 * Fail with {@link SessionStoredBytesNotUtf8Error} unless `text`, as this client decoded a reply's bytes of `path`,
 * and whose UTF-8 encoding is `bytes` long, is those bytes: `length` bytes that hold `replacements` U+FFFD
 * characters, as the server counted them (`REPLACEMENTS`). The client decodes stored bytes that are not UTF-8 to
 * U+FFFD characters, so where the bytes hold any, the text holds more U+FFFD characters than the bytes did, or
 * another byte length. A U+FFFD the session holds passes.
 */
function checkStoredText(path: string, text: string, bytes: number, length: unknown, replacements: unknown): void {
	let count = 0;
	for (let at = text.indexOf("\uFFFD"); at !== -1; at = text.indexOf("\uFFFD", at + 1)) count++;
	if (bytes !== Number(length) || count !== Number(replacements)) throw new SessionStoredBytesNotUtf8Error(path);
}

/**
 * Redis-backed implementation of {@link SessionStorage}. Each session JSONL
 * file maps to a Redis STRING key, with per-key metadata (mtime and title)
 * tracked in sibling HASHes. This process keeps only a metadata index
 * (`size`, `mtimeMs`) in memory so synchronous `existsSync` / `statSync` /
 * `listFilesSync` calls remain available without mirroring full content, for
 * the paths it loaded (a scoped `refresh` or `load`, or a `refresh()` of every
 * key); every read takes the title metadata in the script that reads the bytes.
 */
export class RedisSessionStorage extends IndexedSessionStorage {
	/** Every process that uses the prefix reaches its sessions, and no write takes a lease. */
	readonly sharedWithoutLease = true;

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
	readonly #client: RedisSessionStorageClient;
	readonly #prefix: string;
	readonly #scanCount: number;
	/**
	 * Whether the mark this client last read, in a script that declared the derived keys and the mark, was filling
	 * or done: each write script's reply and the scope read's report it, and a whole read that returns rows
	 * found it done. While it is, a write that Redis refuses before running it writes nothing and fails (see
	 * `#write`). It starts false, and a later reply that finds no mark makes it false again.
	 */
	#indexSeen = false;
	/**
	 * The command that runs read scripts: `EVAL`, as the base sends them, until Redis refuses it to this user and
	 * runs the script with `EVAL_RO` (Redis 7 and later, for a user whose key grant is read-only); see `#evalRead`.
	 */
	#readCommand: "EVAL" | "EVAL_RO" = "EVAL";

	constructor(options: RedisSessionStorageOptions) {
		this.#client = options.client;
		this.#prefix = options.prefix ?? DEFAULT_PREFIX;
		this.#scanCount = options.scanCount ?? DEFAULT_SCAN_COUNT;
	}

	/** {@link SessionStorageBackend.scopeReads}: a directory by one bounded lexicographic set read, a path by its key. */
	readonly scopeReads = "range";

	/**
	 * {@link SessionStorageBackend.readsStoredRows}: a whole read gives the session's mtime with its bytes
	 * ({@link READ_FULL_SCRIPT}).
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
	 * Runs read-only `script` with `wide`: the base's keys, every derived key and the mark. Where Redis refuses that
	 * before running the script, it runs the base-key `narrow` variant whatever mark this client last saw, since a
	 * read publishes nothing; with no `narrow` the reply is undefined, and the caller reads as a build without the
	 * index does. Both attempts go through `#evalRead`.
	 */
	async #read(
		script: string,
		wide: string[],
		narrow: string[] | null,
		argv: string[],
	): Promise<{ reply: unknown; refused: boolean }> {
		try {
			return { reply: await this.#evalRead(script, wide, argv, false), refused: false };
		} catch (err) {
			if (!refusedAtDispatch(err, this.#readCommand)) throw err;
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
		const keys = [...this.#indexKeys(), `${this.#prefix}ids`, `${this.#prefix}id:`, `${this.#prefix}generation`];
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
		if (scope) return this.#scopeRows(scope);
		const { reply } = await this.#read(
			LOAD_INDEX_SCRIPT,
			[this.#pathsKey(), this.#sizesKey(), this.#metaKey(), this.#markKey()],
			null,
			[this.#fileKey("")],
		);
		if (!Array.isArray(reply)) return this.#scanRows([""]);
		this.#indexSeen = true;
		return indexEntries(reply);
	}

	/**
	 * {@link SessionStorageBackend.loadIndexAndFindPathsById}: this store keeps no id table, so `found` is always
	 * `undefined` and the one read of `scope` takes in `fallbackDirs`, where the caller picks the id's file by name.
	 */
	async loadIndexAndFindPathsById(
		scope: SessionStorageBackendScope,
		_id: string,
		fallbackDirs: readonly string[],
	): Promise<{ rows: SessionStorageIndexEntry[]; found: undefined }> {
		const rows = await this.#scopeRows({ dirs: [...scope.dirs, ...fallbackDirs], paths: scope.paths });
		return { rows, found: undefined };
	}

	/**
	 * The rows of `scope`. Without a done index the directories are scanned by non-overlapping prefixes; a refused
	 * multi-path read shares one discovery walk and measures only scoped files. A refused capability probe is
	 * retried by the next operation.
	 */
	async #scopeRows(scope: SessionStorageBackendScope): Promise<SessionStorageIndexEntry[]> {
		if (scope.dirs.length === 0 && scope.paths.length === 0) return [];
		const filePrefix = this.#fileKey("");
		const dirs = outermostPrefixes(scope.dirs);
		const bounds = dirs.flatMap(dir => pathPrefixBounds(dir));
		const entries: SessionStorageIndexEntry[] = [];
		let read = false;
		for (let start = 0; start === 0 || start < scope.paths.length; start += PATH_ROWS_BATCH) {
			const first = start === 0;
			const rows = await this.#read(
				SCOPE_ROWS_SCRIPT,
				[this.#metaKey(), this.#pathsKey(), this.#sizesKey(), this.#markKey()],
				null,
				[
					filePrefix,
					String(first ? dirs.length : 0),
					...(first ? bounds : []),
					...scope.paths.slice(start, start + PATH_ROWS_BATCH),
				],
			);
			const [flag, scoped] = Array.isArray(rows.reply) ? rows.reply : [0, []];
			if (rows.refused || Number(flag) === -1) {
				const paths = new Set(scope.paths);
				const scanPrefixes = scope.paths.every(file => dirs.some(dir => file.startsWith(dir)))
					? dirs
					: scope.paths.length === 1 && dirs.length === 0
						? scope.paths
						: [""];
				return this.#scanRows(scanPrefixes, file => paths.has(file) || dirs.some(dir => file.startsWith(dir)));
			}
			this.#indexSeen = Number(flag) !== 0;
			if (first) read = Number(flag) === 1;
			for (const entry of indexEntries(scoped)) entries.push(entry);
		}
		if (!read && dirs.length > 0) {
			const known = new Set(entries.map(entry => entry.path));
			for (const entry of await this.#scanRows(dirs, file => !known.has(file))) entries.push(entry);
		}
		return entries;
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
	 * {@link READ_FULL_SCRIPT}: the session's text, with its title and mtime. A reply of bytes that are not UTF-8 fails
	 * with {@link SessionStoredBytesNotUtf8Error} ({@link checkStoredText}).
	 */
	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const reply = await this.#evalRead(
			READ_FULL_SCRIPT,
			[this.#fileKey(path), this.#titleMetaKey(), this.#metaKey()],
			[path],
			true,
		);
		if (!Array.isArray(reply)) return null;
		const text = String(reply[0]);
		checkStoredText(path, text, Buffer.byteLength(text, "utf8"), reply[3], reply[4]);
		checkStoredWindows(path, reply[5]);
		return {
			text,
			title: decodeTitleMeta(reply[1]),
			mtimeMs: storedMtime(reply[2], Date.now()),
		};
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
		checkStoredWindows(path, reply[3], reply[4], reply[5]);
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
			if (!Array.isArray(reply)) return undefined;
			checkStoredWindows(path, reply[3], reply[5]);
			return { head: String(reply[0] ?? ""), title: decodeTitleMeta(reply[2]) };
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
	 * always have: a negative offset counts from the end. A window whose stored
	 * bytes are not UTF-8 fails with {@link SessionStoredBytesNotUtf8Error}
	 * ({@link checkStoredText}).
	 */
	async readFrom(
		path: string,
		offset: number,
		maxBytes: number | undefined,
		titled: SessionStorageStoredWindow,
	): Promise<SessionStorageWindowRead | null> {
		const { reply: result } = await this.#read(
			READ_FROM_SCRIPT,
			[this.#fileKey(path), this.#titleMetaKey(), this.#sizesKey(), this.#markKey(), this.#pathsKey()],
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
		const text = String(result[1]);
		const decoded = Buffer.from(text, "utf-8");
		checkStoredText(path, text, decoded.byteLength, result[5], result[6]);
		checkStoredWindows(path, result[7]);
		const bytes = decoded.subarray(before, before + Number(result[4]));
		return { bytes, size: Number(result[0]), title: decodeTitleMeta(result[2]) };
	}

	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		const base = [this.#fileKey(path), this.#metaKey(), this.#titleMetaKey()];
		const { reply: result } = await this.#write(WRITE_FULL_SCRIPT, [...base, ...this.#indexKeys()], base, [
			content,
			path,
			String(mtimeMs),
			title ? "1" : "0",
			title ? encodeTitleMeta(title) : "",
			expectedSize === undefined ? "" : String(expectedSize ?? -1),
		]);
		if (expectedSize === undefined) return;
		const [status, size] = writeReply(result);
		if (status === 1) return;
		throw sizeConflict(path, expectedSize, size);
	}

	async append(path: string, line: string, mtimeMs: number): Promise<void> {
		const base = [this.#fileKey(path), this.#metaKey(), this.#titleMetaKey()];
		await this.#write(APPEND_SCRIPT, [...base, ...this.#indexKeys()], base, [line, path, String(mtimeMs)]);
	}

	/** Rejects with `ENOENT`, storing nothing, when the store holds no session at `path`. */
	async updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		const base = [this.#metaKey(), this.#titleMetaKey(), this.#fileKey(path)];
		const { reply: updated } = await this.#write(UPDATE_TITLE_SCRIPT, [...base, ...this.#indexKeys()], base, [
			path,
			String(mtimeMs),
			encodeTitleMeta(title),
		]);
		if (writeReply(updated)[0] !== 1) throw enoent(path);
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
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
		const base = [this.#metaKey(), this.#titleMetaKey()];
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
			if (!Array.isArray(reply) || Number(reply[0]) !== 0) return;
			if (discoveries > REMOVE_REPEATS) {
				throw new Error(
					`RedisSessionStorage: the directory ${dir} changed before each of ${discoveries} delete scripts in a row; nothing was deleted`,
				);
			}
			for (const path of reply[1] as string[]) declared.add(this.#fileKey(path));
			// This operation's dispatch-refused capability stays narrow. The next operation tries the wide keys again.
			tryWide &&= !refused;
		}
	}

	async move(src: string, dst: string, mtimeMs: number, noReplace = false): Promise<void> {
		const base = [this.#fileKey(src), this.#fileKey(dst), this.#metaKey(), this.#titleMetaKey()];
		const { reply: moved } = await this.#write(MOVE_SCRIPT, [...base, ...this.#indexKeys()], base, [
			src,
			dst,
			String(mtimeMs),
			noReplace ? "1" : "0",
		]);
		if (writeReply(moved)[0] !== 1) throw eexist(dst);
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
		return [this.#pathsKey(), this.#sizesKey(), this.#markKey()];
	}
}
