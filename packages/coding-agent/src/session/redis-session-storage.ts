import * as path from "node:path";
import { logger, toError } from "@oh-my-pi/pi-utils";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "./indexed-session-storage";
import { type SessionStorageScope, SessionWriteConflictError } from "./session-storage";
import type { SessionTitleUpdate } from "./session-title-slot";

/** The Redis client surface used by this storage; compatible with Bun's RedisClient. */
export interface RedisSessionStorageClient {
	send(command: string, args: string[]): Promise<unknown>;
	get(key: string): Promise<string | null>;
	getrange(key: string, start: number, end: number): Promise<string>;
	strlen(key: string): Promise<number>;
	set(key: string, value: string): Promise<unknown>;
	append(key: string, value: string): Promise<number>;
	del(...keys: string[]): Promise<number>;
	rename(src: string, dst: string): Promise<unknown>;
	scan(cursor: string, ...args: string[]): Promise<[string, string[]]>;
	hset(key: string, field: string, value: string): Promise<unknown>;
	hgetall(key: string): Promise<Record<string, string>>;
	hdel(key: string, ...fields: string[]): Promise<unknown>;
}

export interface RedisSessionStorageOptions {
	/** A connected Bun RedisClient or compatible adapter. */
	client: RedisSessionStorageClient;
	/** Key prefix, preserved verbatim. Default `omp:sessions:`. Cluster prefixes must share a hash tag. */
	prefix?: string;
	/** SCAN COUNT hint for legacy listings and the operator's fill. Default 500. */
	scanCount?: number;
}

const DEFAULT_PREFIX = "omp:sessions:";
const DEFAULT_SCAN_COUNT = 500;
const MARKER_GET_DENIED = "OMP_INDEX_MARKER_GET_DENIED";

const ENABLE_INDEX_SCRIPT = `-- OMP_ENABLE_INDEX
local state = redis.call("GET", KEYS[1])
if state and string.match(state, "^done:.+") then return false end
if state and string.match(state, "^filling:.+") then return state end
if state then return redis.error_reply("ERR invalid Redis path index state") end
redis.call("DEL", KEYS[2], KEYS[3])
local filling = "filling:" .. ARGV[1]
redis.call("SET", KEYS[1], filling)
return filling`;

const FINISH_INDEX_SCRIPT = `-- OMP_FINISH_INDEX
local state = redis.call("GET", KEYS[1])
if state == "done:" .. string.sub(ARGV[1], 9) then return 1 end
if state ~= ARGV[1] then return 0 end
redis.call("SET", KEYS[1], "done:" .. string.sub(ARGV[1], 9))
return 1`;

/** Shared by the read scripts: reject an invalid marker, and return false unless the marker is done. */
const DONE_ONLY_LUA = `local state = redis.call("GET", KEYS[1])
if state and not string.match(state, "^done:.+") and not string.match(state, "^filling:.+") then
	return redis.error_reply("ERR invalid Redis path index state")
end
if not state or not string.match(state, "^done:.+") then return false end`;

const READ_INDEX_SCRIPT = `-- OMP_READ_INDEX
${DONE_ONLY_LUA}
return {redis.call("ZRANGE", KEYS[2], 0, -1), redis.call("HGETALL", KEYS[3])}`;

// One marker-fenced command: one bounded directory range (or one exact-path
// membership read), then three HMGETs per 500-path metadata batch.
const READ_SCOPE_SCRIPT = `-- OMP_READ_SCOPE
${DONE_ONLY_LUA}
local members = {}
if ARGV[1] == "directory" then
	members = redis.call("ZRANGEBYLEX", KEYS[2], "(" .. ARGV[2], "(" .. ARGV[2] .. "\\255")
else
	for i = 2, #ARGV do
		if redis.call("ZSCORE", KEYS[2], ARGV[i]) then members[#members + 1] = ARGV[i] end
	end
end
local sizes, mtimes, titles = {}, {}, {}
for first = 1, #members, 500 do
	local last = math.min(first + 499, #members)
	local batch = {}
	for i = first, last do batch[#batch + 1] = members[i] end
	local s = redis.call("HMGET", KEYS[3], unpack(batch))
	local m = redis.call("HMGET", KEYS[4], unpack(batch))
	local t = redis.call("HMGET", KEYS[5], unpack(batch))
	for i = 1, #batch do
		sizes[#sizes + 1] = s[i]
		mtimes[#mtimes + 1] = m[i]
		titles[#titles + 1] = t[i]
	end
end
return {members, sizes, mtimes, titles}`;

