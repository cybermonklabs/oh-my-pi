import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { cleanupRedisPrefix as cleanup, createRedisUserClient } from "../helpers/redis-session-fixture";

const endpoint = process.env.OMP_TEST_REDIS_URL;
const id = (n: number) => `01a1f600-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const header = (n: number) => `${JSON.stringify({ type: "session", version: 3, id: id(n), cwd: "/work" })}\n`;
const refusal = /NOPERM|permissions|can't run|can't access/i;

async function snapshot(admin: RedisClient, prefix: string) {
	const keys = ((await admin.send("KEYS", [`${prefix}*`])) as string[]).sort();
	const entries = await Promise.all(
		keys.map(async key => {
			const type = String(await admin.send("TYPE", [key]));
			const value =
				type === "string"
					? await admin.get(key)
					: type === "hash"
						? Object.entries(await admin.hgetall(key)).sort()
						: await admin.send("ZRANGE", [key, "0", "-1", "WITHSCORES"]);
			const persistent = Number(await admin.send("PTTL", [key])) === -1;
			return [key, { type, value, persistent }] as const;
		}),
	);
	return Object.fromEntries(entries);
}

async function limitedUser(admin: RedisClient, prefix: string, rules: string[]) {
	const limited = await createRedisUserClient(admin, [`~${prefix}*`, "+@all", ...rules], endpoint!);
	return { client: limited.client, close: limited.drop };
}

for (const command of ["zadd", "zrem"] as const) {
	it.skipIf(!endpoint)(
		`a refused ${command.toUpperCase()} on the actual path set changes no key or index`,
		async () => {
			const admin = new RedisClient(endpoint!);
			const prefix = `omp-test:path-set-${command}:${crypto.randomUUID()}:`;
			const path = "/sessions/actual/current.jsonl";
			// The user may run the command on another key, so only a check of the path set itself refuses it.
			const limited = await limitedUser(admin, prefix, [`-${command}`, `+${command}|${prefix}unused`]);
			try {
				const seed = await RedisSessionStorage.create({ client: admin, prefix });
				await seed.writeText(path, header(1));
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
				await storage.load({ paths: [path] });
				const before = await snapshot(admin, prefix);
				await expect(
					command === "zadd" ? storage.writeText(path, header(2)) : storage.unlink(path),
				).rejects.toThrow(refusal);
				await storage.drain().catch(() => undefined);
				expect(await snapshot(admin, prefix)).toEqual(before);
			} finally {
				await limited.close();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

it.skipIf(!endpoint)(
	"a wrong-type path set is refused before file publication",
	async () => {
		const admin = new RedisClient(endpoint!);
		const prefix = `omp-test:path-set-type:${crypto.randomUUID()}:`;
		const path = "/sessions/actual/current.jsonl";
		try {
			const storage = await RedisSessionStorage.create({ client: admin, prefix });
			await storage.writeText(path, header(1));
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			await admin.set(`${prefix}paths`, "wrong type");
			const before = await snapshot(admin, prefix);
			await expect(storage.writeText(path, header(2))).rejects.toThrow(/WRONGTYPE/);
			expect(await snapshot(admin, prefix)).toEqual(before);
		} finally {
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!endpoint)(
	"a new file's append with first-argument grants needs no SET, DEL, RENAME or removal grants",
	async () => {
		const admin = new RedisClient(endpoint!);
		const prefix = `omp-test:narrow-zset:${crypto.randomUUID()}:`;
		const path = "/sessions/actual/new.jsonl";
		const limited = await limitedUser(admin, prefix, [
			"-set",
			"-del",
			"-rename",
			"-zrem",
			"-append",
			"-zadd",
			`+append|${prefix}file:${path}`,
			`+zadd|${prefix}paths`,
		]);
		try {
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
			await storage.refresh();
			const writer = storage.openWriter(path);
			try {
				await writer.append(header(1));
			} finally {
				await writer.close();
			}
			expect(await admin.get(`${prefix}file:${path}`)).toBe(header(1));
			expect(await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])).toEqual([path]);
			const score = await admin.send("ZSCORE", [`${prefix}paths`, path]);
			expect(score).not.toBeNull();
			expect(Number(score)).toBe(0);
			expect(await admin.hget(`${prefix}sizes`, path)).toBe(String(Buffer.byteLength(header(1))));
		} finally {
			await limited.close();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

for (const enabled of [false, true]) {
	const label = enabled
		? "done directory delete declares a concurrent child before any mutation"
		: "disabled directory delete preserves a child created after capture";
	it.skipIf(!endpoint)(
		`a ${label}, with original-first-key DEL grants`,
		async () => {
			const admin = new RedisClient(endpoint!);
			const prefix = `omp-test:delete-complete:${crypto.randomUUID()}:`;
			const path = "/sessions/actual/parent.jsonl";
			const childDir = path.slice(0, -6);
			const late = `${childDir}/late.jsonl`;
			const neighbor = `${childDir}-neighbor.jsonl`;
			const limited = await limitedUser(admin, prefix, [
				"-del",
				`+del|${prefix}file:${path}`,
				"-set",
				"-append",
				"-rename",
				"-hset",
				"-zadd",
			]);
			try {
				const other = await RedisSessionStorage.create({ client: admin, prefix });
				await other.writeText(path, header(1));
				for (let n = 0; n < 510; n++) await other.writeText(`${childDir}/${n}.txt`, `sidecar ${n}\n`);
				await other.writeText(neighbor, header(2));
				if (enabled) await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				const attempts: Array<{ declared: string[]; reply: unknown }> = [];
				const proxy = new Proxy(limited.client, {
					get(target, property) {
						if (property === "send")
							return async (command: string, args: string[]) => {
								if (command !== "EVAL" || !args[0].startsWith("-- OMP_REMOVE\n"))
									return target.send(command, args);
								const declared = args.slice(2, 2 + Number(args[1]));
								if (attempts.length === 0) await other.writeText(late, header(3));
								const before = enabled && attempts.length === 0 ? await snapshot(admin, prefix) : undefined;
								const reply = await target.send(command, args);
								if (before !== undefined) {
									expect(await snapshot(admin, prefix)).toEqual(before);
									expect(declared).not.toContain(`${prefix}file:${late}`);
									expect((reply as unknown[])[0]).toBe(0);
								}
								attempts.push({ declared, reply });
								return reply;
							};
						const value = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				}) as RedisSessionStorageClient;
				const storage = await RedisSessionStorage.create({ client: proxy, prefix });
				await storage.deleteSessionWithArtifacts(path);
				if (enabled) {
					expect(attempts).toHaveLength(2);
					expect(attempts[1].declared).toContain(`${prefix}file:${late}`);
					expect(await admin.send("KEYS", [`${prefix}file:*`])).toEqual([`${prefix}file:${neighbor}`]);
					expect(await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])).toEqual([neighbor]);
					expect(await admin.hgetall(`${prefix}sizes`)).toEqual({
						[neighbor]: String(Buffer.byteLength(header(2))),
					});
				} else {
					expect(attempts).toHaveLength(1);
					expect(attempts[0].declared).not.toContain(`${prefix}file:${late}`);
					const remaining = (await admin.send("KEYS", [`${prefix}file:*`])) as string[];
					expect(remaining.sort()).toEqual([`${prefix}file:${neighbor}`, `${prefix}file:${late}`].sort());
					expect(await admin.get(`${prefix}file:${late}`)).toBe(header(3));
				}
				expect(await admin.get(`${prefix}file:${neighbor}`)).toBe(header(2));
				console.log("REDIS_DELETE_COMPLETENESS", JSON.stringify({ enabled, attempts }));
			} finally {
				await limited.close();
				await cleanup(admin, prefix);
			}
		},
		120_000,
	);
}

const sessionBody = (n: number, text: string) => `${header(n)}${JSON.stringify({ type: "custom", text })}\n`;

interface PrefixRows {
	files: Record<string, string | null>;
	hashes: Record<string, Record<string, string>>;
	sets: Record<string, string[]>;
	strings: Record<string, string | null>;
}

/** Every key of `prefix`, by its name after the prefix: each file's body by path, each hash, each sorted set, the mark. */
async function prefixRows(admin: RedisClient, prefix: string): Promise<PrefixRows> {
	const rows: PrefixRows = { files: {}, hashes: {}, sets: {}, strings: {} };
	const keys = ((await admin.send("KEYS", [`${prefix}*`])) as string[]).sort();
	const entries = await Promise.all(
		keys.map(async key => {
			const name = key.slice(prefix.length);
			const type = String(await admin.send("TYPE", [key]));
			if (type === "hash") return { kind: "hash" as const, name, value: await admin.hgetall(key) };
			if (type === "zset") {
				const members = (await admin.send("ZRANGE", [key, "0", "-1"])) as string[];
				// Every member scores 0: the score range [0, 0] holds them all.
				expect(await admin.send("ZRANGEBYSCORE", [key, "0", "0"])).toEqual(members);
				return { kind: "set" as const, name, value: members };
			}
			if (name.startsWith("file:")) return { kind: "file" as const, name, value: await admin.get(key) };
			return { kind: "string" as const, name, value: await admin.get(key) };
		}),
	);
	for (const entry of entries) {
		if (entry.kind === "hash") rows.hashes[entry.name] = entry.value;
		else if (entry.kind === "set") rows.sets[entry.name] = entry.value;
		else if (entry.kind === "file") rows.files[entry.name.slice("file:".length)] = entry.value;
		else rows.strings[entry.name] = entry.value;
	}
	return rows;
}

/** `rows` without any row of `paths`, or a set or hash left empty. */
function withoutPaths(rows: PrefixRows, paths: readonly string[]): PrefixRows {
	const drop = new Set(paths);
	const hashes: PrefixRows["hashes"] = {};
	for (const [name, fields] of Object.entries(rows.hashes)) {
		const left = Object.entries(fields).filter(([path]) => !drop.has(path));
		if (left.length > 0) hashes[name] = Object.fromEntries(left);
	}
	const sets: PrefixRows["sets"] = {};
	for (const [name, members] of Object.entries(rows.sets)) {
		const left = members.filter(member => !drop.has(member));
		if (left.length > 0) sets[name] = left;
	}
	const files = Object.fromEntries(Object.entries(rows.files).filter(([path]) => !drop.has(path)));
	return { files, hashes, sets, strings: rows.strings };
}

interface PathRows {
	body: string | null;
	title: string | null;
	size: string | null;
	mtime: boolean;
	listed: boolean;
}

/** Each path's rows: its body, title and size rows, whether it has an mtime, and whether the path set lists it. */
function rowsAt(rows: PrefixRows, paths: readonly string[]): Record<string, PathRows> {
	return Object.fromEntries(
		paths.map(path => [
			path,
			{
				body: rows.files[path] ?? null,
				title: rows.hashes.title?.[path] ?? null,
				size: rows.hashes.sizes?.[path] ?? null,
				mtime: path in (rows.hashes.meta ?? {}),
				listed: rows.sets.paths?.includes(path) ?? false,
			},
		]),
	);
}

// On Redis 6 a removal grant is proved by removing a field or member that a read showed absent. The name tried
// first is `<mark key>:permission-probe`, and it takes another "." while a read shows it taken (see
// permissionChecks). Those names are ordinary session paths here: real sessions stored at the first two keep every
// row, while a user that may ZSCORE only the path set, and ZREM it only for an operation that removes a member,
// writes, moves or deletes another session.
for (const operation of ["write", "move", "remove"] as const) {
	it.skipIf(!endpoint)(
		`a ${operation} steps past real sessions at its permission-probe names and keeps every other row`,
		async () => {
			const admin = new RedisClient(endpoint!);
			// An absolute prefix makes each probe name an absolute session path.
			const prefix = `/omp-test/probe-collision-${operation}/${crypto.randomUUID()}/`;
			const probe = `${prefix}path-index:permission-probe`;
			const neighbors = [probe, `${probe}.`];
			const target = `${prefix}target.jsonl`;
			// The write leaves `other` alone, the move replaces it, and the delete removes it as the target's artifact.
			const other = operation === "remove" ? `${prefix}target/artifact.jsonl` : `${prefix}other.jsonl`;
			const touched = operation === "write" ? [target] : [target, other];
			const rewritten = sessionBody(3, "rewritten");
			const limited = await limitedUser(admin, prefix, [
				"-zscore",
				`+zscore|${prefix}paths`,
				"-zrem",
				...(operation === "write" ? [] : [`+zrem|${prefix}paths`]),
			]);
			try {
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				const seed = await RedisSessionStorage.create({ client: admin, prefix });
				for (const [n, path] of neighbors.entries()) {
					await seed.writeText(path, sessionBody(1, `neighbor ${n}`));
					await seed.updateSessionTitle(path, {
						title: `Neighbor ${n}`,
						source: "user",
						updatedAt: `2026-12-06T00:00:0${n}.000Z`,
					});
				}
				await seed.writeText(target, sessionBody(1, "target"));
				await seed.writeText(other, sessionBody(2, "other"));
				const before = await prefixRows(admin, prefix);
				// Each probe of a hash field and of a path-set member meets a real row.
				for (const path of neighbors) {
					for (const hash of ["meta", "title", "sizes"]) expect(before.hashes[hash]?.[path]).toBeDefined();
					expect(before.sets.paths).toContain(path);
				}
				const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
				if (operation === "write") await storage.writeText(target, rewritten);
				else if (operation === "move") await storage.rename(target, other);
				else await storage.deleteSessionWithArtifacts(target);
				await storage.drain();
				const after = await prefixRows(admin, prefix);
				expect(withoutPaths(after, touched)).toEqual(withoutPaths(before, touched));
				const gone = { body: null, title: null, size: null, mtime: false, listed: false };
				const live = { title: null, mtime: true, listed: true };
				const moved = before.files[target]!;
				expect(rowsAt(after, touched)).toEqual(
					operation === "write"
						? { [target]: { ...live, body: rewritten, size: String(Buffer.byteLength(rewritten)) } }
						: operation === "move"
							? {
									[target]: gone,
									[other]: { ...live, body: moved, size: String(Buffer.byteLength(moved)) },
								}
							: { [target]: gone, [other]: gone },
				);
				console.log(
					"REDIS_PROBE_COLLISION",
					JSON.stringify({
						operation,
						neighbors,
						touched,
						before: rowsAt(before, [...neighbors, ...touched]),
						after: rowsAt(after, [...neighbors, ...touched]),
					}),
				);
			} finally {
				await limited.close();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

// The unmarked prefix keeps the base's partial writes and atomic-write read-back.
// The same actual-key denials on an enabled prefix must leave the whole prefix unchanged.
const legacyMetadataCases = [
	["write", "meta"],
	["write", "title"],
	["rewrite", "meta"],
	["rewrite", "title"],
	["append-existing", "meta"],
	["append-missing", "meta"],
	["title", "title"],
	["move", "meta"],
	["move", "title"],
] as const;

for (const [operation, profile] of legacyMetadataCases) {
	for (const enabled of [false, true]) {
		it.skipIf(!endpoint)(
			`${operation}/${profile}: an ${enabled ? "enabled prefix refuses before writes" : "unmarked prefix keeps the base's metadata failure order"}`,
			async () => {
				const admin = new RedisClient(endpoint!);
				const prefix = `omp-test:legacy-${operation}-${profile}:${crypto.randomUUID()}:`;
				const path = "/sessions/actual/current.jsonl";
				const destination = "/sessions/actual/moved.jsonl";
				const neighbor = "/sessions/actual/neighbor.jsonl";
				const originalTitle = { title: "Original", source: "user" as const, updatedAt: "2026-01-01" };
				const replacementTitle = { title: "Replacement", source: "user" as const, updatedAt: "2026-01-02" };
				const original = `${serializeTitleSlot(originalTitle)}${sessionBody(1, "stored")}`;
				const replacement = `${serializeTitleSlot(replacementTitle)}${sessionBody(2, "replacement")}`;
				const line = operation === "append-missing" ? header(2) : '{"type":"custom","text":"appended"}\n';
				const limited = await limitedUser(admin, prefix, [
					"-hset",
					`+hset|${prefix}path-index`,
					`+hset|${prefix}sizes`,
					...(profile === "title" ? [`+hset|${prefix}meta`] : []),
				]);
				try {
					const seed = await RedisSessionStorage.create({ client: admin, prefix });
					await seed.writeText(neighbor, header(3));
					if (operation !== "append-missing") {
						await seed.writeText(path, original);
						await admin.hset(`${prefix}meta`, path, "1");
					} else {
						await admin.hset(`${prefix}title`, path, JSON.stringify(originalTitle));
					}
					if (enabled) await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
					let failedScripts = 0;
					const client = new Proxy(limited.client, {
						get(target, property) {
							if (property === "send")
								return async (command: string, args: string[]) => {
									try {
										return await target.send(command, args);
									} catch (error) {
										if (command === "EVAL") failedScripts++;
										throw error;
									}
								};
							const value = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					}) as RedisSessionStorageClient;
					const storage = await RedisSessionStorage.create({ client, prefix });
					await storage.load({ paths: [path, destination] });
					const before = await snapshot(admin, prefix);
					const expectedMeta = { ...(await admin.hgetall(`${prefix}meta`)) };
					const expectedTitle = { ...(await admin.hgetall(`${prefix}title`)) };
					const failure = await (async () => {
						switch (operation) {
							case "write":
								await storage.writeText(path, replacement);
								break;
							case "rewrite":
								await storage.writeLinesAtomic(path, [replacement]);
								break;
							case "append-existing":
							case "append-missing": {
								const writer = storage.openWriter(path);
								try {
									await writer.append(line);
								} finally {
									await writer.close().catch(() => undefined);
								}
								break;
							}
							case "title":
								await storage.updateSessionTitle(path, replacementTitle);
								break;
							case "move":
								await storage.rename(path, destination);
								break;
						}
					})().then(
						() => undefined,
						(error: unknown) => error as Error,
					);
					await storage.drain().catch(() => undefined);
					// A rewrite on an unmarked prefix whose bytes landed fulfills after its failed script's read-back.
					if (!enabled && operation === "rewrite") expect(failure).toBeUndefined();
					else expect(failure?.message).toMatch(refusal);
					expect(failedScripts).toBe(1);
					if (enabled) {
						expect(await snapshot(admin, prefix)).toEqual(before);
						return;
					}
					const expected = { ...before };
					const stringRow = (value: string) => ({ type: "string", value, persistent: true });
					if (operation === "move") {
						delete expected[`${prefix}file:${path}`];
						expected[`${prefix}file:${destination}`] = stringRow(original);
						delete expectedMeta[path];
						if (profile === "title") delete expectedTitle[path];
					} else if (operation === "write" || operation === "rewrite") {
						expected[`${prefix}file:${path}`] = stringRow(replacement);
					} else if (operation.startsWith("append")) {
						expected[`${prefix}file:${path}`] = stringRow(
							operation === "append-missing" ? line : original + line,
						);
						if (operation === "append-missing") delete expectedTitle[path];
					}
					if (profile === "title") {
						const writtenPath = operation === "move" ? destination : path;
						const mtime = await admin.hget(`${prefix}meta`, writtenPath);
						// A move keeps the source's stored time (the seeded "1", as IndexedSessionStorage's rename passes the
						// entry's own time); every other operation stamps a new one.
						if (operation === "move") expect(mtime).toBe("1");
						else expect(Number(mtime)).toBeGreaterThan(1);
						expectedMeta[writtenPath] = mtime!;
					}
					for (const [name, fields] of [
						["meta", expectedMeta],
						["title", expectedTitle],
					] as const) {
						if (Object.keys(fields).length === 0) delete expected[`${prefix}${name}`];
						else {
							expected[`${prefix}${name}`] = {
								type: "hash",
								value: Object.entries(fields).sort(),
								persistent: true,
							};
						}
					}
					// Every neighbor row stays exactly as it was, including on a partial move.
					expect(await snapshot(admin, prefix)).toEqual(expected);
				} finally {
					await limited.close();
					await cleanup(admin, prefix);
				}
			},
			60_000,
		);
	}
}

for (const fault of ["hget-denied", "wrongtype"] as const) {
	for (const enabled of [false, true]) {
		it.skipIf(!endpoint)(
			`an existing-file append with title ${fault} ${enabled ? "refuses before changing an enabled prefix" : "succeeds, closes and drains on an unmarked prefix"}`,
			async () => {
				const admin = new RedisClient(endpoint!);
				const prefix = `omp-test:legacy-append-title:${crypto.randomUUID()}:`;
				const path = "/sessions/actual/current.jsonl";
				const original = sessionBody(1, "stored");
				const line = '{"type":"custom","text":"appended"}\n';
				const limited = await limitedUser(
					admin,
					prefix,
					fault === "hget-denied" ? ["-hget", ...["meta", "sizes"].map(key => `+hget|${prefix}${key}`)] : [],
				);
				try {
					const seed = await RedisSessionStorage.create({ client: admin, prefix });
					await seed.writeText(path, original);
					await admin.hset(`${prefix}meta`, path, "1");
					await admin.hset(`${prefix}title`, path, JSON.stringify({ title: "Kept", updatedAt: "t1" }));
					if (enabled) await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
					if (fault === "wrongtype") await admin.set(`${prefix}title`, "not a hash");
					const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
					await storage.load({ paths: [path] });
					const before = await snapshot(admin, prefix);
					const writer = storage.openWriter(path);
					if (enabled) {
						await expect(writer.append(line)).rejects.toThrow(fault === "wrongtype" ? /WRONGTYPE/ : refusal);
						await writer.close().catch(() => undefined);
						await storage.drain().catch(() => undefined);
						expect(await snapshot(admin, prefix)).toEqual(before);
					} else {
						await writer.append(line);
						await writer.close();
						await storage.drain();
						const mtime = await admin.hget(`${prefix}meta`, path);
						expect(Number(mtime)).toBeGreaterThan(1);
						const expected = { ...before };
						expected[`${prefix}file:${path}`] = { type: "string", value: original + line, persistent: true };
						expected[`${prefix}meta`] = { type: "hash", value: [[path, mtime]], persistent: true };
						expect(await snapshot(admin, prefix)).toEqual(expected);
					}
				} finally {
					await limited.close();
					await cleanup(admin, prefix);
				}
			},
			60_000,
		);
	}
}

for (const enabled of [false, true]) {
	it.skipIf(!endpoint)(
		`an unlink denied metadata HDEL ${enabled ? "leaves an enabled prefix unchanged" : "keeps the base's file deletion on an unmarked prefix"}`,
		async () => {
			const admin = new RedisClient(endpoint!);
			const prefix = `omp-test:legacy-unlink:${crypto.randomUUID()}:`;
			const path = "/sessions/actual/current.jsonl";
			const limited = await limitedUser(admin, prefix, ["-hdel"]);
			try {
				const seed = await RedisSessionStorage.create({ client: admin, prefix });
				await seed.writeText(path, header(1));
				if (enabled) await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
				await storage.load({ paths: [path] });
				const before = await snapshot(admin, prefix);
				await expect(storage.unlink(path)).rejects.toThrow(refusal);
				await storage.drain().catch(() => undefined);
				const expected = { ...before };
				if (!enabled) delete expected[`${prefix}file:${path}`];
				expect(await snapshot(admin, prefix)).toEqual(expected);
			} finally {
				await limited.close();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

/** The stored files that the path set lacks, or that have no size row equal to their length. */
async function outsideIndex(admin: RedisClient, prefix: string): Promise<string[]> {
	const rows = await prefixRows(admin, prefix);
	return Object.entries(rows.files)
		.filter(
			([path, body]) =>
				!rows.sets.paths?.includes(path) || rows.hashes.sizes?.[path] !== String(Buffer.byteLength(body ?? "")),
		)
		.map(([path]) => path);
}

it.skipIf(!endpoint)(
	"scripts refuse before they change anything: a hash of another type, and a write or delete the user may not run",
	async () => {
		const admin = new RedisClient(endpoint!);
		const prefix = `omp-test:refused-scripts:${crypto.randomUUID()}:`;
		const file = "/sessions/actual/current.jsonl";
		const limited = await limitedUser(admin, prefix, ["-zadd", "-hdel"]);
		try {
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const storage = await RedisSessionStorage.create({ client: admin, prefix });
			await storage.load({ paths: [file] });
			// The meta hash holds a string: the first append fails at its read of it, before its APPEND.
			await admin.set(`${prefix}meta`, "not a hash");
			const empty = await snapshot(admin, prefix);
			const writer = storage.openWriter(file);
			await expect(writer.append(header(1))).rejects.toThrow(/WRONGTYPE/);
			await writer.close().catch(() => undefined);
			await storage.drain().catch(() => undefined);
			expect(await snapshot(admin, prefix)).toEqual(empty);
			await admin.del(`${prefix}meta`);
			await storage.writeText(file, sessionBody(1, "kept"));
			await storage.drain();
			// A user that may not run ZADD or HDEL: a write that would add the path, and a delete that would drop the
			// file's metadata, are refused whole.
			const before = await snapshot(admin, prefix);
			const refused = await RedisSessionStorage.create({ client: limited.client, prefix });
			await expect(refused.writeText("/sessions/actual/other.jsonl", header(2))).rejects.toThrow(refusal);
			await expect(refused.unlink(file)).rejects.toThrow(refusal);
			await refused.drain().catch(() => undefined);
			expect(await snapshot(admin, prefix)).toEqual(before);
		} finally {
			await limited.close();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

it.skipIf(!endpoint)(
	"a script that fails at a write its user may not run changes nothing on an enabled prefix, and every stored file keeps its member and size",
	async () => {
		const admin = new RedisClient(endpoint!);
		const [first, second, absent, present, free] = ["first", "second", "absent", "present", "free"].map(
			name => `/sessions/actual/${name}.jsonl`,
		);
		const append = async (storage: RedisSessionStorage, path: string, line: string): Promise<void> => {
			const writer = storage.openWriter(path);
			try {
				await writer.append(line);
			} finally {
				await writer.close().catch(() => undefined);
			}
		};
		const operations: Record<string, (storage: RedisSessionStorage) => Promise<unknown>> = {
			write: storage => storage.writeText(first, sessionBody(2, "b")),
			rewrite: storage => storage.writeLinesAtomic(first, [header(3), '{"type":"custom","text":"c"}\n']),
			appendToAbsent: storage => append(storage, absent, header(3)),
			appendToPresent: storage => append(storage, present, '{"type":"custom","text":"more"}\n'),
			move: storage => storage.rename(first, free),
			replacingMove: storage => storage.rename(second, first),
			unlink: storage => storage.unlink(first),
			deleteWithArtifacts: storage => storage.deleteSessionWithArtifacts(first),
		};
		const commands = ["set", "append", "rename", "hset", "hdel", "zadd", "zrem", "del"];
		const failures: string[] = [];
		const refused = new Set<string>();
		try {
			for (const [name, operation] of Object.entries(operations)) {
				for (const command of commands) {
					const prefix = `omp-test:refused-command:${crypto.randomUUID()}:`;
					const limited = await limitedUser(admin, prefix, [`-${command}`]);
					try {
						const seed = await RedisSessionStorage.create({ client: admin, prefix });
						await seed.writeText(first, sessionBody(1, "a"));
						await seed.writeText(first.replace(".jsonl", "/Sub.jsonl"), sessionBody(4, "sub"));
						await seed.writeText(second, sessionBody(2, "second"));
						await seed.writeText(present, header(5));
						await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
						const before = await snapshot(admin, prefix);
						const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
						await storage.load({ paths: [absent, present] });
						const failed = await operation(storage).then(
							() => false,
							error => {
								expect(String(error)).toMatch(refusal);
								return true;
							},
						);
						await storage.drain().catch(() => undefined);
						if (failed) refused.add(name);
						if (failed && !Bun.deepEquals(await snapshot(admin, prefix), before)) {
							failures.push(`${name} -${command}: changed keys`);
						}
						const outside = await outsideIndex(admin, prefix);
						if (outside.length > 0) failures.push(`${name} -${command}: outside the index: ${outside}`);
					} finally {
						await limited.close();
						const keys = (await admin.send("KEYS", [`${prefix}*`])) as string[];
						if (keys.length > 0) await admin.send("DEL", keys);
					}
				}
			}
		} finally {
			admin.close();
		}
		expect({ failures, refused: [...refused] }).toEqual({ failures: [], refused: Object.keys(operations) });
	},
	300_000,
);
