/**
 * Checks what a `bun test` run leaves in the Redis server `OMP_TEST_REDIS_URL` names.
 *
 * Keys an earlier test file leaves crowd a later file's SCAN batches. In one harness Job on
 * the refuse-pair branch, whose test files leave keys, the paused fill of
 * `redis-session-path-index` found 22 paths in its first SCAN batch (COUNT 32) as one of 84
 * files, and 21 and 19 in two runs of 93 files, against 32 on an empty server; a row that read
 * the first batch's paths then failed only in a long run. So each test removes the keys it
 * writes, and this check fails the file that does not.
 *
 * `scripts/test-preload.ts` calls it, so its hook runs once per preload: after each file when
 * `bun test` runs with `--isolate` or `--parallel` (Bun loads the preload again for each file),
 * and once after the last file of a plain `bun test` that loads several. It reads the keys of
 * every logical database that `INFO keyspace` lists (SCAN) and the ACL users before the file
 * loads, and again after the file's own `afterAll` hooks; Bun reports its error as a failed test.
 * It reads keys and user names as bytes (`RedisBytes`), so two keys that differ in a byte that
 * is not UTF-8 count as two.
 *
 * - Keys that appeared under a prefix the run registered (`registerRedisTestPrefix`, which
 *   `redisTestPrefix` in `packages/coding-agent/test/helpers/redis-session-fixture.ts` calls)
 *   fail the file, and the check deletes them, on the server the prefix was registered on and
 *   nowhere else: registration keeps that server's `run_id` with the prefix, and a prefix
 *   registered on another server than the one `OMP_TEST_REDIS_URL` names is read, and its keys
 *   deleted, on that server alone. A key that was there before the file loaded (on another
 *   server: before the prefix was registered) is never deleted. Each registered prefix ends in a
 *   new random UUID, and each server keeps every live registration of every run
 *   (`REDIS_LEFTOVER_REGISTRY`): registration refuses a prefix that nests with a live one there,
 *   so no other registered run's key falls under it.
 * - Any other key or ACL user that was not there before is reported and never deleted, because
 *   another client of the same server may still need it: `bun run test` runs several `bun test`
 *   processes at once (`scripts/ci-test-ts.ts`). It fails the file only when
 *   `OMP_TEST_REDIS_EXCLUSIVE=1` says the server serves this one run at a time, as the test
 *   harness's private Redis sidecar does; otherwise it logs one warning.
 * - SCAN can miss a key written while it runs. The read after the file counts the server's
 *   writes (`INFO persistence`) on each side and reads again while a write came between, up to
 *   five times. When each read overlapped a write, when the ACL users cannot be read, or when the
 *   server cannot be reached or read before or after the file, the check reports UNKNOWN: that
 *   fails the file under `OMP_TEST_REDIS_EXCLUSIVE=1`, and is a warning otherwise, so a file that
 *   does not use Redis passes while the URL names no server it can reach.
 *
 * A file killed before its hooks run (a timeout, a signal, `process.exit`, `process.abort`, a
 * throw while it loads) is not checked, and what it wrote stays, its registrations too until they
 * are six hours old; the test harness empties its private server after every file.
 */
import { afterAll } from "bun:test";

/** The leftovers a report names; it counts the rest. */
const NAMED = 20;

/** The reads of the server after a run, while a write comes during each, before the check reports UNKNOWN. */
const READS = 5;

/** How long a connection or a reply may take before the check gives up on the server. */
const WAIT_MS = 10_000;

/**
 * The sorted set, in logical database 0, of the prefixes every run on the server registered and has not yet
 * released, each scored with the time it was registered. The check never counts it as a leftover.
 */
export const REDIS_LEFTOVER_REGISTRY = "omp-test:redis-leftover-check:registrations";

/** A registration older than this is a run that ended without releasing it (it was killed); registration drops it. */
const STALE_MS = 6 * 60 * 60 * 1000;

