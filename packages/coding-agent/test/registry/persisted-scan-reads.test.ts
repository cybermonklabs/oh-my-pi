/**
 * What a session tree's scans read from SQL session storage, in statements and transcripts. After a restart a first
 * message to each of 16 parked subagents waited 14 to 15 minutes: the message scanned the whole tree first, several
 * statements per transcript, one transcript at a time, over 3078 transcripts.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	agentTranscriptStorage,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { ensurePersistedAgentsNamed, ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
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

/** Part of the refusal of a message whose name another session's agent holds. */
const HELD_BY_ANOTHER = "cannot take messages while that agent holds the id";

/** `id` as a message names it through `route`: an `agent://` URL writes the slash of a qualified id as %2F. */
function qualified(id: string, route: Route): string {
	return route === "agent://" ? encodeURIComponent(id) : id;
}

/** A live session that records who sent each message it gets, as `<name>:<sender>`. */
function recording(received: string[], name: string): AgentSession {
	return {
		deliverIrcMessage: async (message: { from?: string }) => {
			received.push(`${name}:${message.from}`);
			return "injected";
		},
	} as unknown as AgentSession;
}

/** `store`, whose batched head reads that include `file` wait, once they reach it, until `held` resolves. */
function holdingHeadsOf(store: SessionStorage, file: string) {
	const held = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	const storage = new Proxy(store, {
		get(target, property) {
			if (property === "readStoredHeads") {
				return async (paths: readonly string[], prefixBytes: number) => {
					if (paths.includes(file)) {
						reached.resolve();
						await held.promise;
					}
					return target.readStoredHeads!(paths, prefixBytes);
				};
			}
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { storage, held, reached };
}

/** What a revive delivered: the sender, and the transcript and task the parked ref held when the revive began. */
interface Delivered {
	from?: string;
	file: string | null;
	task?: string;
}

/** How a test message is sent: an `agent://` write, or `executeSend` alone, the send that write ends in. */
type Route = "agent://" | "executeSend";

/**
 * Two main sessions in this process's global registry: `Main` on `here`, `Other` on `there`, each in its store. A
 * revive records each message it delivers. `sendAs` sends from a registered agent with its transcript, through
 * `route`, and gives the result's text or the error a refusal threw.
 */
function twoSessions(here: { tree: Tree; store: SessionStorage }, there: { tree: Tree; store: SessionStorage }) {
	const registry = AgentRegistry.global();
	const live = { deliverIrcMessage: async () => "injected" } as unknown as AgentSession;
	for (const [id, side] of [
		["Main", here],
		["Other", there],
	] as const) {
		registry.register({
			id,
			displayName: id,
			kind: "main",
			sessionFile: side.tree.root,
			sessionStorage: side.store,
			session: live,
		});
	}
	const delivered: Delivered[] = [];
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		async ref => {
			// A revive attaches the session to the ref: keep what it held before.
			const { sessionFile: file, activity: task } = ref;
			// The revived session reads its transcript through the store that holds it.
			const storage = agentTranscriptStorage(ref);
			return async () =>
				({
					sessionManager: { getStorage: () => storage },
					deliverIrcMessage: async (message: { from?: string }) => {
						delivered.push({ from: message.from, file, task });
						return "woken";
					},
					dispose: async () => {},
				}) as unknown as AgentSession;
		},
		() => 0,
	);
	const sendAs = async (from: { id: string; file: string }, to: string, route: Route = "agent://") => {
		try {
			const result =
				route === "agent://"
					? await new WriteTool(
							toolSession("/tmp", {
								getSessionSpawns: () => "*",
								getAgentId: () => from.id,
								agentRegistry: registry,
								getSessionFile: () => from.file,
							}),
						).execute("send", { path: `agent://${to}`, content: "hi" })
					: await executeSend({ registry, senderId: from.id, sessionFileHint: from.file }, { to, message: "hi" });
			return JSON.stringify(result.content[0]);
		} catch (error) {
			return (error as Error).message;
		}
	};
	return {
		registry,
		delivered,
		sendAs,
		main: { id: "Main", file: here.tree.root },
		other: { id: "Other", file: there.tree.root },
	};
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

describe("a message whose name an agent of another session in this process also has", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		for (const route of ["agent://", "executeSend"] as const) {
			for (const other of ["another root", "the same keys in another store"] as const) {
				it.skipIf(!url)(
					`is refused when another session's agent took the name while this tree's lookup read, with ${other}, through ${route}, on ${adapter}`,
					async () => {
						await using db = await openLeaseDb(adapter, url!);
						await using otherDb = await openLeaseDb(adapter, url!);
						const seeder = await db.open({ claims: false });
						const here = await seedTree(seeder, db, "here", 2);
						await seeder.writeText(here.file("Shared"), subagentTranscript("Shared", PROMPT));
						await seeder.drain();
						// This tree's lookup is held after it lists its transcripts, until the other session's message is done.
						const hold = holdingHeadsOf(await db.open({ claims: false, load: false }), here.file("Shared"));
						// The other tree: another root in this store, or this tree's very keys in another database. Its
						// `Shared` has another task, which tells its agent from this tree's.
						const otherTask = "the other tree's task";
						let there: Tree;
						let otherStore: SessionStorage;
						if (other === "another root") {
							there = await seedTree(seeder, db, "there", 2);
							await seeder.writeText(there.file("Shared"), subagentTranscript("Shared", PROMPT, otherTask));
							await seeder.drain();
							otherStore = hold.storage;
						} else {
							const otherSeeder = await otherDb.open({ claims: false });
							there = await seedTree(otherSeeder, db, "here", 2);
							await otherSeeder.writeText(there.file("Shared"), subagentTranscript("Shared", PROMPT, otherTask));
							await otherSeeder.drain();
							otherStore = await otherDb.open({ claims: false, load: false });
						}
						const {
							delivered,
							sendAs,
							main,
							other: otherMain,
						} = twoSessions({ tree: here, store: hold.storage }, { tree: there, store: otherStore });
						const mainSend = sendAs(main, "Shared", route);
						try {
							await hold.reached.promise;
							await sendAs(otherMain, "Shared");
						} finally {
							hold.held.resolve();
						}

						expect(await mainSend).toContain(HELD_BY_ANOTHER);
						expect(delivered).toEqual([{ from: "Other", file: there.file("Shared"), task: otherTask }]);
					},
					120_000,
				);
			}

			it.skipIf(!url)(
				`reaches this tree's agent whose name differs only in case from another session's agent, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("shared"), subagentTranscript("shared", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					const otherTask = "the other tree's task";
					await seeder.writeText(there.file("Shared"), subagentTranscript("Shared", PROMPT, otherTask));
					await seeder.drain();
					const hold = holdingHeadsOf(await db.open({ claims: false, load: false }), here.file("shared"));
					const { delivered, sendAs, main, other } = twoSessions(
						{ tree: here, store: hold.storage },
						{ tree: there, store: hold.storage },
					);
					const mainSend = sendAs(main, "Shared", route);
					try {
						await hold.reached.promise;
						await sendAs(other, "Shared");
					} finally {
						hold.held.resolve();
					}

					expect(await mainSend).toContain("Queued for shared (was parked; revived).");
					expect(delivered).toEqual([
						{ from: "Other", file: there.file("Shared"), task: otherTask },
						{ from: "Main", file: here.file("shared"), task: "task of shared" },
					]);
				},
				120_000,
			);

			it.skipIf(!url)(
				`reaches this tree's own agent that another handle to the same store registered while the lookup read, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("Shared"), subagentTranscript("Shared", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const hold = holdingHeadsOf(await db.open({ claims: false, load: false }), here.file("Shared"));
					const secondHandle = await db.open({ claims: false, load: false });
					const { registry, delivered, sendAs, main } = twoSessions(
						{ tree: here, store: hold.storage },
						{ tree: there, store: hold.storage },
					);
					const received: Array<string | undefined> = [];
					const mainSend = sendAs(main, "Shared", route);
					try {
						await hold.reached.promise;
						// This tree's Shared starts running through another handle to the same database and table.
						registry.register({
							id: "Shared",
							displayName: "Shared",
							kind: "sub",
							parentId: "Main",
							status: "running",
							sessionFile: here.file("Shared"),
							sessionStorage: secondHandle,
							session: {
								deliverIrcMessage: async (message: { from?: string }) => {
									received.push(message.from);
									return "injected";
								},
							} as unknown as AgentSession,
						});
					} finally {
						hold.held.resolve();
					}

					expect(await mainSend).toContain("Delivered to Shared.");
					expect({ received, delivered }).toEqual({ received: ["Main"], delivered: [] });
				},
				120_000,
			);

			it.skipIf(!url)(
				`is refused when another session's killed agent holds the name, and leaves that agent to its own session, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("Shared"), subagentTranscript("Shared", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.writeText(
						there.file("Shared"),
						subagentTranscript("Shared", PROMPT, "the other tree's task"),
					);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, delivered, sendAs, main, other } = twoSessions(
						{ tree: here, store },
						{ tree: there, store },
					);
					registry.register({
						id: "Shared",
						displayName: "Shared",
						kind: "sub",
						parentId: "Other",
						status: "aborted",
						sessionFile: there.file("Shared"),
						sessionStorage: store,
						session: null,
					});

					expect(await sendAs(main, "Shared", route)).toContain(HELD_BY_ANOTHER);
					expect({ delivered, status: registry.get("Shared")?.status }).toEqual({
						delivered: [],
						status: "aborted",
					});
					// Its own session's message revives it from its transcript: a new generation of the same agent.
					expect(await sendAs(other, "Shared", route)).toContain("Queued for Shared (was parked; revived).");
					expect(delivered).toEqual([{ from: "Other", file: there.file("Shared") }]);
				},
				120_000,
			);

			it.skipIf(!url)(
				`is refused when this tree's lookup fails, not taken by another session's agent of the name, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("Shared"), subagentTranscript("Shared", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					const otherTask = "the other tree's task";
					await seeder.writeText(there.file("Shared"), subagentTranscript("Shared", PROMPT, otherTask));
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					// The first load of this tree's keys fails, as a store that drops its connection does.
					let failures = 1;
					const failing = new Proxy(store, {
						get(target, property) {
							if (property === "load") {
								return async (scope: Parameters<NonNullable<SessionStorage["load"]>>[0]) => {
									if (failures-- > 0) throw new Error("connection reset");
									return target.load(scope);
								};
							}
							const value: unknown = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});
					const { registry, delivered, sendAs, main } = twoSessions(
						{ tree: here, store: failing },
						{ tree: there, store },
					);
					registry.register({
						id: "Shared",
						displayName: "Shared",
						kind: "sub",
						parentId: "Other",
						status: "parked",
						sessionFile: there.file("Shared"),
						sessionStorage: store,
						session: null,
						activity: otherTask,
					});

					expect(await sendAs(main, "Shared", route)).toContain(
						"Could not read this session's agents to find Shared",
					);
					expect({ failures, delivered }).toEqual({ failures: 0, delivered: [] });
					// The next message reads the tree, and its own Shared takes the name from the other tree's parked one.
					expect(await sendAs(main, "Shared", route)).toContain("Queued for Shared (was parked; revived).");
					expect(delivered).toEqual([{ from: "Main", file: here.file("Shared"), task: "task of Shared" }]);
				},
				120_000,
			);

			it.skipIf(!url)(
				`to \`parent\` reaches the sender's parent, not another session's agent named \`parent\`, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					// `Child` is nested under `Agent0000`.
					const here = await seedTree(seeder, db, "here", 2);
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.writeText(
						`${there.root.slice(0, -".jsonl".length)}/parent.jsonl`,
						subagentTranscript("parent", PROMPT),
					);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, delivered, sendAs } = twoSessions({ tree: here, store }, { tree: there, store });
					const received: Array<string | undefined> = [];
					registry.register({
						id: "parent",
						displayName: "parent",
						kind: "sub",
						parentId: "Other",
						status: "running",
						sessionFile: `${there.root.slice(0, -".jsonl".length)}/parent.jsonl`,
						sessionStorage: store,
						session: {
							deliverIrcMessage: async (message: { from?: string }) => {
								received.push(message.from);
								return "injected";
							},
						} as unknown as AgentSession,
					});
					registry.register({
						id: "Child",
						displayName: "Child",
						kind: "sub",
						parentId: "Agent0000",
						status: "running",
						sessionFile: here.file("Child"),
						sessionStorage: store,
						session: { deliverIrcMessage: async () => "injected" } as unknown as AgentSession,
					});

					expect(await sendAs({ id: "Child", file: here.file("Child") }, "parent", route)).toContain(
						"Queued for Agent0000 (was parked; revived).",
					);
					expect({ received, delivered }).toEqual({
						received: [],
						delivered: [{ from: "Child", file: here.file("Agent0000"), task: "task of Agent0000" }],
					});
				},
				120_000,
			);

			it.skipIf(!url)(
				`to \`parent\` reaches this tree's parked agent named \`parent\` before the sender's live parent, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					// `Child` is nested under `Agent0000`.
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("parent"), subagentTranscript("parent", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, delivered, sendAs } = twoSessions({ tree: here, store }, { tree: there, store });
					const received: string[] = [];
					for (const [id, parentId] of [
						["Agent0000", "Main"],
						["Child", "Agent0000"],
					] as const) {
						registry.register({
							id,
							displayName: id,
							kind: "sub",
							parentId,
							status: "running",
							sessionFile: here.file(id),
							sessionStorage: store,
							session: recording(received, id),
						});
					}

					expect(await sendAs({ id: "Child", file: here.file("Child") }, "parent", route)).toContain(
						"Queued for parent (was parked; revived).",
					);
					expect({ received, delivered }).toEqual({
						received: [],
						delivered: [{ from: "Child", file: here.file("parent"), task: "task of parent" }],
					});
				},
				120_000,
			);

			it.skipIf(!url)(
				`reaches this tree's agent once a transcript written above the caller's root makes it the tree's, not another session's agent of the name, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const outer = db.dir.join("Outer.jsonl");
					const inner: Tree = {
						root: db.dir.join("Outer", "Inner.jsonl"),
						file: name => db.dir.join("Outer", "Inner", `${name}.jsonl`),
					};
					await seeder.writeText(inner.root, lines([{ type: "session", version: 3, id: "inner", timestamp: TS }]));
					await seeder.writeText(inner.file("Sender"), subagentTranscript("Sender", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, delivered, sendAs } = twoSessions({ tree: inner, store }, { tree: there, store });
					const received: string[] = [];
					const sender = { id: "Sender", file: inner.file("Sender") };
					registry.register({
						id: "Sender",
						displayName: "Sender",
						kind: "sub",
						parentId: "Main",
						status: "running",
						sessionFile: sender.file,
						sessionStorage: store,
						session: recording(received, "Sender"),
					});
					registry.register({
						id: "Work",
						displayName: "Work",
						kind: "sub",
						parentId: "Other",
						status: "running",
						sessionFile: there.file("Work"),
						sessionStorage: store,
						session: recording(received, "Work"),
					});
					// This store reads then that no transcript is above the caller's root.
					expect(await sendAs(sender, "Main", route)).toContain("Delivered to Main.");
					// Another process writes a session above it, with a `work` of its own.
					await seeder.writeText(outer, lines([{ type: "session", version: 3, id: "outer", timestamp: TS }]));
					await seeder.writeText(db.dir.join("Outer", "work.jsonl"), subagentTranscript("work", PROMPT));
					await seeder.drain();

					expect(await sendAs(sender, "Work", route)).toContain("Queued for work (was parked; revived).");
					expect({ received, delivered }).toEqual({
						received: [],
						delivered: [{ from: "Sender", file: db.dir.join("Outer", "work.jsonl"), task: "task of work" }],
					});
				},
				120_000,
			);

			it.skipIf(!url)(
				`is refused when only another session's agent has the name, and reaches an agent no transcript places, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.writeText(there.file("Solo"), subagentTranscript("Solo", PROMPT));
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, delivered, sendAs, main } = twoSessions({ tree: here, store }, { tree: there, store });
					const received: string[] = [];
					registry.register({
						id: "Solo",
						displayName: "Solo",
						kind: "sub",
						parentId: "Other",
						status: "running",
						sessionFile: there.file("Solo"),
						sessionStorage: store,
						session: recording(received, "Solo"),
					});
					registry.register({
						id: "Loose",
						displayName: "Loose",
						kind: "sub",
						status: "running",
						session: recording(received, "Loose"),
					});

					expect(await sendAs(main, "Solo", route)).toContain(
						`Solo is an agent of another session in this process (child of Other, transcript ${there.file("Solo")}); this session has no agent named Solo.`,
					);
					expect(await sendAs(main, "Nobody", route)).toContain("No agent of this session is named Nobody");
					expect(await sendAs(main, "Loose", route)).toContain("Delivered to Loose.");
					expect({ received, delivered }).toEqual({ received: ["Loose:Main"], delivered: [] });
				},
				120_000,
			);

			it.skipIf(!url)(
				`to \`all\` from the main session reaches the live agents of its tree and those no transcript places, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, sendAs, main } = twoSessions({ tree: here, store }, { tree: there, store });
					const received: string[] = [];
					for (const [id, parentId, sessionFile] of [
						["Near", "Main", here.file("Near")],
						["Far", "Other", there.file("Far")],
						["Loose", undefined, null],
					] as const) {
						registry.register({
							id,
							displayName: id,
							kind: "sub",
							parentId,
							status: "running",
							sessionFile,
							sessionStorage: store,
							session: recording(received, id),
						});
					}

					expect(await sendAs(main, "all", route)).toContain("Broadcast delivered to 2 of 2 peer(s).");
					expect(received.sort()).toEqual(["Loose:Main", "Near:Main"]);
				},
				120_000,
			);
			it.skipIf(!url)(
				`to a qualified id is refused when this tree's lookup fails, not taken by another session's agent of that id, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("OwnerB/Work"), subagentTranscript("Work", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.writeText(
						there.file("OwnerB/Work"),
						subagentTranscript("Work", PROMPT, "the other tree's task"),
					);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					// The first load of this tree's keys fails, as a store that drops its connection does.
					let failures = 1;
					const failing = new Proxy(store, {
						get(target, property) {
							if (property === "load") {
								return async (scope: Parameters<NonNullable<SessionStorage["load"]>>[0]) => {
									if (failures-- > 0) throw new Error("connection reset");
									return target.load(scope);
								};
							}
							const value: unknown = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});
					const { registry, delivered, sendAs, main } = twoSessions(
						{ tree: here, store: failing },
						{ tree: there, store },
					);
					const received: string[] = [];
					registry.register({
						id: "OwnerB/Work",
						displayName: "Work",
						kind: "sub",
						parentId: "OwnerB",
						status: "running",
						sessionFile: there.file("OwnerB/Work"),
						sessionStorage: store,
						session: recording(received, "OwnerB/Work"),
					});

					expect(await sendAs(main, qualified("OwnerB/Work", route), route)).toContain(
						"Could not read this session's agents to find OwnerB/Work",
					);
					expect({ failures, received, delivered }).toEqual({ failures: 0, received: [], delivered: [] });
				},
				120_000,
			);

			it.skipIf(!url)(
				`to a qualified id reaches only the agent of that whole id, and a refusal points at no other agent of its last segment, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("OwnerA/Work"), subagentTranscript("Work", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.writeText(
						there.file("OwnerB/Work"),
						subagentTranscript("Work", PROMPT, "the other tree's task"),
					);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, delivered, sendAs, main } = twoSessions({ tree: here, store }, { tree: there, store });
					const received: string[] = [];
					registry.register({
						id: "OwnerA/Work",
						displayName: "Work",
						kind: "sub",
						parentId: "OwnerA",
						status: "parked",
						sessionFile: here.file("OwnerA/Work"),
						sessionStorage: store,
						session: null,
					});
					registry.register({
						id: "OwnerB/Work",
						displayName: "Work",
						kind: "sub",
						parentId: "OwnerB",
						status: "running",
						sessionFile: there.file("OwnerB/Work"),
						sessionStorage: store,
						session: recording(received, "OwnerB/Work"),
					});

					const refusal = await sendAs(main, qualified("OwnerB/Work", route), route);
					expect(refusal).toContain("OwnerB/Work is an agent of another session in this process");
					expect(refusal).not.toContain("OwnerA/Work");
					expect(await sendAs(main, qualified("OwnerA/Work", route), route)).toContain(
						"Queued for OwnerA/Work (was parked; revived).",
					);
					expect({ received, delivered }).toEqual({
						received: [],
						delivered: [{ from: "Main", file: here.file("OwnerA/Work") }],
					});
				},
				120_000,
			);

			it.skipIf(!url)(
				`is refused while another session's live agent holds the name, naming that agent and delivering to neither, and reaches this tree's agent once it leaves, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("Shared"), subagentTranscript("Shared", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.writeText(
						there.file("Shared"),
						subagentTranscript("Shared", PROMPT, "the other tree's task"),
					);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, delivered, sendAs, main } = twoSessions({ tree: here, store }, { tree: there, store });
					const received: string[] = [];
					const holder = registry.register({
						id: "Shared",
						displayName: "Shared",
						kind: "sub",
						parentId: "Other",
						status: "running",
						sessionFile: there.file("Shared"),
						sessionStorage: store,
						session: recording(received, "Shared"),
					});

					expect(await sendAs(main, "Shared", route)).toContain(
						`Shared is an agent of another session in this process (child of Other, transcript ${there.file("Shared")}); this session's own Shared ${HELD_BY_ANOTHER}.`,
					);
					expect({ received, delivered }).toEqual({ received: [], delivered: [] });
					// The holder leaves: its session releases it.
					registry.unregister("Shared", holder);
					expect(await sendAs(main, "Shared", route)).toContain("Queued for Shared (was parked; revived).");
					expect({ received, delivered }).toEqual({
						received: [],
						delivered: [{ from: "Main", file: here.file("Shared"), task: "task of Shared" }],
					});
				},
				120_000,
			);

			it.skipIf(!url)(
				`is refused, and nothing is sent, when the sender moves to another transcript while this tree's lookup reads, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					await seeder.writeText(here.file("Shared"), subagentTranscript("Shared", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const hold = holdingHeadsOf(await db.open({ claims: false, load: false }), here.file("Shared"));
					const { registry, delivered, sendAs, main } = twoSessions(
						{ tree: here, store: hold.storage },
						{ tree: there, store: hold.storage },
					);
					const before = registry.get("Main")?.address;
					const mainSend = sendAs(main, "Shared", route);
					try {
						await hold.reached.promise;
						// Main moves to another conversation: an answer to a message it sent now would reach that one.
						const session = registry.get("Main")?.session;
						expect(
							session && registry.attachSession("Main", session, db.dir.join("moved.jsonl"), undefined, true),
						).toBe(true);
					} finally {
						hold.held.resolve();
					}

					expect(await mainSend).toContain(
						"Main moved to another transcript before the message was sent; nothing was sent. Send it again.",
					);
					expect({ moved: registry.get("Main")?.address !== before, delivered }).toEqual({
						moved: true,
						delivered: [],
					});
				},
				120_000,
			);

			it.skipIf(!url)(
				`to \`all\` reaches no agent that moves to another session's transcript just after the check placed it in this tree, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, sendAs, main } = twoSessions({ tree: here, store }, { tree: there, store });
					const received: string[] = [];
					const session = recording(received, "Peer");
					const peer = registry.register({
						id: "Peer",
						displayName: "Peer",
						kind: "sub",
						parentId: "Main",
						status: "running",
						sessionFile: here.file("Peer"),
						sessionStorage: store,
						session,
					});
					// The first read of Peer's transcript from here on moves Peer to the other tree's transcript, just after
					// the read: the check that reads it places Peer in this tree.
					let file = peer.sessionFile;
					let reads = 0;
					Object.defineProperty(peer, "sessionFile", {
						configurable: true,
						enumerable: true,
						get: () => {
							if (reads++ === 0)
								queueMicrotask(() =>
									registry.attachSession("Peer", session, there.file("Peer"), undefined, true),
								);
							return file;
						},
						set: (next: string | null) => {
							file = next;
						},
					});

					expect(await sendAs(main, "all", route)).toContain("Broadcast delivered to 0 of 1 peer(s).");
					expect({ reads: reads > 0, received, file: registry.get("Peer")?.sessionFile }).toEqual({
						reads: true,
						received: [],
						file: there.file("Peer"),
					});
				},
				120_000,
			);

			it.skipIf(!url)(
				`to \`all\` binds every message to the sender's address as the broadcast starts, though a delivery moves the sender, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const here = await seedTree(seeder, db, "here", 2);
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					const { registry, sendAs, main } = twoSessions({ tree: here, store }, { tree: there, store });
					const before = registry.get("Main")?.address;
					const senders: Array<number | undefined> = [];
					for (const id of ["First", "Second"]) {
						registry.register({
							id,
							displayName: id,
							kind: "sub",
							parentId: "Main",
							status: "running",
							sessionFile: here.file(id),
							sessionStorage: store,
							session: null,
						});
						IrcBus.global().attachReceiver(id, message => {
							senders.push(message.fromAddress);
							// The first delivery moves Main to another conversation, before the next message goes out.
							const session = registry.get("Main")?.session;
							if (senders.length === 1 && session) {
								registry.attachSession("Main", session, db.dir.join("moved.jsonl"), undefined, true);
							}
						});
					}

					expect(await sendAs(main, "all", route)).toContain("Broadcast delivered to 2 of 2 peer(s).");
					expect({ moved: registry.get("Main")?.address !== before, senders }).toEqual({
						moved: true,
						senders: [before, before],
					});
				},
				120_000,
			);

			it.skipIf(!url)(
				`reaches this tree's agent whose id matches ignoring case, though the store cannot say whose an unrelated agent under another spelling is, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const dir = db.dir.join("spelled");
					const alias: Tree = { root: `${dir}/./Alias.jsonl`, file: name => `${dir}/./Alias/${name}.jsonl` };
					await seeder.writeText(alias.root, lines([{ type: "session", version: 3, id: "alias", timestamp: TS }]));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					// The store fails to refresh the root key of the directory's other spelling.
					const otherRoot = `${dir}/Alias.jsonl`;
					const asked: string[] = [];
					const failing = new Proxy(store, {
						get(target, property) {
							if (property === "refresh") {
								return async (scope: Parameters<NonNullable<SessionStorage["refresh"]>>[0]) => {
									if (scope?.paths?.includes(otherRoot)) {
										asked.push(otherRoot);
										throw new Error("EIO: i/o error");
									}
									return target.refresh?.(scope);
								};
							}
							const value: unknown = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});
					const { registry, sendAs, main } = twoSessions(
						{ tree: alias, store: failing },
						{ tree: there, store: failing },
					);
					const received: string[] = [];
					registry.register({
						id: "Worker",
						displayName: "Worker",
						kind: "sub",
						parentId: "Main",
						status: "running",
						sessionFile: alias.file("Worker"),
						sessionStorage: failing,
						session: recording(received, "Worker"),
					});
					registry.register({
						id: "Stray",
						displayName: "Stray",
						kind: "sub",
						parentId: "Main",
						status: "parked",
						sessionFile: `${dir}/Alias/Stray.jsonl`,
						sessionStorage: failing,
						session: null,
					});

					expect(await sendAs(main, "worker", route)).toContain("Delivered to Worker.");
					expect({ received, asked }).toEqual({ received: ["Worker:Main"], asked: [] });
					// Control: a message to the unrelated agent asks the store, and its failure refuses that message.
					expect(await sendAs(main, "Stray", route)).toContain(
						"Could not read this session's agent tree to find Stray: EIO: i/o error",
					);
					expect(asked).toEqual([otherRoot]);
				},
				120_000,
			);

			it.skipIf(!url)(
				`reaches a parked agent named \`parent\` by that name, though the store cannot say whose the sender's parent under another spelling is, through ${route}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const seeder = await db.open({ claims: false });
					const dir = db.dir.join("spelled");
					const alias: Tree = { root: `${dir}/./Alias.jsonl`, file: name => `${dir}/./Alias/${name}.jsonl` };
					await seeder.writeText(alias.root, lines([{ type: "session", version: 3, id: "alias", timestamp: TS }]));
					await seeder.writeText(alias.file("parent"), subagentTranscript("parent", PROMPT));
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					// The store fails to refresh the root key of the directory's other spelling.
					const otherRoot = `${dir}/Alias.jsonl`;
					const asked: string[] = [];
					const failing = new Proxy(store, {
						get(target, property) {
							if (property === "refresh") {
								return async (scope: Parameters<NonNullable<SessionStorage["refresh"]>>[0]) => {
									if (scope?.paths?.includes(otherRoot)) {
										asked.push(otherRoot);
										throw new Error("EIO: i/o error");
									}
									return target.refresh?.(scope);
								};
							}
							const value: unknown = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});
					const { registry, delivered, sendAs } = twoSessions(
						{ tree: alias, store: failing },
						{ tree: there, store: failing },
					);
					const received: string[] = [];
					// The sender's parent runs under the other spelling of the root's directory.
					for (const [id, parentId, sessionFile] of [
						["Owner", "Main", `${dir}/Alias/Owner.jsonl`],
						["Sender", "Owner", alias.file("Sender")],
					] as const) {
						registry.register({
							id,
							displayName: id,
							kind: "sub",
							parentId,
							status: "running",
							sessionFile,
							sessionStorage: failing,
							session: recording(received, id),
						});
					}
					const sender = { id: "Sender", file: alias.file("Sender") };

					expect(await sendAs(sender, "parent", route)).toContain("Queued for parent (was parked; revived).");
					expect({ delivered, received, asked }).toEqual({
						delivered: [{ from: "Sender", file: alias.file("parent"), task: "task of parent" }],
						received: [],
						asked: [],
					});
					// Control: a message to the parent by its id asks the store, and its failure refuses that message.
					expect(await sendAs(sender, "Owner", route)).toContain(
						"Could not read this session's agent tree to find Owner: EIO: i/o error",
					);
					expect(asked).toEqual([otherRoot]);
				},
				120_000,
			);

			for (const claimed of [false, true]) {
				/**
				 * A root whose key keeps a `./`, with `Scribble` under the normalized spelling of its directory, as a child
				 * forked from it has; with `claimed`, another stored root has that spelling.
				 */
				const seedAlias = async (db: LeaseDb) => {
					const seeder = await db.open({ claims: false });
					const dir = db.dir.join("spelled");
					const alias: Tree = { root: `${dir}/./Alias.jsonl`, file: name => `${dir}/Alias/${name}.jsonl` };
					await seeder.writeText(alias.root, lines([{ type: "session", version: 3, id: "alias", timestamp: TS }]));
					await seeder.writeText(alias.file("Scribble"), subagentTranscript("Scribble", PROMPT));
					if (claimed) {
						await seeder.writeText(
							`${dir}/Alias.jsonl`,
							lines([{ type: "session", version: 3, id: "normal", timestamp: TS }]),
						);
					}
					const there = await seedTree(seeder, db, "there", 2);
					await seeder.drain();
					const store = await db.open({ claims: false, load: false });
					return { dir, alias, there, store, ...twoSessions({ tree: alias, store }, { tree: there, store }) };
				};

				it.skipIf(!url)(
					claimed
						? `is refused for an agent whose key spells the root's directory as another stored root does, through ${route}, on ${adapter}`
						: `reaches this tree's agent whose key spells the root's directory as no stored root does, through ${route}, on ${adapter}`,
					async () => {
						await using db = await openLeaseDb(adapter, url!);
						const { dir, alias, delivered, sendAs, main } = await seedAlias(db);

						const result = await sendAs(main, "Scribble", route);

						expect({ result, delivered }).toEqual(
							claimed
								? {
										result: expect.stringContaining(
											`Scribble's transcript ${alias.file("Scribble")} is under ${dir}/Alias/, the artifacts directory of the stored session ${dir}/Alias.jsonl; this session's artifacts directory has that path only by another spelling, so Scribble is not known to be an agent of this session.`,
										),
										delivered: [],
									}
								: {
										result: expect.stringContaining("Queued for Scribble (was parked; revived)."),
										delivered: [{ from: "Main", file: alias.file("Scribble"), task: "task of Scribble" }],
									},
						);
					},
					120_000,
				);

				if (!claimed) {
					it.skipIf(!url)(
						`reaches a live agent whose key spells the root's directory as no stored root does by its id ignoring case, and names it for its transcript while another session's agent holds that name, through ${route}, on ${adapter}`,
						async () => {
							await using db = await openLeaseDb(adapter, url!);
							const { alias, there, store, registry, sendAs, main } = await seedAlias(db);
							const received: string[] = [];
							// This tree's agent of the transcript `Scribble` runs under another id, and another session's
							// agent holds the id `Scribble`.
							for (const [id, parentId, sessionFile] of [
								["Scribe", "Main", alias.file("Scribble")],
								["Scribble", "Other", there.file("Scribble")],
							] as const) {
								registry.register({
									id,
									displayName: id,
									kind: "sub",
									parentId,
									status: "running",
									sessionFile,
									sessionStorage: store,
									session: recording(received, id),
								});
							}

							expect(await sendAs(main, "scribe", route)).toContain("Delivered to Scribe.");
							expect(await sendAs(main, "Scribble", route)).toContain(
								"This session's Scribble is registered as Scribe; message that id.",
							);
							expect(received).toEqual(["Scribe:Main"]);
						},
						120_000,
					);

					it.skipIf(!url)(
						`reaches the sender's parent by \`parent\` when the parent's key spells the root's directory as no stored root does, through ${route}, on ${adapter}`,
						async () => {
							await using db = await openLeaseDb(adapter, url!);
							const { alias, store, registry, delivered, sendAs } = await seedAlias(db);
							// The sender's transcript is under the root's own spelling; its parent Scribble, parked, under the other.
							const sender = { id: "Sender", file: `${alias.root.slice(0, -".jsonl".length)}/Sender.jsonl` };
							registry.register({
								id: sender.id,
								displayName: sender.id,
								kind: "sub",
								parentId: "Scribble",
								status: "running",
								sessionFile: sender.file,
								sessionStorage: store,
								session: recording([], sender.id),
							});

							expect(await sendAs(sender, "parent", route)).toContain(
								"Queued for Scribble (was parked; revived).",
							);
							expect(delivered).toEqual([
								{ from: "Sender", file: alias.file("Scribble"), task: "task of Scribble" },
							]);
						},
						120_000,
					);
				}

				it.skipIf(!url)(
					`to \`all\` ${claimed ? "does not reach" : "reaches"} a live agent whose key spells the root's directory as ${claimed ? "another stored root does" : "no stored root does"}, through ${route}, on ${adapter}`,
					async () => {
						await using db = await openLeaseDb(adapter, url!);
						const { alias, store, registry, sendAs, main } = await seedAlias(db);
						const received: string[] = [];
						registry.register({
							id: "Scribble",
							displayName: "Scribble",
							kind: "sub",
							parentId: "Main",
							status: "running",
							sessionFile: alias.file("Scribble"),
							sessionStorage: store,
							session: recording(received, "Scribble"),
						});

						expect({ result: await sendAs(main, "all", route), received }).toEqual(
							claimed
								? { result: expect.stringContaining("No live peers to broadcast to."), received: [] }
								: {
										result: expect.stringContaining("Broadcast delivered to 1 of 1 peer(s)."),
										received: ["Scribble:Main"],
									},
						);
					},
					120_000,
				);
			}
		}

		it.skipIf(!url)(
			`refuses an agent:// message to a qualified id written with a bare slash, pointing at the encoded form, and resolves no agent, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const here = await seedTree(seeder, db, "here", 2);
				await seeder.writeText(here.file("OwnerB"), subagentTranscript("OwnerB", PROMPT));
				const there = await seedTree(seeder, db, "there", 2);
				await seeder.writeText(
					there.file("OwnerB/Work"),
					subagentTranscript("Work", PROMPT, "the other tree's task"),
				);
				await seeder.drain();
				const store = await db.open({ claims: false, load: false });
				const { registry, delivered, sendAs, main } = twoSessions({ tree: here, store }, { tree: there, store });
				const received: string[] = [];
				for (const [id, parentId, sessionFile] of [
					["OwnerB", "Main", here.file("OwnerB")],
					["OwnerB/Work", "OwnerB", there.file("OwnerB/Work")],
				] as const) {
					registry.register({
						id,
						displayName: id,
						kind: "sub",
						parentId,
						status: "running",
						sessionFile,
						sessionStorage: store,
						session: recording(received, id),
					});
				}

				expect(await sendAs(main, "OwnerB/Work", "agent://")).toBe(
					"agent:// message target cannot have a JSON-path suffix. To message a qualified id such as `owner/name`, write its slash as %2F: agent://owner%2Fname.",
				);
				expect({ received, delivered }).toEqual({ received: [], delivered: [] });
			},
			120_000,
		);

		it.skipIf(!url)(
			`a lookup through another handle to the same store keeps a parked agent's address, and the mail held for it, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const seeder = await db.open({ claims: false });
				const here = await seedTree(seeder, db, "here", 2);
				await seeder.drain();
				const first = await db.open({ claims: false, load: false });
				const statements = new Statements();
				const second = await reader(db, statements, undefined);
				const registry = AgentRegistry.global();
				registry.register({
					id: "Main",
					displayName: "Main",
					kind: "main",
					sessionFile: here.root,
					sessionStorage: first,
					session: null,
				});
				const { address } = registry.register({
					id: "Agent0001",
					displayName: "Agent0001",
					kind: "sub",
					parentId: "Main",
					status: "parked",
					sessionFile: here.file("Agent0001"),
					sessionStorage: first,
					session: null,
					activity: "task of Agent0001",
				});
				IrcBus.global().park({ from: "Main", to: "Agent0001", toAddress: address, body: "held" });

				const lookup = await ensurePersistedAgentsNamed(registry, here.root, second, ["Agent0000", "Agent0001"]);

				// The lookup read this tree through the second handle: it restored Agent0000, and read no transcript of the
				// agent it holds.
				const restored = registry.get("Agent0000");
				expect({
					failed: lookup.failed,
					restored: restored?.status,
					read: [here.file("Agent0000"), here.file("Agent0001")].map(file => statements.read.has(file)),
				}).toEqual({ failed: false, restored: "parked", read: [true, false] });
				// The agent it holds is the tree's, with the address and the mail it had, and the tree's root session.
				const kept = registry.get("Agent0001");
				expect({
					address: kept?.address,
					mail: IrcBus.global().take("Agent0001", undefined, kept?.address)?.body,
					root: kept?.history?.rootSessionId,
				}).toEqual({ address, mail: "held", root: restored?.history?.rootSessionId ?? "none" });
			},
			120_000,
		);
	}
});
