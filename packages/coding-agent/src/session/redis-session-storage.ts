import { logger, toError } from "@oh-my-pi/pi-utils";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageBackendScope,
	type SessionStorageChunk,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
	type SessionStorageStoredWindow,
	type SessionStorageWindowRead,
} from "./indexed-session-storage";
import { UNVERSIONED } from "./redis-window-generation";
import { STALE_STAGING_MS, utf8Parts } from "./session-staging";
import {
	canonicalSessionIdPrefixEnd,
	isCanonicalSessionIdPrefix,
	MAX_SESSION_HEADER_NESTING,
	MAX_STORED_SESSION_ID_CHARS,
	SESSION_HEADER_PREFIX_BYTES,
	SessionReadConflictError,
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
}

const DEFAULT_PREFIX = "omp:sessions:";
const DEFAULT_SCAN_COUNT = 500;
/** Bytes of each part a streamed full write appends to its staging key. */
const STAGING_PART_BYTES = 1024 * 1024;
/** Most bytes one window of a chunked read (`readChunks`) fetches. */
const READ_WINDOW_BYTES = 1024 * 1024;
/**
 * A command Redis refuses this user, as it reports it: `NOPERM` (Redis 7 and
 * later, and a command outside a script), or, for a command inside a script
 * on Redis 6, a message of its own inside the script's error.
 */
const REDIS_REFUSAL =
	/\bNOPERM\b|The user executing the script can't (run this command|access at least one of the keys)/;

// The id rows: the hash `<prefix>ids` maps each stored file whose header
// names a session id to that id (`storedSessionHeader`), the set
// `<prefix>id:<id>` holds the paths of each id, and the sorted set
// `<prefix>id:` holds every id that has a path, in lexical order, so an id
// prefix is one `ZRANGEBYLEX`. The sorted set's key is also the prefix of each
// id's set (an id is never empty), so a script passes it once. The scripts
// that write a file keep them: a full write and the swap of a staged one set
// the path's id, an append that starts the file or completes its header line
// too, a move moves it and a delete deletes it; a fill gives a row to each
// file written before them (FILL_IDS_SCRIPT).
//
// Redis keeps a failed script's earlier writes, so every script that writes a
// file orders its writes so that a failure at any of them leaves at most an
// extra id row, which an id read passes over (it reads each file's header, and
// ID_PATHS_SCRIPT leaves out a path whose key is gone), and never a stored file
// without its row: `id_offer` adds the path to its new id's set before the
// file's write (one more candidate until the write lands), and `id_settle`,
// after the file's write and its metadata, sets the path's id in the hash and
// takes the path out of its old id's set. The hash so holds the id the path's
// last write that ran to its end gave it, and a move or a delete takes the old
// id from it. A move gives the destination the id the moved bytes' header
// names, read in its script (see MOVE_SCRIPT). Each script also checks, before
// its first write, that it can run each write to its end: it reads every key
// it writes, so one that holds another type fails that read, and, on Redis 7
// and later, asks `redis.acl_check_cmd` whether this user may run each write
// command on its keys (`may`, `may_hashes`), so a command the user may not run
// fails the script there with NOPERM. Redis 6 has no such call: there the
// write the user may not run fails the script, and the order above holds.
// `id_read` does both checks for the id keys `id_offer` and `id_settle` may
// write for `path` (those that give it `id` only when `id` is not ""), and
// returns the path's id, or false.
const ID_ROWS = `local function may(command, ...)
	if redis.acl_check_cmd and not redis.acl_check_cmd(command, ...) then
		error({err = "NOPERM this user has no permissions to run the '" .. command .. "' command this script runs"})
	end
end
local function may_hashes(path, ...)
	for _, hash in ipairs({...}) do
		may("HSET", hash, path, "")
		may("HDEL", hash, path)
	end
end
local function id_read(ids, order, path, id)
	may("HDEL", ids, path)
	may("ZREM", order, "")
	redis.call("ZCARD", order)
	local old = redis.call("HGET", ids, path)
	if old then
		may("SREM", order .. old, path)
		redis.call("SCARD", order .. old)
	end
	if id ~= "" then
		may("HSET", ids, path, id)
		may("ZADD", order, "0", id)
		may("SADD", order .. id, path)
		redis.call("SCARD", order .. id)
	end
	return old
end
local function id_offer(order, path, old, id)
	if id == "" or old == id then
		return
	end
	redis.call("SADD", order .. id, path)
	redis.call("ZADD", order, 0, id)
end
local function id_unlist(order, path, id)
	redis.call("SREM", order .. id, path)
	if redis.call("SCARD", order .. id) == 0 then
		redis.call("ZREM", order, id)
	end
end
local function id_settle(ids, order, path, old, id)
	if old == id or (not old and id == "") then
		return
	end
	if id == "" then
		redis.call("HDEL", ids, path)
	else
		redis.call("HSET", ids, path, id)
	end
	if old then
		id_unlist(order, path, old)
	end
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

// Every script that writes a session's mtime keeps its write generation, the
// value `<token> <mtime>` under its path in the generation hash: a full write
// or a move gives it the new token its caller passes, an append or a title
// update keeps the token (see HELD_TOKEN), and a delete removes it. A
// chunked read compares the generation at each window (READ_WINDOW_SCRIPT).
//
// KEYS[1] is the file key, KEYS[2] the meta hash, KEYS[3] the title hash,
// KEYS[4] the generation hash, KEYS[5] the id hash and KEYS[6] the id order
// (see ID_ROWS); ARGV the content, the session's path, its mtime, "1" with its
// title metadata (else "0" and ""), the size the write expects the key to have
// ("" for any, -1 for none), the new generation's token and the id the
// content's header names ("" for none). A size other than the expected writes
// nothing and returns {0, the size or -1}. Before the SET, its first write, the
// script reads the hashes and checks its writes (see ID_ROWS), so one it could
// not run fails it there, and it changes nothing; the path joins its new id's
// set before the SET, and the hash and the old id's set change after the
// metadata (see ID_ROWS).
const WRITE_FULL_SCRIPT = `-- OMP_WRITE_FULL
${ID_ROWS}
local expected = ARGV[6]
if expected ~= "" then
	local actual = -1
	if redis.call("EXISTS", KEYS[1]) == 1 then
		actual = redis.call("STRLEN", KEYS[1])
	end
	if actual ~= tonumber(expected) then
		return {0, actual}
	end