const REGISTERED = Symbol.for("omp.test.redisLeftoverPrefixes");

/** The keys of each logical database that holds any, by database index; each key in hexadecimal. */
type Keyspace = Map<number, Set<string>>;

/** An ACL user name in hexadecimal. */
type Users = Set<string>;

/** A reply of the server: bulk and simple strings as bytes, integers, nil, arrays, and an error inside an array. */
export type RedisReply = Uint8Array | number | null | RedisReplyError | RedisReply[];

/** An error reply of the server. */
export class RedisReplyError extends Error {}

const CRLF = Buffer.from("\r\n");
const REGISTRY_BYTES = Buffer.from(REDIS_LEFTOVER_REGISTRY);

/** One RESP2 reply that starts at `at`, or undefined while `buf` does not hold all of it yet. */
function parseReply(buf: Buffer, at: number): { value: RedisReply; next: number } | undefined {
	const end = buf.indexOf(CRLF, at);
	if (end < 0) return undefined;
	const head = buf.toString("latin1", at + 1, end);
	switch (buf[at]) {
		case 0x2b: // +
			return { value: new Uint8Array(buf.subarray(at + 1, end)), next: end + 2 };
		case 0x2d: // -
			return { value: new RedisReplyError(buf.toString("utf8", at + 1, end)), next: end + 2 };
		case 0x3a: // :
			return { value: Number(head), next: end + 2 };
		case 0x24: {
			// $
			const length = Number(head);
			if (length < 0) return { value: null, next: end + 2 };
			if (buf.length < end + 2 + length + 2) return undefined;
			return { value: new Uint8Array(buf.subarray(end + 2, end + 2 + length)), next: end + 2 + length + 2 };
		}
		case 0x2a: {
			// *
			const count = Number(head);
			if (count < 0) return { value: null, next: end + 2 };
			const items: RedisReply[] = [];
			let next = end + 2;
			for (let i = 0; i < count; i++) {
				const item = parseReply(buf, next);
				if (!item) return undefined;
				items.push(item.value);
				next = item.next;
			}
			return { value: items, next };
		}
		default:
			throw new Error(`Redis sent a reply of unknown type ${JSON.stringify(String.fromCharCode(buf[at]!))}`);
	}
}

/**
 * A connection to a Redis server that reads every reply as bytes, one command at a time (RESP2). Bun's
 * RedisClient decodes each bulk string as UTF-8, so two keys that differ in a byte that is not UTF-8 read the
 * same there, and a key that is not UTF-8 cannot be named back to the server.
 */
export class RedisBytes {
	#socket: Bun.Socket<undefined> | undefined;
	#input: Buffer = Buffer.alloc(0);
	#output: Uint8Array[] = [];
	#waiting: Array<{ resolve: (reply: RedisReply) => void; reject: (error: Error) => void }> = [];
	#closed: Error | undefined;