const STATE_LUA = `local function failed(reply)
	return type(reply) == "table" and reply.err ~= nil
end
local function enabled(marker)
	local state = redis.pcall("GET", marker)
	if failed(state) then
		if string.find(state.err, "The user executing the script can't run this command or subcommand", 1, true) or
			string.find(state.err, "has no permissions to run the 'get' command", 1, true) then
			return "get-denied"
		end
		error(state.err)
	end
	if not state then return false end
	if string.match(state, "^filling:.+") or string.match(state, "^done:.+") then return true end
	error("invalid Redis path index state")
end`;

/**
 * Preflight every index/metadata type and write permission before publishing
 * a file. Redis 6 has no ACL dry-run API: valid-arity, invalid-syntax probes
 * test HSET/ZADD at their ACTUAL target keys, and confirmed-absent removals
 * test HDEL/ZREM without changing data. No undo permission is assumed.
 */
const INDEX_LUA = `${STATE_LUA}
local legacyHashes = {}
local function hashField(key, field)
	local rows = legacyHashes[key]
	if not rows then
		local reply = redis.pcall("HGET", key, field)
		if not failed(reply) then return reply end
		-- Reuse the base reader's HGETALL grant if a new HGET grant is absent.
		rows = redis.call("HGETALL", key); legacyHashes[key] = rows
	end
	for i = 1, #rows, 2 do if rows[i] == field then return rows[i + 1] end end
	return false
end
local function absentHashField(key, prefix)
	local field = prefix
	while hashField(key, field) do field = field .. "." end
	return field
end
local function absentMember(key, prefix)
	local member = prefix
	local score = redis.pcall("ZSCORE", key, member)
	if failed(score) then
		local existing = {}
		for _, value in ipairs(redis.call("ZRANGE", key, 0, -1)) do existing[value] = true end
		while existing[member] do member = member .. "." end
	else
		while score do member = member .. "."; score = redis.call("ZSCORE", key, member) end
	end
	return member
end
local function fileCommand(command)
	return command == "SET" or command == "APPEND" or command == "RENAME" or command == "DEL"
end
local function run(index, writes)
	local hashTypes, setTypes, checked = {}, {}, {}
	local prefix = index[1] .. ":permission-probe"
	for _, write in ipairs(writes) do
		local command, key = write[1], write[2]
		if (command == "HSET" or command == "HDEL") and not hashTypes[key] then
			hashField(key, write[3]); hashTypes[key] = true
		elseif (command == "ZADD" or command == "ZREM") and not setTypes[key] then
			redis.call("ZRANGE", key, 0, 0); setTypes[key] = true
		end
		if redis.acl_check_cmd then
			if not redis.acl_check_cmd(unpack(write)) then
				return redis.error_reply("NOPERM write command is not permitted: " .. command)
			end
		elseif not fileCommand(command) then
			local commands = checked[command]
			if not commands then commands = {}; checked[command] = commands end
			if not commands[key] then
				local probe
				if command == "HSET" then
					-- Five arguments pass HSET's command-table arity check
					-- (and ACL check) but fail its field/value pairing check.
					probe = redis.pcall("HSET", key, "", "", "")
					if not failed(probe) or not string.find(string.lower(probe.err), "wrong number of arg", 1, true) then return probe end
				elseif command == "HDEL" then
					probe = redis.pcall("HDEL", key, absentHashField(key, prefix))
					if failed(probe) then return probe end
				elseif command == "ZADD" then
					probe = redis.pcall("ZADD", key, "NX", "XX", 0, prefix)
					if not failed(probe) or not (
						string.find(probe.err, "XX and NX options", 1, true) or
						string.find(string.lower(probe.err), "not a valid float", 1, true) or
						string.lower(probe.err) == "err syntax error"
					) then return probe end
				elseif command == "ZREM" then
					probe = redis.pcall("ZREM", key, absentMember(key, prefix))
					if failed(probe) then return probe end
				end
				commands[key] = true
			end
		end
	end
	-- A native file command either rejects without changing data or succeeds.
	-- For a multi-file DEL, every chunk has the same first key/ACL argument.
	-- All later index/metadata commands have already passed type/ACL checks.
	for _, write in ipairs(writes) do
		if fileCommand(write[1]) then
			local reply = redis.pcall(unpack(write))
			if failed(reply) then return reply end
		end
	end
	for _, write in ipairs(writes) do
		if not fileCommand(write[1]) then redis.call(unpack(write)) end
	end
	return nil
end`;

