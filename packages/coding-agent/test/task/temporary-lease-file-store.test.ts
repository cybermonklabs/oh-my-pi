/**
 * A subagent of a parent without a session file keeps its transcript in its temporary lease as a file, under every
 * configured session store: `session.storage: sql` gets no row for it, which nothing would reclaim, and the host's
 * cleanup of the folder reclaims it. Its ref names the lease's file store, so every reader finds the transcript
 * whatever store the parent's session has: `history://`, `agent://`, the Agent Hub (transcript and activity), a shared
 * session's host, an RPC host's `get_subagent_messages`, a cold revive, a seance's source lookup and the lease's size
 * line. A subagent in a lease consults a session of the configured store there, as its parent does. With
 * `secrets.maskSessionStore` on, the file holds a held value's marker, as the store's rows did. The subagent runs on
 * the real executor against a scripted model ({@link openReviveEnv}).
 *
 * The `/dump all` archive (`AgentSession.dumpSessionArchiveToTmpDir`) reads no transcript of a subagent of a
 * parent without a session file: it collects subagents only below the parent's session file.
 */
import { SQL } from "bun";
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import {
	defaultSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
	temporaryLeaseStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { resolveSeanceSource } from "@oh-my-pi/pi-coding-agent/task/seance";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import {
	reportLeaseSizes,
	resetTemporaryLeasesForTests,
	temporaryLeasesForTests,
} from "@oh-my-pi/pi-coding-agent/task/temporary-leases";
import { logger } from "@oh-my-pi/pi-utils";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { openReviveEnv, type ReviveEnv, SPAWN_MODEL, SPAWN_TASK } from "./revive-harness";

const HELD_VALUE = "zq9-synthetic-service-4821";
const MARKER = "[REDACTED:env:SERVICE_API_KEY]";
const ID = "LeaseWorker";
/** A case spawns a subagent on the real executor. */
const CASE_TIMEOUT_MS = 60_000;

interface LeaseRun {
	env: ReviveEnv;
	/** The configured store: a real SQLite store. */
	sql: SqlSessionStorage;
	databaseUrl: string;
	lease: string;
	/** The subagent's transcript, `<lease>/<id>.jsonl`. */
	transcript: string;
	/** The context its parent (session id `root-session`, no session file) reads with, on `storage`. */
	caller(storage: SessionStorage): { sessionId: string; storage: SessionStorage };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Spawn kept-alive subagent {@link ID} from a parent without a session file, under a SQL store, and park it (`park: false` keeps it live). */
async function runLeaseChild(
	options: { settings?: Record<string, unknown>; assignment?: string; park?: boolean } = {},
): Promise<LeaseRun> {
	const env = await openReviveEnv(options.settings);
	cleanups.push(() => env.close());
	const savedTmpdir = process.env.TMPDIR;
	// Leases go to `os.tmpdir()`: a root of this test's own.
	const tmp = path.join(env.root, "tmp");
	await fsp.mkdir(tmp, { recursive: true });
	process.env.TMPDIR = tmp;
	resetTemporaryLeasesForTests();
	resetRegisteredArtifactDirsForTests();
	cleanups.push(() => {
		resetTemporaryLeasesForTests();
		resetRegisteredArtifactDirsForTests();
		if (savedTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmpdir;
	});
	// What main.ts installs for `session.storage: sql`.
	const databaseUrl = `sqlite://${path.join(env.root, "sessions.db")}`;
	const client = new SQL(databaseUrl);
	const sql = await SqlSessionStorage.create({ client });
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(sql);
	cleanups.push(async () => {
		await sql.drain();
		setDefaultSessionStorage(previous);
		await client.close();
	});
	const root = env.createLiveParent();
	env.installColdReviver(root);
	const execution = await runStructuredSubagent({
		session: root.toolSession,
		invocationKind: "task",
		assignment: options.assignment ?? SPAWN_TASK,
		agent: "task",
		model: SPAWN_MODEL,
		identity: { id: ID },
		keepAlive: true,
	});
	expect(execution.result.exitCode, execution.result.error).toBe(0);
	const lease = execution.artifactsDir;
	expect(path.basename(lease)).toStartWith("omp-task-");
	if (options.park !== false) {
		await env.park(ID);
		expect(AgentRegistry.global().get(ID)?.status).toBe("parked");
	}
	await sql.drain();
	const sessionId = root.toolSession.getSessionId?.() ?? "";
	return {
		env,
		sql,
		databaseUrl,
		lease,
		transcript: path.join(lease, `${ID}.jsonl`),
		caller: storage => ({ sessionId, storage }),
	};
}

/** What a later client of the configured database holds at `file` and under `dir`. */
async function sqlRows(run: LeaseRun, file: string, dir: string): Promise<{ exists: boolean; listed: string[] }> {
	const client = new SQL(run.databaseUrl);
	try {
		const reader = await SqlSessionStorage.create({ client });
		await reader.load?.({ dirs: [dir] });
		return { exists: await reader.exists(file), listed: reader.listFilesSync(dir, "*.jsonl") };
	} finally {
		await client.close();
	}
}

function readFileOrNull(file: string): string | null {
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

describe("a sessionless subagent's transcript under a SQL session store", () => {
	it(
		"is a file in the lease and no row in the store, and nothing is left once the lease folder is removed",
		async () => {
			// If this regresses, the transcript becomes rows of the configured database, which outlive the folder and
			// which nothing reclaims; or the run's end removes it with the lease.
			const run = await runLeaseChild();
			expect(readFileOrNull(run.transcript)).toContain(SPAWN_TASK);
			expect(await sqlRows(run, run.transcript, run.lease)).toEqual({ exists: false, listed: [] });

			await fsp.rm(run.lease, { recursive: true, force: true });
			expect(fs.existsSync(run.lease)).toBe(false);
			expect(await sqlRows(run, run.transcript, run.lease)).toEqual({ exists: false, listed: [] });

			// Control: a row at that path is seen by the same reader.
			await run.sql.writeText(run.transcript, '{"type":"session","id":"control"}\n');
			await run.sql.drain();
			expect(await sqlRows(run, run.transcript, run.lease)).toEqual({ exists: true, listed: [run.transcript] });
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"is located and read through history:// and agent:// by its parent, parked and after its release",
		async () => {
			// If this regresses, `history://<id>` locates a path with no file behind it, or reads nothing.
			const run = await runLeaseChild();
			const router = InternalUrlRouter.instance();
			const caller = run.caller(run.sql);
			const output = path.join(run.lease, `${ID}.md`);
			const read = async () => {
				const located = await router.locate(`history://${ID}`, caller);
				const history = await router.resolve(`history://${ID}`, caller);
				return {
					located,
					file: located === null ? null : readFileOrNull(located)?.includes(SPAWN_TASK),
					source: history.sourcePath,
					read: history.content.includes(SPAWN_TASK),
					output: await router.locate(`agent://${ID}`, caller),
				};
			};
			const expected = { located: run.transcript, file: true, source: run.transcript, read: true, output };
			// Parked: its registered ref answers.
			expect(await read()).toEqual(expected);
			// Released: unregistered, the lease scan answers.
			expect(await run.env.lifecycle.release(ID)).toBe(true);
			expect(AgentRegistry.global().get(ID)).toBeUndefined();
			expect(await read()).toEqual(expected);
			expect((await router.resolve(`agent://${ID}`, caller)).content.trim().length).toBeGreaterThan(0);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"is counted in the lease's size line",
		async () => {
			// If this regresses, the size walk sees a lease without its transcript.
			const run = await runLeaseChild();
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			await reportLeaseSizes({ thresholdBytes: 1 });
			const line = warn.mock.calls.find(
				([message, fields]) =>
					String(message).startsWith("Temporary subagent lease passed") &&
					(fields as { path?: string } | undefined)?.path === run.lease,
			);
			const bytes = (line?.[1] as { bytes?: number } | undefined)?.bytes ?? 0;
			const transcriptBytes = fs.existsSync(run.transcript) ? fs.statSync(run.transcript).blocks * 512 : null;
			expect(transcriptBytes).toBeGreaterThan(0);
			expect(bytes).toBeGreaterThanOrEqual(transcriptBytes ?? Number.POSITIVE_INFINITY);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"lets a sessionless task consult a session of the store, and read that session's subagents there",
		async () => {
			// If this regresses, the seance's fork reads its source from the lease's file store and fails before the
			// consult starts, or the consult's history:// looks for the source's subagents there and finds none.
			const run = await runLeaseChild();
			const parent = run.env.createLiveParent();
			expect(parent.toolSession.getSessionFile()).toBeNull();
			const cwd = parent.toolSession.cwd;
			const timestamp = new Date().toISOString();
			const transcript = (id: string, text: string) =>
				`${[
					{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd },
					{
						type: "message",
						id: "q1",
						parentId: null,
						timestamp,
						message: { role: "user", content: text, timestamp: Date.now() },
					},
				]
					.map(entry => JSON.stringify(entry))
					.join("\n")}\n`;
			const source = path.join(run.env.root, "saved", "saved-source.jsonl");
			const sourceChild = path.join(source.slice(0, -".jsonl".length), "SourceChild.jsonl");
			await run.sql.writeText(source, transcript("saved-source", "Probe source context"));
			await run.sql.writeText(sourceChild, transcript("source-child", "Source child marker"));
			await run.sql.drain();
			expect({ row: await run.sql.exists(source), file: fs.existsSync(source) }).toEqual({ row: true, file: false });

			const consult = await runStructuredSubagent({
				session: parent.toolSession,
				invocationKind: "task",
				assignment: "What did the source session ask?",
				agent: "seance",
				model: SPAWN_MODEL,
				sourceSession: source,
				identity: { id: "Consult" },
				keepAlive: false,
			});
			// The consult's own lookups: its transcript in its lease, the consulted tree beside the source.
			const consultContext = {
				sessionFile: path.join(consult.artifactsDir, "Consult.jsonl"),
				storage: temporaryLeaseStorage(),
				seanceSourceArtifactsDir: source.slice(0, -".jsonl".length),
			};
			const router = InternalUrlRouter.instance();
			const located = await router.locate("history://SourceChild", consultContext).catch(() => null);
			const read = await router
				.resolve("history://SourceChild", consultContext)
				.then(resource => resource.content.includes("Source child marker"))
				.catch(() => false);
			expect({
				source: consult.policy.preparedSession?.fork.sourceFile,
				exitCode: consult.result.exitCode,
				error: consult.result.error,
				located,
				read,
			}).toEqual({ source, exitCode: 0, error: undefined, located: sourceChild, read: true });
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"lets a subagent of a sessionless task consult a session of the store",
		async () => {
			// If this regresses, the subagent, whose own store is its lease's files, looks for the source there and stops
			// before the consult: "The selected session file was not found or could not be accessed."
			const run = await runLeaseChild({ park: false });
			const child = (AgentRegistry.global().get(ID)?.session as AgentSession | null | undefined)?.evalToolSession;
			expect(child?.getSessionFile()).toBe(run.transcript);
			const source = path.join(run.env.root, "saved", "saved-source.jsonl");
			await run.sql.writeText(source, sessionText(child!.cwd, "saved-source", "Probe source context"));
			await run.sql.drain();
			expect({ row: await run.sql.exists(source), file: fs.existsSync(source) }).toEqual({ row: true, file: false });

			expect(await consultFrom(child!, source, "ChildConsult")).toEqual({ source, exitCode: 0, error: undefined });
			// Control: the sessionless task's own consult of the same source.
			const parent = run.env.createLiveParent();
			expect(await consultFrom(parent.toolSession, source, "ParentConsult")).toEqual({
				source,
				exitCode: 0,
				error: undefined,
			});
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"lets a sessionless task consult its subagent's transcript in the lease",
		async () => {
			// If this regresses, the task looks for a path in the lease in the store's rows, where it is not.
			const run = await runLeaseChild();
			const parent = run.env.createLiveParent();
			expect(parent.toolSession.getSessionFile()).toBeNull();
			expect(await consultFrom(parent.toolSession, run.transcript, "LeaseConsult")).toEqual({
				source: run.transcript,
				exitCode: 0,
				error: undefined,
			});
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"resolves a seance source in a lease from the lease's files, by path, in an artifacts tree and in a session dir",
		async () => {
			// If this regresses, a lookup that the configured store's rows serve misses a transcript in a lease.
			const run = await runLeaseChild();
			const header = (await loadSessionFile(run.transcript, temporaryLeaseStorage())).entries[0] as { id: string };
			expect(header?.id).toBeString();
			const cwd = run.env.root;
			const source = path.join(run.env.root, "saved", "saved-source.jsonl");
			await run.sql.writeText(source, sessionText(cwd, "saved-source", "Probe source context"));
			await run.sql.drain();
			const lookup = (selector: string, hints: { artifactsDirHint?: string; sessionDirHint?: string } = {}) =>
				resolveSeanceSource(selector, { cwd, storage: run.sql, ...hints }).then(
					resolved => `found ${resolved.id} at ${resolved.file}`,
					(error: Error) => `error: ${error.message}`,
				);
			const found = `found ${header.id} at ${run.transcript}`;
			expect({
				store: await lookup(source),
				path: await lookup(run.transcript),
				artifactsTree: await lookup(ID, { artifactsDirHint: run.lease }),
				sessionDir: await lookup(header.id, { sessionDirHint: run.lease }),
			}).toEqual({ store: `found saved-source at ${source}`, path: found, artifactsTree: found, sessionDir: found });
		},
		CASE_TIMEOUT_MS,
	);
});

/** A session file: its header and one user message. */
function sessionText(cwd: string, id: string, text: string): string {
	const timestamp = new Date().toISOString();
	return `${[
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd },
		{
			type: "message",
			id: "q1",
			parentId: null,
			timestamp,
			message: { role: "user", content: text, timestamp: Date.now() },
		},
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/** Run the bundled seance from `session` on `source`; what it forked from and how it ended, or what it threw. */
async function consultFrom(
	session: Parameters<typeof runStructuredSubagent>[0]["session"],
	source: string,
	id: string,
): Promise<{ source?: string; exitCode?: number; error?: string; threw?: string }> {
	try {
		const consult = await runStructuredSubagent({
			session,
			invocationKind: "task",
			assignment: "What did the source session ask?",
			agent: "seance",
			model: SPAWN_MODEL,
			sourceSession: source,
			identity: { id },
			keepAlive: false,
		});
		return {
			source: consult.policy.preparedSession?.fork.sourceFile,
			exitCode: consult.result.exitCode,
			error: consult.result.error,
		};
	} catch (error) {
		return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
	}
}

/** Only the members CollabHost touches while a guest joins and fetches (`test/collab/host-transcript-storage.test.ts`). */
function hostContext(storage: SessionStorage): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: {
			getStorage: () => storage,
			getSessionId: () => "root-session",
			getCwd: () => "/tmp",
			snapshotForReplication: () => ({
				header: { type: "session", id: "root-session", timestamp: new Date().toISOString(), cwd: "/tmp" },
				entries: [],
			}),
			onEntryAppended: undefined,
		},
		session: {
			isStreaming: false,
			queuedMessageCount: 0,
			sessionName: "test",
			model: undefined,
			thinkingLevel: undefined,
			subscribe: () => () => {},
			emitNotice: () => {},
			promptCustomMessage: () => Promise.resolve(),
			abort: () => Promise.resolve(),
		},
		eventBus: undefined,
		statusLine: {
			setCollabStatus: () => {},
			invalidate: () => {},
			getCachedContextBreakdown: () => ({ usedTokens: 0, contextWindow: 0 }),
		},
		ui: { requestRender: () => {} },
		showStatus: () => {},
		collabHost: undefined,
	} as unknown as InteractiveModeContext;
}

/** The transcript a guest of a shared session gets from its host with `fetch-transcript`. */
async function fetchFromHost(storage: SessionStorage, agentId: string): Promise<CollabFrame> {
	installInMemoryRelay();
	const host = new CollabHost(hostContext(storage));
	await host.start("ws://localhost:8787");
	const parsed = parseCollabLink(host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key: await importRoomKey(parsed.key) });
	try {
		const frames: CollabFrame[] = [];
		let arrived = Promise.withResolvers<void>();
		socket.onFrame = frame => {
			if (frame.t !== "welcome" && frame.t !== "transcript") return;
			frames.push(frame);
			arrived.resolve();
		};
		const next = async (): Promise<CollabFrame> => {
			while (frames.length === 0) {
				await arrived.promise;
				arrived = Promise.withResolvers<void>();
			}
			return frames.shift() as CollabFrame;
		};
		socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name: "transcript-reader" });
		socket.connect();
		expect((await next()).t).toBe("welcome");
		socket.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 0 } as CollabFrame);
		return await next();
	} finally {
		socket.close();
		await host.stop("test done");
		uninstallInMemoryRelay();
	}
}

describe("the readers of a sessionless subagent's transcript", () => {
	it.each([
		["the configured SQL store", "sql"],
		["an in-memory store, as --no-session gives it", "memory"],
	] as const)(
		"read it through the Agent Hub, its activity, history://, an RPC host and a shared session's host when the parent's session has %s",
		async (_label, kind) => {
			// If this regresses, the ref names the parent's store instead of the lease's file store, or a reader reads the
			// parent's store for a path in a lease, and each such reader looks for the transcript where it is not.
			const run = await runLeaseChild();
			const storage: SessionStorage = kind === "sql" ? run.sql : new MemorySessionStorage();
			const hub = createAgentHubRuntime({ storage, registry: AgentRegistry.global() });
			const viaHub = {
				size: hub.transcript.stat(run.transcript)?.size ?? 0,
				read: (await hub.transcript.readFrom(run.transcript, 0)).includes(SPAWN_TASK),
			};
			await hub.activity.sync(ID, run.transcript);
			const activityRows = hub.activity.recent(ID, 12).length;
			const rpc = await readRpcSubagentTranscript(run.transcript, 0, storage);
			const viaRpc = { entries: rpc.entries.length > 0, read: JSON.stringify(rpc.messages).includes(SPAWN_TASK) };
			const history = await InternalUrlRouter.instance().resolve(`history://${ID}`, run.caller(storage));
			const fetched = await fetchFromHost(storage, ID);
			const viaHost =
				fetched.t === "transcript" ? { text: fetched.text.includes(SPAWN_TASK), error: fetched.error } : {};
			expect({
				viaHub,
				activity: activityRows > 0,
				viaRpc,
				history: history.content.includes(SPAWN_TASK),
				viaHost,
			}).toEqual({
				viaHub: { size: fs.statSync(run.transcript).size, read: true },
				activity: true,
				viaRpc: { entries: true, read: true },
				history: true,
				viaHost: { text: true, error: undefined },
			});
		},
		CASE_TIMEOUT_MS,
	);
});

describe("secrets.maskSessionStore and a sessionless subagent's transcript file", () => {
	it.each([
		[true, "holds the marker and not the held value"],
		[false, "holds the held value (control)"],
	] as const)(
		"with the setting %p, the file in the lease %s",
		async (maskOn, _label) => {
			// If this regresses, the transcript file in the lease holds a held value in clear while masking is on.
			spyOn(storeMask, "processSessionStoreMasker").mockImplementation(
				agentDir => new storeMask.SessionStoreMasker({ env: () => ({ SERVICE_API_KEY: HELD_VALUE }), agentDir }),
			);
			const run = await runLeaseChild({
				settings: { "secrets.maskSessionStore": maskOn },
				assignment: `${SPAWN_TASK} The service key is ${HELD_VALUE}.`,
			});
			const text = readFileOrNull(run.transcript) ?? "";
			expect({ file: text.length > 0, marker: text.includes(MARKER), value: text.includes(HELD_VALUE) }).toEqual({
				file: true,
				marker: maskOn,
				value: !maskOn,
			});
			expect(temporaryLeasesForTests()).toEqual([run.lease]);
		},
		CASE_TIMEOUT_MS,
	);
});