	/**
	 * Connects to the server `url` names (`redis://`, `rediss://`, `valkey://`, `valkeys://`) and authenticates.
	 * `opened` runs on the new connection once its socket is open and before it logs in: a test reads the
	 * connection's `localPort` there, to name that connection alone in the server's `CLIENT LIST`.
	 */
	static async connect(url: string, opened?: (connection: RedisBytes) => void): Promise<RedisBytes> {
		const parsed = new URL(url);
		const tls = ["rediss:", "valkeys:", "redis+tls:", "valkey+tls:"].includes(parsed.protocol);
		if (!tls && !["redis:", "valkey:"].includes(parsed.protocol))
			throw new Error(`the URL scheme ${parsed.protocol} is not one the leftover check reads`);
		const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
		const port = Number(parsed.port || 6379);
		// The login is decoded before the socket opens: a malformed escape (URIError) then leaves no connection.
		const login = parsed.password
			? [...(parsed.username ? [decodeURIComponent(parsed.username)] : []), decodeURIComponent(parsed.password)]
			: [];
		const conn = new RedisBytes();
		const timeout = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => timeout.reject(new Error(`no connection to ${hostname}:${port} in ${WAIT_MS / 1000} s`)),
			WAIT_MS,
		);
		const connecting = Bun.connect({
			hostname,
			port,
			tls: tls || undefined,
			socket: {
				data: (_socket, data) => conn.#read(data),
				drain: () => conn.#flush(),
				close: () => conn.#fail(new Error(`the connection to ${hostname}:${port} closed`)),
				error: (_socket, error) => conn.#fail(error),
			},
		});
		try {
			conn.#socket = await Promise.race([connecting, timeout.promise]);
		} catch (error) {
			connecting.then(
				socket => socket.end(),
				() => {},
			);
			throw error;
		} finally {
			clearTimeout(timer);
		}
		try {
			opened?.(conn);
			if (login.length > 0) await conn.call("AUTH", ...login);
		} catch (error) {
			// A refused login leaves the socket open on the server's side: close it, as close() does.
			conn.close();
			throw error;
		}
		return conn;
	}

	/** The port of this connection's own end of the socket: the server lists the connection by it (`addr=`). */
	get localPort(): number | undefined {
		return this.#socket?.localPort;
	}

	/** Sends one command and returns its reply; an error reply rejects. */
	call(...args: Array<string | Uint8Array>): Promise<RedisReply> {
		if (this.#closed) return Promise.reject(this.#closed);
		const parts: Uint8Array[] = [Buffer.from(`*${args.length}\r\n`)];
		for (const arg of args) {
			const bytes = typeof arg === "string" ? Buffer.from(arg) : arg;
			parts.push(Buffer.from(`$${bytes.length}\r\n`), bytes, CRLF);
		}
		const reply = Promise.withResolvers<RedisReply>();
		const timer = setTimeout(
			() => this.#fail(new Error(`no reply to ${String(args[0])} in ${WAIT_MS / 1000} s`)),
			WAIT_MS,
		);
		this.#waiting.push({
			resolve: value => {
				clearTimeout(timer);
				reply.resolve(value);
			},
			reject: error => {
				clearTimeout(timer);
				reply.reject(error);
			},
		});
		this.#output.push(Buffer.concat(parts));
		this.#flush();
		return reply.promise;
	}

	close(): void {
		this.#fail(new Error("the connection was closed"));
	}

	#flush(): void {
		const socket = this.#socket;
		while (socket && this.#output.length > 0) {
			const chunk = this.#output[0]!;
			const written = Math.max(0, socket.write(chunk));
			if (written < chunk.length) {
				this.#output[0] = chunk.subarray(written);
				return;
			}
			this.#output.shift();
		}
	}

	#read(data: Uint8Array): void {
		this.#input = this.#input.length > 0 ? Buffer.concat([this.#input, data]) : Buffer.from(data);
		let at = 0;
		for (;;) {
			let parsed: { value: RedisReply; next: number } | undefined;
			try {
				parsed = parseReply(this.#input, at);
			} catch (error) {
				this.#fail(error instanceof Error ? error : new Error(String(error)));
				return;
			}
			if (!parsed) break;
			at = parsed.next;
			const waiter = this.#waiting.shift();
			if (parsed.value instanceof RedisReplyError) waiter?.reject(parsed.value);
			else waiter?.resolve(parsed.value);
		}
		this.#input = this.#input.subarray(at);
	}

	#fail(error: Error): void {
		if (this.#closed) return;
		this.#closed = error;
		for (const waiter of this.#waiting.splice(0)) waiter.reject(error);
		this.#socket?.end();
	}
}

/** Runs `use` on a new connection to `url`, and closes it. */
async function withRedis<T>(url: string, use: (redis: RedisBytes) => Promise<T>): Promise<T> {
	const redis = await RedisBytes.connect(url);
	try {
		return await use(redis);
	} finally {
		redis.close();
	}
}

