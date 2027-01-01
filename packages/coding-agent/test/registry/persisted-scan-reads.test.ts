/**
 * What a session tree's scans read from SQL session storage, in statements and transcripts. After a restart a first
 * message to each of 16 parked subagents waited 14 to 15 minutes: the message scanned the whole tree first, several
 * statements per transcript, one transcript at a time, over 3078 transcripts.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import {
	ensurePersistedAgentsNamed,
	ensurePersistedRoster,
	shadowedMessage,
} from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { VIBE_LIFECYCLE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { toolSession } from "../helpers/ucodingagen7";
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
 * The live sender `from` in a fresh global registry, with a main session on `tree`'s root: `from` is `Main` or a
 * running subagent with its own transcript. Sends its message to `to`, and gives the result and each agent a revive
 * woke with the transcript it woke from.
 */
async function send(
	store: SessionStorage,
	tree: Tree,
	to: string,
	from: { id: string; parentId?: string } = { id: "Main" },
): Promise<{ text: unknown; woken: string[] }> {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	const registry = AgentRegistry.global();
	const live = { deliverIrcMessage: async () => "injected" } as unknown as AgentSession;
	registry.register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		sessionFile: tree.root,
		sessionStorage: store,
		session: live,
	});
	const senderFile = from.id === "Main" ? tree.root : tree.file(from.id);
	if (from.id !== "Main") {
		registry.register({
			id: from.id,
			displayName: from.id,
			kind: "sub",
			parentId: from.parentId,
			status: "running",
			sessionFile: senderFile,
			sessionStorage: store,
			session: live,
		});
	}
	const woken: string[] = [];
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		async ref => async () =>
			({
				deliverIrcMessage: async () => {
					woken.push(`${ref.id}:${ref.sessionFile}`);
					return "woken";
				},
				dispose: async () => {},
			}) as unknown as AgentSession,
		() => 0,
	);
	const session: ToolSession = toolSession("/tmp", {
		getSessionSpawns: () => "*",
		getAgentId: () => from.id,
		agentRegistry: registry,
		getSessionFile: () => senderFile,
		...(from.id === "Main" ? {} : { taskDepth: 1 }),
	});
	const result = await new WriteTool(session).execute("send", { path: `agent://${to}`, content: "hi" });
	return { text: result.content[0], woken };
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});
afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("reads of a session tree in SQL storage", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`a first message to a parked agent reads that agent's transcript and the root's, however many others the tree holds, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const trees = [await seedTree(seeder, db, "few", 8), await seedTree(seeder, db, "many", 40)];
				await seeder.drain();
				const proxy = delayingProxy(db);
				try {
					const sent: Array<{ statements: number; read: string[] }> = [];
					for (const tree of trees) {
						const statements = new Statements();
						const store = await reader(db, statements, proxy);

						const { text, woken } = await send(store, tree, "Agent0005");

						expect(text).toMatchObject({ text: "Queued for Agent0005 (was parked; revived)." });
						expect(woken).toEqual([`Agent0005:${tree.file("Agent0005")}`]);
						sent.push({ statements: statements.count, read: [...statements.read].sort() });
					}
					// The whole-tree scan a message ran before read every transcript of the tree.
					expect(sent.map(send => send.read)).toEqual(
						trees.map(tree => [tree.root, tree.file("Agent0005")].sort()),
					);
					expect(sent[1]!.statements).toBe(sent[0]!.statements);
				} finally {
					proxy?.stop();
				}
			},
			120_000,
		);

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
				// A spawn's transcript: the slot and header a session writes before the agent's session_init.
				await seeder.writeText(beta, `${SLOT}${lines(subagentRecords("Beta", PROMPT).slice(0, 1))}`);
				await seeder.writeText(gamma, subagentTranscript("Gamma", PROMPT, "old task"));
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				let written = false;
				const writesAfterHeads = new Proxy(store, {
					get(target, property) {
						if (property === "readStoredHeads") {
							return async (paths: readonly string[], prefixBytes: number) => {
								const heads = await target.readStoredHeads(paths, prefixBytes);
								if (!written && heads.has(beta) && heads.has(gamma)) {
									written = true;
									// Another process appends Beta's session_init; this one rewrites Gamma.
									await seeder.writeText(beta, subagentTranscript("Beta", PROMPT));
									await seeder.drain();
									await target.writeText(gamma, subagentTranscript("Gamma", PROMPT, "rewritten task"));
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
				const batched = new AgentRegistry();
				await ensurePersistedRoster(batched, tree.root, await db.open({ claims: false, load: false }));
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
			},
			120_000,
		);
	}
});

describe("a lookup of the agents a message names", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`restores each named agent, and the agents it nests under, as the whole-tree scan does, and nothing else, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 12);
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				const whole = new AgentRegistry();
				await ensurePersistedRoster(whole, tree.root, store);
				const cases: Array<[names: string[], restored: string[]]> = [
					[["Agent0005"], ["Agent0005"]],
					// Nested lineage: the parent restores first, and the child under it.
					[["Child"], ["Agent0000", "Child"]],
					// A killed agent stays killed.
					[["Agent0003"], ["Agent0003"]],
					// A name that differs in case, as a message resolves it.
					[["agent0006"], ["Agent0006"]],
					// The root's journal claims a Vibe child; advisor rows are never a message's target.
					[["VibeKid"], []],
					[["__advisor", "Nobody"], []],
				];
				for (const [names, restored] of cases) {
					const registry = new AgentRegistry();

					await ensurePersistedAgentsNamed(registry, tree.root, store, names);

					expect({ names, roster: roster(registry) }).toEqual({
						names,
						roster: roster(whole).filter(ref => restored.includes(ref.id)),
					});
				}
				expect(whole.get("Agent0003")?.status).toBe("aborted");
				expect(whole.get("Child")?.parentId).toBe("Agent0000");
			},
			120_000,
		);

		it.skipIf(!url)(
			`gives an agent the parent the whole-tree scan gives it when another agent of the tree has that parent's name, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 2);
				const stem = tree.root.slice(0, -".jsonl".length);
				// `Shared` at the top, and another `Shared` under `Zed`, with `Target` under it.
				for (const [file, id] of [
					[`${stem}/Shared.jsonl`, "Shared"],
					[`${stem}/Zed.jsonl`, "Zed"],
					[`${stem}/Zed/Shared.jsonl`, "Shared"],
					[`${stem}/Zed/Shared/Target.jsonl`, "Target"],
				] as const) {
					await seeder.writeText(file, subagentTranscript(id, PROMPT));
				}
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				const whole = new AgentRegistry();
				await ensurePersistedRoster(whole, tree.root, store);
				const named = new AgentRegistry();

				await ensurePersistedAgentsNamed(named, tree.root, store, ["Target"]);

				expect(whole.get("Shared")?.sessionFile).toBe(`${stem}/Shared.jsonl`);
				expect(named.get("Target")?.parentId).toBe("Shared");
				expect(roster(named)).toEqual(roster(whole).filter(ref => named.get(ref.id) !== undefined));
			},
			120_000,
		);

		it.skipIf(!url)(
			`counts an agent a lookup restored while a roster scan read its transcript as that roster's, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 8);
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				const registry = new AgentRegistry();
				const agent = tree.file("Agent0005");
				let lookedUp = false;
				// Heads one at a time, so the scan reads Agent0005 alone; a lookup restores it meanwhile.
				const lookupMidRead: SessionStorage = new Proxy(store, {
					get(target, property) {
						if (property === "readTextHeads" || property === "readStoredHeads") return undefined;
						if (property === "scanLines") {
							return async (file: string, visit: (line: string) => boolean) => {
								if (file === agent && !lookedUp) {
									lookedUp = true;
									await ensurePersistedAgentsNamed(registry, tree.root, lookupMidRead, ["Agent0005"]);
								}
								return target.scanLines(file, visit);
							};
						}
						const value: unknown = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});

				await ensurePersistedRoster(registry, tree.root, lookupMidRead);

				expect(lookedUp).toBe(true);
				expect(registry.get("Agent0005")).toMatchObject({ status: "parked", sessionFile: agent });
				// The roster owns it: once it is released, the next roster lookup restores it again.
				registry.unregister("Agent0005");
				await ensurePersistedRoster(registry, tree.root, lookupMidRead);
				expect(registry.get("Agent0005")).toMatchObject({ status: "parked", sessionFile: agent });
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

					await ensurePersistedAgentsNamed(registry, tree.root, store, ["LiveKid"]);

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

					await ensurePersistedAgentsNamed(registry, tree.root, store, ["VibeKid"]);

					found.push(registry.get("VibeKid")?.status);
				}
				// The live session of the root itself claims no Vibe child; the stored root claims VibeKid.
				expect(found).toEqual(["parked", undefined]);
			},
			120_000,
		);

		it.skipIf(!url)(
			`moves a cold parked agent another tree restored onto this tree's transcript, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const here = await seedTree(seeder, db, "here", 6);
				const there = await seedTree(seeder, db, "there", 6);
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				const registry = new AgentRegistry();
				await ensurePersistedAgentsNamed(registry, there.root, store, ["Agent0005"]);
				expect(registry.get("Agent0005")?.sessionFile).toBe(there.file("Agent0005"));

				await ensurePersistedAgentsNamed(registry, here.root, store, ["Agent0005"]);

				expect(registry.get("Agent0005")).toMatchObject({ status: "parked", sessionFile: here.file("Agent0005") });
			},
			120_000,
		);

		it.skipIf(!url)(
			`gives a task named \`advisor\` the id the whole-tree scan gives it beside the advisor's transcript, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				// The tree holds `__advisor.jsonl`, whose ref takes the id `Main/advisor`, and a task named `advisor`.
				const tree = await seedTree(seeder, db, "tree", 2);
				await seeder.writeText(tree.file("advisor"), subagentTranscript("advisor", PROMPT));
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				// An earlier scan gave the task `Main/2/advisor`, past the advisor's `Main/advisor`.
				const withTask = () => {
					const registry = new AgentRegistry();
					registry.register({
						id: "Main/2/advisor",
						displayName: "advisor",
						kind: "sub",
						parentId: "Main",
						status: "parked",
						sessionFile: tree.file("advisor"),
						sessionStorage: store,
						session: null,
						createdAt: 1,
						lastActivity: 1,
					});
					return registry;
				};
				const whole = withTask();
				await ensurePersistedRoster(whole, tree.root, store);
				const named = withTask();

				await ensurePersistedAgentsNamed(named, tree.root, store, ["advisor"]);

				expect(whole.get("advisor")).toBeUndefined();
				expect(named.get("advisor")).toBeUndefined();
				expect(roster(named)).toEqual(roster(whole).filter(ref => named.get(ref.id) !== undefined));
			},
			120_000,
		);

		for (const route of ["agent://", "irc"] as const) {
			it.skipIf(!url)(
				`refuses a message whose name another session's tree took while this tree's lookup read, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					const there = await seedTree(seeder, db, "there", 2);
					for (const tree of [here, there]) {
						await seeder.writeText(tree.file("Shared"), subagentTranscript("Shared", PROMPT));
					}
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					// This tree's lookup is held after it lists its transcripts, until the other tree's message is done.
					const held = Promise.withResolvers<void>();
					const reached = Promise.withResolvers<void>();
					const holdsHere = new Proxy(store, {
						get(target, property) {
							if (property === "readStoredHeads") {
								return async (paths: readonly string[], prefixBytes: number) => {
									if (paths.includes(here.file("Shared"))) {
										reached.resolve();
										await held.promise;
									}
									return target.readStoredHeads(paths, prefixBytes);
								};
							}
							const value: unknown = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});
					const registry = AgentRegistry.global();
					const live = { deliverIrcMessage: async () => "injected" } as unknown as AgentSession;
					for (const [id, tree] of [
						["Main", here],
						["Other", there],
					] as const) {
						registry.register({
							id,
							displayName: id,
							kind: "main",
							sessionFile: tree.root,
							sessionStorage: holdsHere,
							session: live,
						});
					}
					const delivered: string[] = [];
					AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
						async ref => async () =>
							({
								deliverIrcMessage: async (message: { from?: string }) => {
									delivered.push(`${message.from} -> ${ref.sessionFile}`);
									return "woken";
								},
								dispose: async () => {},
							}) as unknown as AgentSession,
						() => 0,
					);
					const fromOther = toolSession("/tmp", {
						getSessionSpawns: () => "*",
						getAgentId: () => "Other",
						agentRegistry: registry,
						getSessionFile: () => there.root,
					});
					const fromMain = toolSession("/tmp", {
						getSessionSpawns: () => "*",
						getAgentId: () => "Main",
						agentRegistry: registry,
						getSessionFile: () => here.root,
					});
					const sendFromMain = async (): Promise<string> => {
						try {
							const result =
								route === "agent://"
									? await new WriteTool(fromMain).execute("send", { path: "agent://Shared", content: "hi" })
									: await executeSend(
											{ registry, senderId: "Main", sessionFileHint: here.root },
											{ to: "Shared", message: "hi" },
										);
							return JSON.stringify(result.content[0]);
						} catch (error) {
							return (error as Error).message;
						}
					};
					const mainSend = sendFromMain();
					try {
						await reached.promise;
						await new WriteTool(fromOther).execute("send", { path: "agent://Shared", content: "hi" });
					} finally {
						held.resolve();
					}

					expect(await mainSend).toContain(shadowedMessage("Shared"));
					expect(delivered).toEqual([`Other -> ${there.file("Shared")}`]);
				},
				120_000,
			);
		}

		it.skipIf(!url)(
			`does not wait for a whole-tree scan in flight, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 12);
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				// The whole-tree scan's batch of heads is held until the lookup is done; the lookup's own batch is not.
				const held = Promise.withResolvers<void>();
				const reached = Promise.withResolvers<void>();
				const heldScan = new Proxy(store, {
					get(target, property) {
						if (property === "readStoredHeads") {
							return async (paths: readonly string[], prefixBytes: number) => {
								if (paths.length > 2) {
									reached.resolve();
									await held.promise;
								}
								return target.readStoredHeads(paths, prefixBytes);
							};
						}
						const value: unknown = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				const registry = new AgentRegistry();
				let scanned = false;
				const scan = ensurePersistedRoster(registry, tree.root, heldScan).then(() => {
					scanned = true;
				});
				let restored: AgentRef | undefined;
				try {
					await reached.promise;

					await ensurePersistedAgentsNamed(registry, tree.root, heldScan, ["Agent0007"]);

					restored = registry.get("Agent0007");
					expect({ scanned, agent: restored?.status }).toEqual({ scanned: false, agent: "parked" });
				} finally {
					held.resolve();
					await scan;
				}
				// The scan keeps the ref the lookup restored, and restores the rest.
				expect(registry.get("Agent0007")).toBe(restored);
				expect(registry.get("Agent0011")?.status).toBe("parked");
			},
			120_000,
		);

		it.skipIf(!url)(
			`a message to \`parent\` reaches a parked parent, reading its transcript and not the rest of the tree, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const tree = await seedTree(seeder, db, "tree", 12);
				await seeder.drain();
				const statements = new Statements();
				const store = await reader(db, statements, undefined);

				const { text, woken } = await send(store, tree, "parent", { id: "Child", parentId: "Agent0000" });

				expect(text).toMatchObject({ text: "Queued for Agent0000 (was parked; revived)." });
				expect(woken).toEqual([`Agent0000:${tree.file("Agent0000")}`]);
				expect([...statements.read].sort()).toEqual([tree.root, tree.file("Agent0000")].sort());
			},
			120_000,
		);
	}
});
