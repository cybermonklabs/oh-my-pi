/**
 * What a close and a flush do while a write will not settle: how long they wait, what they say while they wait,
 * and what they report when they give up.
 *
 * Each row holds a write on the store's own writer, not on a file whose position another handle could move, so a
 * pass means the wait ended, not that something else moved. The bounds are set here, in the test, with the
 * setters: under `bun test` the preload strips every `OMP_*` variable except `OMP_TEST_*`
 * (`scripts/test-env.ts`), so a bound named in the shell reaches no manager in this process.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	SESSION_WAIT,
	SESSION_WAIT_NOTICE_AFTER_MS,
	SessionCloseNotDrainedError,
	SessionFlushNotDrainedError,
	SessionManager,
	setSessionCloseDrainBoundMs,
	setSessionFlushDrainBoundMs,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { HeldBackend } from "./held-session-backend";

const HELD = "a write that is never let go";

/** The bound every row sets, short enough that a row that keeps it ends well inside its own window. */
const BOUND_MS = 400;

/** How long a row waits before it calls a wait hung: a wait that ends is the code's doing, not a race. */
const WINDOW_MS = 3_000;

/**
 * How `step` ended within `ms`, or `"hung"` when it had not ended by then.
 *
 * A real wait, not a fake clock: what is measured here is whether a wait that NO event will ever end returns
 * anyway, so there is no signal to await, and a fake clock drives neither the store's writer nor the deadline the
 * code under test sets with `setTimeout`. The sibling probes measure the same way (`drain-close-hang.test.ts`).
 */
async function within(step: Promise<unknown>, ms: number): Promise<string> {
	const outcome = step.then(
		() => "ended",
		(error: unknown) => `failed: ${error instanceof Error ? error.constructor.name : String(error)}`,
	);
	return await Promise.race([outcome, Bun.sleep(ms).then(() => "hung")]);
}