function hex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex");
}

function text(reply: RedisReply): string {
	return reply instanceof Uint8Array ? Buffer.from(reply).toString("utf8") : String(reply);
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
	return bytes.length >= prefix.length && Buffer.compare(bytes.subarray(0, prefix.length), prefix) === 0;
}

/** A key or user name as text: as it is when it is UTF-8, else with each byte outside printable ASCII as `\xNN`. */
function shown(bytes: Uint8Array): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return [...bytes]
			.map(byte =>
				byte >= 0x20 && byte < 0x7f && byte !== 0x5c
					? String.fromCharCode(byte)
					: `\\x${byte.toString(16).padStart(2, "0")}`,
			)
			.join("");
	}
}

/** The glob that SCAN MATCH takes for the keys under `prefix`: its bytes, each glob character escaped, then `*`. */
function underPrefix(prefix: string): Uint8Array {
	const glob: number[] = [];
	for (const byte of Buffer.from(prefix)) {
		if ("*?[]\\".includes(String.fromCharCode(byte))) glob.push(0x5c);
		glob.push(byte);
	}
	glob.push(0x2a);
	return Uint8Array.from(glob);
}

/**
 * A prefix this realm registered: the URL it was registered on, that server's `run_id` (`INFO server`, which
 * names one server process), and the keys under the prefix just after it was registered there.
 */
interface Registration {
	url: string | undefined;
	server?: string;
	keys: Keyspace;
}

/** The prefixes this realm registered (per file under `--isolate`), each with the server it was registered on. */
function registeredPrefixes(): Map<string, Registration> {
	const holder = globalThis as { [REGISTERED]?: Map<string, Registration> };
	return (holder[REGISTERED] ??= new Map());
}

/**
 * Adds `prefix` to the server's live registrations, unless it nests with one: one of the two is a prefix of the
 * other, so the run that registered either would count the other run's keys as its own and delete them. The
 * read and the write are one transaction (WATCH), so two runs that register nesting prefixes at once cannot both
 * succeed.
 */
async function register(redis: RedisBytes, prefix: string): Promise<void> {
	const mine = Buffer.from(prefix);
	await redis.call("SELECT", "0");
	for (let attempt = 1; attempt <= 50; attempt++) {
		await redis.call("WATCH", REGISTRY_BYTES);
		const fresh = Date.now() - STALE_MS;
		const live = (await redis.call("ZRANGEBYSCORE", REGISTRY_BYTES, String(fresh), "+inf")) as Uint8Array[];
		const nested = live.find(other => startsWith(other, mine) || startsWith(mine, other));
		if (nested) {
			await redis.call("UNWATCH");
			throw new Error(
				`Redis leftover check: the prefix ${shown(mine)} nests with the live registered prefix ${shown(nested)} (one is a prefix of the other), so the run that registered either one would count the other's keys as its own; registration refuses it`,
			);
		}
		await redis.call("MULTI");
		await redis.call("ZREMRANGEBYSCORE", REGISTRY_BYTES, "-inf", `(${fresh}`);
		await redis.call("ZADD", REGISTRY_BYTES, String(Date.now()), mine);
		if ((await redis.call("EXEC")) !== null) return;
	}
	throw new Error(
		`Redis leftover check: could not register the prefix ${prefix}: the registrations changed during each of 50 tries`,
	);
}

/**
 * Makes a key prefix of this test run's own, `<stem><random UUID>:`, and registers it on the server `url` names:
 * keys that appear under it on that server during the run and remain when the run ends fail it and are deleted
 * there. It refuses a prefix that nests with another live registration on that server (one is a prefix of the
 * other), with an error that names both, so no other registered run's key falls under it; the stem may hold any
 * character, a glob character too. Returns the prefix.
 */
