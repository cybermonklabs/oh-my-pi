/**
 * What a session manager's close waits for on a SQL store (SQLite in a temporary directory): the writes of its own
 * file, of each file it left (`/new`, a fork), and of their subagents' transcripts, and no other session's. Every
 * in-process session writes through one store, so on a busy process another session has a write open at almost every
 * moment: a close that waits for the whole store to be idle can wait without end, and a parked subagent whose close
 * waits holds every message sent to it for as long. Process exit still waits for every close in flight.
 *
 * A write is held open at a real await of the store's write path: a transcript write first lands the blobs its content
 * names (`SqlBlobTier.land`), outside the store's one-call-at-a-time SQLite queue, so the held write keeps its path's
 * op in flight and leaves every other statement free. Each held write is let go in a `finally`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

// The bounds are real time: the store's writes run on SQLite, which no fake timer reaches. A step that should end
// settles at once and clears its bound; only a close that must wait is watched for HELD_MS.
/** How long a step that should end may take before the case reports it held. */
const STEP_MS = 10_000;
/** How long a close that must wait is watched before the held write is let go. */
const HELD_MS = 1_500;
const WORKER = "01a2f000-0000-7000-8000-0000000000f3";

type Outcome = "settled" | "held" | `rejected: ${string}`;

/** How `promise` ends within `ms`: settled, rejected (with its message), or still held. */
async function within(promise: Promise<unknown>, ms: number): Promise<Outcome> {
	const timer = Promise.withResolvers<"held">();
	const handle = setTimeout(() => timer.resolve("held"), ms);
	try {
		return await Promise.race([
			promise.then(
				() => "settled" as const,
				(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}` as const,
			),
			timer.promise,
		]);
	} finally {
		clearTimeout(handle);
	}
}

interface HeldWrites {
	/** The blob reference a write's content names to be held. */
	readonly ref: string;
	/** Settles once a write that names {@link ref} is held. */
	readonly reached: Promise<void>;
	/** Let every held write, and each later one, go on. */
	open(): void;
}

/**
 * Hold, until `open()`, every write of `storage` whose content names a stored blob: the write's op stays queued and in
 * flight on its path, as a write of a busy session does, before it reaches SQLite.
 */
async function holdWritesNamingABlob(storage: SqlSessionStorage): Promise<HeldWrites> {
	const data = Buffer.from(`a session image ${crypto.randomUUID()}`);
	const hash = new Bun.SHA256().update(data).digest("hex");
	const tier = storage.blobTier as unknown as {
		store(hash: string, data: Buffer, mimeType: string | undefined): void;
		land(hashes?: Iterable<string>): Promise<void>;
	};
	tier.store(hash, data, "image/png");
	await tier.land([hash]);
	const land = tier.land.bind(tier);
	let gate: PromiseWithResolvers<void> | undefined = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	vi.spyOn(tier, "land").mockImplementation(async hashes => {
		const named = hashes === undefined ? [] : [...hashes];
		if (gate && named.includes(hash)) {
			reached.resolve();
			await gate.promise;
		}
		return land(hashes === undefined ? undefined : named);
	});
	return {
		ref: `blob:sha256:${hash}`,
		reached: reached.promise,
		open() {
			gate?.resolve();
			gate = undefined;
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a session close on a SQL store that other sessions write to", () => {
	it("returns while another session of the store always has a write open", async () => {
		// If this regresses, a close waits until no session of the process has a write open, which on a busy
		// process need not happen: on 2026-12-31 LEGION had 91 closes waiting, the longest 6,349 s.
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open({ claims: false });
		const sessions = db.dir.join("sessions");
		const held = await holdWritesNamingABlob(storage);
		const closing = SessionManager.create(db.dir.path(), sessions, storage, { suppressBreadcrumb: true });
		closing.appendMessage(userTurn("the closing session's question"));
		await closing.ensureOnDisk();
		await closing.flush();
		const file = closing.getSessionFile() as string;
		const other = SessionManager.create(db.dir.path(), sessions, storage, { suppressBreadcrumb: true });
		try {
			other.appendMessage(userTurn(`the other session's turn, with ${held.ref}`));
			void other.ensureOnDisk().catch(() => undefined);
			expect(await within(held.reached, STEP_MS)).toBe("settled");
			expect(await within(closing.close(), STEP_MS)).toBe("settled");
			expect((await db.row(file))?.content).toContain("the closing session's question");
		} finally {
			held.open();
			await other.close();
		}
		expect((await db.row(other.getSessionFile() as string))?.content).toContain("the other session's turn");
	}, 60_000);

	for (const { how, leave } of [
		{ how: "/new", leave: (manager: SessionManager) => manager.newSession() },
		{ how: "a fork", leave: (manager: SessionManager) => manager.fork() },
	]) {
		it(`returns only once a subagent's write into the session ${how} left is stored`, async () => {
			// If this regresses, a process that exits once the close returned loses the write a subagent of the
			// left session still had open: nothing else at exit waits for it.
			await using db = await openLeaseDb("sqlite", "sqlite");
			const storage = await db.open({ claims: false });
			const held = await holdWritesNamingABlob(storage);
			const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions"), storage, {
				suppressBreadcrumb: true,
			});
			manager.appendMessage(userTurn("a question"));
			await manager.ensureOnDisk();
			await manager.flush();
			const left = manager.getSessionFile() as string;
			const worker = path.join(left.slice(0, -".jsonl".length), "Worker.jsonl");
			await leave(manager);
			expect(manager.getSessionFile()).not.toBe(left);
			manager.appendMessage(userTurn("in the session it went on in"));
			await manager.flush();
			storage.writeTextSync(worker, transcript(WORKER, `the subagent's last line, with ${held.ref}`));
			let close: Promise<void> | undefined;
			try {
				expect(await within(held.reached, STEP_MS)).toBe("settled");
				close = manager.close();
				expect(await within(close, HELD_MS)).toBe("held");
			} finally {
				held.open();
			}
			expect(await within(close, STEP_MS)).toBe("settled");
			expect((await db.row(worker))?.content).toContain("the subagent's last line");
		}, 60_000);
	}
});