const WRITE_FULL_SCRIPT = `-- OMP_WRITE_FULL
${INDEX_LUA}
local active = #KEYS > 3 and enabled(KEYS[4])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
local expected = ARGV[6]
if expected ~= "" then
	local actual = -1
	if redis.call("EXISTS", KEYS[1]) == 1 then actual = redis.call("STRLEN", KEYS[1]) end
	if actual ~= tonumber(expected) then return {0, actual} end
end
if active then
	local index = {KEYS[4], KEYS[5], KEYS[6]}
	local title = ARGV[4] == "1" and {"HSET", KEYS[3], ARGV[2], ARGV[5]} or {"HDEL", KEYS[3], ARGV[2]}
	local failure = run(index, {
		{"ZADD", index[2], 0, ARGV[2]}, {"HSET", index[3], ARGV[2], string.len(ARGV[1])},
		{"SET", KEYS[1], ARGV[1]}, {"HSET", KEYS[2], ARGV[2], ARGV[3]}, title,
	})
	if failure then return failure end
else
	redis.call("SET", KEYS[1], ARGV[1])
	redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
	if ARGV[4] == "1" then redis.call("HSET", KEYS[3], ARGV[2], ARGV[5])
	else redis.call("HDEL", KEYS[3], ARGV[2]) end
end
return {1, string.len(ARGV[1])}`;

const APPEND_SCRIPT = `-- OMP_APPEND
${INDEX_LUA}
local active = #KEYS > 2 and enabled(KEYS[3])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
local size
if active then
	local index = {KEYS[3], KEYS[4], KEYS[5]}
	size = redis.call("STRLEN", KEYS[1]) + string.len(ARGV[1])
	local failure = run(index, {
		{"ZADD", index[2], 0, ARGV[2]}, {"HSET", index[3], ARGV[2], size},
		{"APPEND", KEYS[1], ARGV[1]}, {"HSET", KEYS[2], ARGV[2], ARGV[3]},
	})
	if failure then return failure end
else
	size = redis.call("APPEND", KEYS[1], ARGV[1])
	redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
end
return size`;

const UPDATE_TITLE_SCRIPT = `-- OMP_UPDATE_TITLE
${INDEX_LUA}
local active = #KEYS > 2 and enabled(KEYS[3])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
if active then
	local failure = run({KEYS[3], KEYS[4], KEYS[5]}, {
		{"HSET", KEYS[1], ARGV[1], ARGV[2]}, {"HSET", KEYS[2], ARGV[1], ARGV[3]},
	})
	if failure then return failure end
else
	redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
	redis.call("HSET", KEYS[2], ARGV[1], ARGV[3])
end
return 1`;