export async function registerRedisTestPrefix(
	stem: string,
	url: string | undefined = process.env.OMP_TEST_REDIS_URL,
): Promise<string> {
	const prefix = `${stem}${crypto.randomUUID()}:`;
	let registration: Registration = { url, keys: new Map() };
	if (url)
		registration = await withRedis(url, async redis => {
			await register(redis, prefix);
			return { url, server: await serverId(redis), keys: await readUnder(redis, [prefix]) };
		});
	registeredPrefixes().set(prefix, registration);
	return prefix;
}

/**
 * Removes this realm's registrations from the server each was registered on, each server on its own: one that cannot
 * be reached keeps its prefixes registered (and in `prefixes`) and stops no other. Returns what stays registered.
 */
async function release(prefixes: Map<string, Registration>): Promise<string[]> {
	const byUrl = new Map<string, string[]>();
	for (const [prefix, { url }] of prefixes)
		if (url) byUrl.set(url, [...(byUrl.get(url) ?? []), prefix]);
		else prefixes.delete(prefix);
	const stay: string[] = [];
	for (const [url, list] of byUrl)
		await withRedis(url, async redis => {
			await redis.call("SELECT", "0");
			await redis.call("ZREM", REGISTRY_BYTES, ...list);
		}).then(
			() => {
				for (const prefix of list) prefixes.delete(prefix);
			},
			error => stay.push(`${list.length} on the Redis server at ${serverName(url)}: ${message(error)}`),
		);
	return stay;
}

/** The server's `run_id` (`INFO server`): it names one server process, whatever URL reached it. */
async function serverId(redis: RedisBytes): Promise<string> {
	const id = /^run_id:(\S+)/m.exec(text(await redis.call("INFO", "server")))?.[1];
	if (!id) throw new Error("INFO server has no run_id");
	return id;
}

