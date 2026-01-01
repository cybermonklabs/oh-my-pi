/**
 * An in-memory double of the Redis server `RedisSessionStorage` talks to, so its tests run without a live server.
 * It mirrors only the surface the storage uses: the client methods, the `DEL` it sends with `send`, and each script
 * the storage sends, answered by the marker on the script's first line (`-- OMP_…`) with what that script does on a
 * server. A test reads and writes keys as another client would with the few `bun` RedisClient methods it also
 * answers (`exists`, `del`, `hget`, `hset`, `hdel`), or through its string and hash maps. Path indexes use
 * score-zero sorted sets, kept only while the operator's mark (`<prefix>path-index`) is set, and read only while it
 * reads `done:`, as on a server. The fake keeps no id rows. A hash or sorted-set command on another type fails with
 * WRONGTYPE, as on a server. An unhandled script error leaves preceding writes in place; on a marked prefix
 * (and for directory removal), after a native file mutation the fake completes idempotent row publication
 * before surfacing a later injected write failure. Unmarked single-file writes keep legacy single-pass order.
 * A string command does not check its key's type, and expiry is not modeled, so a streamed write's staging key
 * stays until a script deletes or renames it. Each write script keeps a path's spend field (`"\0spend\0" .. path`
 * in the generation hash) as the storage's script does, last of its writes, and `OMP_READ_SPEND` reads it.
 */