end
redis.call("HGET", KEYS[2], ARGV[2])
redis.call("HGET", KEYS[3], ARGV[2])
redis.call("HGET", KEYS[4], ARGV[2])
may("SET", KEYS[1], "")
may_hashes(ARGV[2], KEYS[2], KEYS[3], KEYS[4])
local old = id_read(KEYS[5], KEYS[6], ARGV[2], ARGV[8])
id_offer(KEYS[6], ARGV[2], old, ARGV[8])
redis.call("SET", KEYS[1], ARGV[1])
redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
if ARGV[4] == "1" then
	redis.call("HSET", KEYS[3], ARGV[2], ARGV[5])
else
	redis.call("HDEL", KEYS[3], ARGV[2])
end
redis.call("HSET", KEYS[4], ARGV[2], ARGV[7] .. " " .. ARGV[3])
id_settle(KEYS[5], KEYS[6], ARGV[2], old, ARGV[8])
return {1, string.len(ARGV[1])}`;

// One part of a streamed full write: appended to the write's staging key,
// which then expires ARGV[2] ms later, so a killed writer's key goes.
const STAGE_PART_SCRIPT = `-- OMP_STAGE_PART
local size = redis.call("APPEND", KEYS[1], ARGV[1])
redis.call("PEXPIRE", KEYS[1], ARGV[2])
return size`;

// One script, so the size check, the swap of the staging key (KEYS[1]) over
// the file key, and its mtime, title, generation and id row run with no other
// client's command between. KEYS[6] is the id hash and KEYS[7] the id order
// (see ID_ROWS). ARGV[5] is the expected size ("" for none, "-1" for no key),
// ARGV[6] the body's byte length, ARGV[7] the new generation's token, ARGV[8]
// the id the body's header names ("" for none). Returns {1, size} once
// swapped; {0, actual} when the size check refuses, and {-1, staged} when the
// staging key does not hold the body (it expired), both after deleting the
// staging key, the only write before they return. After those checks, before
// the SET or RENAME, its first file write, the script reads the hashes and
// checks its writes (see ID_ROWS), so one it could not run fails it there,
// and it changes nothing (its caller then deletes the staging key); the path
// joins its new id's set before the SET or RENAME, and the hash and the old
// id's set change after the metadata (see ID_ROWS).
const WRITE_STAGED_SCRIPT = `-- OMP_WRITE_STAGED
${ID_ROWS}
local expected = ARGV[5]
if expected ~= "" then
	local actual = -1
	if redis.call("EXISTS", KEYS[2]) == 1 then
		actual = redis.call("STRLEN", KEYS[2])
	end
	if actual ~= tonumber(expected) then
		redis.call("DEL", KEYS[1])
		return {0, actual}
	end
end
local staged = redis.call("STRLEN", KEYS[1])
if staged ~= tonumber(ARGV[6]) then
	redis.call("DEL", KEYS[1])
	return {-1, staged}
end
redis.call("HGET", KEYS[3], ARGV[1])
redis.call("HGET", KEYS[4], ARGV[1])
redis.call("HGET", KEYS[5], ARGV[1])
if staged == 0 then
	may("SET", KEYS[2], "")
else
	may("RENAME", KEYS[1], KEYS[2])
	may("PERSIST", KEYS[2])
end
may_hashes(ARGV[1], KEYS[3], KEYS[4], KEYS[5])
local old = id_read(KEYS[6], KEYS[7], ARGV[1], ARGV[8])
id_offer(KEYS[7], ARGV[1], old, ARGV[8])
if staged == 0 then
	redis.call("SET", KEYS[2], "")
else
	redis.call("RENAME", KEYS[1], KEYS[2])
	redis.call("PERSIST", KEYS[2])
end
redis.call("HSET", KEYS[3], ARGV[1], ARGV[2])
if ARGV[3] == "1" then
	redis.call("HSET", KEYS[4], ARGV[1], ARGV[4])
