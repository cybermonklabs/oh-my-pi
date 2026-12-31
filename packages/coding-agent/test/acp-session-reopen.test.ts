/**
 * `session/load` and `session/resume` of a stored session from another directory than it was made in, and
 * from the session directory the program was started with. Sessions come from the factory `omp acp` uses and
 * are stored on disk, because both the lookup and the directory are decided there. Each host is a new agent
 * over the same files, as a new process is. The same stores then serve RPC mode's `open_session` and
 * `switch_session`, which find their session by the same rule.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Api } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import {
	findRpcOpenSessionTarget,
	findRpcSwitchTarget,
	handleRpcSessionChange,
	openRpcSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { findSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import { overlayTitleSlotContent } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { SQL } from "bun";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { rejectionMessage } from "./helpers/rejection";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, transcript } from "./session/sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./session/sql-statement-recorder";

const API: Api = "test-acp-session-reopen";
const PROVIDER = "reopen";

interface Host {
	agent: AcpAgent;
	/** The session the agent opened last. */
	session(): AgentSession;
	prompt(sessionId: string, text: string): Promise<void>;
}

interface World {
	dirA: string;
	dirB: string;
	/** The conversation of each request the model got. */
	requests: string[];
	start(sessionDir?: string, beforeCreate?: () => void): Host;
	join(...parts: string[]): string;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createWorld(): Promise<World> {
	const temp = await TempDir.create("@acp-session-reopen-");
	const previousAgentDir = getAgentDir();
	const agentDir = temp.join("agent");
	const dirA = temp.join("dir-a");
	const dirB = temp.join("dir-b");
	await Promise.all([agentDir, dirA, dirB].map(dir => fs.mkdir(dir, { recursive: true })));
	setAgentDir(agentDir);

	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
	const requests: string[] = [];
	modelRegistry.registerProvider(PROVIDER, {
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "test-key",
		api: API,
		models: [
			{
				id: "model-a",
				name: "Model A",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 1024,
			},
		],
		streamSimple: (requested, context) => {
			requests.push(JSON.stringify(context.messages));
			const stream = new AssistantMessageEventStream();
			const message = { ...createAssistantMessage("answer"), api: API, provider: PROVIDER, model: requested.id };
			stream.push({ type: "done", reason: "stop", message });
			return stream;
		},
	});
	const settings = await Settings.loadIsolated({ cwd: dirA, agentDir });
	cleanups.push(async () => {
		settings.cancelPendingSaves();
		AgentStorage.close();
		closeSessionIndex();
		authStorage.close();
		setAgentDir(previousAgentDir);
		await temp.remove();
	});

	return {
		dirA,
		dirB,
		requests,
		join: (...parts) => temp.join(...parts),
		start: (sessionDir, beforeCreate) => {
			let opened: AgentSession | undefined;
			const factory = createAcpSessionFactory({
				baseOptions: {
					agentDir,
					model: modelRegistry.find(PROVIDER, "model-a"),
					disableExtensionDiscovery: true,
					extensions: [],
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					rules: [],
					enableLsp: false,
					skipPythonPreflight: true,
				},
				settings,
				sessionDir,
				authStorage,
				modelRegistry,
				parsedArgs: { invalidFlagValues: [] },
				rawArgs: [],
				createSession: createAgentSession,
			});
			const connection = {
				sessionUpdate: async () => {},
				extNotification: async () => {},
				signal: new AbortController().signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const agent = new AcpAgent(
				connection,
				async (cwd, options) => {
					beforeCreate?.();
					const created = await factory(cwd, options);
					opened = created.session;
					return created;
				},
				undefined,
				{ sessionDir },
			);
			cleanups.push(() => agent.dispose());
			return {
				agent,
				session: () => opened!,
				prompt: async (sessionId, text) => {
					await agent.prompt({ sessionId, prompt: [{ type: "text", text }] });
				},
			};
		},
	};
}

describe("reopening a stored session from another directory", () => {
	const stores = [
		{ store: "the default session directory", own: false },
		{ store: "the program's own session directory", own: true },
	];
	for (const { store, own } of stores) {
		for (const method of ["loadSession", "resumeSession"] as const) {
			it(`${method} opens a session of ${store} in the directory of the request`, async () => {
				const world = await createWorld();
				const sessionDir = own ? world.join("own-sessions") : undefined;
				const first = world.start(sessionDir);
				const { sessionId } = await first.agent.newSession({ cwd: world.dirA, mcpServers: [] });
				await first.prompt(sessionId, "first life");
				const file = first.session().sessionManager.getSessionFile();
				await first.agent.dispose();

				const second = world.start(sessionDir);
				await second.agent[method]({ sessionId, cwd: world.dirB, mcpServers: [] });
				await second.prompt(sessionId, "second life");
				expect(world.requests.at(-1)).toContain("first life");
				expect(world.requests.at(-1)).toContain("second life");
				expect(second.session().sessionManager.getCwd()).toBe(world.dirB);
				// The conversation goes on in the file it was stored in, and has no second copy.
				expect(second.session().sessionManager.getSessionFile()).toBe(file!);
				await second.agent.dispose();

				const third = world.start(sessionDir);
				await third.agent[method]({ sessionId, cwd: world.dirA, mcpServers: [] });
				await third.prompt(sessionId, "third life");
				expect(world.requests.at(-1)).toContain("second life");
				expect(third.session().sessionManager.getCwd()).toBe(world.dirA);
				if (!own) expect(await findSessionFiles(sessionId)).toEqual([file!]);
			});
		}
	}

	it("opens a session whose own directory is gone", async () => {
		const world = await createWorld();
		const first = world.start();
		const { sessionId } = await first.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		await first.prompt(sessionId, "first life");
		await first.agent.dispose();
		await fs.rm(world.dirA, { recursive: true });

		const second = world.start();
		await second.agent.resumeSession({ sessionId, cwd: world.dirB, mcpServers: [] });
		await second.prompt(sessionId, "second life");
		expect(world.requests.at(-1)).toContain("first life");
		expect(second.session().sessionManager.getCwd()).toBe(world.dirB);
	});

	it.each([
		{ store: "the program's own session directory", own: true, gone: false },
		{ store: "the program's own session directory, its first directory gone", own: true, gone: true },
		{ store: "the default session directory", own: false, gone: false },
	])("stores the conversation after /session delete where the program stores one: $store", async ({ own, gone }) => {
		const world = await createWorld();
		const sessionDir = own ? world.join("own-sessions") : undefined;
		const first = world.start(sessionDir);
		const { sessionId } = await first.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		await first.prompt(sessionId, "first life");
		await first.agent.dispose();
		if (gone) await fs.rm(world.dirA, { recursive: true });

		const second = world.start(sessionDir);
		await second.agent.loadSession({ sessionId, cwd: world.dirB, mcpServers: [] });
		await second.prompt(sessionId, "/session delete");
		await second.prompt(sessionId, "a new conversation");
		expect(world.requests.at(-1)).not.toContain("first life");
		const file = second.session().sessionManager.getSessionFile()!;
		expect(await fs.readFile(file, "utf8")).toContain("a new conversation");
		expect(path.dirname(file)).toBe(sessionDir ?? SessionManager.getDefaultSessionDir(world.dirB));
	});

	it("forks a closed session of the program's own session directory", async () => {
		const world = await createWorld();
		const sessionDir = world.join("own-sessions");
		const first = world.start(sessionDir);
		const { sessionId } = await first.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		await first.prompt(sessionId, "first life");
		await first.agent.dispose();

		const second = world.start(sessionDir);
		const fork = await second.agent.unstable_forkSession({ sessionId, cwd: world.dirA, mcpServers: [] });
		await second.prompt(fork.sessionId, "second life");
		expect(world.requests.at(-1)).toContain("first life");
	});

	it("still finds a session of the default directory when the program has its own", async () => {
		const world = await createWorld();
		const first = world.start();
		const { sessionId } = await first.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		await first.prompt(sessionId, "first life");
		await first.agent.dispose();

		const second = world.start(world.join("own-sessions"));
		await second.agent.resumeSession({ sessionId, cwd: world.dirA, mcpServers: [] });
		await second.prompt(sessionId, "second life");
		expect(world.requests.at(-1)).toContain("first life");
	});
});

describe.each(LEASE_BACKENDS)("reopening a session of a shared $adapter store from another directory", backend => {
	const test = it.skipIf(backend.url === undefined);

	/** A world whose default store is a new database, with one closed session made in `dirA`. */
	async function createSharedWorld() {
		const world = await createWorld();
		const db = await openLeaseDb(backend.adapter, backend.url!);
		cleanups.push(() => db[Symbol.asyncDispose]());
		let requests = 0;
		const storage = await db.open({
			claims: false,
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => {
					requests++;
					return client.unsafe(query, values);
				},
				transaction: callback => {
					requests++;
					return client.transaction(callback);
				},
				...reserveWrapped(client, connection => {
					requests++;
					return { unsafe: (query, values) => connection.unsafe(query, values) };
				}),
			}),
		});
		const previous = defaultSessionStorage();
		setDefaultSessionStorage(storage);
		cleanups.push(() => setDefaultSessionStorage(previous));
		const first = world.start();
		const { sessionId } = await first.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		await first.prompt(sessionId, "first life");
		const file = first.session().sessionManager.getSessionFile()!;
		await first.agent.dispose();
		/** Opens the session from `cwd`: the file it opened, and the transactions and single statements that took. */
		const open = async (cwd: string) => {
			const host = world.start();
			requests = 0;
			await host.agent.resumeSession({ sessionId, cwd, mcpServers: [] });
			const taken = requests;
			const opened = host.session().sessionManager.getSessionFile();
			await host.prompt(sessionId, "next life");
			expect(world.requests.at(-1)).toContain("first life");
			await host.agent.dispose();
			return { opened, taken };
		};
		return { ...world, db, storage, sessionId, file, open };
	}

	test("reads that session alone, however many others the store holds", async () => {
		const world = await createSharedWorld();
		/** Stores `count` other sessions in each directory, as other programs do. */
		const storeOthers = async (count: number) => {
			for (const cwd of [world.dirA, world.dirB]) {
				for (let index = 0; index < count; index++) {
					const id = Bun.randomUUIDv7();
					const file = path.join(SessionManager.getDefaultSessionDir(cwd), `2026-12-05T00-00-00-000Z_${id}.jsonl`);
					await world.storage.writeText(file, transcript(id, "other", cwd));
				}
			}
		};
		await storeOthers(1);
		const few = [(await world.open(world.dirB)).taken, (await world.open(world.dirA)).taken];
		await storeOthers(20);
		expect([(await world.open(world.dirB)).taken, (await world.open(world.dirA)).taken]).toEqual(few);
	}, 30_000);

	test.each([{ named: "names" }, { named: "does not name" }])(
		"opens the copy in the request's directory when both copies end at the same turn and the id table $named it",
		async ({ named }) => {
			const world = await createSharedWorld();
			const own = path.join(SessionManager.getDefaultSessionDir(world.dirB), path.basename(world.file));
			const text = await world.storage.readText(world.file);
			await world.storage.writeText(own, text);
			// The other copy is the one written last: the time of a file does not decide.
			await world.storage.writeText(world.file, text);
			// A build that kept no id table wrote no row.
			if (named === "does not name") {
				await world.db.sql(`DELETE FROM ${world.db.table}_ids WHERE path = @1`, [own]);
			}
			expect((await world.open(world.dirB)).opened).toBe(own);
		},
		30_000,
	);

	test("finds the session in a listing when the id table names only a file that is gone", async () => {
		const world = await createSharedWorld();
		const { db, file } = world;
		await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [file]);
		await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [
			path.join(path.dirname(file), "..", "gone", path.basename(file)),
			world.sessionId,
		]);
		expect((await world.open(world.dirB)).opened).toBe(file);
	}, 30_000);

	/**
	 * Stores the world's conversation with one more turn, "later life", in `copy`, without a row in the id table: an
	 * older build wrote none, and an append adds none. Its header records `cwd` as the conversation's directory.
	 */
	async function storeNewerCopy(
		world: Pick<Awaited<ReturnType<typeof createSharedWorld>>, "dirA" | "file" | "storage" | "db">,
		copy: string,
		cwd = world.dirA,
	) {
		const text = (await world.storage.readText(world.file)).replace(JSON.stringify(world.dirA), JSON.stringify(cwd));
		const last = JSON.parse(text.trimEnd().split("\n").at(-1)!);
		const time = Date.parse(last.timestamp) + 60_000;
		const message = { role: "user", content: "later life", timestamp: time };
		const turn = {
			type: "message",
			id: "later",
			parentId: last.id,
			timestamp: new Date(time).toISOString(),
			message,
		};
		await world.storage.writeText(copy, `${text}${JSON.stringify(turn)}\n`);
		await world.db.sql(`DELETE FROM ${world.db.table}_ids WHERE path = @1`, [copy]);
	}

	/** What the model gets after `method` opened the world's session from `cwd`, and the file the session goes on in. */
	async function goOn(world: World & { sessionId: string }, method: "load" | "resume" | "fork", cwd: string) {
		const { agent, session, prompt } = world.start();
		const request = { sessionId: world.sessionId, cwd, mcpServers: [] };
		let { sessionId } = world;
		if (method === "load") await agent.loadSession(request);
		else if (method === "resume") await agent.resumeSession(request);
		else ({ sessionId } = await agent.unstable_forkSession(request));
		const file = session().sessionManager.getSessionFile();
		await prompt(sessionId, "next life");
		return { sent: world.requests.at(-1), file };
	}

	// No copy is in dir-c; dir-a holds the older one.
	test.each([
		["load", "dir-c"],
		["resume", "dir-c"],
		["fork", "dir-c"],
		["fork", "dir-a"],
	] as const)(
		"session/%s from %s opens the newest copy, recorded in dir-b, when only an older one has a row in the id table",
		async (method, from) => {
			const world = await createSharedWorld();
			const copy = path.join(SessionManager.getDefaultSessionDir(world.dirB), path.basename(world.file));
			await storeNewerCopy(world, copy, world.dirB);
			const cwd = world.join(from);
			await fs.mkdir(cwd, { recursive: true });
			const { sent, file } = await goOn(world, method, cwd);
			expect(sent).toContain("later life");
			if (method !== "fork") expect(file).toBe(copy);
			// A fork is a conversation of the request's directory.
			else expect(path.dirname(file!)).toBe(SessionManager.getDefaultSessionDir(cwd));
		},
		30_000,
	);

	/** A client of RPC mode in `cwd`: `session` still holds the empty conversation the program started with. */
	async function startRpc(world: World, cwd: string) {
		const { agent, session, prompt } = world.start();
		const started = await agent.newSession({ cwd, mcpServers: [] });
		/** Sends one of the requests that open a stored conversation; the answer's `cancelled`. */
		const open = async (
			by: "switch_session" | "open_session",
			params: { sessionId?: string; sessionDir?: string },
		) => {
			if (by === "open_session") {
				return (await openRpcSession(session(), await findRpcOpenSessionTarget(session(), params))).cancelled;
			}
			const target = await findRpcSwitchTarget(session().sessionManager, params);
			return (await handleRpcSessionChange(session(), { type: "switch_session", ...target })).data.cancelled;
		};
		return { session: session(), open, prompt: (text: string) => prompt(started.sessionId, text) };
	}

	/** {@link storeNewerCopy} with the row that names it, recorded and stored for `cwd`; returns its file. */
	async function storeNamedCopy(world: Parameters<typeof storeNewerCopy>[0], id: string, cwd: string) {
		const copy = path.join(SessionManager.getDefaultSessionDir(cwd), path.basename(world.file));
		await storeNewerCopy(world, copy, cwd);
		await world.db.sql(`INSERT INTO ${world.db.table}_ids (path, session_id) VALUES (@1, @2)`, [copy, id]);
		return copy;
	}

	test.each(["external", "own directory", "project directory"] as const)(
		"ACP resumes the newer indexed extensionless copy in its %s",
		async location => {
			const world = await createSharedWorld();
			const { db, storage, sessionId } = world;
			const copy =
				location === "own directory"
					? world.join("own-sessions", "work")
					: location === "project directory"
						? path.join(SessionManager.getDefaultSessionDir(world.dirB), "work")
						: world.join(".omp-sessions", "work");
			await fs.mkdir(path.dirname(copy), { recursive: true });
			await storeNewerCopy(world, copy);
			await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [copy, sessionId]);
			const original = await storage.readText(copy);
			const last = JSON.parse(original.trimEnd().split("\n").at(-1)!);
			const time = Date.parse(last.timestamp) + 60_000;
			const turn = {
				type: "message",
				id: "backup-only",
				parentId: last.id,
				timestamp: new Date(time).toISOString(),
				message: { role: "user", content: "backup-only life", timestamp: time },
			};
			const backup = `${copy}.1.bak`;
			await storage.writeText(backup, `${original}${JSON.stringify(turn)}\n`);
			const rows = await db.sql(`SELECT path FROM ${db.table}_ids WHERE session_id = @1`, [sessionId]);
			expect(rows.map(row => row.path).sort()).toEqual([world.file, copy, backup].sort());
			const sent: SentStatement[] = [];
			let lookup = false;
			const reader = await db.open({
				claims: false,
				createTable: false,
				load: false,
				wrap: client => recordingClient(client, sent, { recording: () => lookup }),
			});
			setDefaultSessionStorage(reader);
			const host = world.start(location === "own directory" ? path.dirname(copy) : undefined, () => {
				lookup = false;
			});
			lookup = true;
			await host.agent.resumeSession({ sessionId, cwd: world.dirA, mcpServers: [] });
			lookup = false;
			expect(host.session().sessionManager.getSessionFile()).toBe(copy);
			expect(sent.filter(({ sql }) => /^SELECT path, mtime_ms, byte_len FROM \S+$/.test(sql))).toEqual([]);
			expect(sent.filter(({ sql }) => sql.startsWith("SELECT f.path AS path, "))).toHaveLength(1);
			await host.prompt(sessionId, "next life");
			expect(world.requests.at(-1)).toContain("first life");
			expect(world.requests.at(-1)).toContain("later life");
			expect(world.requests.at(-1)).not.toContain("backup-only life");
		},
		30_000,
	);

	it.skipIf(backend.adapter !== "postgres" || backend.url === undefined).each(["id row", "own directory"] as const)(
		"an externally provisioned ACP lookup opens the newest copy from its %s without a session-table scan",
		async winner => {
			const world = await createSharedWorld();
			const { db, storage, sessionId } = world;
			const ownDir = path.dirname(world.file);
			const rowed = path.join(SessionManager.getDefaultSessionDir(world.dirB), path.basename(world.file));
			const own = path.join(ownDir, "current.jsonl");
			const original = overlayTitleSlotContent(await storage.readText(world.file), {
				title: "Keyed copy",
				source: "user",
				updatedAt: "2026-12-29T00:00:00.000Z",
			});
			const last = JSON.parse(original.trimEnd().split("\n").at(-1)!);
			const copyAt = async (file: string, text: string, minutes: number) => {
				const time = Date.parse(last.timestamp) + minutes * 60_000;
				const turn = {
					type: "message",
					id: `copy-${minutes}`,
					parentId: last.id,
					timestamp: new Date(time).toISOString(),
					message: { role: "user", content: text, timestamp: time },
				};
				await storage.writeText(file, `${original}${JSON.stringify(turn)}\n`);
			};
			await copyAt(rowed, "row-backed life", 1);
			if (winner === "own directory") await copyAt(own, "own-directory life", 2);
			else await storage.writeText(own, original);
			await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [own]);
			const stale = path.join(ownDir, `2026-12-05T00-00-00-000Z_${Bun.randomUUIDv7()}.jsonl`);
			await copyAt(stale, "another session", 4);
			await storage.writeText(stale, (await storage.readText(stale)).replaceAll(sessionId, Bun.randomUUIDv7()));
			await db.sql(`UPDATE ${db.table}_ids SET session_id = @1 WHERE path = @2`, [sessionId, stale]);
			await db.sql(
				`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) ` +
					`SELECT CAST(@1 AS TEXT) || n || '.jsonl', '', 0, 0 FROM generate_series(1, 512) AS n`,
				[`${SessionManager.getDefaultSessionDir(world.join("unrelated"))}/other-`],
			);
			const sent: SentStatement[] = [];
			let lookup = false;
			const reader = await db.open({
				claims: false,
				createTable: false,
				load: false,
				wrap: client => recordingClient(client, sent, { recording: () => lookup }),
			});
			setDefaultSessionStorage(reader);
			const host = world.start(undefined, () => {
				lookup = false;
			});
			lookup = true;
			await host.agent.resumeSession({ sessionId, cwd: world.dirA, mcpServers: [] });
			lookup = false;
			const opened = host.session().sessionManager.getSessionFile();
			interface PlanNode {
				"Node Type": string;
				"Relation Name"?: string;
				"Index Cond"?: string;
				Plans?: PlanNode[];
			}
			const scans = (node: PlanNode): PlanNode[] => [
				...(node["Relation Name"] === db.table &&
				(node["Node Type"] === "Seq Scan" || (/Index (Only )?Scan$/.test(node["Node Type"]) && !node["Index Cond"]))
					? [node]
					: []),
				...(node.Plans ?? []).flatMap(scans),
			];
			const plans: Array<{ sql: string; values: unknown[]; plan: PlanNode; scans: PlanNode[] }> = [];
			const planner = new SQL({ url: db.dsn, max: 1 });
			try {
				for (const statement of sent.filter(
					({ sql }) => sql.startsWith("SELECT ") && new RegExp(`\\b${db.table}\\b`).test(sql),
				)) {
					const [row] = await planner.transaction(async transaction => {
						// A tiny fixture must not hide an available key range behind a cheaper heap scan.
						await transaction.unsafe("SET LOCAL enable_seqscan = off");
						return (await transaction.unsafe(
							`EXPLAIN (FORMAT JSON) ${statement.sql}`,
							statement.values,
						)) as Array<{
							"QUERY PLAN": unknown;
						}>;
					});
					const value = row?.["QUERY PLAN"];
					const [plan] = (typeof value === "string" ? JSON.parse(value) : value) as Array<{ Plan: PlanNode }>;
					plans.push({ ...statement, plan: plan.Plan, scans: scans(plan.Plan) });
				}
			} finally {
				await planner.end();
			}
			console.log("ACP_KEYED_PLANS", JSON.stringify({ winner, opened, statements: sent, plans }));
			expect(plans.length).toBeGreaterThan(0);
			expect({ scans: plans.flatMap(plan => plan.scans), opened }, JSON.stringify(plans)).toEqual({
				scans: [],
				opened: winner === "id row" ? rowed : own,
			});
			await host.prompt(sessionId, "next life");
			expect(world.requests.at(-1)).toContain(winner === "id row" ? "row-backed life" : "own-directory life");
			expect(world.requests.at(-1)).not.toContain("another session");
		},
		60_000,
	);

	it.skipIf(backend.adapter !== "postgres" || backend.url === undefined)(
		"an externally provisioned ACP lookup with an id table stops at an indexed miss",
		async () => {
			const world = await createSharedWorld();
			const sent: SentStatement[] = [];
			let lookup = false;
			const reader = await world.db.open({
				claims: false,
				createTable: false,
				load: false,
				wrap: client => recordingClient(client, sent, { recording: () => lookup }),
			});
			setDefaultSessionStorage(reader);
			const host = world.start(undefined, () => {
				lookup = false;
			});
			const missing = Bun.randomUUIDv7();
			lookup = true;
			await expect(
				host.agent.resumeSession({ sessionId: missing, cwd: world.dirB, mcpServers: [] }),
			).rejects.toThrow(`ACP session not found: ${missing}`);
			lookup = false;
			const wholeLoads = sent.filter(({ sql }) => /^SELECT path, mtime_ms, byte_len FROM \S+$/.test(sql));
			const plans: Array<SentStatement & { plan: Array<Record<string, unknown>> }> = [];
			for (const statement of wholeLoads) {
				plans.push({
					...statement,
					plan: await world.db.sql(`EXPLAIN (FORMAT JSON) ${statement.sql}`, statement.values),
				});
			}
			console.log("ACP_KEYED_MISS", JSON.stringify({ statements: sent, plans }));
			expect(wholeLoads, JSON.stringify(plans)).toEqual([]);
			expect(() => reader.statSync(world.file)).toThrow(SessionIndexScopeError);
		},
		60_000,
	);

	it.skipIf(backend.adapter !== "postgres" || backend.url === undefined)(
		"an externally provisioned ACP lookup without an id table keeps the listing fallback",
		async () => {
			const world = await createSharedWorld();
			const file = path.join(path.dirname(world.file), `2026-12-05T00-00-00-000Z_${Bun.randomUUIDv7()}.jsonl`);
			await world.storage.rename(world.file, file);
			await world.db.sql(`DROP TABLE ${world.db.table}_ids`);
			const sent: SentStatement[] = [];
			let lookup = false;
			const reader = await world.db.open({
				claims: false,
				createTable: false,
				load: false,
				wrap: client => recordingClient(client, sent, { recording: () => lookup }),
			});
			setDefaultSessionStorage(reader);
			const host = world.start(undefined, () => {
				lookup = false;
			});
			lookup = true;
			await host.agent.resumeSession({ sessionId: world.sessionId, cwd: world.dirB, mcpServers: [] });
			lookup = false;
			expect(host.session().sessionManager.getSessionFile()).toBe(file);
			expect(sent.some(({ sql }) => /^SELECT path, mtime_ms, byte_len FROM \S+$/.test(sql))).toBe(true);
			await host.prompt(world.sessionId, "next life");
			expect(world.requests.at(-1)).toContain("first life");
		},
		60_000,
	);

	it
		.skipIf(backend.adapter !== "postgres" || backend.url === undefined)
		.each(["foreign session", "other-case header", "subagent transcript", "backup"] as const)(
		"an externally provisioned ACP lookup skips an ineligible %s before its own unindexed current.jsonl",
		async invalid => {
			const world = await createSharedWorld();
			const { db, storage, sessionId } = world;
			const original = await storage.readText(world.file);
			const current = path.join(path.dirname(world.file), "current.jsonl");
			await storage.writeText(current, original);
			await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [current]);
			const last = JSON.parse(original.trimEnd().split("\n").at(-1)!);
			const time = Date.parse(last.timestamp) + 60_000;
			const turn = {
				type: "message",
				id: "ineligible",
				parentId: last.id,
				timestamp: new Date(time).toISOString(),
				message: { role: "user", content: "ineligible life", timestamp: time },
			};
			let candidate = world.file;
			let text = `${original}${JSON.stringify(turn)}\n`;
			if (invalid === "foreign session") {
				text = text.replace('{"type":"session"', '{"origin":"chrome","type":"session"');
			} else if (invalid === "other-case header") {
				text = text.replaceAll(sessionId, sessionId.toUpperCase());
			} else {
				await storage.writeText(world.file, "null\n");
				candidate =
					invalid === "backup"
						? `${world.file}.1.bak`
						: path.join(world.file.slice(0, -".jsonl".length), path.basename(world.file));
			}
			await storage.writeText(candidate, text);
			await db.sql(`UPDATE ${db.table} SET mtime_ms = @1 WHERE path = @2`, [Date.now() + 60_000, candidate]);
			const sent: SentStatement[] = [];
			let lookup = false;
			const reader = await db.open({
				claims: false,
				createTable: false,
				load: false,
				wrap: client => recordingClient(client, sent, { recording: () => lookup }),
			});
			setDefaultSessionStorage(reader);
			const host = world.start(undefined, () => {
				lookup = false;
			});
			lookup = true;
			await host.agent.resumeSession({ sessionId, cwd: world.dirA, mcpServers: [] });
			lookup = false;
			expect(host.session().sessionManager.getSessionFile()).toBe(current);
			expect(sent.filter(({ sql }) => /^SELECT path, mtime_ms, byte_len FROM \S+$/.test(sql))).toEqual([]);
			expect(sent.filter(({ sql }) => sql.startsWith("SELECT f.path AS path, "))).toHaveLength(1);
			await host.prompt(sessionId, "next life");
			expect(world.requests.at(-1)).toContain("first life");
			expect(world.requests.at(-1)).not.toContain("ineligible life");
		},
		60_000,
	);

	it.skipIf(backend.adapter !== "postgres" || backend.url === undefined)(
		"an externally provisioned ACP lookup keeps direct copies under a generated-stem session directory",
		async () => {
			const world = await createSharedWorld();
			const { db, storage, sessionId } = world;
			const sessionDir = world.join(`2026-12-05T00-00-00-000Z_${sessionId}`, "own-sessions");
			const seed = path.join(sessionDir, path.basename(world.file));
			await storage.rename(world.file, seed);
			const current = path.join(sessionDir, "current.jsonl");
			await storeNewerCopy({ ...world, file: seed }, current);
			const sent: SentStatement[] = [];
			let lookup = false;
			const reader = await db.open({
				claims: false,
				createTable: false,
				load: false,
				wrap: client => recordingClient(client, sent, { recording: () => lookup }),
			});
			setDefaultSessionStorage(reader);
			const host = world.start(sessionDir, () => {
				lookup = false;
			});
			lookup = true;
			await host.agent.resumeSession({ sessionId, cwd: world.dirA, mcpServers: [] });
			lookup = false;
			expect(host.session().sessionManager.getSessionFile()).toBe(current);
			expect(sent.filter(({ sql }) => /^SELECT path, mtime_ms, byte_len FROM \S+$/.test(sql))).toEqual([]);
			expect(sent.filter(({ sql }) => sql.startsWith("SELECT f.path AS path, "))).toHaveLength(1);
			await host.prompt(sessionId, "next life");
			expect(world.requests.at(-1)).toContain("later life");
		},
		60_000,
	);

	test.each([
		["open_session", "sessionId", "dir-b"],
		["open_session", "sessionDir", "dir-b"],
		["switch_session", "sessionId", "dir-b"],
		["open_session", "sessionId", "gone"],
		["open_session", "sessionDir", "gone"],
		["switch_session", "sessionId", "gone"],
	] as const)(
		"RPC %s by %s opens the newest copy, recorded in %s, in the directory of an older one",
		async (by, key, elsewhere) => {
			const world = await createSharedWorld();
			const { sessionId, dirA } = world;
			const ownDir = path.dirname(world.file);
			const copy = await storeNamedCopy(world, sessionId, world.join(elsewhere));
			const rpc = await startRpc(world, dirA);
			expect(await rpc.open(by, key === "sessionId" ? { sessionId } : { sessionDir: ownDir })).toBe(false);
			const manager = rpc.session.sessionManager;
			expect([manager.getSessionFile(), manager.getCwd()]).toEqual([copy, dirA]);
			await rpc.prompt("next life");
			expect(world.requests.at(-1)).toContain("later life");
			// The next conversation is one of this directory again.
			await rpc.session.newSession();
			expect(path.dirname(manager.getSessionFile()!)).toBe(ownDir);
		},
		30_000,
	);

	test("RPC open_session opens one such conversation after another", async () => {
		const world = await createSharedWorld();
		const secondId = Bun.randomUUIDv7();
		const second = {
			...world,
			file: path.join(path.dirname(world.file), `2026-12-05T00-00-00-000Z_${secondId}.jsonl`),
		};
		const text = await world.storage.readText(world.file);
		await world.storage.writeText(second.file, text.replaceAll(world.sessionId, secondId));
		const copies = [
			await storeNamedCopy(world, world.sessionId, world.dirB),
			await storeNamedCopy(second, secondId, world.dirB),
		];
		const rpc = await startRpc(world, world.dirA);
		const opened: (string | undefined)[] = [];
		for (const sessionId of [world.sessionId, secondId]) {
			expect(await rpc.open("open_session", { sessionId })).toBe(false);
			opened.push(rpc.session.sessionFile);
		}
		expect(opened).toEqual(copies);
	}, 30_000);

	test("RPC mode still refuses a conversation with no copy recorded in its directory", async () => {
		const world = await createSharedWorld();
		await storeNamedCopy(world, world.sessionId, world.dirB);
		const dirC = world.join("dir-c");
		await fs.mkdir(dirC);
		const rpc = await startRpc(world, dirC);
		const before = rpc.session.sessionFile;
		const { sessionId } = world;
		expect(await rpc.open("open_session", { sessionId })).toBe(true);
		expect(await rpc.open("switch_session", { sessionId })).toBe(true);
		expect(rpc.session.sessionFile).toBe(before);
	}, 30_000);

	test("opens the newest copy when it is the request's own `current.jsonl` without a row in the id table", async () => {
		const world = await createSharedWorld();
		const copy = path.join(path.dirname(world.file), "current.jsonl");
		await storeNewerCopy(world, copy);
		expect(await goOn(world, "resume", world.dirA)).toEqual({
			sent: expect.stringContaining("later life"),
			file: copy,
		});
	}, 30_000);

	test("searches the file names for the id as it is, also with characters a LIKE pattern gives a meaning", async () => {
		const { storage, file, dirA } = await createSharedWorld();
		const named = (id: string) => path.join(path.dirname(file), `2026-12-05T00-00-00-000Z_${id}.jsonl`);
		for (const id of ["a_b%c!d", "aXb%c!d", "a_bXXc!d", "a_b%cd"]) {
			await storage.writeText(named(id), transcript(id, "life", dirA));
		}
		expect((await storage.findPathsNamedFor("a_b%c!d"))?.map(entry => entry.path)).toEqual([named("a_b%c!d")]);
	}, 30_000);

	test("opens no newer copy that lies in a conversation's own directory", async () => {
		const world = await createSharedWorld();
		await storeNewerCopy(world, path.join(world.file.slice(0, -".jsonl".length), path.basename(world.file)));
		expect((await goOn(world, "resume", world.dirB)).file).toBe(world.file);
	}, 30_000);

	/** What `session/load`, `session/resume` and `session/fork` of `sessionId` from `cwd` fail with. */
	async function refusals(world: World, sessionId: string, cwd: string): Promise<string[]> {
		const { agent } = world.start();
		const request = { sessionId, cwd, mcpServers: [] };
		return [
			await rejectionMessage(agent.loadSession(request)),
			await rejectionMessage(agent.resumeSession(request)),
			await rejectionMessage(agent.unstable_forkSession(request)),
		];
	}

	test("finds no subagent's transcript by its id", async () => {
		const world = await createSharedWorld();
		const id = Bun.randomUUIDv7();
		const file = path.join(world.file.slice(0, -".jsonl".length), "Helper.jsonl");
		await world.storage.writeText(file, transcript(id, "subagent", world.dirA));
		const notFound = Array(3).fill(`ACP session not found: ${id}`);
		expect(await refusals(world, id, world.dirA)).toEqual(notFound);
		expect(await refusals(world, id, world.dirB)).toEqual(notFound);
	}, 30_000);

	test("finds no session of another client by its id", async () => {
		const world = await createSharedWorld();
		const id = Bun.randomUUIDv7();
		const file = path.join(path.dirname(world.file), `2026-12-05T00-00-00-000Z_${id}.jsonl`);
		const text = transcript(id, "side panel", world.dirA).replace("{", '{"origin":"chrome",');
		await world.storage.writeText(file, text);
		const notFound = Array(3).fill(`ACP session not found: ${id}`);
		expect(await refusals(world, id, world.dirA)).toEqual(notFound);
		expect(await refusals(world, id, world.dirB)).toEqual(notFound);
	}, 30_000);

	test("finds no session by its id in other letter case", async () => {
		const world = await createSharedWorld();
		const id = world.sessionId.toUpperCase();
		const notFound = Array(3).fill(`ACP session not found: ${id}`);
		expect(await refusals(world, id, world.dirA)).toEqual(notFound);
		expect(await refusals(world, id, world.dirB)).toEqual(notFound);
	}, 30_000);

	test("finds no leftover backup of a session of another directory", async () => {
		const world = await createSharedWorld();
		const id = Bun.randomUUIDv7();
		const file = path.join(path.dirname(world.file), `2026-12-05T00-00-00-000Z_${id}.jsonl.1.bak`);
		await world.storage.writeText(file, transcript(id, "backup", world.dirA));
		expect(await refusals(world, id, world.dirB)).toEqual(Array(3).fill(`ACP session not found: ${id}`));
	}, 30_000);
});
