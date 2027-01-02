/**
 * What a session tree's scans read from SQL session storage, in statements and transcripts. After a restart a first
 * message to each of 16 parked subagents waited 14 to 15 minutes: the message scanned the whole tree first, several
 * statements per transcript, one transcript at a time, over 3078 transcripts.
 */
import { describe, expect, it } from "bun:test";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { scanPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-scan";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { VIBE_LIFECYCLE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	TcpProxy,
} from "../session/sql-session-lease-fixture";

const TS = "2026-12-31T00:00:00.000Z";
/** About the system prompt of a live subagent (their `session_init` records end 108 to 125 KB into the transcript). */
const PROMPT = "p".repeat(110 * 1024);
/** Longer than the first head a batch reads, so those transcripts are read again with a larger one. */
const LONG_PROMPT = "q".repeat(200 * 1024);

/** The statements a store sent, and every transcript a statement named other than one that lists the index. */
class Statements {
	count = 0;
	readonly read = new Set<string>();

	wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
		const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe: (query, values) => {
				this.count++;
				if (!query.startsWith("SELECT path, mtime_ms, byte_len FROM ")) {
					const bound: unknown[] = Array.isArray(values) ? values : Object.values(values ?? {});
					for (const value of bound)
						if (typeof value === "string" && value.endsWith(".jsonl")) this.read.add(value);
				}
				return executor.unsafe(query, values);
			},
		});
		return {
			options: client.options,
			unsafe: (query, values) => exec(client).unsafe(query, values),
			transaction: callback => client.transaction(transaction => callback(exec(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, exec),
		};
	};
}

function lines(records: readonly object[]): string {
	return `${records.map(record => JSON.stringify(record)).join("\n")}\n`;
}

/** The title slot a session writes first into each transcript, as every transcript in a live store starts. */
const SLOT = serializeTitleSlot({ title: "", updatedAt: TS });

function subagentRecords(id: string, prompt: string, task = `task of ${id}`): object[] {
	return [
		{ type: "session", version: 3, id, timestamp: TS, cwd: "/project" },
		{
			type: "session_init",
			id: "si",
			parentId: null,
			timestamp: TS,
			systemPrompt: prompt,
			task,
			tools: ["read"],
		},
		{
			type: "message",
			id: "m1",
			parentId: "si",
			timestamp: TS,
			message: { role: "user", content: "go", timestamp: 0 },
		},
	];
}

function subagentTranscript(id: string, prompt: string, task?: string): string {
	return `${SLOT}${lines(subagentRecords(id, prompt, task))}`;
}

/** The names of a tree {@link seedTree} writes, beside its `count` agents `Agent0000`…. */
interface Tree {
	root: string;
	file(name: string): string;
}

/**
 * A main session whose tree holds `count` parked agents, every seventh with a long system prompt, a `Child` nested
 * under `Agent0000`, a killed `Agent0003`, an advisor transcript and a Vibe child `VibeKid` the root's journal claims.
 */
async function seedTree(store: SqlSessionStorage, db: LeaseDb, name: string, count: number): Promise<Tree> {
	const root = db.dir.join(`${name}.jsonl`);
	const stem = root.slice(0, -".jsonl".length);
	const file = (agent: string) => (agent === "Child" ? `${stem}/Agent0000/Child.jsonl` : `${stem}/${agent}.jsonl`);
	const id = `${name}-0000-7000-8000-000000000001`;
	await store.writeText(
		root,
		lines([
			{ type: "session", version: 3, id, timestamp: TS, cwd: "/project" },
			{
				type: "custom",
				id: "v1",
				parentId: null,
				timestamp: TS,
				customType: VIBE_LIFECYCLE_CUSTOM_TYPE,
				data: {
					version: 1,
					id: "VibeKid",
					ownerId: "Main",
					parentSessionId: id,
					action: "spawn",
					cli: "fast",
					agent: "sonic",
					childSessionFile: "VibeKid.jsonl",
					createdAt: 0,
				},
			},
		]),
	);
	for (let index = 0; index < count; index++) {
		const agent = `Agent${String(index).padStart(4, "0")}`;
		await store.writeText(file(agent), subagentTranscript(agent, index % 7 === 6 ? LONG_PROMPT : PROMPT));
	}
	await store.writeText(file("Child"), subagentTranscript("Child", PROMPT));
	await store.writeText(getAgentTombstonePath(file("Agent0003")), "");
	await store.writeText(`${stem}/__advisor.jsonl`, subagentTranscript("advisor", "advise"));
	await store.writeText(file("VibeKid"), subagentTranscript("VibeKid", PROMPT));
	return { root, file };
}