else
	redis.call("HDEL", KEYS[4], ARGV[1])
end
redis.call("HSET", KEYS[5], ARGV[1], ARGV[7] .. " " .. ARGV[2])
id_settle(KEYS[6], KEYS[7], ARGV[1], old, ARGV[8])
return {1, staged}`;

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

// KEYS[1] is the file key, KEYS[2] the meta hash, KEYS[3] the generation
// hash, KEYS[4] the title hash, KEYS[5] the id hash and KEYS[6] the id order
// (see ID_ROWS); ARGV the line, the session's path, its mtime, the new
// generation's token and the id the line's header names ("" for none). An
// append that creates the key first deletes the title metadata its path may
// hold for no body (one an older build's title update stored after the
// session there was removed), so the session it starts shows no title it
// never had. The id row rule: an append onto no bytes (no key, or an empty
// one) starts the file, so it sets the path's row to the id its caller read;
// one that starts inside the header window (${SESSION_HEADER_PREFIX_BYTES}
// bytes) onto bytes that hold no whole header line, and completes it, sets
// the row to the id that line names (see HEADER), wherever it starts. Bytes
// with two newlines hold the whole header line (a title slot's and the
// header's end one each), so only bytes with fewer are parsed. Before the
// first write the script reads every hash it writes and checks its writes
// (see ID_ROWS), so one it could not run fails it there, and it changes
// nothing; the path joins its new id's set before the APPEND, and the hash
// and the old id's set change after the metadata (see ID_ROWS).
const APPEND_SCRIPT = `-- OMP_APPEND
${HELD_TOKEN}
${ID_ROWS}
${HEADER}
local token = held_token(KEYS[2], KEYS[3], ARGV[2]) or ARGV[4]
redis.call("HGET", KEYS[2], ARGV[2])
redis.call("HGET", KEYS[4], ARGV[2])
local size = redis.call("STRLEN", KEYS[1])
local id = nil
if size == 0 then
	id = ARGV[5]
elseif size <= ${SESSION_HEADER_PREFIX_BYTES} then
	local before = redis.call("GETRANGE", KEYS[1], 0, size - 1)
	local first = string.find(before, "\\n", 1, true)
	if not (first and string.find(before, "\\n", first + 1, true)) and not header_line(before) then
		local line = header_line(string.sub(before .. ARGV[1], 1, ${SESSION_HEADER_PREFIX_BYTES}))
		if line then
			id = header_id(line)
		end
	end
end
may("APPEND", KEYS[1], "")
may_hashes(ARGV[2], KEYS[2], KEYS[3], KEYS[4])
local old = false
if id then
	old = id_read(KEYS[5], KEYS[6], ARGV[2], id)
	id_offer(KEYS[6], ARGV[2], old, id)
end
if redis.call("EXISTS", KEYS[1]) == 0 then
	redis.call("HDEL", KEYS[4], ARGV[2])
end
local grown = redis.call("APPEND", KEYS[1], ARGV[1])
redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
redis.call("HSET", KEYS[3], ARGV[2], token .. " " .. ARGV[3])
if id then
	id_settle(KEYS[5], KEYS[6], ARGV[2], old, id)
end
return grown`;

// KEYS[1] is the meta hash, KEYS[2] the title hash, KEYS[3] the generation
// hash and KEYS[4] the file key. Returns 0, and writes nothing, when the file
// key is missing: a store whose index still lists a session another store
// removed stores no title for a body that is gone. Redis keeps a failed
// script's earlier writes, so the script reads the title hash before its
// first write: a title key that holds another type fails that HGET, and the
// script changes nothing. The held token reads the generation hash before it
// too, and the meta hash needs no read: its HSET is the first write, so a
// failure there changes nothing.
const UPDATE_TITLE_SCRIPT = `-- OMP_UPDATE_TITLE
${HELD_TOKEN}
if redis.call("EXISTS", KEYS[4]) == 0 then
	return 0
end
local token = held_token(KEYS[1], KEYS[3], ARGV[1]) or ARGV[4]
redis.call("HGET", KEYS[2], ARGV[1])
redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
redis.call("HSET", KEYS[2], ARGV[1], ARGV[3])
redis.call("HSET", KEYS[3], ARGV[1], token .. " " .. ARGV[2])
return 1`;

// One script, so the value and its title metadata come from one read: no
// client's write lands between them. KEYS[2] is the title hash and ARGV[1] the
// session's path in it. Returns {the value, its title metadata or nil}; nil
// when the key is missing.
const READ_FULL_SCRIPT = `-- OMP_READ_FULL
local text = redis.call("GET", KEYS[1])
if not text then
	return false
end
return {text, redis.call("HGET", KEYS[2], ARGV[1])}`;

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
// KEYS[2] is the title hash and ARGV[5] the session's path in it. A session
// whose value there is title metadata by the rule `decodeTitleMeta` reads it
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
local size = redis.call("STRLEN", KEYS[1])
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
// title hash and ARGV[4] the session's path in them. The generation is its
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
// ARGV[1], the title metadata or nil}, the title read by the first window
// only (the read's start record gives it; a later window's reply has nil);
// {size} alone when the key is shorter than ARGV[3] now, and nil when it is
// missing.
const READ_WINDOW_SCRIPT = `-- OMP_READ_WINDOW
${HELD_TOKEN}
${BACK_TO_START}
if redis.call("EXISTS", KEYS[1]) == 0 then
	return false