const MOVE_SCRIPT = `-- OMP_MOVE
${INDEX_LUA}
local active = enabled(KEYS[5])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
if not active then
	local reply = redis.pcall("RENAME", KEYS[1], KEYS[2])
	if failed(reply) then return reply end
	return 0
end
if redis.call("EXISTS", KEYS[1]) == 0 then return redis.error_reply("ERR no such key") end
local size = redis.call("STRLEN", KEYS[1])
local title = hashField(KEYS[4], ARGV[1])
local index = {KEYS[5], KEYS[6], KEYS[7]}
local writes = {
	{"ZREM", index[2], ARGV[1]}, {"HDEL", index[3], ARGV[1]},
	{"ZADD", index[2], 0, ARGV[2]}, {"HSET", index[3], ARGV[2], size},
	{"RENAME", KEYS[1], KEYS[2]},
	{"HDEL", KEYS[3], ARGV[1]}, {"HSET", KEYS[3], ARGV[2], ARGV[3]},
	{"HDEL", KEYS[4], ARGV[1]},
}
if title then writes[#writes + 1] = {"HSET", KEYS[4], ARGV[2], title} end
local failure = run(index, writes)
if failure then return failure end
return 1`;

const REMOVE_SCRIPT = `-- OMP_REMOVE
${INDEX_LUA}
local index = {KEYS[#KEYS - 2], KEYS[#KEYS - 1], KEYS[#KEYS]}
local active = enabled(index[1])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
local function fileDeletes()
	local commands = {}
	for first = 3, #KEYS - 3, 500 do
		-- Keep the base bulk DEL's first argument in every bounded chunk.
		local command = {"DEL", KEYS[3]}
		for i = first, math.min(first + 499, #KEYS - 3) do
			if i ~= 3 then command[#command + 1] = KEYS[i] end
		end
		commands[#commands + 1] = command
	end
	return commands
end
if not active then
	for _, command in ipairs(fileDeletes()) do
		local reply = redis.pcall(unpack(command))
		if failed(reply) then return reply end
	end
	return 0
end
local writes = {}
for _, path in ipairs(ARGV) do
	writes[#writes + 1] = {"ZREM", index[2], path}
	writes[#writes + 1] = {"HDEL", index[3], path}
end
for _, command in ipairs(fileDeletes()) do writes[#writes + 1] = command end
for _, path in ipairs(ARGV) do
	writes[#writes + 1] = {"HDEL", KEYS[1], path}
	writes[#writes + 1] = {"HDEL", KEYS[2], path}
end
local failure = run(index, writes)
if failure then return failure end
return 1`;

const FILL_INDEX_SCRIPT = `-- OMP_FILL_INDEX
${INDEX_LUA}
local state = redis.call("GET", KEYS[1])
if state == "done:" .. string.sub(ARGV[1], 9) then return 2 end
if state ~= ARGV[1] then return 0 end
local writes = {}
for i = 4, #KEYS do
	local path = ARGV[i - 2]
	if redis.call("EXISTS", KEYS[i]) == 1 then
		writes[#writes + 1] = {"ZADD", KEYS[2], 0, path}
		writes[#writes + 1] = {"HSET", KEYS[3], path, redis.call("STRLEN", KEYS[i])}
	else
		writes[#writes + 1] = {"ZREM", KEYS[2], path}
		writes[#writes + 1] = {"HDEL", KEYS[3], path}
	end
end
local failure = run({KEYS[1], KEYS[2], KEYS[3]}, writes)
if failure then return failure end
return 1`;

function keyPermissionRefused(error: unknown): boolean {
	// These are dispatch-time replies observed on Redis 6 and 8. Inner Lua
	// errors carry script context; our own preflight errors use distinct text.
	const message = toError(error).message;
	return (
		message === "NOPERM No permissions to access a key" ||
		message === "NOPERM this user has no permissions to access one of the keys used as arguments"
	);
}

/** Applied only to a direct, side-effect-free GET of the marker, never to an EVAL error. */
function getCommandPermissionRefused(error: unknown): boolean {
	return /^NOPERM (?:this user|User [^\r\n]+) has no permissions to run the 'get' command(?: or its subcommand)?$/i.test(
		toError(error).message,
	);
}

/** Escape Redis SCAN MATCH glob syntax so a key prefix or directory name matches literally. */
function literalGlob(text: string): string {
	return text.replace(/[\\*?[\]]/g, "\\$&");
}