/** The server `url` names, as `host:port`, without its user or password. */
function serverName(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.hostname}:${parsed.port || 6379}`;
	} catch {
		return "(a URL that does not parse)";
	}
}

/** The keys under `prefixes` in every database that holds any. */
async function readUnder(redis: RedisBytes, prefixes: readonly string[]): Promise<Keyspace> {
	const keys: Keyspace = new Map();
	for (const db of await databases(redis))
		for (const prefix of prefixes) add(keys, db, await scanKeys(redis, db, underPrefix(prefix)));
	return keys;
}

function add(keyspace: Keyspace, db: number, keys: Iterable<string>): void {
	let set = keyspace.get(db);
	if (!set) keyspace.set(db, (set = new Set()));
	for (const key of keys) set.add(key);
}

/** The indexes of the logical databases that `INFO keyspace` lists as holding keys. */
async function databases(redis: RedisBytes): Promise<number[]> {
	const info = text(await redis.call("INFO", "keyspace"));
	return [...info.matchAll(/^db(\d+):keys=(\d+)/gm)].filter(m => Number(m[2]) > 0).map(m => Number(m[1]));
}

/** Every key of database `db` that matches the glob `match`, read with SCAN, in hexadecimal; never the registry. */
async function scanKeys(redis: RedisBytes, db: number, match: Uint8Array | string): Promise<string[]> {
	await redis.call("SELECT", String(db));
	const keys: string[] = [];
	let cursor = "0";
	do {
		const [next, batch] = (await redis.call("SCAN", cursor, "MATCH", match, "COUNT", "1000")) as [
			Uint8Array,
			Uint8Array[],
		];
		for (const key of batch) if (db !== 0 || Buffer.compare(key, REGISTRY_BYTES) !== 0) keys.push(hex(key));
		cursor = text(next);
	} while (cursor !== "0");
	return keys;
}

/**
 * The server's count of writes since it started or last saved (`INFO persistence`), with its saves: two equal
 * marks say no write came between them.
 */
async function writeMark(redis: RedisBytes): Promise<string> {
	const info = text(await redis.call("INFO", "persistence"));
	const field = (name: string) => new RegExp(`^${name}:(.*)$`, "m").exec(info)?.[1]?.trim();
	const changes = field("rdb_changes_since_last_save");
	if (changes === undefined) throw new Error("INFO persistence has no rdb_changes_since_last_save");
	return [changes, field("rdb_saves"), field("rdb_last_save_time"), field("rdb_bgsave_in_progress")].join(" ");
}

/** The keys of every database that holds any. */
async function readKeys(redis: RedisBytes): Promise<Keyspace> {
	const keys: Keyspace = new Map();
	for (const db of await databases(redis)) add(keys, db, await scanKeys(redis, db, "*"));
	return keys;
}

/**
 * The keys of every database (unless `everyKey` is false), and those under `prefixes`, read again while a write came
 * during the read, up to READS times. `settled` says the last read overlapped no write, so it holds every key there
 * was.
 */
async function readAfter(
	redis: RedisBytes,
	prefixes: readonly string[],
	everyKey = true,
): Promise<{ keys: Keyspace; owned: Keyspace; settled: boolean }> {
	let read = { keys: new Map() as Keyspace, owned: new Map() as Keyspace, settled: false };
	for (let attempt = 1; attempt <= READS; attempt++) {
		const mark = await writeMark(redis);
		read = { keys: everyKey ? await readKeys(redis) : new Map(), owned: new Map(), settled: false };
		for (const db of everyKey ? read.keys.keys() : await databases(redis))
			for (const prefix of prefixes) add(read.owned, db, await scanKeys(redis, db, underPrefix(prefix)));
		if ((await writeMark(redis)) === mark) return { ...read, settled: true };
		await Bun.sleep(20 * attempt);
	}
	return read;
}

/** The keys of `after` that `before` lacks, sorted, each with its database. */
function appeared(after: Keyspace, before: Keyspace): Array<{ db: number; key: string }> {
	const found: Array<{ db: number; key: string }> = [];
	for (const [db, keys] of [...after].sort(([a], [b]) => a - b))
		for (const key of [...keys].sort()) if (!before.get(db)?.has(key)) found.push({ db, key });
	return found;
}

function name({ db, key }: { db: number; key: string }): string {
	const shownKey = shown(Buffer.from(key, "hex"));
	return db === 0 ? shownKey : `${shownKey} (database ${db})`;
}

function list(items: string[]): string {
	const more = items.length > NAMED ? `\n  … and ${items.length - NAMED} more` : "";
	return `\n  ${items.slice(0, NAMED).join("\n  ")}${more}`;
}

function message(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return error.cause === undefined ? error.message : `${error.message} (${message(error.cause)})`;
}

async function readUsers(redis: RedisBytes): Promise<Users | Error> {
	try {
		return new Set(((await redis.call("ACL", "USERS")) as Uint8Array[]).map(hex));
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
}

/** What the run left: failures, warnings, and what the check could not show. */
interface Findings {
	failures: string[];
	warnings: string[];
	unknown: string[];
}

/** Deletes `keys` (each with its database) on the server `redis` is connected to. */
async function deleteKeys(redis: RedisBytes, keys: Array<{ db: number; key: string }>): Promise<void> {
	const deleting: Keyspace = new Map();
	for (const { db, key } of keys) add(deleting, db, [key]);
	for (const [db, set] of deleting) {
		await redis.call("SELECT", String(db));
		const left = [...set].map(key => Buffer.from(key, "hex"));
		for (let at = 0; at < left.length; at += 1000) await redis.call("DEL", ...left.slice(at, at + 1000));
	}
}

/**
 * This realm's registered prefixes by server: those registered on the server whose `run_id` is `here` (the one
 * OMP_TEST_REDIS_URL names, when it was read after the run), and those of each other server, keyed by its `run_id`.
 * With `here` unknown, every prefix is another server's, read through the URL it was registered with.
 */
function byServer(here: string | undefined): {
	local: string[];
	elsewhere: Map<string, Array<[string, Registration]>>;
} {
	const elsewhere = new Map<string, Array<[string, Registration]>>();
	const local: string[] = [];
	for (const [prefix, registration] of registeredPrefixes()) {
		if (!registration.url) continue;
		if (here !== undefined && registration.server === here) local.push(prefix);
		else {
			const server = registration.server ?? `url ${registration.url}`;
			elsewhere.set(server, [...(elsewhere.get(server) ?? []), [prefix, registration]]);
		}
	}
	return { local, elsewhere };
}

/**
 * Reads the server `redis` is connected to (the one OMP_TEST_REDIS_URL names) after the run, deletes the keys that
 * appeared there under `local`, the prefixes this realm registered on that same server, and reports. Prefixes
 * registered on another server are read, and their keys deleted, on that server alone (checkElsewhere): a key on this
 * server under such a prefix is not this run's to delete.
 */
async function checkAfter(
	redis: RedisBytes,
	start: { keys: Keyspace; users: Users | Error },
	local: readonly string[],
	exclusive: boolean,
	found: Findings,
): Promise<void> {
	const read = await readAfter(redis, local);
	// A key under a registered prefix that was there before the run is not this run's.
	const owned = appeared(read.owned, start.keys);
	const added = appeared(read.keys, start.keys).filter(({ db, key }) => !read.owned.get(db)?.has(key));
	await deleteKeys(redis, owned);
	let users: string[] = [];
	const after = await readUsers(redis);
	if (start.users instanceof Error) found.unknown.push(`UNKNOWN: ACL users not checked: ${start.users.message}`);
	else if (after instanceof Error) found.unknown.push(`UNKNOWN: ACL users not checked: ${after.message}`);
	else {
		const known = start.users;
		users = [...after].filter(user => !known.has(user)).sort();
	}
	const unowned = [...added.map(name), ...users.map(user => `ACL user ${shown(Buffer.from(user, "hex"))}`)];
	if (owned.length > 0)
		found.failures.push(
			`This test run left ${owned.length} key(s) under the prefixes it registered in the Redis server OMP_TEST_REDIS_URL names; each test must remove the keys it writes (they are deleted now):${list(owned.map(name))}`,
		);
	const report = `${added.length} key(s) and ${users.length} ACL user(s) appeared in the Redis server OMP_TEST_REDIS_URL names outside the prefixes this run registered; they are left in place:${list(unowned)}`;
	if (unowned.length > 0 && exclusive)
		found.failures.push(
			`${report}\nOMP_TEST_REDIS_EXCLUSIVE=1 says this run has the server alone, so this run wrote them; each test must remove what it writes.`,
		);
	else if (unowned.length > 0)
		found.warnings.push(
			`${report}\nAnother client of the server may have written them, so they do not fail the run; OMP_TEST_REDIS_EXCLUSIVE=1 makes them fail it when the server serves this run alone.`,
		);
	if (!read.settled)
		found.unknown.push(
			`UNKNOWN: a write came during each of ${READS} reads of the server's keys, so a key written during the last read may be missed.`,
		);
}

