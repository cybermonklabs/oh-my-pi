import type { RedisSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";

export interface FakeRedisData {
	strings: Map<string, string>;
	hashes: Map<string, Map<string, string>>;
	zsets: Map<string, Set<string>>;
}

export interface FakeRedis extends RedisSessionStorageClient, FakeRedisData {
	calls: { method: string; args: unknown[] }[];
	/** Fail the next client command, or RENAME within the move script. */
	failNext(method: string, error: Error): void;
	/** Another connection to the same data, with a separate call log. */
	connect(options?: { readOnly?: boolean }): FakeRedis;
}

const WRITE_METHODS: Record<string, boolean> = {
	set: true,
	append: true,
	del: true,
	rename: true,
	hset: true,
	hdel: true,
};
const byteLength = (text: string) => Buffer.byteLength(text, "utf-8");

/**
 * Small Redis double for public storage semantics. Real-Redis tests exercise
 * Lua errors, ACL boundaries, rollback, and process death; this is not a Lua VM.
 */
export function createFakeRedis(
	data: FakeRedisData = { strings: new Map(), hashes: new Map(), zsets: new Map() },
	options: { readOnly?: boolean } = {},
): FakeRedis {
	const { strings, hashes, zsets } = data;
	const calls: FakeRedis["calls"] = [];
	const failures = new Map<string, Error>();
	const fail = (method: string) => {
		const error = failures.get(method);
		failures.delete(method);
		if (error) throw error;
	};
	const getHash = (key: string) => {
		let hash = hashes.get(key);
		if (!hash) hashes.set(key, (hash = new Map()));
		return hash;
	};
	const getZset = (key: string) => {
		let set = zsets.get(key);
		if (!set) zsets.set(key, (set = new Set()));
		return set;
	};
	const enabled = (key: string) => /^(?:filling|done):.+$/.test(strings.get(key) ?? "");
	const sortedMembers = (key: string) =>
		[...(zsets.get(key) ?? [])].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
	const deleteKey = (key: string) => {
		const present = strings.has(key) || hashes.has(key) || zsets.has(key);
		strings.delete(key);
		hashes.delete(key);
		zsets.delete(key);
		return Number(present);
	};
	const appendTo = (key: string, value: string) => {
		const next = (strings.get(key) ?? "") + value;
		strings.set(key, next);
		return byteLength(next);
	};
	const op =
		<A extends unknown[], R>(method: string, execute: (...args: A) => R) =>
		async (...args: A) => {
			calls.push({ method, args });
			fail(method);
			if (options.readOnly && WRITE_METHODS[method]) throw new Error(`NOPERM cannot run ${method}`);
			return execute(...args);
		};

	const runScript = (script: string, keys: string[], argv: string[]): unknown => {
		if (script.includes("OMP_READ_INDEX")) {
			if (!(strings.get(keys[0]) ?? "").startsWith("done:")) return null;
			return [sortedMembers(keys[1]), [...(hashes.get(keys[2]) ?? [])].flat()];
		}
		if (script.includes("OMP_READ_SCOPE")) {
			if (!(strings.get(keys[0]) ?? "").startsWith("done:")) return null;
			const members =
				argv[0] === "directory"
					? sortedMembers(keys[1]).filter(member => member.startsWith(argv[1]) && member !== argv[1])
					: argv.slice(1).filter(member => zsets.get(keys[1])?.has(member));
			return [members, ...keys.slice(2, 5).map(key => members.map(member => hashes.get(key)?.get(member) ?? null))];
		}
		if (options.readOnly) throw new Error("NOPERM cannot run a write command");
		if (script.includes("OMP_ENABLE_INDEX")) {
			const state = strings.get(keys[0]);
			if (state?.startsWith("done:")) return null;
			if (state?.startsWith("filling:")) return state;
			deleteKey(keys[1]);
			deleteKey(keys[2]);
			const filling = `filling:${argv[0]}`;
			strings.set(keys[0], filling);
			return filling;
		}
		if (script.includes("OMP_FINISH_INDEX")) {
			if (strings.get(keys[0]) === `done:${argv[0].slice(8)}`) return 1;
			if (strings.get(keys[0]) !== argv[0]) return 0;
			strings.set(keys[0], `done:${argv[0].slice(8)}`);
			return 1;
		}
		if (script.includes("OMP_FILL_INDEX")) {
			if (strings.get(keys[0]) === `done:${argv[0].slice(8)}`) return 2;
			if (strings.get(keys[0]) !== argv[0]) return 0;
			for (let i = 3; i < keys.length; i++) {
				const value = strings.get(keys[i]);
				const filePath = argv[i - 2];
				if (value === undefined) {
					zsets.get(keys[1])?.delete(filePath);
					hashes.get(keys[2])?.delete(filePath);
				} else {
					getZset(keys[1]).add(filePath);
					getHash(keys[2]).set(filePath, String(byteLength(value)));
				}
			}
			return 1;
		}
		if (script.includes("OMP_WRITE_FULL")) {
			const [content, filePath, mtime, hasTitle, title, expected] = argv;
			const current = strings.get(keys[0]);
			const actual = current === undefined ? -1 : byteLength(current);
			if (expected !== "" && actual !== Number(expected)) return [0, actual];
			if (keys.length > 3 && enabled(keys[3])) {
				getZset(keys[4]).add(filePath);
				getHash(keys[5]).set(filePath, String(byteLength(content)));
			}
			strings.set(keys[0], content);
			getHash(keys[1]).set(filePath, mtime);
			if (hasTitle === "1") getHash(keys[2]).set(filePath, title);
			else getHash(keys[2]).delete(filePath);
			return [1, byteLength(content)];
		}
		if (script.includes("OMP_APPEND")) {
			const [line, filePath, mtime] = argv;
			const size = appendTo(keys[0], line);
			if (keys.length > 2 && enabled(keys[2])) {
				getZset(keys[3]).add(filePath);
				getHash(keys[4]).set(filePath, String(size));
			}
			getHash(keys[1]).set(filePath, mtime);
			return size;
		}
		if (script.includes("OMP_UPDATE_TITLE")) {
			getHash(keys[0]).set(argv[0], argv[1]);
			getHash(keys[1]).set(argv[0], argv[2]);
			return 1;
		}
		if (script.includes("OMP_MOVE")) {
			// Keep the original test's Redis-command failure injection even when
			// the actual RENAME is invoked inside EVAL.
			fail("rename");
			const value = strings.get(keys[0]);
			if (value === undefined) throw new Error("ERR no such key");
			strings.delete(keys[0]);
			strings.set(keys[1], value);
			if (!enabled(keys[4])) return 0;
			const [src, dst, mtime] = argv;
			getZset(keys[5]).delete(src);
			getZset(keys[5]).add(dst);
			getHash(keys[6]).delete(src);
			getHash(keys[6]).set(dst, String(byteLength(value)));
			const title = hashes.get(keys[3])?.get(src);
			getHash(keys[2]).delete(src);
			getHash(keys[2]).set(dst, mtime);
			getHash(keys[3]).delete(src);
			if (title !== undefined) getHash(keys[3]).set(dst, title);
			return 1;
		}
		if (script.includes("OMP_REMOVE")) {
			const indexed = enabled(keys[keys.length - 3]);
			for (let i = 2; i < keys.length - 3; i++) {
				deleteKey(keys[i]);
				if (indexed) {
					zsets.get(keys[keys.length - 2])?.delete(argv[i - 2]);
					hashes.get(keys[keys.length - 1])?.delete(argv[i - 2]);
					hashes.get(keys[0])?.delete(argv[i - 2]);
					hashes.get(keys[1])?.delete(argv[i - 2]);
				}
			}
			return indexed ? 1 : 0;
		}
		throw new Error("Unsupported Redis script");
	};

	return {
		calls,
		strings,
		hashes,
		zsets,
		failNext: (method, error) => void failures.set(method, error),
		connect: next => createFakeRedis(data, next),
		send: op("send", (command: string, args: string[]) => {
			if (command === "GET") return strings.get(args[0]) ?? null;
			if (command === "ZRANGE") return sortedMembers(args[0]);
			if (command === "EXISTS") return Number(strings.has(args[0]) || hashes.has(args[0]) || zsets.has(args[0]));
			if (command === "HMGET") return args.slice(1).map(field => hashes.get(args[0])?.get(field) ?? null);
			if (command !== "EVAL") throw new Error(`Unsupported Redis command ${command}`);
			const count = Number(args[1]);
			return runScript(args[0], args.slice(2, 2 + count), args.slice(2 + count));
		}),
		get: op("get", (key: string) => strings.get(key) ?? null),
		// Original ASCII slice fixtures; end is inclusive like GETRANGE.
		getrange: op("getrange", (key: string, start: number, end: number) =>
			(strings.get(key) ?? "").slice(start, end === -1 ? undefined : end + 1),
		),
		strlen: op("strlen", (key: string) => byteLength(strings.get(key) ?? "")),
		set: op("set", (key: string, value: string) => void strings.set(key, value)),
		append: op("append", appendTo),
		del: op("del", (...keys: string[]) => keys.reduce((sum, key) => sum + deleteKey(key), 0)),
		rename: op("rename", (src: string, dst: string) => {
			const value = strings.get(src);
			if (value === undefined) throw new Error("ERR no such key");
			strings.set(dst, value);
			strings.delete(src);
		}),
		// A last-key cursor keeps stable keys visible despite intervening deletes.
		scan: op("scan", (cursor: string, ...rest: string[]): [string, string[]] => {
			const prefix = rest[rest.indexOf("MATCH") + 1].replace(/\*$/, "").replace(/\\(.)/g, "$1");
			const countAt = rest.indexOf("COUNT");
			const count = countAt < 0 ? 10 : Number(rest[countAt + 1]);
			const after = cursor === "0" ? undefined : cursor.slice(1);
			const matching = [...strings.keys()]
				.filter(k => k.startsWith(prefix) && (after === undefined || k > after))
				.sort();
			const batch = matching.slice(0, count);
			return [matching.length > count ? `>${batch[batch.length - 1]}` : "0", batch];
		}),
		hset: op("hset", (key: string, field: string, value: string) => void getHash(key).set(field, value)),
		hgetall: op("hgetall", (key: string) => Object.fromEntries(hashes.get(key) ?? [])),
		hdel: op("hdel", (key: string, ...fields: string[]) => fields.filter(f => hashes.get(key)?.delete(f)).length),
	};
}