function optionalString(value: unknown): string | undefined {
	return value === null || value === undefined || value === false ? undefined : String(value);
}

function indexedSize(path: string, row: string): number {
	const size = Number(row);
	if (!/^\d+$/.test(row) || !Number.isSafeInteger(size)) throw new Error(`Invalid Redis index size for ${path}`);
	return size;
}

function decodeTitleMeta(raw: string | undefined): SessionTitleUpdate | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const record = parsed as Record<string, unknown>;
		if (typeof record.updatedAt !== "string") return undefined;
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
 * One Redis STRING per file, with an eager in-memory metadata mirror.
 * The optional path/size index is OFF by default. The operator methods
 * {@link RedisSessionStorage.enablePathIndex} and {@link RedisSessionStorage.disablePathIndex}
 * affect one prefix and state the required order. No file path is reserved.
 */
export class RedisSessionStorage extends IndexedSessionStorage {
	/** Load metadata for synchronous lookups. This never enables or fills the Redis index. */
	static async create(options: RedisSessionStorageOptions): Promise<RedisSessionStorage> {
		const storage = new RedisSessionStorage(new RedisSessionStorageBackend(options));
		await storage.initialize();
		return storage;
	}

	/**
	 * Operator action, run only in this order: grant the index keys to every
	 * writer's Redis user, and grant read access to them plus `EVAL` to every
	 * reader's Redis user that can read `<prefix>path-index`; restart every
	 * writer process of the prefix, or wait until each has finished every
	 * operation it began before the grant; then call this. Readers need `EVAL`
	 * on every supported Redis version: without it, or without the index keys,
	 * such a reader's `create()` and `refresh()` reject once the index is done.
	 * An operation refused the index keys when it began writes only the original
	 * keys, even after the grant. Every writer must keep that access throughout
	 * filling and enabled use. Rerun after an interrupted fill.
	 */
	static async enablePathIndex(options: RedisSessionStorageOptions): Promise<void> {
		await new RedisSessionStorageBackend(options).enablePathIndex();
	}

	/** Operator action: cancel prior fills and return readers/writers to legacy behavior before using older builds. */
	static async disablePathIndex(options: RedisSessionStorageOptions): Promise<void> {
		await new RedisSessionStorageBackend(options).disablePathIndex();
	}
}

/** Redis metadata backend, including the optional scoped-load capability. */
export class RedisSessionStorageBackend implements SessionStorageBackend {
	readonly #client: RedisSessionStorageClient;
	readonly #prefix: string;
	readonly #scanCount: number;
	#indexCapable = false;

	constructor(options: RedisSessionStorageOptions) {
		this.#client = options.client;
		this.#prefix = options.prefix ?? DEFAULT_PREFIX;
		this.#scanCount = options.scanCount ?? DEFAULT_SCAN_COUNT;
	}

	init(): Promise<void> {
		return Promise.resolve();
	}