/**
 * The prefixes this realm registered on one server (`server`, its `run_id`) other than the one OMP_TEST_REDIS_URL
 * names, or on any server when that one could not be read (`other` false): reads that server through the URL the
 * first was registered with, checks it is still the same server (`run_id`), and deletes and names the keys that
 * appeared under those prefixes since they were registered. A server that cannot be read, or is not the one they
 * were registered on, is UNKNOWN: nothing there is checked or deleted.
 */
async function checkElsewhere(
	server: string,
	entries: Array<[string, Registration]>,
	other: boolean,
	found: Findings,
): Promise<void> {
	const url = entries[0]![1].url!;
	const where = serverName(url);
	try {
		await withRedis(url, async redis => {
			const now = await serverId(redis);
			if (now !== server)
				throw new Error(
					`the server there is not the one the prefixes were registered on (run_id ${server}, now ${now}): it restarted, or another server listens there`,
				);
			const read = await readAfter(
				redis,
				entries.map(([prefix]) => prefix),
				false,
			);
			const before: Keyspace = new Map();
			for (const [, { keys }] of entries) for (const [db, set] of keys) add(before, db, set);
			const owned = appeared(read.owned, before);
			await deleteKeys(redis, owned);
			if (owned.length > 0)
				found.failures.push(
					`This test run left ${owned.length} key(s) under the prefixes it registered in the Redis server at ${where}${other ? ", which is not the one OMP_TEST_REDIS_URL names" : ""}; each test must remove the keys it writes (they are deleted now):${list(owned.map(name))}`,
				);
			if (!read.settled)
				found.unknown.push(
					`UNKNOWN: a write came during each of ${READS} reads of the keys under this run's prefixes in the Redis server at ${where}, so a key written during the last read may be missed.`,
				);
		});
	} catch (error) {
		found.unknown.push(
			`UNKNOWN: the Redis server at ${where}, where this run registered ${entries.length} prefix(es), could not be read after the run, so nothing it left there was checked or deleted: ${message(error)}`,
		);
	}
}