/** What the registry holds of each agent, in id order. */
function roster(registry: AgentRegistryApi) {
	return registry
		.list()
		.map(ref => ({
			id: ref.id,
			kind: ref.kind,
			parentId: ref.parentId,
			status: ref.status,
			sessionFile: ref.sessionFile,
			activity: ref.activity,
			createdAt: ref.createdAt,
			lastActivity: ref.lastActivity,
			history: ref.history,
		}))
		.sort((a, b) => a.id.localeCompare(b.id));
}

/** `storage` without batched head reads: the scan reads each transcript's records alone. */
function oneHeadAtATime(storage: SessionStorage): SessionStorage {
	return new Proxy(storage, {
		get(target, property) {
			if (property === "readTextHeads" || property === "readStoredHeads") return undefined;
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** A store of `db` whose statements `statements` records, through `proxy` when there is one. */
function reader(db: LeaseDb, statements: Statements, proxy: TcpProxy | undefined): Promise<SqlSessionStorage> {
	return db.open({
		claims: false,
		load: false,
		wrap: statements.wrap,
		...(proxy ? { dsn: proxy.urlFor(db.dsn) } : {}),
	});
}

/** A proxy that delays every response of a server by a few milliseconds, as a remote store does; none for SQLite. */
function delayingProxy(db: LeaseDb): TcpProxy | undefined {
	if (db.adapter === "sqlite") return undefined;
	const proxy = TcpProxy.for(db.dsn);
	proxy.delayResponses(2);
	return proxy;
}

/**
 * `store`, recording each batched head read (the transcripts it names and the bytes of each head) and each transcript
 * the scan reads alone (its lines).
 */
function recordingReads(store: SessionStorage) {
	const heads: Array<{ paths: string[]; prefixBytes: number }> = [];
	const alone = new Set<string>();
	const storage = new Proxy(store, {
		get(target, property) {
			if (property === "readStoredHeads") {
				return async (paths: readonly string[], prefixBytes: number) => {
					heads.push({ paths: [...paths], prefixBytes });
					return target.readStoredHeads!(paths, prefixBytes);
				};
			}
			if (property === "scanLines") {
				return async (file: string, visit: (line: string) => boolean) => {
					alone.add(file);
					return target.scanLines!(file, visit);
				};
			}
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { storage, heads, alone };
}

describe("reads of a session tree in SQL storage", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`a roster scan reads transcript heads in batches and restores what one transcript at a time restores, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const trees = [await seedTree(seeder, db, "few", 8), await seedTree(seeder, db, "many", 108)];
				await seeder.drain();
				const proxy = delayingProxy(db);
				try {
					const scans: number[] = [];
					for (const tree of trees) {
						const statements = new Statements();
						const batched = new AgentRegistry();
						await ensurePersistedRoster(batched, tree.root, await reader(db, statements, proxy));
						scans.push(statements.count);
						const alone = new AgentRegistry();
						await ensurePersistedRoster(
							alone,
							tree.root,
							oneHeadAtATime(await reader(db, new Statements(), proxy)),
						);

						expect(roster(batched)).toEqual(roster(alone));
						expect(batched.get("Child")).toMatchObject({ parentId: "Agent0000", status: "parked" });
						expect(batched.get("Agent0003")?.status).toBe("aborted");
						expect(batched.get("Agent0006")).toMatchObject({ status: "parked", activity: "task of Agent0006" });
						expect(batched.get("VibeKid")).toBeUndefined();
						expect(batched.list().filter(ref => ref.kind === "advisor").length).toBe(1);
					}
					// 100 more transcripts cost at most one more batch of heads, and a second read of the long ones
					// together: one transcript at a time, they cost several statements each.
					console.log(`roster scan statements on ${adapter}: ${scans.join(" -> ")}`);
					expect(scans[1]! - scans[0]!).toBeLessThanOrEqual(8);
				} finally {
					proxy?.stop();
				}
			},
			120_000,
		);

		it.skipIf(!url)(
			`reads what a transcript holds when the scan takes it, not what its head held when it was read ahead, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 4);
				const beta = tree.file("Beta");
				const gamma = tree.file("Gamma");
				const delta = tree.file("Delta");
				// A spawn's transcript: the slot and header a session writes before the agent's session_init.
				const stub = (id: string) => `${SLOT}${lines(subagentRecords(id, PROMPT).slice(0, 1))}`;
				await seeder.writeText(beta, stub("Beta"));
				await seeder.writeText(gamma, subagentTranscript("Gamma", PROMPT, "old task"));
				await seeder.writeText(delta, subagentTranscript("Delta", PROMPT, "old task"));
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				let written = false;
				const writesAfterHeads = new Proxy(store, {
					get(target, property) {
						if (property === "readStoredHeads") {
							return async (paths: readonly string[], prefixBytes: number) => {
								const heads = await target.readStoredHeads(paths, prefixBytes);
								if (!written && heads.has(beta) && heads.has(gamma) && heads.has(delta)) {
									written = true;
									// Another process appends Beta's session_init; this one rewrites Gamma, and a spawn of
									// this one writes its stub over Delta.
									await seeder.writeText(beta, subagentTranscript("Beta", PROMPT));
									await seeder.drain();
									await target.writeText(gamma, subagentTranscript("Gamma", PROMPT, "rewritten task"));
									await target.writeText(delta, stub("Delta"));
								}
								return heads;
							};
						}
						const value: unknown = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				const registry = new AgentRegistry();

				await ensurePersistedRoster(registry, tree.root, writesAfterHeads);

				expect(written).toBe(true);
				expect(registry.get("Beta")).toMatchObject({ status: "parked", activity: "task of Beta" });
				expect(registry.get("Gamma")).toMatchObject({ status: "parked", activity: "rewritten task" });
				// Parked, the stub would make the spawn's claim of the id fail.
				expect(registry.get("Delta")).toBeUndefined();
			},
			120_000,
		);

		it.skipIf(!url)(
			`reads no head of a Vibe child's transcript or of one nested under it, which the scan skips, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				// The stored root claims VibeKid.
				const tree = await seedTree(seeder, db, "tree", 4);
				const nested = tree.file("VibeKid").replace(/\.jsonl$/, "/Nested.jsonl");
				await seeder.writeText(nested, subagentTranscript("Nested", PROMPT));
				await seeder.drain();
				const reads = recordingReads(await db.open({ claims: false, load: false }));
				const registry = new AgentRegistry();

				await ensurePersistedRoster(registry, tree.root, reads.storage);

				const vibeFiles = [tree.file("VibeKid"), nested];
				const read = [...reads.heads.flatMap(read => read.paths), ...reads.alone];
				expect(read.filter(file => vibeFiles.includes(file))).toEqual([]);
				expect(read).toEqual(expect.arrayContaining([tree.file("Agent0000"), tree.file("Agent0003")]));
				expect(registry.get("VibeKid")).toBeUndefined();
				expect(registry.get("Nested")).toBeUndefined();
				expect(registry.get("Agent0001")).toMatchObject({ status: "parked", activity: "task of Agent0001" });
			},
			120_000,
		);

		it.skipIf(!url)(
			`lists and reads nothing of the tree once the scan is stopped while its store refreshes, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 4);
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				let stopped = false;
				const afterStop = { listings: 0, heads: 0 };
				const stopsAtRefresh = new Proxy(store, {
					get(target, property) {
						if (property === "refresh") {
							return async (...args: Parameters<SqlSessionStorage["refresh"]>) => {
								await target.refresh(...args);
								stopped = true;
							};
						}
						if (property === "listFilesSync") {
							return (...args: Parameters<SqlSessionStorage["listFilesSync"]>) => {
								if (stopped) afterStop.listings++;
								return target.listFilesSync(...args);
							};
						}
						if (property === "readStoredHeads") {
							return async (paths: readonly string[], prefixBytes: number) => {
								if (stopped) afterStop.heads++;
								return target.readStoredHeads(paths, prefixBytes);
							};
						}
						const value: unknown = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				const registry = new AgentRegistry();

				await scanPersistedSubagents(registry, tree.root, {
					storage: stopsAtRefresh,
					shouldContinue: () => !stopped,
				});

				expect(stopped).toBe(true);
				expect(afterStop).toEqual({ listings: 0, heads: 0 });
				expect(registry.list()).toEqual([]);
			},
			120_000,
		);

		it.skipIf(!url)(
			`reads alone a transcript whose head can show other lines than its stream: a byte order mark or no title slot under a stored title, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 2);
				const padTo = (record: object, bytes: number) => {
					const line = (pad: string) => JSON.stringify({ ...record, pad });
					return `${line(" ".repeat(bytes - 1 - Buffer.byteLength(line(""))))}\n`;
				};
				const [header, ...rest] = subagentRecords("Bom", PROMPT);
				// After the mark, the header ends at byte 256, where the slot of a stored title ends: the stream shows
				// the session_init next, and a view that drops the mark before it lays the slot shows a cut line.
				await seeder.writeText(tree.file("Bom"), `\uFEFF${padTo(header!, 253)}${lines(rest)}`);
				// A record `{}` at byte 256: the stream shows it after the slot, so it visits the slot, `{}`, the header and
				// 61 labels, as many records as a scan visits, before the session_init; a view that drops the mark lays
				// the slot over `{}` and reaches the session_init.
				const labels = Array.from({ length: 61 }, (_, index) => ({ type: "label", id: `l${index}` }));
				const [header2, ...rest2] = subagentRecords("Bom2", PROMPT);
				await seeder.writeText(
					tree.file("Bom2"),
					`\uFEFF${padTo({ type: "note" }, 253)}{}\n${lines([header2!, ...labels, ...rest2])}`,
				);
				// No title slot: the stream lays the slot of a stored title over the header and the start of the
				// session_init, while the stored head shows both whole.
				await seeder.writeText(tree.file("NoSlot"), lines(subagentRecords("NoSlot", PROMPT)));
				for (const agent of ["Bom", "Bom2", "NoSlot"]) {
					await seeder.updateSessionTitle(tree.file(agent), { title: agent, source: "user", updatedAt: TS });
				}
				await seeder.drain();
				const batchedReads = recordingReads(await db.open({ claims: false, load: false }));
				const batched = new AgentRegistry();
				await ensurePersistedRoster(batched, tree.root, batchedReads.storage);
				const alone = new AgentRegistry();
				await ensurePersistedRoster(
					alone,
					tree.root,
					oneHeadAtATime(await db.open({ claims: false, load: false })),
				);

				expect(alone.get("Bom")).toMatchObject({ status: "parked", activity: "task of Bom" });
				expect(alone.get("Bom2")).toBeUndefined();
				expect(alone.get("NoSlot")?.activity).toBeUndefined();
				// The stream hides NoSlot's header, so its registration time stands for its creation time in each scan.
				const withoutCreation = (registry: AgentRegistryApi) =>
					roster(registry).map(({ createdAt: _, ...rest }) => rest);
				expect(withoutCreation(batched)).toEqual(withoutCreation(alone));
				// The scan takes the other agents from their heads.
				const agents = ["Agent0000", "Agent0001", "Child", "Bom", "Bom2", "NoSlot"].map(agent => tree.file(agent));
				expect([...batchedReads.alone].filter(file => agents.includes(file)).sort()).toEqual(
					["Bom", "Bom2", "NoSlot"].map(agent => tree.file(agent)).sort(),
				);
			},
			120_000,
		);

		it.skipIf(!url)(
			`takes the Vibe children from the entries of the root's live session instead of the stored root, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 2);
				await seeder.drain();
				await seeder.writeText(tree.file("LiveKid"), subagentTranscript("LiveKid", PROMPT));
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				const claimsLiveKid = {
					type: "custom",
					customType: VIBE_LIFECYCLE_CUSTOM_TYPE,
					data: {
						version: 1,
						id: "LiveKid",
						ownerId: "Main",
						parentSessionId: "tree",
						action: "spawn",
						cli: "fast",
						agent: "sonic",
						childSessionFile: "LiveKid.jsonl",
						createdAt: 0,
					},
				};
				const found: Array<string | undefined> = [];
				for (const live of [false, true]) {
					const registry = new AgentRegistry();
					if (live) {
						// The stored root does not claim LiveKid yet; the session writing it does.
						registry.register({
							id: "Main",
							displayName: "Main",
							kind: "main",
							sessionFile: tree.root,
							sessionStorage: store,
							session: {
								sessionManager: {
									getSessionFile: () => tree.root,
									getStorage: () => store,
									getEntriesView: () => [claimsLiveKid],
								},
							} as unknown as AgentSession,
						});
					}

					await ensurePersistedRoster(registry, tree.root, store);

					found.push(registry.get("LiveKid")?.status);
				}
				expect(found).toEqual(["parked", undefined]);
			},
			120_000,
		);

		it.skipIf(!url)(
			`reads the stored root for its Vibe children when the live session writes another key of it, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				// The stored root claims VibeKid.
				const tree = await seedTree(seeder, db, "tree", 2);
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				// A store keeps keys as given: this is another transcript than the root.
				const otherKey = tree.root.replace(/\/([^/]+)$/, "/./$1");
				const found: Array<string | undefined> = [];
				for (const writes of [tree.root, otherKey]) {
					const registry = new AgentRegistry();
					registry.register({
						id: "Main",
						displayName: "Main",
						kind: "main",
						sessionFile: writes,
						sessionStorage: store,
						session: {
							sessionManager: {
								getSessionFile: () => writes,
								getStorage: () => store,
								getEntriesView: () => [],
							},
						} as unknown as AgentSession,
					});

					await ensurePersistedRoster(registry, tree.root, store);

					found.push(registry.get("VibeKid")?.status);
				}
				// The live session of the root itself claims no Vibe child; the stored root claims VibeKid.
				expect(found).toEqual(["parked", undefined]);
			},
			120_000,
		);

		it.skipIf(!url)(
			`reads the stored root for its Vibe children when the live session writes the root's key to another store, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				// The stored root claims VibeKid.
				const tree = await seedTree(seeder, db, "tree", 2);
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				const found: Array<string | undefined> = [];
				for (const writesTo of [store, new FileSessionStorage()]) {
					const registry = new AgentRegistry();
					registry.register({
						id: "Main",
						displayName: "Main",
						kind: "main",
						sessionFile: tree.root,
						sessionStorage: writesTo,
						session: {
							sessionManager: {
								getSessionFile: () => tree.root,
								getStorage: () => writesTo,
								getEntriesView: () => [],
							},
						} as unknown as AgentSession,
					});

					await ensurePersistedRoster(registry, tree.root, store);

					found.push(registry.get("VibeKid")?.status);
				}
				// A session that writes the root's key as a file claims no Vibe child of the stored root.
				expect(found).toEqual(["parked", undefined]);
			},
			120_000,
		);

		it.skipIf(!url)(
			`reads the heads the first head did not settle again at 1 MiB, at most 16 MiB of heads a read, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 2);
				// Twenty agents whose session_init ends past the first head.
				const long = Array.from({ length: 20 }, (_, index) => `Long${String(index).padStart(2, "0")}`);
				for (const agent of long) await seeder.writeText(tree.file(agent), subagentTranscript(agent, LONG_PROMPT));
				await seeder.drain();
				const reads = recordingReads(await db.open({ claims: false, load: false }));
				const registry = new AgentRegistry();

				await ensurePersistedRoster(registry, tree.root, reads.storage);

				expect(reads.heads.filter(read => read.prefixBytes === 128 * 1024).length).toBe(1);
				const larger = reads.heads.filter(read => read.prefixBytes === 1024 * 1024);
				expect(larger.map(read => read.paths.length)).toEqual([16, 4]);
				const longFiles = long.map(agent => tree.file(agent));
				expect(larger.flatMap(read => read.paths).sort()).toEqual([...longFiles].sort());
				expect([...reads.alone].filter(file => longFiles.includes(file))).toEqual([]);
				for (const agent of long) {
					expect(registry.get(agent)).toMatchObject({ status: "parked", activity: `task of ${agent}` });
				}
			},
			120_000,
		);

		it.skipIf(!url)(
			`reads no head of a transcript the registry holds from the same file, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 8);
				await seeder.drain();
				const reads = recordingReads(await db.open({ claims: false, load: false }));
				const registry = new AgentRegistry();
				await ensurePersistedRoster(registry, tree.root, reads.storage);
				// Two agents leave the registry; it holds the others from their transcripts.
				registry.unregister("Agent0002");
				registry.unregister("Agent0005");
				const held = new Set(registry.list().map(ref => ref.sessionFile));
				reads.heads.length = 0;

				await ensurePersistedRoster(registry, tree.root, reads.storage);

				const read = reads.heads.flatMap(read => read.paths);
				expect(read).toEqual(expect.arrayContaining([tree.file("Agent0002"), tree.file("Agent0005")]));
				expect(read.filter(file => held.has(file))).toEqual([]);
				expect(registry.get("Agent0005")).toMatchObject({ status: "parked", activity: "task of Agent0005" });
			},
			120_000,
		);

		it.skipIf(!url)(
			`reads the heads of nested transcripts in the batch of the transcripts they nest under, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 3);
				const stem = tree.root.slice(0, -".jsonl".length);
				// Ten agents under each of three agents, and one under each of those.
				const nested: Array<{ id: string; parentId: string; file: string }> = [];
				for (const parent of ["Agent0000", "Agent0001", "Agent0002"]) {
					for (let index = 0; index < 10; index++) {
						const kid = `${parent}K${index}`;
						nested.push({ id: kid, parentId: parent, file: `${stem}/${parent}/${kid}.jsonl` });
						nested.push({ id: `${kid}G`, parentId: kid, file: `${stem}/${parent}/${kid}/${kid}G.jsonl` });
					}
				}
				for (const { id, file } of nested) await seeder.writeText(file, subagentTranscript(id, PROMPT));
				await seeder.drain();
				const reads = recordingReads(await db.open({ claims: false, load: false }));
				const registry = new AgentRegistry();

				await ensurePersistedRoster(registry, tree.root, reads.storage);

				// 66 transcripts: one batch.
				expect(reads.heads.map(read => read.prefixBytes)).toEqual([128 * 1024]);
				expect([...reads.alone].filter(file => nested.some(agent => agent.file === file))).toEqual([]);
				for (const { id, parentId } of nested) {
					expect(registry.get(id)).toMatchObject({ parentId, status: "parked", activity: `task of ${id}` });
				}
			},
			120_000,
		);
	}
});
