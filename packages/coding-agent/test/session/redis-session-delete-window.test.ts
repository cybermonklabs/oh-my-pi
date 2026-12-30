import { afterAll, expect, it } from "bun:test";
import { RedisClient } from "bun";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	cleanupRedisPrefix,
	createRedisUserClient,
	redisBaseKeyRules,
	redisCommandStats,
	redisKeyState as keyState,
	type RedisStoredKey as StoredKey,
	startPrivateRedis,
} from "../helpers/redis-session-fixture";

/**
 * Every row here counts what `INFO commandstats` holds: each asks that a delete step ran no SCAN, or
 * that every SCAN in a delete came from the deleting client. Those counters are the server's, and they
 * hold the calls a script makes, which a client-side count cannot see — so the rows run on a server of
 * this process's own, never on a shared one, where another test chunk's SCAN lands in the window.
 * {@link startPrivateRedis} starts it whenever a shared Redis is configured, or fails the file.
 */
const PRIVATE = await startPrivateRedis(process.env.OMP_TEST_REDIS_URL);
afterAll(() => PRIVATE?.stop());
const URL = PRIVATE?.url;
const PARENT = "/s/p.jsonl";
const DIRECTORY = "/s/p/";
const LATE = `${DIRECTORY}Late*[x].jsonl`;
const CAPTURED = [PARENT, LATE].sort();
const SIBLING = "/s/p-sibling.jsonl";
const OUTSIDE = "/s/outside.jsonl";
const CREATED = `${DIRECTORY}Created.jsonl`;
const RENAMED = `${DIRECTORY}Renamed.jsonl`;
const INCOMING = `${DIRECTORY}Incoming.jsonl`;
const RACES = ["create-child", "append-discovered", "rename-discovered", "rename-into-directory"] as const;
type Race = (typeof RACES)[number];
type Mode = "disabled" | "filling" | "enabled";

async function scanCalls(admin: RedisClient): Promise<number> {
	return (await redisCommandStats(admin)).scan ?? 0;
}

interface CommandCall {
	command: string;
	args: unknown[];
}

interface RemoveCall {
	keys: string[];
	paths: string[];
	before: StoredKey[];
	scans: number;
	reply?: unknown;
	error?: string;
	discovery: boolean;
	unchanged: boolean;
}

interface CapturedDeleteWorld {
	admin: RedisClient;
	prefix: string;
	storage: RedisSessionStorage;
	calls: RemoveCall[];
	trace: CommandCall[];
}

/**
 * Real stores and real operator state. Disabled/filling cases keep the public scoped refresh.
 * Enabled discovery cases hold an actual read-only reply from an intentionally stale deleting view.
 */