describe("the bound a close and a flush wait under, and what they say", () => {
	let dir: string;

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		setSessionCloseDrainBoundMs(BOUND_MS);
		setSessionFlushDrainBoundMs(BOUND_MS);
		dir = await mkdtemp(path.join(tmpdir(), "close-flush-wait-bounds-"));
	});

	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		setSessionCloseDrainBoundMs(undefined);
		setSessionFlushDrainBoundMs(undefined);
		await rm(dir, { recursive: true, force: true });
	});

	const openManager = async (
		backend: HeldBackend,
	): Promise<{ storage: IndexedSessionStorage; manager: SessionManager; sessions: string }> => {
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const project = path.join(dir, "project");
		const sessions = path.join(dir, "sessions", "-project-");
		const manager = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		return { storage, manager, sessions };
	};

	it("a flush ends at its bound and names the path it did not land, although the write never settles", async () => {
		// If this regresses, flush() waits for the store with no deadline: the 96-minute hold the pod measured was
		// on this path, not on close's.
		const backend = new HeldBackend(HELD);
		const { manager } = await openManager(backend);
		const file = manager.getSessionFile() as string;
		manager.appendMessage(createAssistantMessage(HELD));
		await backend.issued.promise;
		const flushing = manager.flush();
		const outcome = await within(flushing, WINDOW_MS);
		const refusal = await flushing.catch((error: unknown) => error);
		backend.release();
		await manager.close().catch(() => undefined);
		expect({
			outcome,
			named: refusal instanceof SessionFlushNotDrainedError ? refusal.paths.includes(file) : refusal,
			bound: refusal instanceof SessionFlushNotDrainedError ? refusal.boundMs : undefined,
			wait: refusal instanceof SessionFlushNotDrainedError ? (refusal.wait ?? "") : "",
		}).toEqual({
			outcome: "failed: SessionFlushNotDrainedError",
			named: true,
			bound: BOUND_MS,
			wait: expect.stringContaining(SESSION_WAIT.flushWriter),
		});
	}, 30_000);

	it("says it is waiting, with the count and the path, before its bound ends the wait", async () => {
		// If this regresses, a user watching a close or a flush sees nothing at all until the bound, and takes the
		// wait for a hang. The bound here is longer than the notice, which is the point: the notice comes first.
		setSessionFlushDrainBoundMs(SESSION_WAIT_NOTICE_AFTER_MS + 1_500);
		const backend = new HeldBackend(HELD);
		const { manager } = await openManager(backend);
		const file = manager.getSessionFile() as string;
		const said: string[] = [];
		const stop = manager.onWaitNotice(line => said.push(line));
		manager.appendMessage(createAssistantMessage(HELD));
		await backend.issued.promise;
		const flushing = manager.flush();
		// The notice is driven by a real timer in the code under test, so the row watches the real clock for it.
		const first = await Promise.race([
			(async () => {
				while (said.length === 0) await Bun.sleep(25);
				return said[0] as string;
			})(),
			Bun.sleep(SESSION_WAIT_NOTICE_AFTER_MS + 1_200).then(() => "nothing was said"),
		]);
		backend.release();
		await flushing.catch(() => undefined);
		stop();
		await manager.close().catch(() => undefined);
		expect({
			said: first,
			counts: /waiting for \d+ writes? to land on /.test(first),
			names: first.includes(file),
		}).toEqual({ said: expect.stringContaining("waiting for"), counts: true, names: true });
	}, 30_000);

	it("a second close rejects while a write under the session the first close named is still held", async () => {
		// If this regresses, a close after a refused close answers success although the store never took the
		// write: the first close's own promises cover writes this manager began, and a subagent's transcript
		// write under the session it holds is not one of them. An exit on that success loses the transcript.
		const backend = new HeldBackend(HELD);
		const { storage, manager } = await openManager(backend);
		const file = manager.getSessionFile() as string;
		const worker = `${file.slice(0, -".jsonl".length)}/Worker.jsonl`;
		manager.appendMessage(createAssistantMessage("a line of the session that closes"));
		await manager.flush();
		// A write of the subagent's transcript, which this manager never began, and which never settles.
		const held = storage.writeText(worker, `${HELD}\n`).catch(() => undefined);
		await backend.issued.promise;
		const first = await manager.close().then(
			() => "ended",
			(error: unknown) => (error instanceof SessionCloseNotDrainedError ? "refused" : `failed: ${String(error)}`),
		);
		const second = await within(manager.close(), WINDOW_MS);
		backend.release();
		await held;
		await storage.drain(worker).catch(() => undefined);
		const third = await manager.close().then(
			() => "ended",
			(error: unknown) => `failed: ${error instanceof Error ? error.constructor.name : String(error)}`,
		);
		expect({ first, second, third, stored: backend.files.get(worker) }).toEqual({
			first: "refused",
			second: "failed: SessionCloseNotDrainedError",
			// The control that can fail: once the bytes are in the store, a close resolves. A row where the third
			// close also refused would prove nothing about the second.
			third: "ended",
			stored: `${HELD}\n`,
		});
	}, 30_000);

	it("a second close rejects when the write the first close gave up on settled by FAILING", async () => {
		// Settled is not enough. A write that ends by failing is a write the store does not hold, and a close that
		// answers success on it loses the user's words quietly — the worst of the three endings, since the process
		// then exits believing the session is saved.
		const backend = new HeldBackend(() => false);
		// The store takes the line in NO shape: it holds the line it is sent, and then refuses it WITHOUT storing
		// it, as a server does that answers a write it never committed. The repair's whole body carries the same
		// line, and is refused the same way, so the line is really gone when the waiting ends.
		const refusedWrite = (): Error => new Error("the store refused this write after holding it");
		const issued = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		const writeFull = backend.writeFull.bind(backend);
		const refuse = async (): Promise<never> => {
			issued.resolve();
			await gate.promise;
			throw refusedWrite();
		};
		backend.append = async (file: string, line: string): Promise<void> =>
			line.includes(HELD) ? refuse() : append(file, line);
		backend.writeFull = async (file: string, content: string): Promise<void> =>
			content.includes(HELD) ? refuse() : writeFull(file, content);
		const { storage, manager } = await openManager(backend);
		const file = manager.getSessionFile() as string;
		manager.appendMessage(createAssistantMessage(HELD));
		await issued.promise;
		const first = await manager.close().then(
			() => "ended",
			(error: unknown) => (error instanceof SessionCloseNotDrainedError ? "refused" : `failed: ${String(error)}`),
		);
		gate.resolve();
		// The row's own control, read from the store's own bytes: the line must really be GONE. A store that took
		// it after all, by a repair or by a retry, would make the second close's success right, and this row would
		// then be testing nothing. A drain that resolves says only that nothing is queued any more.
		await storage.drain(file).catch(() => undefined);
		const drained = backend.files.get(file)?.includes(HELD) === true ? "took the write" : "refused the write";
		const second = await manager.close().then(
			() => "ended",
			(error: unknown) => (error instanceof SessionCloseNotDrainedError ? "refused" : `failed: ${String(error)}`),
		);
		expect({ first, drained, second }).toEqual({
			first: "refused",
			drained: "refused the write",
			second: "refused",
		});
	}, 30_000);

	it("a sealed session's close ends at its bound when the retry its 25P03 refusal sends stalls", async () => {
		// The one wait a close makes on the store OUTSIDE the store's own queue: the retry send a sealed session
		// makes after the server ended its idle transaction. If this regresses, that retry waits as long as the
		// database does, and the exit behind it waits with it — on the very store that has just stalled once.
		const backend = new HeldBackend(() => false);
		const { manager } = await openManager(backend);
		manager.appendMessage(createAssistantMessage("a line of the sealed session"));
		await manager.flush();
		let armed = false;
		let sent = false;
		const stall = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		const writeFull = backend.writeFull.bind(backend);
		// Every send of the close's own publish and its repairs meets the server's end of an idle transaction.
		// The send the close makes while it HOLDS the transcript is the retry, and that one never answers.
		const gate = async (send: () => Promise<void>): Promise<void> => {
			if (!armed) return send();
			if (!manager.holdsTranscript()) {
				throw Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), {
					code: "ERR_POSTGRES_SERVER_ERROR",
					errno: "25P03",
				});
			}
			sent = true;
			await stall.promise;
			return send();
		};
		backend.append = async (file: string, line: string): Promise<void> => gate(() => append(file, line));
		backend.writeFull = async (file: string, content: string): Promise<void> => gate(() => writeFull(file, content));
		manager.appendMessage(createAssistantMessage("the line the close publishes"));
		manager.seal();
		armed = true;
		const refusal = await manager.close().then(
			() => undefined,
			(error: unknown) => error,
		);
		stall.resolve();
		expect({
			sent,
			refused: refusal instanceof SessionCloseNotDrainedError,
			wait: refusal instanceof SessionCloseNotDrainedError ? (refusal.wait ?? "(no wait)") : String(refusal),
		}).toEqual({
			sent: true,
			refused: true,
			wait: expect.stringContaining(SESSION_WAIT.closeRetrySend) as unknown as string,
		});
	}, 30_000);

	it("a close ends at its own bound although a custom session scan never keeps the bound it was given", async () => {
		// If this regresses, the close's deadline is only as good as the store's: a `drainSessions` of someone
		// else's making that reads `boundMs` and waits anyway holds the close with no end.
		const backend = new HeldBackend(() => false);
		const { storage, manager } = await openManager(backend);
		manager.appendMessage(createAssistantMessage("a line of the session that closes"));
		await manager.flush();
		const stuck = Promise.withResolvers<readonly string[]>();
		let entered = false;
		// A store of someone else's making: `drainSessions` is optional on the interface, and this one reads the
		// bound it is given and waits anyway. Assigning the member keeps its declared type.
		storage.drainSessions = async () => {
			entered = true;
			return await stuck.promise;
		};
		const closing = manager.close();
		const outcome = await within(closing, WINDOW_MS);
		stuck.resolve([]);
		await closing.catch(() => undefined);
		expect({ entered, outcome }).toEqual({ entered: true, outcome: "failed: SessionCloseNotDrainedError" });
	}, 30_000);

	it("a close returns while another writer holds a session it left, and reports that path", async () => {
		// A switch away is not an exit: another writer's hold on the session this manager left is that writer's
		// to finish, and a user who switched may not be held behind it. The path is reported, not refused.
		const backend = new HeldBackend(HELD);
		const { storage, manager, sessions } = await openManager(backend);
		const former = manager.getSessionFile() as string;
		manager.appendMessage(createAssistantMessage("before the switch"));
		await manager.flush();
		const target = SessionManager.create(path.join(dir, "project"), sessions, storage, {
			suppressBreadcrumb: true,
		});
		await target.ensureOnDisk();
		target.appendMessage(createAssistantMessage("the switch target"));
		await target.flush();
		const current = target.getSessionFile() as string;
		await target.close();
		await manager.setSessionFile(current);
		const said: string[] = [];
		const stop = manager.onWaitNotice(line => said.push(line));
		// Another writer of the file this manager left, whose write never settles.
		const held = storage.writeText(former, `${HELD}\n`).catch(() => undefined);
		await backend.issued.promise;
		const outcome = await within(manager.close(), WINDOW_MS);
		backend.release();
		await held;
		stop();
		expect({
			outcome,
			left: manager.getLeftSessions().map(entry => entry.file),
			reported: said.some(line => line.includes(former)),
		}).toEqual({ outcome: "ended", left: [former], reported: true });
	}, 30_000);
});