end
local size = redis.call("STRLEN", KEYS[1])
local stop = size
if ARGV[3] ~= "" then
	stop = tonumber(ARGV[3])
	if size < stop then
		return {size}
	end
end
local generation = held_token(KEYS[2], KEYS[3], ARGV[4]) or "${UNVERSIONED}"
local title = false
if ARGV[3] == "" then
	title = redis.call("HGET", KEYS[4], ARGV[4])
end
local first = tonumber(ARGV[1])
if first >= stop then
	return {size, generation, 0, "", "", 0, title}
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
return {size, generation, string.len(text), digest, text, first - start, title}`;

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

// One script, so the key, its mtime, its title, its generation and its id row
// move together: no client's write to either path can land between them. KEYS
// are the source and destination file keys, the meta hash, the title hash,
// the generation hash, the id hash and the id order (see ID_ROWS); ARGV the
// source and destination paths, the destination's mtime, "1" when a taken
// destination leaves everything as it was (returns 0), and the destination's
// new generation token. A destination title the source has none for is
// deleted, and so is a destination's id row. The destination's row is the id
// the moved bytes' header names (see HEADER), read here, not the source's id
// in the hash: on Redis 6 a write that failed after its bytes landed left the
// hash's old id. Before the RENAME, its first file write, the script reads
// the hashes and checks its writes (see ID_ROWS), so one it could not run
// fails it there, and a missing source fails the RENAME: either way it
// changes nothing. The destination joins its id's set before the RENAME; the
// hash, the source's sets (its id in the hash, and the header's) and the set
// of the file the move replaces change after the metadata (see ID_ROWS).
const MOVE_SCRIPT = `-- OMP_MOVE
${ID_ROWS}
${HEADER}
if ARGV[4] == "1" and redis.call("EXISTS", KEYS[2]) == 1 then
	return 0
end
local title = redis.call("HGET", KEYS[4], ARGV[1])
redis.call("HGET", KEYS[3], ARGV[1])
redis.call("HGET", KEYS[5], ARGV[1])
may("RENAME", KEYS[1], KEYS[2])
may_hashes(ARGV[1], KEYS[3], KEYS[4], KEYS[5])
local moved = ARGV[1] ~= ARGV[2]
local held = false
local moving = ""
local replaced = false
if moved then
	-- A missing source fails the RENAME, here before the id row writes, with the error the RENAME gives.
	if redis.call("EXISTS", KEYS[1]) == 0 then
		redis.call("RENAME", KEYS[1], KEYS[2])
	end
	local line = header_line(redis.call("GETRANGE", KEYS[1], 0, ${SESSION_HEADER_PREFIX_BYTES - 1}))
	moving = line and header_id(line) or ""
	held = id_read(KEYS[6], KEYS[7], ARGV[1], "")
	replaced = id_read(KEYS[6], KEYS[7], ARGV[2], moving)
	if moving ~= "" and moving ~= held then
		may("SREM", KEYS[7] .. moving, ARGV[1])
	end
	id_offer(KEYS[7], ARGV[2], replaced, moving)
end
redis.call("RENAME", KEYS[1], KEYS[2])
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
if moved then
	id_settle(KEYS[6], KEYS[7], ARGV[1], held, "")
	if moving ~= "" and moving ~= held then
		id_unlist(KEYS[7], ARGV[1], moving)
	end
	id_settle(KEYS[6], KEYS[7], ARGV[2], replaced, moving)