async function world(mode: Mode, narrow: boolean, incoming = false) {
	const admin = new RedisClient(URL!);
	const peerClient = new RedisClient(URL!);
	const operatorClient = new RedisClient(URL!);
	const prefix = `omp-test:delete-window:${crypto.randomUUID()}:`;
	const cleanup = new AsyncDisposableStack();
	cleanup.defer(() => cleanupRedisPrefix(admin, prefix));
	cleanup.defer(() => peerClient.close());
	cleanup.defer(() => operatorClient.close());
	try {
		let deleterClient: RedisClient;
		if (narrow) {
			if (mode !== "disabled") throw new Error("A filling or enabled prefix requires every writer's index grants");
			const limited = await createRedisUserClient(admin, [...redisBaseKeyRules(prefix), "+@all"], URL!);
			cleanup.defer(() => limited.drop());
			deleterClient = limited.client;
		} else {
			deleterClient = new RedisClient(URL!);
			cleanup.defer(() => deleterClient.close());
		}
		const calls: RemoveCall[] = [];
		const trace: CommandCall[] = [];
		const gate: {
			beforeRemove?: (paths: string[]) => Promise<void>;
			afterDiscovery?: (paths: string[]) => Promise<void>;
		} = {};
		const observed = new Proxy(deleterClient, {
			get(target, property) {
				if (property === "send")
					return async (command: string, args: string[]) => {
						trace.push({
							command: command === "EVAL" ? args[0].split("\n")[0].slice(3) : command.toLowerCase(),
							args: command === "EVAL" ? args.slice(1) : args,
						});
						if (command !== "EVAL" || !args[0].startsWith("-- OMP_REMOVE\n")) return target.send(command, args);
						const paths = args.slice(2 + Number(args[1]) + 4);
						await gate.beforeRemove?.(paths);
						const before = await keyState(admin, prefix);
						const call: RemoveCall = {
							keys: args.slice(2, 2 + Number(args[1])),
							paths,
							before,
							scans: 0,
							discovery: false,
							unchanged: false,
						};
						calls.push(call);
						let reply: unknown;
						const beforeScans = await scanCalls(admin);
						try {
							reply = await target.send(command, args);
							call.reply = reply;
						} catch (error) {
							call.error = (error as Error).message;
							expect(await keyState(admin, prefix)).toEqual(before);
							call.unchanged = true;
							throw error;
						} finally {
							call.scans = (await scanCalls(admin)) - beforeScans;
						}
						const after = await keyState(admin, prefix);
						call.unchanged = JSON.stringify(after) === JSON.stringify(before);
						call.discovery = Array.isArray(reply) && Number(reply[0]) === 0 && Array.isArray(reply[1]);
						if (call.discovery) {
							expect(after).toEqual(before);
							await gate.afterDiscovery?.((reply as [number, string[]])[1]);
						}
						return reply;
					};
				const value = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					trace.push({ command: String(property).toLowerCase(), args });
					return value.apply(target, args);
				};
			},
		}) as RedisSessionStorageClient;
		const storage = await RedisSessionStorage.create({ client: observed, prefix });
		const peer = await RedisSessionStorage.create({ client: peerClient, prefix });
		await storage.refresh();
		await peer.refresh();
		await storage.writeText(PARENT, "parent\n");
		await peer.writeText(LATE, "late\n");
		await peer.writeText(SIBLING, "sibling\n");
		if (incoming) await peer.writeText(OUTSIDE, "outside € 😀\n");
		await storage.drain();
		await peer.drain();
		// Only the enabled discovery/race cases deliberately bypass refresh to keep their stale view.
		if (mode === "enabled") storage.refresh = async () => {};
		const release = Promise.withResolvers<void>();
		let filling: Promise<void> | undefined;
		cleanup.defer(async () => {
			release.resolve();
			await filling;
		});
		if (mode === "filling") {
			const held = Promise.withResolvers<void>();
			const operator = new Proxy(operatorClient, {
				get(target, property) {
					if (property === "send")
						return async (command: string, args: string[]) => {
							const reply = await target.send(command, args);
							if (command === "EVAL" && args[0].startsWith("-- OMP_ENABLE_INDEX\n")) {
								expect(String(reply)).toMatch(/^filling:/);
								held.resolve();
								await release.promise;
							}
							return reply;
						};
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as RedisSessionStorageClient;
			filling = RedisSessionStorage.enablePathIndex({ client: operator, prefix, scanCount: 1 });
			await Promise.race([
				held.promise,
				filling.then(() => {
					throw new Error("Fill did not reach its real gate");
				}),
			]);
		} else if (mode === "enabled") await RedisSessionStorage.enablePathIndex({ client: operatorClient, prefix });
		const mark = await admin.get(`${prefix}path-index`);
		expect(mark === null ? "disabled" : mark.startsWith("filling:") ? "filling" : "enabled").toBe(mode);
		const neighbor = await Promise.all(
			["meta", "title", "generation"].map(hash => admin.hget(`${prefix}${hash}`, SIBLING)),
		);
		return {
			admin,
			prefix,
			storage,
			peer,
			calls,
			gate,
			trace,
			neighbor,
			close: () => cleanup.disposeAsync(),
		};
	} catch (error) {
		await cleanup.disposeAsync();
		throw error;
	}
}

async function writerOperation(peer: RedisSessionStorage, race: Race): Promise<void> {
	if (race === "create-child") await peer.writeText(CREATED, "created € 😀\n");
	else if (race === "append-discovered") {
		const writer = peer.openWriter(LATE);
		try {
			await writer.append("appended € 😀\n");
		} finally {
			await writer.close();
		}
	} else if (race === "rename-discovered") await peer.rename(LATE, RENAMED);
	else await peer.rename(OUTSIDE, INCOMING);
	await peer.drain();
}

/**
 * The writer-before-delete outcome: successful operations leave only the neighbor, with exactly its base metadata.
 * Expected state is specified independently of the implementation under test.
 */
async function deleted(admin: RedisClient, prefix: string, neighbor: (string | null)[]): Promise<void> {
	const keys = ((await admin.send("KEYS", [`${prefix}file:*`])) as string[]).sort();
	expect(keys).toEqual([`${prefix}file:${SIBLING}`]);
	expect(await admin.get(keys[0])).toBe("sibling\n");
	expect(Object.keys(await admin.hgetall(`${prefix}meta`))).toEqual([SIBLING]);
	expect(await admin.hgetall(`${prefix}title`)).toEqual({});
	expect(Object.keys(await admin.hgetall(`${prefix}generation`))).toEqual([SIBLING]);
	expect(
		await Promise.all(["meta", "title", "generation"].map(hash => admin.hget(`${prefix}${hash}`, SIBLING))),
	).toEqual(neighbor);
	for (const hash of ["meta", "title", "generation", "ids", "sizes"]) {
		const rows = await admin.hgetall(`${prefix}${hash}`);
		for (const file of [PARENT, LATE, CREATED, RENAMED, INCOMING]) expect(rows[file]).toBeUndefined();
	}
	expect(await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])).toEqual([SIBLING]);
	expect(await admin.hgetall(`${prefix}sizes`)).toEqual({ [SIBLING]: String(Buffer.byteLength("sibling\n")) });
}