	/** Operator action; see {@link RedisSessionStorage.enablePathIndex} for the required order. */
	async enablePathIndex(): Promise<void> {
		const filling = await this.#client.send("EVAL", [
			ENABLE_INDEX_SCRIPT,
			"3",
			...this.#indexKeys(),
			Bun.randomUUIDv7(),
		]);
		if (filling === null || filling === false) return;
		if (typeof filling !== "string" || !filling.startsWith("filling:"))
			throw new Error("Unexpected Redis index enable reply");
		const filePrefix = this.#fileKey("");
		for await (const keys of this.#scanFileKeys()) {
			if (keys.length === 0) continue;
			const result = await this.#client.send("EVAL", [
				FILL_INDEX_SCRIPT,
				String(keys.length + 3),
				...this.#indexKeys(),
				...keys,
				filling,
				...keys.map(key => key.slice(filePrefix.length)),
			]);
			if (Number(result) === 2) return;
			if (Number(result) !== 1) throw new Error("Redis path index enablement was cancelled");
		}
		const done = await this.#client.send("EVAL", [FINISH_INDEX_SCRIPT, "1", this.#markerKey(), filling]);
		if (Number(done) !== 1) throw new Error("Redis path index enablement was cancelled");
	}

	async disablePathIndex(): Promise<void> {
		await this.#client.del(...this.#indexKeys());
	}

	/** One guarded attempt, with no negative capability cache or cached prefix state. */
	async #sendMutation(
		script: string,
		baseKeys: string[],
		args: string[],
		legacy?: () => Promise<unknown>,
	): Promise<unknown> {
		const keys = [...baseKeys, ...this.#indexKeys()];
		try {
			const result = await this.#client.send("EVAL", [script, String(keys.length), ...keys, ...args]);
			if (!(Array.isArray(result) && result.length === 1 && result[0] === MARKER_GET_DENIED)) {
				this.#indexCapable = true;
				return result;
			}
			if (this.#indexCapable) throw new Error("NOPERM Redis path-index marker GET is not permitted");
		} catch (error) {
			// A script-body error, transport failure or a refusal after positive
			// capability must never trigger a second, base-only publication.
			if (this.#indexCapable || !keyPermissionRefused(error)) throw error;
		}
		if (legacy) return legacy();
		return this.#client.send("EVAL", [script, String(baseKeys.length), ...baseKeys, ...args]);
	}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		const [metaRaw, titleRaw] = await Promise.all([
			this.#client.hgetall(this.#metaKey()),
			this.#client.hgetall(this.#titleMetaKey()),
		]);
		const meta = metaRaw ?? {};
		const titles = titleRaw ?? {};
		let sizes: Map<string, number> | null = null;
		if (await this.#markerIsDone()) sizes = await this.#indexedSizes();
		if (sizes === null) sizes = await this.#scannedSizes();
		const fallbackMtimeMs = Date.now();
		return Array.from(sizes, ([path, size]) => this.#entry(path, size, meta[path], titles[path], fallbackMtimeMs));
	}

	/**
	 * Load only one exact path key or the recursive descendants of a directory.
	 * A done prefix uses one marker-fenced script; any other prefix reads the
	 * base keys directly (SCAN MATCH for a directory, EXISTS/STRLEN for paths).
	 */
	async loadIndexScope(scope: Exclude<SessionStorageScope, { type: "all" }>): Promise<SessionStorageIndexEntry[]> {
		const { type, path: scopePath } = scope;
		let directory: string | undefined;
		if (type === "directory") {
			const resolved = path.resolve(scopePath);
			directory = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
		}
		let paths = type === "path" ? [scopePath] : [];
		const fallbackMtimeMs = Date.now();
		if (await this.#markerIsDone()) {
			const result = await this.#client.send("EVAL", [
				READ_SCOPE_SCRIPT,
				"5",
				...this.#indexKeys(),
				this.#metaKey(),
				this.#titleMetaKey(),
				type,
				...(directory === undefined ? paths : [directory]),
			]);
			if (result !== null && result !== false) {
				if (!Array.isArray(result) || result.length !== 4 || !result.every(Array.isArray)) {
					throw new Error("Unexpected Redis scoped index reply");
				}
				this.#indexCapable = true;
				const [members, sizes, mtimes, titles]: unknown[][] = result;
				const entries: SessionStorageIndexEntry[] = [];
				const missing: Promise<void>[] = [];
				for (let i = 0; i < members.length; i++) {
					const member = String(members[i]);
					const row = optionalString(sizes[i]);
					const entry = this.#entry(
						member,
						row === undefined ? 0 : indexedSize(member, row),
						optionalString(mtimes[i]),
						optionalString(titles[i]),
						fallbackMtimeMs,
					);
					entries.push(entry);
					if (row === undefined) {
						missing.push(
							this.#client.strlen(this.#fileKey(member)).then(size => {
								entry.size = size;
							}),
						);
					}
				}
				await Promise.all(missing);
				return entries;
			}
		}
		if (directory !== undefined) {
			const filePrefix = this.#fileKey("");
			for await (const batch of this.#scanFileKeys(directory)) {
				for (const key of batch) {
					const candidate = key.slice(filePrefix.length);
					if (candidate.startsWith(directory) && candidate !== directory) paths.push(candidate);
				}
			}
			paths = [...new Set(paths)];
		} else {
			if (Number(await this.#client.send("EXISTS", [this.#fileKey(scopePath)])) !== 1) return [];
		}
		if (paths.length === 0) return [];
		const [sizes, mtimes, titles] = await Promise.all([
			Promise.all(paths.map(p => this.#client.strlen(this.#fileKey(p)))),
			this.#client.send("HMGET", [this.#metaKey(), ...paths]),
			this.#client.send("HMGET", [this.#titleMetaKey(), ...paths]),
		]);
		if (!Array.isArray(mtimes) || !Array.isArray(titles)) throw new Error("Unexpected Redis metadata reply");
		return paths.map((p, i) =>
			this.#entry(p, sizes[i], optionalString(mtimes[i]), optionalString(titles[i]), fallbackMtimeMs),
		);
	}

	#entry(
		path: string,
		size: number,
		rawMtime: string | undefined,
		rawTitle: string | undefined,
		fallbackMtimeMs: number,
	): SessionStorageIndexEntry {
		const parsedMtime = rawMtime === undefined ? Number.NaN : Number(rawMtime);
		const title = decodeTitleMeta(rawTitle);
		return {
			path,
			size,
			mtimeMs: Number.isFinite(parsedMtime) ? parsedMtime : fallbackMtimeMs,
			title: title?.title,
			titleSource: title?.source,
			titleUpdatedAt: title?.updatedAt,
		};
	}

	/** A hint only: the index read must check the marker again in its own command. */
	async #markerIsDone(): Promise<boolean> {
		let hint: unknown;
		try {
			hint = await this.#client.send("GET", [this.#markerKey()]);
		} catch (error) {
			if (this.#indexCapable || !(keyPermissionRefused(error) || getCommandPermissionRefused(error))) throw error;
			return false;
		}
		if (hint === null || hint === undefined) return false;
		if (typeof hint !== "string" || !/^(?:filling|done):.+$/.test(hint))
			throw new Error("Invalid Redis path index state");
		return hint.startsWith("done:");
	}

	async #indexedSizes(): Promise<Map<string, number> | null> {
		const result = await this.#client.send("EVAL", [READ_INDEX_SCRIPT, "3", ...this.#indexKeys()]);
		if (result === null || result === false) return null;
		if (!Array.isArray(result) || result.length !== 2 || !Array.isArray(result[0]) || !Array.isArray(result[1]))
			throw new Error("Unexpected Redis path index reply");
		this.#indexCapable = true;
		const paths: unknown[] = result[0];
		const fields: unknown[] = result[1];
		const rows = new Map<string, string>();
		for (let i = 0; i < fields.length; i += 2) rows.set(String(fields[i]), String(fields[i + 1]));
		const sizes = new Map<string, number>();
		const missing: Promise<void>[] = [];
		for (const raw of paths) {
			const path = String(raw);
			const row = rows.get(path);
			if (row !== undefined) sizes.set(path, indexedSize(path, row));
			else
				missing.push(
					this.#client.strlen(this.#fileKey(path)).then(size => {
						sizes.set(path, size);
					}),
				);
		}
		await Promise.all(missing);
		return sizes;
	}

	async #scannedSizes(): Promise<Map<string, number>> {
		const filePrefix = this.#fileKey("");
		const seen = new Set<string>();
		for await (const batch of this.#scanFileKeys()) for (const key of batch) seen.add(key);
		return new Map(
			await Promise.all(
				Array.from(seen, async (key): Promise<[string, number]> => [
					key.slice(filePrefix.length),
					await this.#client.strlen(key),
				]),
			),
		);
	}

	/** SCAN batches of this prefix's file keys under `directory`; the default covers every file key. */
	async *#scanFileKeys(directory = ""): AsyncGenerator<string[]> {
		let cursor = "0";
		do {
			const [next, batch] = await this.#client.scan(
				cursor,
				"MATCH",
				`${literalGlob(this.#fileKey(directory))}*`,
				"COUNT",
				String(this.#scanCount),
			);
			cursor = next;
			yield batch;
		} while (cursor !== "0");
	}

	readFull(path: string): Promise<string | null> {
		return this.#client.get(this.#fileKey(path));
	}

	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const key = this.#fileKey(path);
		const head = prefixBytes > 0 ? this.#client.getrange(key, 0, prefixBytes - 1) : Promise.resolve("");
		const tail = suffixBytes > 0 ? this.#client.getrange(key, -suffixBytes, -1) : Promise.resolve("");
		return Promise.all([head, tail]);
	}

	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		const result = await this.#sendMutation(
			WRITE_FULL_SCRIPT,
			[this.#fileKey(path), this.#metaKey(), this.#titleMetaKey()],
			[
				content,
				path,
				String(mtimeMs),
				title ? "1" : "0",
				title ? JSON.stringify(title) : "",
				expectedSize === undefined ? "" : String(expectedSize ?? -1),
			],
		);
		if (expectedSize === undefined) return;
		if (Array.isArray(result) && Number(result[0]) === 1) return;
		const encodedActual = Array.isArray(result) ? Number(result[1]) : Number.NaN;
		const actualSize = encodedActual === -1 ? null : Number.isFinite(encodedActual) ? encodedActual : null;
		throw new SessionWriteConflictError(path, expectedSize, actualSize);
	}

	async append(path: string, line: string, mtimeMs: number): Promise<void> {
		await this.#sendMutation(APPEND_SCRIPT, [this.#fileKey(path), this.#metaKey()], [line, path, String(mtimeMs)]);
	}

	async updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		await this.#sendMutation(
			UPDATE_TITLE_SCRIPT,
			[this.#metaKey(), this.#titleMetaKey()],
			[path, String(mtimeMs), JSON.stringify(title)],
		);
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
	}

	async remove(paths: string[]): Promise<void> {
		if (paths.length === 0) return;
		const fileKeys = paths.map(path => this.#fileKey(path));
		const result = await this.#sendMutation(
			REMOVE_SCRIPT,
			[this.#metaKey(), this.#titleMetaKey(), ...fileKeys],
			paths,
			async () => {
				await this.#client.del(...fileKeys);
				return 0;
			},
		);
		if (Number(result) === 1) return;
		await this.#client.hdel(this.#metaKey(), ...paths);
		await this.#client.hdel(this.#titleMetaKey(), ...paths);
	}

	async move(src: string, dst: string, mtimeMs: number): Promise<void> {
		const result = await this.#sendMutation(
			MOVE_SCRIPT,
			[this.#fileKey(src), this.#fileKey(dst), this.#metaKey(), this.#titleMetaKey()],
			[src, dst, String(mtimeMs)],
			async () => {
				await this.#client.rename(this.#fileKey(src), this.#fileKey(dst));
				return 0;
			},
		);
		if (Number(result) === 1) return;
		try {
			const titleMeta = await this.#client.hgetall(this.#titleMetaKey());
			await this.#client.hdel(this.#metaKey(), src);
			await this.#client.hset(this.#metaKey(), dst, String(mtimeMs));
			await this.#client.hdel(this.#titleMetaKey(), src);
			const title = titleMeta[src];
			if (title !== undefined) await this.#client.hset(this.#titleMetaKey(), dst, title);
		} catch (error) {
			logger.warn("Redis session storage meta rename failed", { src, dst, error: toError(error).message });
		}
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
	#markerKey(): string {
		return `${this.#prefix}path-index`;
	}
	#pathsKey(): string {
		return `${this.#prefix}paths`;
	}
	#sizesKey(): string {
		return `${this.#prefix}sizes`;
	}
	#indexKeys(): string[] {
		return [this.#markerKey(), this.#pathsKey(), this.#sizesKey()];
	}
}