describe("process exit while a write of another session is held", () => {
	for (const { variant, what } of [
		{ variant: "close-in-flight", what: "whose close is in flight" },
		{ variant: "no-claims", what: "on a store with no claims, which nothing closes" },
		{ variant: "raw-child", what: "in a subagent transcript written under no claim, after its root closed" },
		{ variant: "late-close", what: "whose close a cleanup callback starts 50 ms into the exit" },
	]) {
		it(`stores the last entry of a session the closing one knows nothing of, ${what}`, async () => {
			// If this regresses, a normal exit (postmortem's pass, as `/exit` and the end of a `-p` run) returns once
			// the mode's own session closed: a close waits only for its own sessions, so another session's write still
			// queued loses its entry. 6920f394 stored it only because a close then waited for the whole store; on
			// 2026-12-31 each of these lost it once the close waited for its own files alone.
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-close-exit-"));
			try {
				// Bun's own `timeout`, not the `timeout` binary: a runner that clears the environment has no PATH to find it.
				const child = Bun.spawn(
					[process.execPath, path.join(import.meta.dir, "session-close-exit-child.ts"), dir, "500", variant],
					{
						stdout: "pipe",
						stderr: "pipe",
						timeout: 30_000,
					},
				);
				const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
				expect({ code, err: err.includes("error") ? err : "" }).toEqual({ code: 0, err: "" });
				const files = (await Bun.file(path.join(dir, "files.json")).json()) as { a: string; b: string };
				const sql = new SQL(`sqlite://${path.join(dir, "sessions.db")}`);
				try {
					const stored = async (file: string) => {
						const rows = (await sql.unsafe("SELECT content FROM exit_sessions WHERE path = ?", [file])) as Array<{
							content: string;
						}>;
						const parts = (await sql.unsafe(
							"SELECT content FROM exit_sessions_parts WHERE path = ? ORDER BY start_offset",
							[file],
						)) as Array<{ content: string }>;
						return (
							rows.map(row => String(row.content)).join("") + parts.map(part => String(part.content)).join("")
						);
					};
					expect(await stored(files.a)).toContain("A: the session the mode closes");
					expect(await stored(files.b)).toContain("B: LAST ENTRY");
				} finally {
					await sql.close();
				}
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		}, 60_000);
	}
});

describe("a message to a parked subagent on a SQL store that another session writes to", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("is delivered while another session always has a write open", async () => {
		// If this regresses, the park's close waits for the other session's write, and the message waits for the
		// park to end (AgentLifecycleManager.ensureLiveTarget): a finished subagent's every message hangs as long.
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open({ claims: false });
		const sessions = db.dir.join("sessions");
		const held = await holdWritesNamingABlob(storage);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected the bundled model");
		const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
		const subManager = SessionManager.create(db.dir.path(), sessions, storage, { suppressBreadcrumb: true });
		subManager.appendMessage(userTurn("the subagent's task"));
		await subManager.ensureOnDisk();
		await subManager.flush();
		const sub = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["test"], tools: [] },
				streamFn: mock.stream,
			}),
			sessionManager: subManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, db.dir.join("models.yml")),
			agentId: "0-Sub",
		});
		const delivered: string[] = [];
		const revived = {
			isStreaming: false,
			deliverIrcMessage: async (message: IrcMessage) => {
				delivered.push(message.body);
				return "woken" as const;
			},
			emitIrcRelayObservation: () => {},
			dispose: async () => {},
		} as unknown as AgentSession;
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		registry.register({ id: "0-Main", displayName: "main", kind: "main", session: revived });
		registry.register({
			id: "0-Sub",
			displayName: "sub",
			kind: "sub",
			parentId: "0-Main",
			session: sub,
			sessionFile: subManager.getSessionFile(),
		});
		registry.setStatus("0-Sub", "idle");
		lifecycle.adopt("0-Sub", { idleTtlMs: 60_000, revive: async () => revived });
		const other = SessionManager.create(db.dir.path(), sessions, storage, { suppressBreadcrumb: true });
		let park: Promise<void> | undefined;
		try {
			other.appendMessage(userTurn(`the other session's turn, with ${held.ref}`));
			void other.ensureOnDisk().catch(() => undefined);
			expect(await within(held.reached, STEP_MS)).toBe("settled");
			park = lifecycle.park("0-Sub");
			// The park detaches the session after a turn of microtasks, then disposes it; the message goes out once it
			// is detached, so it waits for the park (a message before that would keep the live session).
			for (let turn = 0; turn < 100 && registry.get("0-Sub")?.status !== "parked"; turn++) await Promise.resolve();
			expect(registry.get("0-Sub")?.status).toBe("parked");
			const receipt = IrcBus.global().send({ from: "0-Main", to: "0-Sub", body: "which codeword?" });
			expect(await within(receipt, STEP_MS)).toBe("settled");
			expect(delivered).toEqual(["which codeword?"]);
			expect(await within(park, STEP_MS)).toBe("settled");
		} finally {
			held.open();
			await park;
			await other.close();
			authStorage.close();
		}
	}, 60_000);
});