/** Remove the two captured files and their path-keyed rows; keep every other fixture byte and row. */
function withoutCapturedPaths(state: StoredKey[], prefix: string): StoredKey[] {
	const removed = new Set(CAPTURED);
	return state.flatMap(key => {
		if (key.key.startsWith(`${prefix}file:`) && removed.has(key.key.slice(`${prefix}file:`.length))) return [];
		let value: unknown[];
		if (key.type === "hash") {
			value = (key.value as [string, string][]).filter(([path]) => !removed.has(path));
		} else if (key.key === `${prefix}paths`) {
			const rows = key.value as unknown[];
			if (Array.isArray(rows[0])) {
				value = (rows as [string, unknown][]).filter(([path]) => !removed.has(path));
			} else {
				value = [];
				for (let i = 0; i < rows.length; i += 2) {
					if (!removed.has(rows[i] as string)) value.push(rows[i], rows[i + 1]);
				}
			}
		} else return [key];
		return value.length === 0 ? [] : [{ ...key, value }];
	});
}

function expectCapturedCalls(calls: RemoveCall[], prefix: string, narrow: boolean): void {
	expect(calls.filter(call => call.error)).toHaveLength(narrow ? 1 : 0);
	expect(calls.filter(call => !call.error)).toHaveLength(1);
	for (const call of calls) {
		expect(call.scans).toBe(0);
		expect(call.discovery).toBe(false);
		expect([...call.paths].sort()).toEqual(CAPTURED);
		expect(call.keys.filter(key => key.startsWith(`${prefix}file:`)).sort()).toEqual(
			CAPTURED.map(path => `${prefix}file:${path}`),
		);
		if (call.error) {
			expect(call.error).toMatch(/^NOPERM /);
			expect(call.unchanged).toBe(true);
		}
	}
}

async function runCapturedDelete(w: CapturedDeleteWorld, narrow: boolean) {
	w.trace.length = 0;
	const before = await scanCalls(w.admin);
	const result = await w.storage.deleteSessionWithArtifacts(PARENT).then(
		() => ({ status: "success" as const }),
		(error: unknown) => ({ status: "error" as const, message: (error as Error).message }),
	);
	const scans = (await scanCalls(w.admin)) - before;
	const clientScans = w.trace.filter(call => call.command === "scan").length;
	const after = await keyState(w.admin, w.prefix);
	expect(result).toEqual({ status: "success" });
	expectCapturedCalls(w.calls, w.prefix, narrow);
	expect(clientScans).toBeGreaterThan(0);
	expect(scans).toBe(clientScans);
	const beforeRemove = w.calls[0].before;
	expect(after).toEqual(withoutCapturedPaths(beforeRemove, w.prefix));
	return { result, scans, clientScans, beforeRemove, after };
}

for (const [mode, narrow] of [
	["disabled", false],
	["filling", false],
	["disabled", true],
] as const) {
	const label = `${mode}, ${narrow ? "base-key-only deleter" : "full grants"}`;
	// Without a done index the delete removes captured paths only.
	for (const race of ["stable", ...RACES] as const) {
		it.skipIf(!URL)(
			`directory delete ${label}: ${race} captured paths keep REMOVE free of SCAN while the public refresh scans`,
			async () => {
				const w = await world(mode, narrow, race === "rename-into-directory");
				try {
					let captured = false;
					let writerSucceeded = false;
					w.gate.beforeRemove = async paths => {
						if (captured) return;
						captured = true;
						expect([...paths].sort()).toEqual(CAPTURED);
						if (race !== "stable") {
							await writerOperation(w.peer, race);
							writerSucceeded = true;
						}
					};
					const { scans, clientScans, beforeRemove, after } = await runCapturedDelete(w, narrow);
					console.log(
						"REDIS_DELETE_CAPTURED",
						JSON.stringify({
							mode,
							narrow,
							race,
							writerSucceeded,
							calls: w.calls,
							trace: w.trace,
							scans,
							clientScans,
							beforeRemove,
							after,
						}),
					);
					expect(captured).toBe(true);
					expect(writerSucceeded).toBe(race !== "stable");
				} finally {
					await w.close();
				}
			},
			60_000,
		);
	}
	const changes = 6;
	it.skipIf(!URL)(
		`directory delete ${label}: ${changes} additions after capture survive without discovery or a retry-bound error`,
		async () => {
			const w = await world(mode, narrow);
			try {
				let writes = 0;
				w.gate.beforeRemove = async paths => {
					if (writes > 0) return;
					expect([...paths].sort()).toEqual(CAPTURED);
					for (; writes < changes; writes++) {
						await w.peer.writeText(`${DIRECTORY}change-${writes + 1}.jsonl`, `writer ${writes + 1} €\n`);
						await w.peer.drain();
					}
				};
				const {
					result,
					scans,
					clientScans,
					beforeRemove: latestWriter,
					after,
				} = await runCapturedDelete(w, narrow);
				console.log(
					"REDIS_DELETE_CAPTURED_BOUND",
					JSON.stringify({
						mode,
						narrow,
						changes,
						writes,
						result,
						calls: w.calls,
						trace: w.trace,
						scans,
						clientScans,
						latestWriter,
						after,
					}),
				);
				expect(writes).toBe(changes);
			} finally {
				await w.close();
			}
		},
		60_000,
	);
}