import type { RedisSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { UNVERSIONED } from "@oh-my-pi/pi-coding-agent/session/redis-window-generation";

export interface FakeRedisCall {
	method: string;
	args: unknown[];
}

export interface FakeRedis extends RedisSessionStorageClient {
	/** Every call the client got, in order: a script as `send` with its command and arguments. */
	calls: FakeRedisCall[];
	strings: Map<string, string>;
	hashes: Map<string, Map<string, string>>;
	/**
	 * Fail the next call to `method` with `error`: a client method, or a command a script runs (in lower case).
	 * Before the native file mutation the failure stops the script. A later publication failure on a marked
	 * prefix (or a directory delete) completes idempotent rows before it is reported; unmarked writes run once.
	 * `hget` fails a move at its title read, before its first write.
	 * The expiry commands (`pexpire`, `persist`) are not modeled and never fail.
	 */
	failNext(method: string, error: Error): void;
	exists(key: string): Promise<boolean>;
	del(...keys: string[]): Promise<number>;
	hget(key: string, field: string): Promise<string | null>;
	hset(key: string, field: string, value: string): Promise<number>;
	hdel(key: string, ...fields: string[]): Promise<number>;
}

/** A script's run, given its keys and its arguments; a missing hash field is null, as a script's nil reply is. */
type FakeScript = (keys: string[], argv: string[]) => unknown;

/** One write of a tree script's intent (see `TREE_COMMON` in redis-session-storage.ts). */
interface TreeIntentWrite {
	readonly op: "set" | "del" | "hset";
	readonly key: string;
	readonly field?: string;
	readonly value?: string;
}

/** A write a script runs: its command, in lower case, and what it does. */
type FakeWrite = readonly [command: string, write: () => void];

/**
 * GETRANGE's bytes of `bytes` from `start` through `end`, as Redis cuts them: a negative index counts from the end,
 * then each is clamped to the value.
 */
function byteWindow(bytes: Buffer, start: number, end: number): Buffer {
	if (!Number.isInteger(start) || !Number.isInteger(end)) {
		throw new Error("ERR value is not an integer or out of range");
	}
	if (start < 0 && end < 0 && start > end) return bytes.subarray(0, 0);
	const from = Math.max(0, start < 0 ? bytes.length + start : start);
	const to = Math.min(bytes.length - 1, Math.max(0, end < 0 ? bytes.length + end : end));
	return from > to ? bytes.subarray(0, 0) : bytes.subarray(from, to + 1);
}

/**
 * The continuation bytes (10xxxxxx), at most three and none before byte `floor`, that run back from byte `at` of
 * `bytes` to the byte that begins their character, as the scripts' `back_to_start` counts them over a GETRANGE; 0
 * when byte `at` begins one, or when no such byte is found.
 */
function backToStart(bytes: Buffer, at: number, floor: number): number {
	const probe = byteWindow(bytes, Math.max(floor, at - 3), at);
	let back = 0;
	while (back < 3 && probe.length - back > 1) {
		const byte = probe[probe.length - 1 - back];
		if (byte < 0x80 || byte >= 0xc0) break;
		back++;
	}
	return back > 0 && probe[probe.length - 1 - back] >= 0xc0 ? back : 0;
}

/** The U+FFFD characters `bytes` hold as UTF-8 (EF BF BD), as the scripts' `replacements` counts them. */
function replacements(bytes: Buffer): number {
	const replacement = Buffer.from("\uFFFD", "utf-8");
	let count = 0;
	for (let at = bytes.indexOf(replacement); at !== -1; at = bytes.indexOf(replacement, at + 3)) count++;
	return count;
}

/**
 * Whether a title hash value is title metadata, as `OMP_READ_FROM` decides it to pick its window: a value that
 * decodes as JSON to an object whose `updatedAt` is a string that is not empty.
 */
function isTitleMeta(value: string | null): boolean {
	if (value === null) return false;
	try {
		const decoded = JSON.parse(value) as unknown;
		if (typeof decoded !== "object" || decoded === null) return false;
		const updatedAt = (decoded as Record<string, unknown>).updatedAt;
		return typeof updatedAt === "string" && updatedAt.length > 0;
	} catch {
		return false;
	}
}

/**
 * A fake server over two maps. It answers each script the storage sends by the marker on the script's first line,
 * doing in TypeScript what that script does on a server.
 */
/** A `\\uD800`-`\\uDFFF` escape (not after an escaped backslash): what `JSON.stringify` writes for a lone surrogate. */
const SURROGATE_ESCAPE = /(?<=(?:^|[^\\])(?:\\\\)*)\\u[dD][89a-fA-F][0-9a-fA-F]{2}/g;

/**
 * The tree scripts' `decoded` over cjson: cjson refuses a surrogate escape, so the scripts read the text again with
 * each one as `\\u0000`. `JSON.parse` alone would accept what cjson refuses and hide a record the server cannot read.
 */
function scriptDecoded(text: string): unknown {
	return JSON.parse(text.replace(SURROGATE_ESCAPE, "\\u0000"));
}

export function createFakeRedis(): FakeRedis {
	const strings = new Map<string, string>();
	const hashes = new Map<string, Map<string, string>>();
	const sortedSets = new Map<string, Set<string>>();
	const sortedPathCache = new Map<string, string[]>();
	const calls: FakeRedisCall[] = [];
	const failures = new Map<string, Error[]>();

	const checkFailure = (method: string): void => {
		const error = failures.get(method)?.shift();
		if (error) throw error;
	};

	const record = (method: string, args: unknown[]): void => {
		calls.push({ method, args });
	};

	/** Make `key` the string `value`, whatever it held. */
	const setString = (key: string, value: string): void => {
		hashes.delete(key);
		sortedSets.delete(key);
		sortedPathCache.delete(key);
		strings.set(key, value);
	};

	/** The hash at `key`, if any; a key that holds a string fails a hash command with WRONGTYPE, as on a server. */
	const hashAt = (key: string): Map<string, string> | undefined => {
		if (strings.has(key) || sortedSets.has(key))
			throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
		return hashes.get(key);
	};

	/** HGET's reply: `field` of the hash `key`, null when missing. */
	const fieldOf = (key: string, field: string): string | null => hashAt(key)?.get(field) ?? null;

	/** Set `field` of the hash `key`; whether the field is new. */
	const setField = (key: string, field: string, value: string): boolean => {
		let hash = hashAt(key);
		if (!hash) {
			hash = new Map();
			hashes.set(key, hash);
		}
		const added = !hash.has(field);
		hash.set(field, value);
		return added;
	};

	/** Delete `field` of the hash `key`, and the hash with its last field as Redis does; whether there was one. */
	const deleteField = (key: string, field: string): boolean => {
		const hash = hashAt(key);
		if (!hash?.delete(field)) return false;
		if (hash.size === 0) hashes.delete(key);
		return true;
	};

	/** Delete `key`, whatever it holds; whether it held anything. */
	const deleteKey = (key: string): boolean => {
		const string = strings.delete(key);
		const hash = hashes.delete(key);
		const sorted = sortedSets.delete(key);
		sortedPathCache.delete(key);
		return string || hash || sorted;
	};

	/** The paths of a score-zero sorted set in Redis byte order; another type fails before a script writes. */
	const pathsAt = (key: string): string[] => {
		if (strings.has(key) || hashes.has(key))
			throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
		let sorted = sortedPathCache.get(key);
		if (!sorted) {
			sorted = [...(sortedSets.get(key) ?? [])].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
			sortedPathCache.set(key, sorted);
		}
		return [...sorted];
	};
	const addPath = (key: string, path: string): void => {
		if (strings.has(key) || hashes.has(key))
			throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
		let paths = sortedSets.get(key);
		if (!paths) sortedSets.set(key, (paths = new Set()));
		if (!paths.has(path)) {
			paths.add(path);
			sortedPathCache.delete(key);
		}
	};
	const dropPath = (key: string, path: string): void => {
		if (strings.has(key) || hashes.has(key))
			throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
		const paths = sortedSets.get(key);
		if (paths?.delete(path)) {
			sortedPathCache.delete(key);
			if (paths.size === 0) sortedSets.delete(key);
		}
	};
	const lexPaths = (key: string, low: string, high: string): string[] =>
		pathsAt(key).filter(path => {
			const compare = (bound: string) => Buffer.compare(Buffer.from(path), Buffer.from(bound.slice(1)));
			return (
				(low === "-" || (low[0] === "[" ? compare(low) >= 0 : compare(low) > 0)) &&
				(high === "+" || (high[0] === "[" ? compare(high) <= 0 : compare(high) < 0))
			);
		});

	const byteLength = (key: string): number => Buffer.byteLength(strings.get(key) ?? "", "utf-8");

	/** The UTF-8 bytes of the string `key`; `undefined` when it holds none. */
	const bytesOf = (key: string): Buffer | undefined => {
		const value = strings.get(key);
		return value === undefined ? undefined : Buffer.from(value, "utf-8");
	};

	/** GETRANGE of `key` from `start` through `end`, as text. */
	const byteRange = (key: string, start: number, end: number): string =>
		byteWindow(Buffer.from(strings.get(key) ?? "", "utf-8"), start, end).toString("utf-8");

	/**
	 * The token `path`'s generation holds (`<token> <mtime>` in the hash `generationKey`) while the mtime beside it
	 * is the one the hash `metaKey` holds, as the scripts' `held_token` reads it; `undefined` when it holds none.
	 */
	const heldToken = (metaKey: string, generationKey: string, path: string): string | undefined => {
		const held = fieldOf(generationKey, path);
		const match = held === null ? null : /^(\S+) (.*)$/s.exec(held);
		return match && match[2] === fieldOf(metaKey, path) ? match[1] : undefined;
	};

	/** The field of the generation hash that keeps `path`'s spend summary, as the scripts' `SPEND` names it. */
	const spendField = (path: string): string => `\0spend\0${path}`;
	/** The generation hash field of a path's capture reservations, as the storage's `CAPTURED` names it. */
	const captureField = (path: string): string => `\0capt\0${path}`;
	/** Whether a live capture reservation holds `path`, as the storage's `captured` decides it, on this clock. */
	const captured = (generationKey: string, path: string): boolean => {
		const raw = fieldOf(generationKey, captureField(path));
		if (raw === null) return false;
		let held: unknown;
		try {
			held = JSON.parse(raw);
		} catch {
			return true;
		}
		if (typeof held !== "object" || held === null) return true;
		return Object.values(held).some(expires => typeof expires !== "number" || expires > Date.now());
	};

	/**
	 * The summary text of `path`'s spend field while it is bound, as the scripts' `bound_spend` reads it: its summary
	 * is well formed, the generation value it names is the one `generationKey` holds for `path`, whose mtime is the
	 * one `metaKey` holds, and its size is the byte length of `fileKey` (0 when missing, as STRLEN gives it);
	 * `undefined` otherwise.
	 */
	const boundSpend = (fileKey: string, metaKey: string, generationKey: string, path: string): string | undefined => {
		const match = /^(s1:[0-9a-f]{16}:([0-9a-f]{12})) (.+)$/s.exec(fieldOf(generationKey, spendField(path)) ?? "");
		if (!match || match[3] !== fieldOf(generationKey, path)) return undefined;
		if (/^\S+ (.*)$/s.exec(match[3])?.[1] !== fieldOf(metaKey, path)) return undefined;
		return byteLength(fileKey) === Number.parseInt(match[2], 16) ? match[1] : undefined;
	};

	/**
	 * A write script's last write to `path`'s spend field: `summary` bound to `generation` when given, else, where
	 * `drop`, the field deleted. Called after the script's other writes, so a failure among them skips it.
	 */
	const keepSpend = (
		generationKey: string,
		path: string,
		summary: string | undefined,
		generation: string,
		drop: boolean,
	): void => {
		if (summary) runWrites([["hset", () => setField(generationKey, spendField(path), `${summary} ${generation}`)]]);
		else if (drop) runWrites([["hdel", () => deleteField(generationKey, spendField(path))]]);
	};

	/**
	 * The keys a `SCAN MATCH` pattern matches, for the one form the storage sends: a prefix with each of its glob
	 * characters escaped by `\`, then `*`. Any other pattern throws instead of answering as a server might not.
	 */
	const keysMatching = (pattern: string): string[] => {
		if (!/^(?:\\.|[^\\*?[\]])*\*$/s.test(pattern)) {
			throw new Error(`The fake matches only an escaped prefix and "*", not: ${pattern}`);
		}
		const prefix = pattern.slice(0, -1).replace(/\\(.)/gs, "$1");
		return [...new Set([...strings.keys(), ...hashes.keys(), ...sortedSets.keys()])].filter(key =>
			key.startsWith(prefix),
		);
	};

	/**
	 * Run a script's writes in order. When `publicationStart` is given, the writes from there are idempotent
	 * publication after its native mutation: complete them after a failure, then report the original error,
	 * as the scripts' `complete_write` does. Never repeat the native SET, APPEND or RENAME.
	 */
	const runWrites = (writes: readonly FakeWrite[], publicationStart = writes.length): void => {
		for (let i = 0; i < writes.length; i++) {
			const [command, write] = writes[i];
			try {
				checkFailure(command);
				write();
			} catch (error) {
				if (i >= publicationStart) runWrites(writes.slice(publicationStart));
				throw error;
			}
		}
	};

	/** The mark at `key` (GET's reply); a key of another type fails with WRONGTYPE, as the scripts' GET does. */
	const markAt = (key: string): string | undefined => {
		if (hashes.has(key) || sortedSets.has(key))
			throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
		return strings.get(key);
	};

	/**
	 * Whether a write script keeps the index: it was passed more than its `base` keys, and the mark is set. Its
	 * reply ends with that as 1 or 0, the mark the storage keeps as the one it last saw.
	 */
	const indexed = (keys: string[], base: number): boolean =>
		keys.length > base && markAt(keys[keys.length - 1]) !== undefined;

	/** Whether a read script trusts the index: the mark at `key` reads `done:`. */
	const done = (key: string | undefined): boolean => key !== undefined && (markAt(key)?.startsWith("done:") ?? false);

	/** A tree script's fault seam (its ARGV[1]): fail at `step`, after the writes before it. */
	const treeStep = (fault: string, step: string): void => {
		if (fault === step) throw new Error(`ERR OMP_TREE_FAULT ${step}`);
	};

	/** One write of a tree script's intent, as `TREE_COMMON`'s `apply` runs it. */
	const applyTreeWrite = (write: TreeIntentWrite): void => {
		if (write.op === "set") setString(write.key, write.value ?? "");
		else if (write.op === "del") deleteKey(write.key);
		else setField(write.key, write.field ?? "", write.value ?? "");
	};

	/**
	 * `TREE_COMMON`'s `resolve`: roll forward every pending intent in `intentsKey` whose writes all name `declared`
	 * keys; when one names a declared key and one that is not, write nothing and return the undeclared keys.
	 */
	const resolveTreeIntents = (intentsKey: string, declared: ReadonlySet<string>): string[] | undefined => {
		const missing: string[] = [];
		const todo: [string, TreeIntentWrite[]][] = [];
		for (const [id, text] of hashAt(intentsKey) ?? []) {
			const writes = JSON.parse(text) as TreeIntentWrite[];
			if (!writes.some(write => declared.has(write.key))) continue;
			const undeclared = writes.filter(write => !declared.has(write.key)).map(write => write.key);
			if (undeclared.length > 0) missing.push(...undeclared);
			else todo.push([id, writes]);
		}
		if (missing.length > 0) return missing;
		for (const [id, writes] of todo) {
			for (const write of writes) applyTreeWrite(write);
			deleteField(intentsKey, id);
		}
		return undefined;
	};

	/**
	 * A tree record against the stamp a commit expects (`TREE_COMMON`'s `stale_against`): `<revision>`, or
	 * `<revision>\n<tree ID>\n<root incarnation>`. The record's own stamp when it is not the expected one.
	 */
	const staleAgainst = (key: string, want: string): string | undefined => {
		const cut = want.indexOf("\n");
		const expected = Number(cut < 0 ? want : want.slice(0, cut));
		const text = strings.get(key);
		if (text === undefined) return expected === 0 ? undefined : "0";
		const record = scriptDecoded(text) as { revision: number; treeId: string; root: { incarnation: string } };
		const tree = `${record.treeId}\n${record.root.incarnation}`;
		const found = Number(record.revision);
		return found !== expected || (cut >= 0 && want.slice(cut + 1) !== tree) ? `${found}\n${tree}` : undefined;
	};

	/** What each script does, by its marker, as the storage's script with that marker does it. */
	const scripts: Record<string, FakeScript> = {
		"-- OMP_TREE_CAS": (keys, [fault = "", operationId = "", trees = "0", receipts = "0", _extra, ...rest]) => {
			const [intentsKey] = keys;
			const nt = Number(trees);
			const nr = Number(receipts);
			const missing = resolveTreeIntents(intentsKey, new Set(keys));
			if (missing) return ["undeclared", ...missing];
			for (let i = 0; i < nt; i++) {
				const want = rest[2 * i] ?? "0";
				const found = want === "-1" ? undefined : staleAgainst(keys[1 + i], want);
				if (found !== undefined) return ["stale", keys[1 + i], want, found];
			}
			for (let j = 0; j < nr; j++) {
				const receipt = keys[1 + nt + j];
				const published = fieldOf(receipt, "pending") !== null || fieldOf(receipt, "settled") !== null;
				if (rest[2 * nt + 2 * j + 1] === "1" && published) return ["published", receipt];
			}
			const writes: TreeIntentWrite[] = [];
			for (let i = 0; i < nt; i++) {
				const next = rest[2 * i + 1];
				if (next === "") writes.push({ op: "del", key: keys[1 + i] });
				else if (next !== "=") writes.push({ op: "set", key: keys[1 + i], value: next });
			}
			for (let j = 0; j < nr; j++) {
				const next = rest[2 * nt + 2 * j];
				if (next === "") continue;
				const held = fieldOf(keys[1 + nt + j], "capability");
				const heldState =
					held === null ? undefined : (scriptDecoded(held) as { capabilityId: string; state: string });
				const nextState = scriptDecoded(next) as { capabilityId: string };
				const kept = heldState?.state === "admitted" && heldState.capabilityId !== nextState.capabilityId;
				if (!kept) writes.push({ op: "hset", key: keys[1 + nt + j], field: "capability", value: next });
			}
			if (writes.length > 0) {
				treeStep(fault, "before-intent");
				setField(intentsKey, operationId, JSON.stringify(writes));
				treeStep(fault, "after-intent");
				for (const [index, write] of writes.entries()) {
					applyTreeWrite(write);
					if (index === 0) treeStep(fault, "after-first-update");
				}
				treeStep(fault, "after-updates");
				deleteField(intentsKey, operationId);
			}
			return [
				"ok",
				...keys.slice(1, 1 + nt).map(key => strings.get(key) ?? ""),
				...keys.slice(1 + nt, 1 + nt + nr).map(key => fieldOf(key, "capability") ?? ""),
			];
		},
		"-- OMP_COMMIT_MUTATION": (keys, argv) => {
			const [
				fault = "",
				extra,
				chain,
				tree,
				mutationId = "",
				capability,
				length,
				generation,
				receipt = "",
				admitted,
			] = argv;
			const nc = Number(chain);
			const nw = Number(tree);
			const na = keys.length - 2 - nc - nw - Number(extra);
			const appendKeys = keys.slice(0, na);
			const appendArgv = argv.slice(10 + nc + 2 * nw, 16 + nc + 2 * nw);
			const intentsKey = keys[na];
			const receiptKey = keys[na + 1];
			const mark = na > 4 && markAt(appendKeys[na - 1]) !== undefined ? 1 : 0;
			const missing = resolveTreeIntents(intentsKey, new Set(keys));
			if (missing) return ["undeclared", ...missing, mark];
			for (let i = 0; i < nc + nw; i++) {
				const want = argv[10 + i] ?? "0";
				const found = staleAgainst(keys[na + 2 + i], want);
				if (found !== undefined) return ["stale", keys[na + 2 + i], want, found, mark];
			}
			if ((fieldOf(receiptKey, "capability") ?? "") !== capability) return ["stale", receiptKey, "", "", mark];
			const held = fieldOf(appendKeys[2], appendArgv[1] ?? "") ?? "";
			if (byteLength(appendKeys[0]) !== Number(length) || held !== generation) return ["moved", mark];
			setField(receiptKey, "pending", mutationId);
			treeStep(fault, "after-pending");
			const [grown, index] = scripts["-- OMP_APPEND"](appendKeys, appendArgv) as [number, number];
			treeStep(fault, "after-body");
			if (nw === 1) {
				const next = argv[11 + nc] ?? "";
				if (next === "") deleteKey(keys[na + 2 + nc]);
				else setString(keys[na + 2 + nc], next);
			}
			if (admitted) setField(receiptKey, "capability", admitted);
			setField(receiptKey, "settled", receipt);
			deleteField(receiptKey, "pending");
			return ["ok", grown, index];
		},
		"-- OMP_RETAINED_PUT": ([objectKey, generationKey, sourceKey], [meta = "", text = "", token = "", path = ""]) => {
			if (token !== "") {
				const raw = fieldOf(generationKey, captureField(path));
				if (raw === null) return ["lost"];
				let held: Record<string, unknown> | undefined;
				try {
					const parsed: unknown = JSON.parse(raw);
					if (typeof parsed === "object" && parsed !== null) held = parsed as Record<string, unknown>;
				} catch {
					// As the script's pcall decides: a value it cannot read proves no live reservation.
				}
				if (!held) return ["lost"];
				const expires = held[token];
				if (expires === undefined) return ["lost"];
				// A value that is not a number holds, as `captured` reads one it cannot measure.
				const ms = Number(expires);
				if (Number.isFinite(ms) && ms <= Date.now()) return ["lost"];
				if (!strings.has(sourceKey)) return ["gone"];
			}
			if (strings.has(objectKey) || hashes.has(objectKey)) return ["exists"];
			setField(objectKey, "meta", meta);
			setField(objectKey, "text", text);
			return ["ok"];
		},
		"-- OMP_RETAINED_REF": ([objectKey, refsKey], [op, meta, holder = ""]) => {
			if (op === "remove") {
				deleteField(refsKey, holder);
				return ["removed"];
			}
			if (fieldOf(objectKey, "meta") !== meta) return ["missing"];
			if (op === "add") {
				setField(refsKey, holder, "1");
				return ["added"];
			}
			const holders = [...(hashAt(refsKey)?.keys() ?? [])];
			if (holders.length > 0) return ["referenced", ...holders];
			deleteKey(objectKey);
			return ["retired"];
		},
		"-- OMP_CAPTURE": ([generationKey], [op, path, token, expiryMs]) => {
			const field = captureField(path);
			const raw = fieldOf(generationKey, field);
			let held: Record<string, unknown> = {};
			try {
				const parsed: unknown = raw === null ? {} : JSON.parse(raw);
				if (typeof parsed === "object" && parsed !== null) held = parsed as Record<string, unknown>;
			} catch {
				// An unreadable value holds nothing a reservation keeps, as the script's pcall decides.
			}
			const now = Date.now();
			const kept: Record<string, number> = {};
			for (const [owner, expires] of Object.entries(held)) {
				if (typeof expires === "number" && expires > now) kept[owner] = expires;
			}
			if (op === "renew" && kept[token] === undefined) return 0;
			if (op === "release") delete kept[token];
			else kept[token] = now + Number(expiryMs);
			runWrites([
				Object.keys(kept).length === 0
					? ["hdel", () => deleteField(generationKey, field)]
					: ["hset", () => setField(generationKey, field, JSON.stringify(kept))],
			]);
			return 1;
		},
		"-- OMP_WRITE_FULL": (keys, [content, path, mtimeMs, hasTitle, title, expected, token, _id, summary]) => {
			const [fileKey, metaKey, titleKey, generationKey, _idsKey, _idOrderKey, pathsKey, sizesKey] = keys;
			const index = indexed(keys, 4);
			const actual = strings.has(fileKey) ? byteLength(fileKey) : -1;
			if (expected !== "" && Number(expected) !== actual) return [0, actual, Number(index)];
			if (captured(generationKey, path)) return [-2, 0, Number(index)];
			// The script's reads of the hashes it writes, before its first write.
			fieldOf(metaKey, path);
			fieldOf(titleKey, path);
			fieldOf(generationKey, path);
			const spent = fieldOf(generationKey, spendField(path)) !== null;
			if (index) {
				pathsAt(pathsKey);
				fieldOf(sizesKey, path);
			}
			if (spent) runWrites([["hdel", () => deleteField(generationKey, spendField(path))]]);
			runWrites(
				[
					["set", () => setString(fileKey, content)],
					...(index
						? ([
								["zadd", () => addPath(pathsKey, path)],
								["hdel", () => deleteField(sizesKey, path)],
							] as FakeWrite[])
						: []),
					...(index
						? ([["hset", () => setField(sizesKey, path, String(Buffer.byteLength(content)))]] as FakeWrite[])
						: []),
					["hset", () => setField(metaKey, path, mtimeMs)],
					hasTitle === "1"
						? ["hset", () => setField(titleKey, path, title)]
						: ["hdel", () => deleteField(titleKey, path)],
					["hset", () => setField(generationKey, path, `${token} ${mtimeMs}`)],
				],
				index ? 1 : undefined,
			);
			keepSpend(generationKey, path, summary, `${token} ${mtimeMs}`, false);
			return [1, Buffer.byteLength(content, "utf-8"), Number(index)];
		},
		"-- OMP_STAGE_PART": ([stagingKey], [part]) => {
			runWrites([["append", () => strings.set(stagingKey, (strings.get(stagingKey) ?? "") + part)]]);
			return byteLength(stagingKey);
		},
		"-- OMP_WRITE_STAGED": (keys, [path, mtimeMs, hasTitle, title, expected, size, token, _id, summary]) => {
			const [stagingKey, fileKey, metaKey, titleKey, generationKey, _idsKey, _idOrderKey, pathsKey, sizesKey] = keys;
			const index = indexed(keys, 5);
			const actual = strings.has(fileKey) ? byteLength(fileKey) : -1;
			if (expected !== "" && Number(expected) !== actual) {
				runWrites([["del", () => deleteKey(stagingKey)]]);
				return [0, actual, Number(index)];
			}
			const staged = byteLength(stagingKey);
			if (staged !== Number(size)) {
				runWrites([["del", () => deleteKey(stagingKey)]]);
				return [-1, staged, Number(index)];
			}
			if (captured(generationKey, path)) {
				runWrites([["del", () => deleteKey(stagingKey)]]);
				return [-2, 0, Number(index)];
			}
			// The script's reads of the hashes it writes, before its first write.
			fieldOf(metaKey, path);
			fieldOf(titleKey, path);
			fieldOf(generationKey, path);
			const spent = fieldOf(generationKey, spendField(path)) !== null;
			if (index) {
				pathsAt(pathsKey);
				fieldOf(sizesKey, path);
			}
			const body = strings.get(stagingKey) ?? "";
			if (spent) runWrites([["hdel", () => deleteField(generationKey, spendField(path))]]);
			runWrites(
				[
					staged === 0
						? ["set", () => setString(fileKey, "")]
						: [
								"rename",
								() => {
									strings.delete(stagingKey);
									setString(fileKey, body);
								},
							],
					...(index
						? ([
								["zadd", () => addPath(pathsKey, path)],
								["hdel", () => deleteField(sizesKey, path)],
							] as FakeWrite[])
						: []),
					...(index ? ([["hset", () => setField(sizesKey, path, String(staged))]] as FakeWrite[]) : []),
					["hset", () => setField(metaKey, path, mtimeMs)],
					hasTitle === "1"
						? ["hset", () => setField(titleKey, path, title)]
						: ["hdel", () => deleteField(titleKey, path)],
					["hset", () => setField(generationKey, path, `${token} ${mtimeMs}`)],
				],
				index ? 1 : undefined,
			);
			keepSpend(generationKey, path, summary, `${token} ${mtimeMs}`, false);
			return [1, staged, Number(index)];
		},
		"-- OMP_APPEND": (keys, [line, path, mtimeMs, token, _id, summary]) => {
			const [fileKey, metaKey, generationKey, titleKey, _idsKey, _idOrderKey, pathsKey, sizesKey] = keys;
			const index = indexed(keys, 4);
			const kept = heldToken(metaKey, generationKey, path) ?? token;
			const missing = !strings.has(fileKey);
			if (index) {
				pathsAt(pathsKey);
				fieldOf(sizesKey, path);
			}
			const writes: FakeWrite[] = [];
			if (!index && missing) writes.push(["hdel", () => deleteField(titleKey, path)]);
			writes.push(["append", () => strings.set(fileKey, (strings.get(fileKey) ?? "") + line)]);
			if (index && missing) writes.push(["hdel", () => deleteField(titleKey, path)]);
			if (index) {
				writes.push(
					["zadd", () => addPath(pathsKey, path)],
					["hdel", () => deleteField(sizesKey, path)],
					["hset", () => setField(sizesKey, path, String(byteLength(fileKey)))],
				);
			}
			writes.push(
				["hset", () => setField(metaKey, path, mtimeMs)],
				["hset", () => setField(generationKey, path, `${kept} ${mtimeMs}`)],
			);
			runWrites(writes, index ? 1 : undefined);
			keepSpend(generationKey, path, summary, `${kept} ${mtimeMs}`, false);
			return [byteLength(fileKey), Number(index)];
		},
		"-- OMP_UPDATE_TITLE": (keys, [path, mtimeMs, title, token]) => {
			const [metaKey, titleKey, generationKey, fileKey] = keys;
			const index = indexed(keys, 4);
			if (!strings.has(fileKey)) return [0, Number(index)];
			if (captured(generationKey, path)) return [-2, Number(index)];
			const kept = heldToken(metaKey, generationKey, path) ?? token;
			// The script's read of the title hash, before its first write.
			fieldOf(titleKey, path);
			const carried = boundSpend(fileKey, metaKey, generationKey, path);
			runWrites([
				["hset", () => setField(metaKey, path, mtimeMs)],
				["hset", () => setField(titleKey, path, title)],
				["hset", () => setField(generationKey, path, `${kept} ${mtimeMs}`)],
			]);
			keepSpend(generationKey, path, carried, `${kept} ${mtimeMs}`, false);
			return [1, Number(index)];
		},
		"-- OMP_READ_FULL": ([fileKey, titleKey, metaKey, generationKey], [path, maxBytes]) => {
			const bytes = bytesOf(fileKey);
			if (bytes === undefined) return null;
			const title = fieldOf(titleKey, path);
			const mtime = fieldOf(metaKey, path);
			if (maxBytes !== undefined && bytes.length >= Number(maxBytes)) return [null, bytes.length, title, mtime];
			const generation = heldToken(metaKey, generationKey, path) ?? UNVERSIONED;
			return [bytes.toString("utf-8"), title, mtime, generation, bytes.length, replacements(bytes)];
		},
		"-- OMP_READ_SPEND": ([generationKey, metaKey, ...fileKeys], paths) => {
			const found: Array<string | number | null> = [];
			for (const [i, path] of paths.entries()) {
				const key = fileKeys[i];
				if (!strings.has(key) && !hashes.has(key) && !sortedSets.has(key)) continue;
				found.push(
					path,
					strings.has(key) ? byteLength(key) : null,
					fieldOf(generationKey, spendField(path)),
					fieldOf(generationKey, path),
					fieldOf(metaKey, path),
				);
			}
			return found;
		},
		"-- OMP_SCOPE_ROWS": ([metaKey, pathsKey, sizesKey, markKey], [prefix, dirCount, id, ...rest]) => {
			const read = done(markKey);
			const bounds = rest.slice(0, 2 * Number(dirCount));
			const found: Array<string | number> = [];
			const seen = new Set<string>();
			const row = (path: string, size: string | number): void => {
				seen.add(path);
				found.push(path, size, fieldOf(metaKey, path) ?? "");
			};
			if (read) {
				for (let i = 0; i < bounds.length; i += 2) {
					for (const path of lexPaths(pathsKey, bounds[i], bounds[i + 1])) {
						let size = fieldOf(sizesKey, path);
						if (size === null && strings.has(prefix + path)) size = String(byteLength(prefix + path));
						if (size !== null && !seen.has(path)) row(path, size);
					}
				}
			}
			for (const path of rest.slice(bounds.length)) {
				const key = `${prefix}${path}`;
				if (seen.has(path) || !strings.has(key)) continue;
				row(path, (read ? fieldOf(sizesKey, path) : null) ?? byteLength(key));
			}
			if (read && id !== "")
				throw new Error("The fake keeps no id rows, so it answers no id read on an enabled prefix");
			return [read ? 1 : markAt(markKey) === undefined ? 0 : 2, found, null];
		},
		"-- OMP_READ_SLICES": ([fileKey, titleKey], [path, prefix, suffix]) => {
			if (!strings.has(fileKey)) return null;
			const head = Number(prefix) > 0 ? byteRange(fileKey, 0, Number(prefix) - 1) : "";
			const tail = Number(suffix) > 0 ? byteRange(fileKey, -Number(suffix), -1) : "";
			return [head, tail, fieldOf(titleKey, path)];
		},
		"-- OMP_READ_FROM": ([fileKey, titleKey, sizeKey, markKey], [offset, most, titledStart, titledMost, path]) => {
			const bytes = bytesOf(fileKey);
			if (!bytes) return null;
			const size = Number((done(markKey) ? fieldOf(sizeKey, path) : null) ?? bytes.length);
			const title = fieldOf(titleKey, path);
			let from = 0;
			let stop = 0;
			if (isTitleMeta(title)) {
				// The titled window: from its start, at most its count of bytes.
				from = Number(titledStart);
				stop = titledMost === "" ? size : Math.min(from + Number(titledMost), size);
			} else if (most !== "0") {
				// The untitled window: what GETRANGE gives from the offset through the window's last byte.
				const start = Number(offset);
				const window = byteWindow(bytes, start, most === "" ? -1 : start + Number(most) - 1);
				if (window.length > 0) {
					from = window.byteOffset - bytes.byteOffset;
					stop = from + window.length;
				}
			}
			let text = "";
			let before = 0;
			if (from < stop) {
				before = backToStart(bytes, from, 0);
				const rest = byteWindow(bytes, stop, stop + 2);
				let after = 0;
				while (after < rest.length && rest[after] >= 0x80 && rest[after] < 0xc0) after++;
				text = byteWindow(bytes, from - before, stop + after - 1).toString("utf-8");
			}
			return [size, text, title, before, Math.max(0, stop - from)];
		},
		"-- OMP_READ_WINDOW": (
			[fileKey, metaKey, generationKey, titleKey, sizeKey, markKey],
			[first, most, until, path],
		) => {
			const bytes = bytesOf(fileKey);
			if (!bytes) return null;
			const size = Number((done(markKey) ? fieldOf(sizeKey, path) : null) ?? bytes.length);
			let stop = size;
			if (until !== "") {
				stop = Number(until);
				if (size < stop) return [size];
			}
			const generation = heldToken(metaKey, generationKey, path) ?? UNVERSIONED;
			const title = until === "" ? fieldOf(titleKey, path) : null;
			const mtime = until === "" ? fieldOf(metaKey, path) : null;
			const from = Number(first);
			if (from >= stop) return [size, generation, 0, "", "", 0, title, mtime, 0];
			const start = from > 0 && until === "" ? from - backToStart(bytes, from, 0) : from;
			let last = Math.min(start + Number(most), stop) - 1;
			if (last + 1 < stop) last -= backToStart(bytes, last + 1, start + 1);
			const window = byteWindow(bytes, start, last);
			const digest = generation === UNVERSIONED ? new Bun.CryptoHasher("sha1").update(window).digest("hex") : "";
			return [
				size,
				generation,
				window.length,
				digest,
				window.toString("utf-8"),
				from - start,
				title,
				mtime,
				replacements(window),
			];
		},
		"-- OMP_READ_COVER": ([fileKey, metaKey, titleKey, generationKey], [path, from, head, byRevision]) => {
			const bytes = bytesOf(fileKey);
			if (!bytes) return null;
			const token = byRevision === "1" ? heldToken(metaKey, generationKey, path) : undefined;
			if (token) return [bytes.length, fieldOf(titleKey, path), fieldOf(metaKey, path), "", "", token];
			const sha1 = (data: Uint8Array): string => new Bun.CryptoHasher("sha1").update(data).digest("hex");
			const lead = Number(head) > 0 ? sha1(byteWindow(bytes, 0, Number(head) - 1)) : "";
			const rest = Number(from) < bytes.length ? byteWindow(bytes, Number(from), -1) : Buffer.alloc(0);
			return [bytes.length, fieldOf(titleKey, path), fieldOf(metaKey, path), lead, sha1(rest)];
		},
		"-- OMP_CHECK_WINDOWS": ([fileKey, titleKey], [path, titled, title, first, ...windows]) => {
			const bytes = bytesOf(fileKey);
			if (!bytes) return 0;
			const held = fieldOf(titleKey, path);
			if ((held !== null) !== (titled === "1") || (held !== null && held !== title)) return 0;
			let at = Number(first);
			for (let i = 0; i < windows.length; i += 2) {
				const length = Number(windows[i]);
				const window = byteWindow(bytes, at, at + length - 1);
				if (window.length !== length) return 0;
				if (new Bun.CryptoHasher("sha1").update(window).digest("hex") !== windows[i + 1]) return 0;
				at += length;
			}
			return 1;
		},
		"-- OMP_MOVE": (keys, [src, dst, mtimeMs, noReplace, token]) => {
			const [srcKey, dstKey, metaKey, titleKey, generationKey, _idsKey, _idOrderKey, pathsKey, sizesKey] = keys;
			const index = indexed(keys, 5);
			if (noReplace === "1" && strings.has(dstKey)) return [0, Number(index)];
			if (src !== dst && (captured(generationKey, src) || captured(generationKey, dst))) return [-2, Number(index)];
			// The script's reads of the hashes it writes, before its first write; the first, the title read, fails the
			// script there, as the test set.
			checkFailure("hget");
			const title = fieldOf(titleKey, src);
			fieldOf(metaKey, src);
			fieldOf(generationKey, src);
			const carried = boundSpend(srcKey, metaKey, generationKey, src);
			const srcSpent = fieldOf(generationKey, spendField(src)) !== null;
			const dstSpent = fieldOf(generationKey, spendField(dst)) !== null;
			const content = strings.get(srcKey);
			if (index) {
				pathsAt(pathsKey);
				fieldOf(sizesKey, src);
			}
			if (content === undefined) {
				// The RENAME, the script's first write, fails there: as the test set, else as Redis does.
				checkFailure("rename");
				throw new Error("ERR no such key");
			}
			const moved = src !== dst;
			runWrites(
				[
					[
						"rename",
						() => {
							strings.delete(srcKey);
							strings.set(dstKey, content);
						},
					],
					...(index
						? ([
								...(moved ? ([["hdel", () => deleteField(sizesKey, src)]] satisfies FakeWrite[]) : []),
								["zadd", () => addPath(pathsKey, dst)],
								["hdel", () => deleteField(sizesKey, dst)],
							] satisfies FakeWrite[])
						: []),
					...(index
						? ([
								["hset", () => setField(sizesKey, dst, String(Buffer.byteLength(content)))],
								...(moved ? ([["zrem", () => dropPath(pathsKey, src)]] satisfies FakeWrite[]) : []),
							] satisfies FakeWrite[])
						: []),
					["hdel", () => deleteField(metaKey, src)],
					["hset", () => setField(metaKey, dst, mtimeMs)],
					["hdel", () => deleteField(titleKey, src)],
					title === null
						? ["hdel", () => deleteField(titleKey, dst)]
						: ["hset", () => setField(titleKey, dst, title)],
					["hdel", () => deleteField(generationKey, src)],
					["hset", () => setField(generationKey, dst, `${token} ${mtimeMs}`)],
				],
				index ? 1 : undefined,
			);
			if (moved && srcSpent) runWrites([["hdel", () => deleteField(generationKey, spendField(src))]]);
			keepSpend(generationKey, dst, carried, `${token} ${mtimeMs}`, dstSpent);
			return [1, Number(index)];
		},
		// The operator's steps over the derived keys (`[ids, id order, paths, sizes, mark]`); the fake keeps no id rows,
		// so they keep only the path set and the size hash.
		"-- OMP_ENABLE_INDEX": ([idsKey, idOrderKey, pathsKey, sizesKey, markKey], [token]) => {
			const mark = markAt(markKey);
			if (mark !== undefined) return mark;
			runWrites([
				["del", () => [idsKey, idOrderKey, pathsKey, sizesKey].forEach(deleteKey)],
				["set", () => setString(markKey, `filling:${token}`)],
			]);
			return `filling:${token}`;
		},
		"-- OMP_FILL_INDEX": ([_idsKey, _idOrderKey, pathsKey, sizesKey, markKey], [token, prefix, ...paths]) => {
			if (markAt(markKey) === `done:${token}`) return -2;
			if (markAt(markKey) !== `filling:${token}`) return -1;
			pathsAt(pathsKey);
			hashAt(sizesKey);
			let filled = 0;
			for (const path of paths) {
				const key = prefix + path;
				if (!strings.has(key)) continue;
				runWrites(
					[
						["zadd", () => addPath(pathsKey, path)],
						["hset", () => setField(sizesKey, path, String(byteLength(key)))],
					],
					0,
				);
				filled++;
			}
			return filled;
		},
		"-- OMP_FINISH_INDEX": ([markKey], [token]) => {
			if (markAt(markKey) === `done:${token}`) return 1;
			if (markAt(markKey) !== `filling:${token}`) return 0;
			runWrites([["set", () => setString(markKey, `done:${token}`)]]);
			return 1;
		},
		"-- OMP_DISABLE_INDEX": ([idsKey, idOrderKey, pathsKey, sizesKey, markKey]) => {
			runWrites([["del", () => [markKey, idsKey, idOrderKey, pathsKey, sizesKey].forEach(deleteKey)]]);
			return 1;
		},
		"-- OMP_ID_PATHS": ([_idOrderKey, _metaKey, _sizesKey, markKey]) => {
			if (!done(markKey)) return null;
			throw new Error("The fake keeps no id rows, so it answers no id read on an enabled prefix");
		},
		"-- OMP_LOAD_INDEX": ([pathsKey, sizesKey, metaKey, markKey], [prefix]) => {
			if (!done(markKey)) return null;
			const rows: Array<string | number> = [];
			for (const path of pathsAt(pathsKey)) {
				let size = fieldOf(sizesKey, path);
				if (size === null) {
					if (!strings.has(prefix + path)) continue;
					size = String(byteLength(prefix + path));
				}
				rows.push(path, size, fieldOf(metaKey, path) ?? "");
			}
			return rows;
		},
		"-- OMP_REMOVE": (keys, [prefix, low, high, declaredCount, ...given]) => {
			const [metaKey, titleKey, generationKey, _idsKey, _idOrderKey, pathsKey, sizesKey, markKey] = keys;
			const wide = keys.length === Number(declaredCount) + 8;
			const index = wide && markAt(markKey) !== undefined;
			const seen = new Set(given);
			const paths = [...seen];
			if (low !== "" && wide && done(markKey)) {
				for (const path of lexPaths(pathsKey, low, high)) {
					if (!seen.has(path)) {
						seen.add(path);
						paths.push(path);
					}
				}
			}
			const declared = new Set(keys.slice(wide ? 8 : 3));
			if (paths.some(path => !declared.has(prefix + path))) return [0, paths, Number(index)];
			const reserved = paths.find(path => captured(generationKey, path));
			if (reserved !== undefined) return [-2, reserved, Number(index)];
			// The script's reads of the hashes it writes, before its first write.
			if (paths.length > 0) {
				fieldOf(metaKey, paths[0]);
				fieldOf(titleKey, paths[0]);
				fieldOf(generationKey, paths[0]);
				if (index) {
					pathsAt(pathsKey);
					fieldOf(sizesKey, paths[0]);
				}
			}
			runWrites(
				[
					...paths.map((path): FakeWrite => ["del", () => deleteKey(prefix + path)]),
					...paths.flatMap((path): FakeWrite[] => [
						["hdel", () => deleteField(metaKey, path)],
						["hdel", () => deleteField(titleKey, path)],
						[
							"hdel",
							() => {
								deleteField(generationKey, path);
								deleteField(generationKey, spendField(path));
								deleteField(generationKey, captureField(path));
							},
						],
						...(index ? ([["hdel", () => deleteField(sizesKey, path)]] as FakeWrite[]) : []),
						...(index ? ([["zrem", () => dropPath(pathsKey, path)]] as FakeWrite[]) : []),
					]),
				],
				!index && low === "" ? undefined : 1,
			);
			return [1, paths.length, Number(index)];
		},
	};

	const client: FakeRedis = {
		calls,
		strings,
		hashes,
		failNext(method: string, error: Error): void {
			const queue = failures.get(method) ?? [];
			queue.push(error);
			failures.set(method, queue);
		},
		async send(command, args) {
			record("send", [command, args]);
			checkFailure("send");
			// A streamed full write that fails deletes its staging key with a DEL of its own.
			if (command === "DEL") return args.filter(deleteKey).length;
			if (command === "ZRANGEBYLEX") return lexPaths(args[0], args[1], args[2]);
			if (command === "ZRANGE") return pathsAt(args[0]);
			if (command === "ZADD") {
				addPath(args[0], args[2]);
				return 1;
			}
			if (command === "HSET") return setField(args[0], args[1], args[2]) ? 1 : 0;
			if (command === "HGET") return fieldOf(args[0], args[1]);
			if (command !== "EVAL") throw new Error(`Unsupported Redis command: ${command}`);
			const [source = "", keyCount = ""] = args;
			const count = Number(keyCount);
			if (!Number.isInteger(count) || count < 0 || count > args.length - 2) {
				throw new Error("ERR Number of keys can't be greater than number of args");
			}
			const marker = source.split("\n")[0];
			if (!Object.hasOwn(scripts, marker)) throw new Error(`Unsupported Redis script: ${marker}`);
			const script = scripts[marker];
			return script(args.slice(2, 2 + count), args.slice(2 + count));
		},
		async get(key) {
			record("get", [key]);
			checkFailure("get");
			return strings.get(key) ?? null;
		},
		async getrange(key, start, end) {
			record("getrange", [key, start, end]);
			checkFailure("getrange");
			return byteRange(key, start, end);
		},
		async strlen(key) {
			record("strlen", [key]);
			checkFailure("strlen");
			return byteLength(key);
		},
		async set(key, value) {
			record("set", [key, value]);
			checkFailure("set");
			setString(key, value);
			return "OK";
		},
		async append(key, value) {
			record("append", [key, value]);
			checkFailure("append");
			strings.set(key, (strings.get(key) ?? "") + value);
			return byteLength(key);
		},
		/** One batch of every key the pattern matches, so the cursor it replies is always "0". */
		async scan(cursor, ...args) {
			record("scan", [cursor, ...args]);
			checkFailure("scan");
			if (cursor !== "0") throw new Error(`The fake replies no cursor but "0", so it takes no other: ${cursor}`);
			const at = args.findIndex(arg => arg.toUpperCase() === "MATCH");
			const pattern = at < 0 ? "*" : args[at + 1];
			if (pattern === undefined) throw new Error("ERR syntax error");
			return ["0", keysMatching(pattern)];
		},
		async hgetall(key) {
			record("hgetall", [key]);
			checkFailure("hgetall");
			return Object.fromEntries(hashAt(key) ?? []);
		},
		async exists(key) {
			record("exists", [key]);
			checkFailure("exists");
			return strings.has(key) || hashes.has(key) || sortedSets.has(key);
		},
		async del(...keys) {
			record("del", keys);
			checkFailure("del");
			return keys.filter(deleteKey).length;
		},
		async hget(key, field) {
			record("hget", [key, field]);
			checkFailure("hget");
			return fieldOf(key, field);
		},
		async hset(key, field, value) {
			record("hset", [key, field, value]);
			checkFailure("hset");
			return setField(key, field, value) ? 1 : 0;
		},
		async hdel(key, ...fields) {
			record("hdel", [key, ...fields]);
			checkFailure("hdel");
			return fields.filter(field => deleteField(key, field)).length;
		},
	};

	return client;
}
