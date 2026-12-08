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
	const keys = ((await admin.send("KEYS", [`${prefix}*`])) as string[])
		.filter(key => !key.startsWith(`${prefix}staging:`))
		.sort();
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
		`a refused ${command.toUpperCase()} on the actual per-id key changes no key or index`,
		async () => {
			const admin = new RedisClient(endpoint!);
			const prefix = `omp-test:per-id-${command}:${crypto.randomUUID()}:`;
			const path = "/sessions/actual/current.jsonl";
			const denied = `${prefix}id:${id(command === "zadd" ? 2 : 1)}`;
			const limited = await limitedUser(admin, prefix, [
				`-${command}`,
				`+${command}|${prefix}paths`,
				`+${command}|${prefix}id:`,
				`+${command}|${prefix}id:unused`,
			]);
			try {
				const seed = await RedisSessionStorage.create({ client: admin, prefix });
				await seed.writeText(path, header(1));
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
				const before = await snapshot(admin, prefix);
				await expect(storage.writeText(path, header(2))).rejects.toThrow(refusal);
				await storage.drain().catch(() => undefined);
				expect(await snapshot(admin, prefix)).toEqual(before);
				expect(await admin.get(`${prefix}file:${path}`)).toBe(header(1));
				console.log("REDIS_ACTUAL_PER_ID_REFUSAL", JSON.stringify({ command, denied }));
			} finally {
				await limited.close();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

for (const oldId of [false, true]) {
	it.skipIf(!endpoint)(
		`a wrong-type ${oldId ? "old" : "new"} per-id key is refused before file publication`,
		async () => {
			const admin = new RedisClient(endpoint!);
			const prefix = `omp-test:per-id-type:${crypto.randomUUID()}:`;
			const path = "/sessions/actual/current.jsonl";
			try {
				const storage = await RedisSessionStorage.create({ client: admin, prefix });
				await storage.writeText(path, header(1));
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				await admin.set(`${prefix}id:${id(oldId ? 1 : 2)}`, "wrong type");
				const before = await snapshot(admin, prefix);
				await expect(storage.writeText(path, header(2))).rejects.toThrow(/WRONGTYPE/);
				expect(await snapshot(admin, prefix)).toEqual(before);
			} finally {
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

it.skipIf(!endpoint)(
	"a new-header append with first-argument grants needs no SET, DEL, RENAME or removal grants",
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
			`+zadd|${prefix}id:${id(1)}`,
			`+zadd|${prefix}id:`,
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
			expect(await admin.send("ZRANGE", [`${prefix}id:${id(1)}`, "0", "-1"])).toEqual([path]);
			const score = await admin.send("ZSCORE", [`${prefix}id:${id(1)}`, path]);
			expect(score).not.toBeNull();
			expect(Number(score)).toBe(0);
			expect(await admin.hget(`${prefix}ids`, path)).toBe(id(1));
			expect(await admin.hget(`${prefix}sizes`, path)).toBe(String(Buffer.byteLength(header(1))));
		} finally {
			await limited.close();
			await cleanup(admin, prefix);
		}
	},
	60_000,
);

for (const expiringDestination of [false, true]) {
	it.skipIf(!endpoint)(
		`a refused staged PERSIST preserves an ${expiringDestination ? "expiring" : "absent"} destination and every index`,
		async () => {
			const admin = new RedisClient(endpoint!);
			const prefix = `omp-test:staged-persist:${crypto.randomUUID()}:`;
			const path = "/sessions/actual/staged.jsonl";
			const limited = await limitedUser(admin, prefix, ["-persist", `+persist|${prefix}unrelated`]);
			try {
				const seed = await RedisSessionStorage.create({ client: admin, prefix });
				if (expiringDestination) await seed.writeText(path, header(1));
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				if (expiringDestination) await admin.send("PEXPIRE", [`${prefix}file:${path}`, "3600000"]);
				const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
				const before = await snapshot(admin, prefix);
				await expect(storage.writeLinesAtomic(path, [header(2)])).rejects.toThrow(refusal);
				expect(await snapshot(admin, prefix)).toEqual(before);
			} finally {
				await limited.close();
				await cleanup(admin, prefix);
			}
		},
		60_000,
	);
}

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
				"-persist",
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
					expect(await admin.hgetall(`${prefix}ids`)).toEqual({ [neighbor]: id(2) });
					expect(await admin.send("ZRANGE", [`${prefix}id:`, "0", "-1"])).toEqual([id(2)]);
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

/** `rows` without any row of `paths`, a set or hash left empty, or the id order (its members are ids, not paths). */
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
		if (name !== "id:" && left.length > 0) sets[name] = left;
	}
	const files = Object.fromEntries(Object.entries(rows.files).filter(([path]) => !drop.has(path)));
	return { files, hashes, sets, strings: rows.strings };
}

interface PathRows {
	body: string | null;
	title: string | null;
	id: string | null;
	size: string | null;
	mtime: boolean;
	generation: boolean;
	listed: boolean;
	idListed: boolean;
}

/** Each path's rows: its body, title, id and size rows, whether it has an mtime and a generation, and which sets list it. */
function rowsAt(rows: PrefixRows, paths: readonly string[]): Record<string, PathRows> {
	return Object.fromEntries(
		paths.map(path => {
			const sessionId = rows.hashes.ids?.[path] ?? null;
			return [
				path,
				{
					body: rows.files[path] ?? null,
					title: rows.hashes.title?.[path] ?? null,
					id: sessionId,
					size: rows.hashes.sizes?.[path] ?? null,
					mtime: path in (rows.hashes.meta ?? {}),
					generation: path in (rows.hashes.generation ?? {}),
					listed: rows.sets.paths?.includes(path) ?? false,
					idListed: sessionId !== null && (rows.sets[`id:${sessionId}`]?.includes(path) ?? false),
				},
			];
		}),
	);
}

// On Redis 6 a removal grant is proved by removing a field or member that a read showed absent. The name tried
// first is `<mark key>:permission-probe`, and it takes another "." while a read shows it taken (see idRows). Those
// names are ordinary session paths here: real sessions stored at the first two keep every row, while a user that
// may not ZSCORE any per-id key, and may ZREM only the sorted sets the operation removes a member from, writes,
// moves or deletes another session. The write takes the target out of the neighbors' id set; the move and the
// delete also empty another id's set, so the id order loses that id.
for (const operation of ["write", "move", "remove"] as const) {
	it.skipIf(!endpoint)(
		`a ${operation} denied per-id ZSCORE steps past real sessions at its permission-probe names and keeps every other row`,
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
			const shared = id(1);
			const alone = id(2);
			const rewritten = sessionBody(3, "rewritten");
			// The sorted sets the operation removes a member from: the only keys its user may ZREM.
			const shrunk = operation === "write" ? [`id:${shared}`] : ["paths", "id:", `id:${shared}`, `id:${alone}`];
			const limited = await limitedUser(admin, prefix, [
				"-zscore",
				`+zscore|${prefix}paths`,
				`+zscore|${prefix}id:`,
				"-zrem",
				...shrunk.map(key => `+zrem|${prefix}${key}`),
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
				// Each probe of a hash field, of a path-set member and of a member of the shared id's set meets a real row.
				for (const path of neighbors) {
					for (const hash of ["meta", "title", "generation", "sizes", "ids"]) {
						expect(before.hashes[hash]?.[path]).toBeDefined();
					}
					expect(before.sets.paths).toContain(path);
					expect(before.sets[`id:${shared}`]).toContain(path);
				}
				const storage = await RedisSessionStorage.create({ client: limited.client, prefix });
				if (operation === "write") await storage.writeText(target, rewritten);
				else if (operation === "move") await storage.rename(target, other);
				else await storage.deleteSessionWithArtifacts(target);
				await storage.drain();
				const after = await prefixRows(admin, prefix);
				expect(withoutPaths(after, touched)).toEqual(withoutPaths(before, touched));
				const gone = {
					body: null,
					title: null,
					id: null,
					size: null,
					mtime: false,
					generation: false,
					listed: false,
					idListed: false,
				};
				const live = { title: null, mtime: true, generation: true, listed: true, idListed: true };
				const moved = before.files[target]!;
				expect(rowsAt(after, touched)).toEqual(
					operation === "write"
						? {
								[target]: { ...live, body: rewritten, id: id(3), size: String(Buffer.byteLength(rewritten)) },
							}
						: operation === "move"
							? {
									[target]: gone,
									[other]: { ...live, body: moved, id: shared, size: String(Buffer.byteLength(moved)) },
								}
							: { [target]: gone, [other]: gone },
				);
				// The id order lists exactly the ids whose sets still hold a path.
				const listed = Object.keys(after.sets)
					.filter(name => name.startsWith("id:") && name !== "id:")
					.map(name => name.slice("id:".length));
				expect(after.sets["id:"]).toEqual(listed.toSorted());
				expect(after.sets["id:"]).toEqual(operation === "write" ? [shared, alone, id(3)] : [shared]);
				const reader = await RedisSessionStorage.create({ client: admin, prefix });
				expect((await reader.findPathsById(shared))?.map(row => row.path).toSorted()).toEqual(
					(operation === "move" ? [...neighbors, other] : neighbors).toSorted(),
				);
				console.log(
					"REDIS_PROBE_COLLISION",
					JSON.stringify({
						operation,
						neighbors,
						touched,
						shrunk,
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
	["staged", "meta"],
	["staged", "title"],
	["append-existing", "meta"],
	["append-existing", "title"],
	["append-missing", "meta"],
	["append-missing", "title"],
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
						await admin.hset(`${prefix}generation`, path, "original-token 1");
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
							case "staged":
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
					// A staged legacy write whose bytes landed fulfills after its failed script's read-back.
					if (!enabled && operation === "staged") expect(failure).toBeUndefined();
					else expect(failure?.message).toMatch(refusal);
					expect(failedScripts).toBe(1);
					expect(await admin.send("KEYS", [`${prefix}staging:*`])).toEqual([]);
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
					} else if (operation === "write" || operation === "staged") {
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
					// The generation and every neighbor row stay exactly as they were, including on a partial move.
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
					fault === "hget-denied"
						? ["-hget", ...["meta", "generation", "ids", "sizes"].map(key => `+hget|${prefix}${key}`)]
						: [],
				);
				try {
					const seed = await RedisSessionStorage.create({ client: admin, prefix });
					await seed.writeText(path, original);
					await admin.hset(`${prefix}meta`, path, "1");
					await admin.hset(`${prefix}generation`, path, "original-token 1");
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
						for (const [name, value] of [
							["meta", mtime],
							["generation", `original-token ${mtime}`],
						]) {
							expected[`${prefix}${name}`] = { type: "hash", value: [[path, value]], persistent: true };
						}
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