{
	const mode = "enabled";
	const narrow = false;
	const label = "enabled, full grants";
	for (const race of ["stable", ...RACES] as const) {
		it.skipIf(!URL)(
			`directory delete ${label}: ${race} between discovery and deletion has the base writer-before-delete outcome`,
			async () => {
				const w = await world(mode, narrow, race === "rename-into-directory");
				try {
					let writerSucceeded = false;
					w.gate.afterDiscovery = async paths => {
						if (race === "stable" || writerSucceeded) return;
						expect(paths).toContain(LATE);
						await writerOperation(w.peer, race);
						writerSucceeded = true;
					};
					const before = await scanCalls(w.admin);
					await w.storage.deleteSessionWithArtifacts(PARENT);
					const scans = (await scanCalls(w.admin)) - before;
					const after = await keyState(w.admin, w.prefix);
					console.log(
						"REDIS_DELETE_WINDOW",
						JSON.stringify({ mode, narrow, race, writerSucceeded, calls: w.calls, scans, after }),
					);
					if (race !== "stable") expect(writerSucceeded).toBe(true);
					expect(w.calls.filter(call => call.discovery).length).toBeGreaterThanOrEqual(1);
					expect(w.calls.filter(call => call.error)).toHaveLength(0);
					expect(w.calls.filter(call => !call.error && !call.discovery)).toHaveLength(1);
					expect(w.calls.filter(call => !call.error).length).toBeLessThanOrEqual(6);
					expect(scans).toBe(0);
					await deleted(w.admin, w.prefix, w.neighbor);
				} finally {
					await w.close();
				}
			},
			60_000,
		);
	}
	for (const changes of [5, 6]) {
		it.skipIf(!URL)(
			`directory delete ${label}: ${changes} consecutive discovery changes ${changes === 6 ? "return the named no-write error" : "allow the sixth script to delete"}`,
			async () => {
				const w = await world(mode, narrow);
				try {
					let writes = 0;
					const change = async () => {
						await w.peer.writeText(`${DIRECTORY}change-${++writes}.jsonl`, `writer ${writes} €\n`);
						await w.peer.drain();
					};
					await change();
					w.gate.afterDiscovery = async () => {
						if (writes < changes) await change();
					};
					const before = await scanCalls(w.admin);
					const result = await w.storage.deleteSessionWithArtifacts(PARENT).then(
						() => ({ status: "success" as const }),
						(error: unknown) => ({ status: "error" as const, message: (error as Error).message }),
					);
					const latestWriter = w.calls[w.calls.length - 1].before;
					const after = await keyState(w.admin, w.prefix);
					const scans = (await scanCalls(w.admin)) - before;
					console.log(
						"REDIS_DELETE_BOUND",
						JSON.stringify({ mode, narrow, changes, writes, result, calls: w.calls, latestWriter, after, scans }),
					);
					// Without a retry bound the six changes stop, a seventh script deletes, and this state check fails.
					// No timeout, observer exception or setup failure is accepted as the named product error.
					if (changes === 6) {
						expect(result).toEqual({
							status: "error",
							message: `RedisSessionStorage: the directory ${DIRECTORY} changed before each of 6 delete scripts in a row; nothing was deleted`,
						});
						expect(after).toEqual(latestWriter);
						expect(w.calls.filter(call => call.discovery)).toHaveLength(6);
						expect(w.calls.every(call => call.unchanged)).toBe(true);
					} else {
						expect(result).toEqual({ status: "success" });
						expect(w.calls.filter(call => call.discovery)).toHaveLength(5);
						await deleted(w.admin, w.prefix, w.neighbor);
					}
					expect(writes).toBe(changes);
					expect(w.calls.filter(call => !call.error)).toHaveLength(6);
					expect(w.calls.filter(call => call.error)).toHaveLength(0);
					expect(scans).toBe(0);
				} finally {
					await w.close();
				}
			},
			60_000,
		);
	}
}