end
return 1`;

// One script, so finding the keys under a directory, deleting them and
// deleting their mtime, title, generation and id rows run with no other
// client's command between: a child set after the scan cannot survive, and a
// replacement written after the delete keeps its metadata. KEYS are the meta,
// title and generation hashes, the id hash and the id order (see ID_ROWS).
// ARGV[1] is the file-key prefix, ARGV[2] a SCAN pattern for the directory
// ("" for none), ARGV[3..] explicit paths. It deletes every key it found or
// was given before any metadata. Before its first DEL the script reads the
// hashes and each path's id row and checks every write it will run (see
// ID_ROWS), so one it could not run fails it there, and it changes nothing.
// The id rows go last, after the keys and their metadata: no key stays while
// its id row is gone. Files beside the store (the artifacts directory on
// disk) are the caller's, removed after the script.
const REMOVE_SCRIPT = `-- OMP_REMOVE
${ID_ROWS}
local prefix = ARGV[1]
local paths = {}
for i = 3, #ARGV do
	paths[#paths + 1] = ARGV[i]
end
if ARGV[2] ~= "" then
	local cursor = "0"
	repeat
		local reply = redis.call("SCAN", cursor, "MATCH", ARGV[2], "COUNT", 1000)
		cursor = reply[1]
		for _, key in ipairs(reply[2]) do
			paths[#paths + 1] = string.sub(key, #prefix + 1)
		end
	until cursor == "0"
end
if #paths > 0 then
	redis.call("HGET", KEYS[1], paths[1])
	redis.call("HGET", KEYS[2], paths[1])
	redis.call("HGET", KEYS[3], paths[1])
	may("HDEL", KEYS[1], paths[1])
	may("HDEL", KEYS[2], paths[1])
	may("HDEL", KEYS[3], paths[1])
end
local olds = {}
for i, path in ipairs(paths) do
	may("DEL", prefix .. path)
	olds[i] = id_read(KEYS[4], KEYS[5], path, "")
end
for _, path in ipairs(paths) do
	redis.call("DEL", prefix .. path)
end
for i, path in ipairs(paths) do
	redis.call("HDEL", KEYS[1], path)
	redis.call("HDEL", KEYS[2], path)
	redis.call("HDEL", KEYS[3], path)
	id_settle(KEYS[4], KEYS[5], path, olds[i], "")
end
return #paths`;

// The files of the ids from the id order (see ID_ROWS), in one script, so the
// paths and their sizes and mtimes come from one read. KEYS[1] is the id order
// and KEYS[2] the meta hash; ARGV[1] the file-key prefix, then either "id" and
// one id, or "range" and the bounds of a ZRANGEBYLEX of the id order. Returns
// each file's path, size and mtime ("" for none) in turn; a path whose key is
// gone is left out.
const ID_PATHS_SCRIPT = `-- OMP_ID_PATHS
local ids
if ARGV[2] == "id" then
	ids = {ARGV[3]}
else
	ids = redis.call("ZRANGEBYLEX", KEYS[1], ARGV[3], ARGV[4])
end
local found = {}
for _, id in ipairs(ids) do
	for _, path in ipairs(redis.call("SMEMBERS", KEYS[1] .. id)) do
		local key = ARGV[1] .. path
		if redis.call("EXISTS", key) == 1 then
			found[#found + 1] = path
			found[#found + 1] = redis.call("STRLEN", key)
			found[#found + 1] = redis.call("HGET", KEYS[2], path) or ""
		end
	end
end
return found`;

// The fill of the id rows of files written before them, by a build that kept
// none: KEYS[1] is the id hash and KEYS[2] the id order (see ID_ROWS); ARGV[1]
// the file-key prefix, ARGV[2..] paths. Each path that has no row, and whose
// key holds bytes whose header names an id (its first
// ${SESSION_HEADER_PREFIX_BYTES} bytes, see HEADER), gets that row; a path
// that has a row keeps it, since a write that keeps the rows set it. One
// script, so no write of a path lands between the read of its header and its
// row. Returns the number of rows it set.
const FILL_IDS_SCRIPT = `-- OMP_FILL_IDS
${ID_ROWS}
${HEADER}
local filled = 0
for i = 2, #ARGV do
	local path = ARGV[i]
	local key = ARGV[1] .. path
	if not redis.call("HGET", KEYS[1], path) and redis.call("EXISTS", key) == 1 then
		local line = header_line(redis.call("GETRANGE", key, 0, ${SESSION_HEADER_PREFIX_BYTES - 1}))
		local id = line and header_id(line) or ""
		if id ~= "" then
			local old = id_read(KEYS[1], KEYS[2], path, id)
			id_offer(KEYS[2], path, old, id)
			id_settle(KEYS[1], KEYS[2], path, old, id)
			filled = filled + 1
		end
	end
end
return filled`;

// The size and mtime of each path of ARGV[2..] whose file key (ARGV[1], the file-key prefix, then the path)
// exists, in one script, so they come from one read; KEYS[1] is the meta hash. Returns each such path, its size
// and its mtime ("" for none) in turn, as ID_PATHS_SCRIPT does.
const PATH_ROWS_SCRIPT = `-- OMP_PATH_ROWS
local found = {}
for i = 2, #ARGV do
	local key = ARGV[1] .. ARGV[i]
	if redis.call("EXISTS", key) == 1 then
		found[#found + 1] = ARGV[i]
		found[#found + 1] = redis.call("STRLEN", key)
		found[#found + 1] = redis.call("HGET", KEYS[1], ARGV[i]) or ""
	end
end
return found`;

/** Paths one {@link PATH_ROWS_SCRIPT} call reads. */
const PATH_ROWS_BATCH = 500;

/**
 * The index entries of a reply of {@link ID_PATHS_SCRIPT} or {@link PATH_ROWS_SCRIPT}: path, size and mtime in
 * turn. A path without an mtime takes the time of this read, as a whole `loadIndex` gives it.
 */
function indexEntries(reply: unknown): SessionStorageIndexEntry[] {
	const found = Array.isArray(reply) ? reply : [];
	const fallbackMtimeMs = Date.now();
	const entries: SessionStorageIndexEntry[] = [];
	for (let i = 0; i + 2 < found.length; i += 3) {
		const raw = String(found[i + 2]);
		const mtimeMs = raw === "" ? Number.NaN : Number(raw);
		entries.push({
			path: String(found[i]),
			size: Number(found[i + 1]),
			mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : fallbackMtimeMs,
		});
	}
	return entries;
}

/** A `SCAN MATCH` glob for the keys starting with `prefix`, its glob characters escaped. */
function keysStartingWith(prefix: string): string {
	return `${prefix.replace(/[*?[\]\\]/g, "\\$&")}*`;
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
 * The conflict a write script reports as `{0, actual}`: `actual` is the
 * session's byte length, or -1 when it has none; a reply that carries no
 * number there (NaN) reads as none too.
 */
function sizeConflict(path: string, expectedSize: number | null, actual: number): SessionWriteConflictError {
	return new SessionWriteConflictError(path, expectedSize, actual === -1 || !Number.isFinite(actual) ? null : actual);
}

/** A write script's `{status, size}` reply as two numbers, each NaN where the reply has no number. */
function writeReply(result: unknown): [status: number, size: number] {
	return Array.isArray(result) ? [Number(result[0]), Number(result[1])] : [Number.NaN, Number.NaN];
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
}

class RedisSessionStorageBackend implements SessionStorageBackend {
	readonly #client: RedisSessionStorageClient;
	readonly #prefix: string;
	readonly #scanCount: number;

	constructor(options: RedisSessionStorageOptions) {
		this.#client = options.client;
		this.#prefix = options.prefix ?? DEFAULT_PREFIX;
		this.#scanCount = options.scanCount ?? DEFAULT_SCAN_COUNT;
	}

	/** {@link SessionStorageBackend.scopeReads}: a directory by a `SCAN` of its file keys, a path by its key. */
	readonly scopeReads = "range";

	/**
	 * Fill the id rows, once per key prefix, of the files written before this
	 * build kept them (an older build's, which keeps none): until the mark
	 * `<prefix>ids-filled` is set, each open walks the file keys, a
	 * `SCAN` batch at a time, and gives each file that has no row the row its
	 * header names (`FILL_IDS_SCRIPT`), then sets the mark. Stores that open at
	 * once may both fill; a file's row is set in one script with the read of its
	 * header, so neither undoes the other's, nor a write's. A file an older
	 * build writes after the mark gets no row until a write of this build sets
	 * its bytes from offset 0: a row is a hint. A store whose Redis user may
	 * not write (one with `+@read` alone, say) skips the fill when Redis
	 * refuses it a write (NOPERM) and opens as it would without id rows: a
	 * store that may write fills them at its open.
	 */
	async init(): Promise<void> {
		const mark = `${this.#prefix}ids-filled`;
		if ((await this.#client.get(mark)) !== null) return;
		const filePrefix = this.#fileKey("");
		const pattern = keysStartingWith(filePrefix);
		try {
			let cursor = "0";
			do {
				const [next, keys] = await this.#client.scan(cursor, "MATCH", pattern, "COUNT", String(this.#scanCount));
				cursor = next;
				if (keys.length === 0) continue;
				await this.#client.send("EVAL", [
					FILL_IDS_SCRIPT,
					"2",
					this.#idsKey(),
					this.#idOrderKey(),
					filePrefix,
					...keys.map(key => key.slice(filePrefix.length)),
				]);
			} while (cursor !== "0");
			await this.#client.set(mark, "1");
		} catch (err) {
			if (!REDIS_REFUSAL.test(toError(err).message)) throw err;
			logger.debug("RedisSessionStorage skips the id row fill: this user may not write", { prefix: this.#prefix });
		}
	}

	/**
	 * Every file key's path, size and mtime; with `scope`, those of the file
	 * keys that start with each key prefix of `scope.dirs` (a directory and its
	 * separator, or a file-name prefix inside one; one `SCAN MATCH` each) and of
	 * each path of `scope.paths` the store holds, read by {@link PATH_ROWS_SCRIPT}.
	 */
	async loadIndex(scope?: SessionStorageBackendScope): Promise<SessionStorageIndexEntry[]> {
		const filePrefix = this.#fileKey("");
		if (scope) {
			const paths = new Set(scope.paths);
			for (const dir of scope.dirs) {
				for (const key of await this.#scanFileKeys(this.#fileKey(dir))) paths.add(key.slice(filePrefix.length));
			}
			const found = [...paths];
			const entries: SessionStorageIndexEntry[] = [];
			for (let start = 0; start < found.length; start += PATH_ROWS_BATCH) {
				const batch = found.slice(start, start + PATH_ROWS_BATCH);
				const reply = await this.#client.send("EVAL", [
					PATH_ROWS_SCRIPT,
					"1",
					this.#metaKey(),
					filePrefix,
					...batch,
				]);
				entries.push(...indexEntries(reply));
			}
			return entries;
		}
		const metaRaw = await this.#client.hgetall(this.#metaKey());
		const meta: Record<string, string> = metaRaw ?? {};
		const seen = await this.#scanFileKeys(filePrefix);

		const fallbackMtimeMs = Date.now();
		return Promise.all(
			Array.from(seen, async key => {
				const path = key.slice(filePrefix.length);
				const size = await this.#client.strlen(key);
				const rawMtime = meta[path];
				const parsedMtime = rawMtime === undefined ? Number.NaN : Number(rawMtime);
				return { path, size, mtimeMs: Number.isFinite(parsedMtime) ? parsedMtime : fallbackMtimeMs };
			}),
		);
	}

	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const reply = await this.#client.send("EVAL", [
			READ_FULL_SCRIPT,
			"2",
			this.#fileKey(path),
			this.#titleMetaKey(),
			path,
		]);
		if (!Array.isArray(reply)) return null;
		return { text: String(reply[0]), title: decodeTitleMeta(reply[1]) };
	}

	async readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		const reply = await this.#client.send("EVAL", [
			READ_SLICES_SCRIPT,
			"2",
			this.#fileKey(path),
			this.#titleMetaKey(),
			path,
			String(prefixBytes),
			String(suffixBytes),
		]);
		if (!Array.isArray(reply)) return ["", "", undefined];
		return [String(reply[0] ?? ""), String(reply[1] ?? ""), decodeTitleMeta(reply[2])];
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
		const result = await this.#client.send("EVAL", [
			READ_FROM_SCRIPT,
			"2",
			this.#fileKey(path),
			this.#titleMetaKey(),
			String(offset),
			maxBytes === undefined ? "" : String(maxBytes),
			String(titled.start),
			titled.maxBytes === undefined ? "" : String(titled.maxBytes),
			path,
		]);
		if (!Array.isArray(result)) return null;
		const before = Number(result[3]);
		const bytes = Buffer.from(String(result[1]), "utf-8").subarray(before, before + Number(result[4]));
		return { bytes, size: Number(result[0]), title: decodeTitleMeta(result[2]) };
	}

	/**
	 * The read's start record, with the title metadata its first window read,
	 * then the stored bytes from `fromByte`, a window of at most
	 * {@link READ_WINDOW_BYTES} per script (`READ_WINDOW_SCRIPT`), each window
	 * one chunk. A window starts and ends between characters, so its text
	 * decodes and encodes back to its bytes; a read from inside a character
	 * fetches that character whole and yields its bytes from `fromByte` on.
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
	 */
	async *readChunks(path: string, fromByte: number, maxBytes?: number): AsyncGenerator<SessionStorageChunk> {
		const key = this.#fileKey(path);
		// The size, the generation and the title metadata (as the title hash holds it) the first window saw.
		let first: { stop: number; generation: string; title: unknown } | undefined;
		// The end check's arguments: the byte the first window starts at, then each window's byte length and SHA-1.
		const windows: string[] = [];
		let failed = false;
		try {
			let at = Math.max(0, Math.trunc(fromByte));
			// The byte a read with a limit yields none from.
			const limit = maxBytes === undefined ? undefined : at + maxBytes;
			// Where the read stops: the size its first window saw, or the limit when that is sooner.
			let stop: number;
			do {
				const reply = await this.#client.send("EVAL", [
					READ_WINDOW_SCRIPT,
					"4",
					key,
					this.#metaKey(),
					this.#generationKey(),
					this.#titleMetaKey(),
					// A window can only be asked to start at the limit when there is none to read.
					String(limit !== undefined && at >= limit ? Number.MAX_SAFE_INTEGER : at),
					String(limit === undefined ? READ_WINDOW_BYTES : Math.min(READ_WINDOW_BYTES, limit - at + 3)),
					first === undefined ? "" : String(first.stop),
					path,
				]);
				if (!Array.isArray(reply)) {
					if (first === undefined) throw enoent(path);
					throw new SessionReadConflictError(path);
				}
				const size = Number(reply[0]);
				const generation = String(reply[1]);
				if (first === undefined) {
					first = { stop: size, generation, title: reply[6] };
					yield { title: decodeTitleMeta(first.title) };
				} else if (size < first.stop || generation !== first.generation) {
					// Without a token at either window both read `UNVERSIONED`, and the check at the read's end decides.
					throw new SessionReadConflictError(path);
				}
				stop = limit === undefined ? first.stop : Math.min(first.stop, limit);
				const length = Number(reply[2]);
				if (length === 0) return;
				// Only a first window from inside a character starts before `at`.
				const before = Number(reply[5]);
				if (windows.length === 0) windows.push(String(at - before));
				windows.push(String(length), String(reply[3]));
				const bytes = Buffer.from(String(reply[4]), "utf8");
				// The window's bytes from `at` up to the stop: a window toward a limit can hold up to 3 bytes past it.
				const end = Math.min(bytes.byteLength, before + stop - at);
				at += length - before;
				if (end > before) yield before > 0 || end < bytes.byteLength ? bytes.subarray(before, end) : bytes;
			} while (at < stop);
		} catch (err) {
			failed = true;
			throw err;
		} finally {
			// Without a token, more than one window: at the read's end, or where its consumer closed it, unless failing.
			if (!failed && first?.generation === UNVERSIONED && windows.length > 3) {
				await this.#confirmWindows(path, key, first.title, windows);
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
		const held = await this.#client.send("EVAL", [
			CHECK_WINDOWS_SCRIPT,
			"2",
			key,
			this.#titleMetaKey(),
			path,
			typeof title === "string" ? "1" : "0",
			typeof title === "string" ? title : "",
			...windows,
		]);
		if (Number(held) !== 1) throw new SessionReadConflictError(path);
	}

	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		const result = await this.#client.send("EVAL", [
			WRITE_FULL_SCRIPT,
			"6",
			this.#fileKey(path),
			this.#metaKey(),
			this.#titleMetaKey(),
			this.#generationKey(),
			this.#idsKey(),
			this.#idOrderKey(),
			content,
			path,
			String(mtimeMs),
			title ? "1" : "0",
			title ? encodeTitleMeta(title) : "",
			expectedSize === undefined ? "" : String(expectedSize ?? -1),
			crypto.randomUUID(),
			storedSessionId(content) ?? "",
		]);
		if (expectedSize === undefined) return;
		const [status, size] = writeReply(result);
		if (status === 1) return;
		throw sizeConflict(path, expectedSize, size);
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
	 * file keys). A failure deletes it and leaves the session as it was.
	 */
	async writeFullStream(
		path: string,
		chunks: AsyncIterable<Uint8Array>,
		byteLength: number,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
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
			result = await this.#client.send("EVAL", [
				WRITE_STAGED_SCRIPT,
				"7",
				staging,
				this.#fileKey(path),
				this.#metaKey(),
				this.#titleMetaKey(),
				this.#generationKey(),
				this.#idsKey(),
				this.#idOrderKey(),
				path,
				String(mtimeMs),
				title ? "1" : "0",
				title ? encodeTitleMeta(title) : "",
				expectedSize === undefined ? "" : String(expectedSize ?? -1),
				String(byteLength),
				crypto.randomUUID(),
				storedSessionId(head) ?? "",
			]);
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
		if (status === 0) throw sizeConflict(path, expectedSize ?? null, size);
		throw new Error(
			`RedisSessionStorage: the staging key of a full write of ${path} held ${size} bytes, not ${byteLength}`,
		);
	}

	/**
	 * An append onto no bytes starts the file, so its script sets the path's id
	 * row from the line's header, which every append passes: only the script
	 * knows, as it runs, whether the key held bytes before it (another writer
	 * may have emptied it since this store last looked).
	 */
	async append(path: string, line: string, mtimeMs: number): Promise<void> {
		await this.#client.send("EVAL", [
			APPEND_SCRIPT,
			"6",
			this.#fileKey(path),
			this.#metaKey(),
			this.#generationKey(),
			this.#titleMetaKey(),
			this.#idsKey(),
			this.#idOrderKey(),
			line,
			path,
			String(mtimeMs),
			crypto.randomUUID(),
			storedSessionId(line) ?? "",
		]);
	}

	/** Rejects with `ENOENT`, storing nothing, when the store holds no session at `path`. */
	async updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		const updated = await this.#client.send("EVAL", [
			UPDATE_TITLE_SCRIPT,
			"4",
			this.#metaKey(),
			this.#titleMetaKey(),
			this.#generationKey(),
			this.#fileKey(path),
			path,
			String(mtimeMs),
			encodeTitleMeta(title),
			crypto.randomUUID(),
		]);
		if (Number(updated) !== 1) throw enoent(path);
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
	}

	async remove(paths: string[], dir?: string): Promise<void> {
		if (paths.length === 0 && dir === undefined) return;
		await this.#client.send("EVAL", [
			REMOVE_SCRIPT,
			"5",
			this.#metaKey(),
			this.#titleMetaKey(),
			this.#generationKey(),
			this.#idsKey(),
			this.#idOrderKey(),
			this.#fileKey(""),
			dir === undefined ? "" : keysStartingWith(this.#fileKey(dir)),
			...paths,
		]);
	}

	async move(src: string, dst: string, mtimeMs: number, noReplace = false): Promise<void> {
		const moved = await this.#client.send("EVAL", [
			MOVE_SCRIPT,
			"7",
			this.#fileKey(src),
			this.#fileKey(dst),
			this.#metaKey(),
			this.#titleMetaKey(),
			this.#generationKey(),
			this.#idsKey(),
			this.#idOrderKey(),
			src,
			dst,
			String(mtimeMs),
			noReplace ? "1" : "0",
			crypto.randomUUID(),
		]);
		if (Number(moved) !== 1) throw eexist(dst);
	}

	/**
	 * The stored files whose id row names `id`, in lower case: the members of
	 * its set, with their sizes and mtimes; none for an id no row holds
	 * ({@link sessionIdRowKey}).
	 */
	async findPathsById(id: string): Promise<SessionStorageIndexEntry[]> {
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
	async #idPaths(select: string[]): Promise<SessionStorageIndexEntry[]> {
		const reply = await this.#client.send("EVAL", [
			ID_PATHS_SCRIPT,
			"2",
			this.#idOrderKey(),
			this.#metaKey(),
			this.#fileKey(""),
			...select,
		]);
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

	/** The hash of each session's write generation, `<token> <mtime>`; see `WRITE_FULL_SCRIPT`. */
	#generationKey(): string {
		return `${this.#prefix}generation`;
	}

	/** The hash of each stored file's id, by path; see `ID_ROWS`. */
	#idsKey(): string {
		return `${this.#prefix}ids`;
	}

	/** The sorted set of every id that has a path, also the prefix of each id's set of paths; see `ID_ROWS`. */
	#idOrderKey(): string {
		return `${this.#prefix}id:`;
	}
}