/**
 * Registers the check on the run when `url` names a server and this process is a test run.
 * Outside the test runner, as in a `bun --preload … -e` child, `afterAll` refuses and there is
 * nothing to check.
 */
export async function checkRedisLeftovers(url: string | undefined): Promise<void> {
	if (!url) return;
	const exclusive = process.env.OMP_TEST_REDIS_EXCLUSIVE === "1";
	let before: { keys: Keyspace; users: Users | Error } | Error | undefined;
	try {
		afterAll(async () => {
			if (!before) throw new Error("Redis leftover check: the keys at the start of the run were never read");
			const start = before;
			const found: Findings = { failures: [], warnings: [], unknown: [] };
			// The server OMP_TEST_REDIS_URL names, then each other server a prefix was registered on, each on its own: a
			// server that cannot be read is UNKNOWN for what it holds, and every other one is still read and cleaned.
			const read: { here?: string } = {};
			try {
				if (start instanceof Error)
					found.unknown.push(
						`UNKNOWN: the Redis server OMP_TEST_REDIS_URL names could not be read before the run, so nothing it left was checked: ${message(start)}`,
					);
				else
					await withRedis(url, async redis => {
						read.here = await serverId(redis);
						await checkAfter(redis, start, byServer(read.here).local, exclusive, found);
					}).catch(error => {
						found.unknown.push(
							`UNKNOWN: the Redis server OMP_TEST_REDIS_URL names could not be read after the run, so nothing it left was checked or deleted: ${message(error)}`,
						);
					});
				for (const [server, entries] of byServer(read.here).elsewhere)
					await checkElsewhere(server, entries, read.here !== undefined, found);
			} finally {
				const stay = await release(registeredPrefixes());
				if (stay.length > 0)
					found.warnings.push(`this run's registered prefixes stay registered: ${stay.join("; ")}`);
			}
			if (found.unknown.length > 0 && exclusive)
				found.failures.push(
					`${found.unknown.join("\n")}\nOMP_TEST_REDIS_EXCLUSIVE=1 says this run has the server alone, and the check cannot show that this run left nothing.`,
				);
			else found.warnings.push(...found.unknown);
			if (found.warnings.length > 0) console.warn(`Redis leftover check: ${found.warnings.join("\n")}`);
			if (found.failures.length > 0) throw new Error(found.failures.join("\n"));
		});
	} catch (error) {
		if (error instanceof Error && error.message.includes("outside of the test runner")) return;
		throw error;
	}
	try {
		before = await withRedis(url, async redis => ({ keys: await readKeys(redis), users: await readUsers(redis) }));
	} catch (error) {
		before = error instanceof Error ? error : new Error(String(error));
	}
}
