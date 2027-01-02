/**
 * A finished background job's result that still waits for its turn when the conversation moves (an entry fork, a
 * branch, a /btw branch, a rewind in place) goes by where the tool call that launched its job is. When the
 * conversation the move leads to holds that call too, the result gets its one turn there; when only the conversation
 * being left holds it, the result goes into that one, with no turn. A rewind that does not move, or a move that fails,
 * gives it its one turn where it is, once the move has ended. A result that a `wait` has returned goes nowhere again.
 * A dispose, or a transition that the move starts, before the move's end keeps what the move took in the conversation
 * the session is in then. A result still being formatted when the move starts is waited for a short while; one that
 * comes after the move's sort is told of. A result that a `wake: "all"` wave holds for a member still running goes by
 * its launch too. A `task` job's row, which holds its retained artifacts and a hook for its settle, settles once and
 * releases the artifacts once across a move that carries, holds or cancels it. Read from the session files on disk, the
 * current branch and the model calls.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { RetainedArtifacts } from "@oh-my-pi/pi-coding-agent/async/retained-artifacts";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "./utilities";

const OWNER = "Main";
const MARKER = "LAUNCHED-JOB-RESULT";
const CALL = "call-launch";
const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;

let session: AgentSession | undefined;
let authStorage: AuthStorage | undefined;
const temps: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	authStorage?.close();
	session = authStorage = undefined;
	AsyncJobManager.resetForTests();
	for (const temp of temps.splice(0)) temp.removeSync();
});

interface Fixture {
	live: AgentSession;
	jobs: AsyncJobManager;
	mock: MockModel;
	outgoingFile: string;
	/** The first prompt, before the launch. */
	u1: string;
	/** The second prompt, after the launch. */
	u2: string;
	/** The last reply: the leaf. */
	a3: string;
	/** The directory that holds every session file. */
	dir: string;
}

/**
 * A session whose history is: a prompt, the call that launches the job and its result, a reply, a prompt, a reply.
 * `firstReplyMs`: the first model reply streams that long. `waveHoldMs`: how long a wave holds a finished member.
 */
async function start({
	firstReplyMs,
	waveHoldMs,
}: { firstReplyMs?: number; waveHoldMs?: number } = {}): Promise<Fixture> {
	const temp = TempDir.createSync("move-keeps-results-");
	temps.push(temp);
	const dir = temp.path();
	const sessionManager = SessionManager.create(dir, dir);
	const u1 = sessionManager.appendMessage(userMsg("first prompt"));
	sessionManager.appendMessage({
		...assistantMsg(""),
		content: [{ type: "toolCall" as const, id: CALL, name: "bash", arguments: { command: "sleep 1" } }],
		stopReason: "toolUse" as const,
		model: MODEL.id,
	});
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: CALL,
		toolName: "bash",
		content: [{ type: "text", text: "Started background job job." }],
		isError: false,
		timestamp: Date.now(),
	});
	sessionManager.appendMessage({ ...assistantMsg("launched"), model: MODEL.id });
	const u2 = sessionManager.appendMessage(userMsg("second prompt"));
	const a3 = sessionManager.appendMessage({ ...assistantMsg("second reply"), model: MODEL.id });
	await sessionManager.flush();
	const mock = createMockModel({
		...(firstReplyMs ? { responses: [{ content: ["Done"], delayMs: firstReplyMs }] } : {}),
		handler: () => ({ content: ["Done"] }),
	});
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	// No grace before a released row's retained artifacts go: a row shows its release within the test.
	const jobs = new AsyncJobManager({
		retentionMs: 60_000,
		retainedArtifactsCleanupGraceMs: 0,
		...(waveHoldMs ? { waveHoldMs: () => waveHoldMs } : {}),
	});
	AsyncJobManager.setInstance(jobs);
	const settings = Settings.isolated({ "compaction.enabled": false, "memory.backend": "off", "todo.enabled": false });
	const live = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: MODEL, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager,
		settings,
		modelRegistry: new ModelRegistry(authStorage, undefined, { settings }),
		agentId: OWNER,
		ownedAsyncJobManager: jobs,
	});
	live.subscribe(() => {});
	session = live;
	return { live, jobs, mock, outgoingFile: live.sessionFile!, u1, u2, a3, dir };
}

async function copies(file: string | undefined): Promise<number> {
	if (!file || !(await Bun.file(file).exists())) return 0;
	return (await Bun.file(file).text()).split(MARKER).length - 1;
}

function onBranch(f: Fixture): number {
	return JSON.stringify(f.live.sessionManager.getBranch()).split(MARKER).length - 1;
}

/** Copies of the result in all the session files. */
async function allCopies(f: Fixture): Promise<number> {
	let all = 0;
	for (const name of fs.readdirSync(f.dir, { recursive: true }).map(String)) {
		if (name.endsWith(".jsonl")) all += await copies(path.join(f.dir, name));
	}
	return all;
}

/**
 * The copies of the result that a dispose now adds. It writes into the transcript a result still held for a move or
 * still queued, so a result that a move took and did not give back, or gave back twice, shows here.
 */
async function keptAtDispose(f: Fixture): Promise<number> {
	const before = await allCopies(f);
	await f.live.dispose();
	return (await allCopies(f)) - before;
}

/** How many model calls ran, and the most copies of the result any one of them saw. */
function calls(mock: MockModel): { calls: number; seen: number } {
	let seen = 0;
	for (const call of mock.calls) seen = Math.max(seen, JSON.stringify(call.context.messages).split(MARKER).length - 1);
	return { calls: mock.calls.length, seen };
}

/** A completed result of the job that `CALL` launched, on the queue, its idle turn held until `release`. */
async function queueResult(f: Fixture) {
	const flush = spyOn(f.live.yieldQueue, "flush").mockResolvedValue(undefined);
	f.jobs.register("bash", "launched job", async () => MARKER, { id: "job", ownerId: OWNER, toolCallId: CALL });
	await f.jobs.waitForAll();
	for (let i = 0; i < 200 && !f.live.yieldQueue.has("async-result"); i++) await Bun.sleep(5);
	expect(f.live.yieldQueue.has("async-result")).toBe(true);
	return { release: () => flush.mockRestore() };
}

async function settle(f: Fixture) {
	await f.live.yieldQueue.flush("idle");
	await f.jobs.drainDeliveries({ timeoutMs: 500, filter: { ownerId: OWNER } });
	await f.live.waitForIdle();
	await f.live.sessionManager.flush();
}

/** Where the result went when the move goes on in a new session file. */
const newSession = (where: "after" | "before") =>
	where === "after" ? { old: 0, new: 1, calls: 1, seen: 1 } : { old: 1, new: 0, calls: 0, seen: 0 };

/** For each run that starts, whether a transition of the session was still going on. */
function watchStarts(f: Fixture): boolean[] {
	const during: boolean[] = [];
	f.live.subscribe(event => {
		if (event.type === "agent_start") during.push(f.live.isSessionTransitioning);
	});
	return during;
}

/** Wait a while for a run to start, then for the session to settle. */
async function settleTurn(f: Fixture) {
	for (let i = 0; i < 200 && f.mock.calls.length === 0; i++) await Bun.sleep(10);
	await settle(f);
	await Bun.sleep(200);
	await f.live.waitForIdle();
}

function refuse(): never {
	throw new Error("fixture refused the move");
}

/** The words of the warning for a result that missed its conversation, as AgentSession writes them. */
const MISSED = "Background job job finished, but its result did not reach the conversation it belongs to.";

/** The notices the session gives from now on. */
function watchNotices(f: Fixture): string[] {
	const notices: string[] = [];
	f.live.subscribe(event => {
		if (event.type === "notice") notices.push(event.message);
	});
	return notices;
}

/**
 * Start a job that `CALL` launched, which ends once `ended` resolves, with a long result whose artifact takes `ms` to
 * allocate. Resolves once its format step runs.
 */
function formattingResult(f: Fixture, ms: number, ended: Promise<void> = Promise.resolve()): Promise<void> {
	const manager = f.live.sessionManager;
	const allocate = manager.allocateArtifactPath.bind(manager);
	const started = Promise.withResolvers<void>();
	spyOn(manager, "allocateArtifactPath").mockImplementation(
		async (...args: Parameters<SessionManager["allocateArtifactPath"]>) => {
			started.resolve();
			await Bun.sleep(ms);
			return allocate(...args);
		},
	);
	f.jobs.register("bash", "launched job", () => ended.then(() => `${MARKER}${"x".repeat(200_000)}`), {
		id: "job",
		ownerId: OWNER,
		toolCallId: CALL,
	});
	return started.promise;
}

/** A /btw branch from the leaf; answers the file of the session it leads to. */
async function btwBranch(f: Fixture): Promise<string | undefined> {
	const answer = { ...assistantMsg("btw answer"), model: MODEL.id };
	const result = await f.live.branchFromBtw("a side question", answer, f.a3, f.live.sessionManager.getSessionId());
	expect(result.cancelled).toBe(false);
	return result.sessionFile;
}

/** Hold the first store flush after a move's sort has taken the queue, until `open`; `entered` once it waits. */
function holdFlushAfterSort(f: Fixture) {
	const manager = f.live.sessionManager;
	const flush = manager.flush.bind(manager);
	const take = f.live.yieldQueue.takeEntries.bind(f.live.yieldQueue);
	const entered = Promise.withResolvers<void>();
	const open = Promise.withResolvers<void>();
	let sorted = false;
	let held = false;
	spyOn(f.live.yieldQueue, "takeEntries").mockImplementation((kind, pick) => {
		sorted = true;
		return take(kind, pick);
	});
	spyOn(manager, "flush").mockImplementation(async (...args: Parameters<SessionManager["flush"]>) => {
		if (sorted && !held) {
			held = true;
			entered.resolve();
			await open.promise;
		}
		return flush(...args);
	});
	return { entered: entered.promise, open: () => open.resolve() };
}

describe("a move of the conversation keeps a waiting job result with its launch", () => {
	for (const where of ["after", "before"] as const) {
		it(`entry fork ${where} the launch`, async () => {
			const f = await start();
			const q = await queueResult(f);
			expect(await f.live.fork(where === "after" ? f.a3 : f.u1)).toBe(true);
			const copyFile = f.live.sessionFile;
			q.release();
			await settle(f);
			const seen = { old: await copies(f.outgoingFile), new: await copies(copyFile), ...calls(f.mock) };
			expect(seen).toEqual(newSession(where));
			expect(await keptAtDispose(f)).toBe(0);
		});

		it(`branch ${where} the launch`, async () => {
			const f = await start();
			const q = await queueResult(f);
			expect((await f.live.branch(where === "after" ? f.u2 : f.u1)).cancelled).toBe(false);
			const copyFile = f.live.sessionFile;
			q.release();
			await settle(f);
			const seen = { old: await copies(f.outgoingFile), new: await copies(copyFile), ...calls(f.mock) };
			expect(seen).toEqual(newSession(where));
			expect(await keptAtDispose(f)).toBe(0);
		});

		it(`rewind in place ${where} the launch`, async () => {
			const f = await start();
			const q = await queueResult(f);
			expect(await f.live.abortForRewind()).toBe(false);
			expect((await f.live.navigateTree(where === "after" ? f.u2 : f.u1, { requireIdle: true })).cancelled).toBe(
				false,
			);
			q.release();
			await settle(f);
			const seen = { file: await copies(f.outgoingFile), onBranch: onBranch(f), ...calls(f.mock) };
			expect(seen).toEqual(
				where === "after"
					? { file: 1, onBranch: 1, calls: 1, seen: 1 }
					: { file: 1, onBranch: 0, calls: 0, seen: 0 },
			);
			expect(await keptAtDispose(f)).toBe(0);
		});
	}

	it("/btw branch from the leaf, which holds the launch", async () => {
		const f = await start();
		const q = await queueResult(f);
		const answer = { ...assistantMsg("btw answer"), model: MODEL.id };
		const result = await f.live.branchFromBtw("a side question", answer, f.a3, f.live.sessionManager.getSessionId());
		expect(result.cancelled).toBe(false);
		q.release();
		await settle(f);
		const seen = { old: await copies(f.outgoingFile), new: await copies(result.sessionFile), ...calls(f.mock) };
		expect(seen).toEqual(newSession("after"));
		expect(await keptAtDispose(f)).toBe(0);
	});

	// The sort stores what it keeps before the move, and the move waits for that: a prompt that starts in the wait
	// refuses the move, as one that started before it does. Nothing moves, and the result stays once where it is.
	const WAITING = {
		"a /btw branch": {
			held: "flush",
			move: (f: Fixture) =>
				f.live
					.branchFromBtw(
						"a side question",
						{ ...assistantMsg("btw answer"), model: MODEL.id },
						f.a3,
						f.live.sessionManager.getSessionId(),
					)
					.then(result => !result.cancelled),
		},
	} as const;
	for (const [name, { held, move }] of Object.entries(WAITING)) {
		it(`${name} that a prompt starts during, while its sort waits for the store, does not move`, async () => {
			const f = await start({ firstReplyMs: 1_500 });
			const q = await queueResult(f);
			const methods = f.live.sessionManager as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
			const original = methods[held].bind(f.live.sessionManager);
			const waiting = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			spyOn(methods, held).mockImplementation(async (...args: unknown[]) => {
				// The sort has taken the result off the queue: this is the wait after it.
				if (!f.live.yieldQueue.has("async-result")) {
					waiting.resolve();
					await release.promise;
				}
				return original(...args);
			});
			const moving = move(f).catch(() => false);
			await waiting.promise;
			const prompting = f.live.prompt("a prompt in the wait").catch(() => {});
			await Bun.sleep(100);
			release.resolve();
			const moved = await moving;
			await prompting;
			q.release();
			await settleTurn(f);
			expect({
				moved,
				stays: f.live.sessionFile === f.outgoingFile,
				file: await copies(f.outgoingFile),
				seen: calls(f.mock).seen,
			}).toEqual({ moved: false, stays: true, file: 1, seen: 1 });
			expect(await keptAtDispose(f)).toBe(0);
		}, 20_000);
	}

	it("gives the result its turn where it is after a rewind that does not move", async () => {
		const f = await start();
		const q = await queueResult(f);
		expect(await f.live.abortForRewind()).toBe(false);
		f.live.releaseHeldResults();
		q.release();
		await settle(f);
		const seen = { file: await copies(f.outgoingFile), onBranch: onBranch(f), ...calls(f.mock) };
		expect(seen).toEqual({ file: 1, onBranch: 1, calls: 1, seen: 1 });
		expect(await keptAtDispose(f)).toBe(0);
	});

	it("keeps a result whose idle turn is still being prepared once across a rewind that does not move", async () => {
		const f = await start();
		const during = watchStarts(f);
		let drawn = 0;
		f.live.subscribe(event => {
			if (event.type === "message_end" && JSON.stringify(event.message).includes(MARKER)) drawn++;
		});
		// The idle turn that the result starts waits in its preparation for the extensions the startup deferred.
		const waiting = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		f.live.setDeferredExtensionLoader(async () => {
			waiting.resolve();
			await released.promise;
		});
		f.jobs.register("bash", "launched job", async () => MARKER, { id: "job", ownerId: OWNER, toolCallId: CALL });
		await waiting.promise;
		let rewound = false;
		const rewinding = f.live.abortForRewind().finally(() => {
			rewound = true;
		});
		await Bun.sleep(200);
		// The rewind's abort waits for the preparation, as a transition's does: it keeps nothing this turn holds.
		const waitedForPreparation = !rewound;
		released.resolve();
		expect(await rewinding).toBe(false);
		f.live.releaseHeldResults();
		await settleTurn(f);
		const seen = { file: await copies(f.outgoingFile), onBranch: onBranch(f), drawn, ...calls(f.mock), during };
		expect({ ...seen, waitedForPreparation, atMostOneTurn: seen.calls <= 1 }).toEqual({
			file: 1,
			onBranch: 1,
			drawn: 1,
			calls: seen.calls,
			seen: seen.calls,
			during: Array(seen.calls).fill(false),
			waitedForPreparation: true,
			atMostOneTurn: true,
		});
		expect(await keptAtDispose(f)).toBe(0);
	});

	for (const where of ["after", "before"] as const) {
		it(`gives the result its one turn where it is when an entry fork ${where} the launch fails`, async () => {
			const f = await start();
			const during = watchStarts(f);
			const q = await queueResult(f);
			spyOn(SessionManager.prototype, "createBranchedSession").mockImplementation(refuse);
			const outcome = await f.live.fork(where === "after" ? f.a3 : f.u1).then(
				done => (done ? "forked" : "refused"),
				() => "failed",
			);
			q.release();
			await settleTurn(f);
			const seen = {
				outcome,
				stayed: f.live.sessionFile === f.outgoingFile,
				old: await copies(f.outgoingFile),
				...calls(f.mock),
				during,
			};
			expect(seen).toEqual({ outcome: "failed", stayed: true, old: 1, calls: 1, seen: 1, during: [false] });
			expect(await keptAtDispose(f)).toBe(0);
		});

		it(`gives the result its one turn where it is when a rewind in place ${where} the launch fails`, async () => {
			const f = await start();
			const during = watchStarts(f);
			const q = await queueResult(f);
			expect(await f.live.abortForRewind()).toBe(false);
			spyOn(f.live.sessionManager, "branch").mockImplementation(refuse);
			spyOn(f.live.sessionManager, "resetLeaf").mockImplementation(refuse);
			const outcome = await f.live.navigateTree(where === "after" ? f.u2 : f.u1, { requireIdle: true }).then(
				() => "moved",
				() => "failed",
			);
			// As the rewind's caller does once it ends.
			f.live.releaseHeldResults();
			q.release();
			await settleTurn(f);
			const seen = { outcome, file: await copies(f.outgoingFile), onBranch: onBranch(f), ...calls(f.mock), during };
			expect(seen).toEqual({ outcome: "failed", file: 1, onBranch: 1, calls: 1, seen: 1, during: [false] });
			expect(await keptAtDispose(f)).toBe(0);
		});
	}

	// A `wait` that returned the result took it for the conversation: it is not owed to it again. The move's cancel
	// forgets which results a `wait` returned, so the move leaves such a result out when it takes it off the queue.
	const RETURNED = {
		"a rewind that does not move": async (f: Fixture) => {
			expect(await f.live.abortForRewind()).toBe(false);
			f.live.releaseHeldResults();
		},
		"a rewind that fails": async (f: Fixture) => {
			expect(await f.live.abortForRewind()).toBe(false);
			spyOn(f.live.sessionManager, "branch").mockImplementation(refuse);
			spyOn(f.live.sessionManager, "resetLeaf").mockImplementation(refuse);
			const outcome = await f.live.navigateTree(f.u2, { requireIdle: true }).then(
				() => "moved",
				() => "failed",
			);
			expect(outcome).toBe("failed");
			f.live.releaseHeldResults();
		},
		"an entry fork after the launch": async (f: Fixture) => {
			expect(await f.live.fork(f.a3)).toBe(true);
		},
	} as const;
	for (const [name, move] of Object.entries(RETURNED)) {
		it(`leaves out a result that a wait has returned, at ${name}`, async () => {
			const f = await start();
			const q = await queueResult(f);
			// What a `wait` does with the finished results it returns.
			f.jobs.consumeJobResults(["job"]);
			await move(f);
			q.release();
			await settle(f);
			expect({ all: await allCopies(f), ...calls(f.mock) }).toEqual({ all: 0, calls: 0, seen: 0 });
			expect(await keptAtDispose(f)).toBe(0);
		});
	}

	// The sort handed the result on to the conversation the fork leads to; a dispose before the fork's end keeps it in
	// the conversation the dispose closes, as it keeps one still queued.
	it("keeps once where it is a result an entry fork carries when a dispose comes while the fork waits", async () => {
		const f = await start();
		const q = await queueResult(f);
		const held = holdFlushAfterSort(f);
		const forking = f.live.fork(f.a3).catch(() => false);
		await held.entered;
		const disposing = f.live.dispose();
		await Bun.sleep(100);
		held.open();
		await forking;
		await disposing;
		q.release();
		expect({ old: await copies(f.outgoingFile), all: await allCopies(f), ...calls(f.mock) }).toEqual({
			old: 1,
			all: 1,
			calls: 0,
			seen: 0,
		});
	});

	// A transition that the fork starts before it ends (its mode reconciler) keeps what the fork's sort handed on in the
	// conversation the fork led to, which holds the launch; the fork's end then has nothing left to give back.
	const NESTED = {
		"a /new that goes on": { turns: 0, run: (f: Fixture) => f.live.newSession() },
		"a switch that is refused": {
			turns: 1,
			run: (f: Fixture) => {
				const broken = path.join(f.dir, "broken.jsonl");
				fs.mkdirSync(broken);
				return f.live.switchSession(broken).catch(() => false);
			},
		},
	} as const;
	for (const [name, { turns, run }] of Object.entries(NESTED)) {
		it(`keeps once with its launch a result an entry fork carries, at ${name} that the fork starts`, async () => {
			const f = await start();
			const during = watchStarts(f);
			const q = await queueResult(f);
			let forkFile: string | undefined;
			let nested: Promise<boolean> | undefined;
			f.live.setSessionSwitchReconciler(async () => {
				if (nested) return;
				forkFile = f.live.sessionFile;
				nested = run(f);
				await nested;
			});
			expect(await f.live.fork(f.a3)).toBe(true);
			q.release();
			if (turns > 0) await settleTurn(f);
			else await settle(f);
			expect({
				nested: await nested,
				inFork: await copies(forkFile),
				all: await allCopies(f),
				...calls(f.mock),
				during,
			}).toEqual({
				nested: turns === 0,
				inFork: 1,
				all: 1,
				calls: turns,
				seen: turns,
				during: Array(turns).fill(false),
			});
			expect(await keptAtDispose(f)).toBe(0);
		});
	}

	// A result whose format step still runs when the move starts is waited for a short while, as at a switch, and then
	// goes by its launch, as a queued one does.
	const FORMATTING = {
		"an entry fork after the launch": {
			where: "after",
			move: async (f: Fixture) => (expect(await f.live.fork(f.a3)).toBe(true), f.live.sessionFile),
		},
		"an entry fork before the launch": {
			where: "before",
			move: async (f: Fixture) => (expect(await f.live.fork(f.u1)).toBe(true), f.live.sessionFile),
		},
		"a /btw branch from the leaf": { where: "after", move: btwBranch },
	} as const;
	for (const [name, { where, move }] of Object.entries(FORMATTING)) {
		it(`waits for a result still being formatted at ${name}`, async () => {
			const f = await start();
			const idle = spyOn(f.live.yieldQueue, "flush").mockResolvedValue(undefined);
			await formattingResult(f, 1_000);
			const copyFile = await move(f);
			idle.mockRestore();
			await settle(f);
			const seen = { old: await copies(f.outgoingFile), new: await copies(copyFile), ...calls(f.mock) };
			expect(seen).toEqual(newSession(where));
			expect(await keptAtDispose(f)).toBe(0);
		}, 20_000);
	}

	// A result that reaches the queue, or starts its format step, while the move waits after its sort comes when the
	// move no longer sorts: as at a switch, the user is told of it, and where its full output is.
	const LATE = {
		"an entry fork": async (f: Fixture) => expect(await f.live.fork(f.a3)).toBe(true),
		"a /btw branch": btwBranch,
	} as const;
	for (const [name, move] of Object.entries(LATE)) {
		for (const formatting of [false, true]) {
			const what = formatting ? "whose format step starts" : "that finishes";
			it(`tells of a result ${what} while ${name} waits after its sort`, async () => {
				const f = await start();
				const notices = watchNotices(f);
				const idle = spyOn(f.live.yieldQueue, "flush").mockResolvedValue(undefined);
				const ended = Promise.withResolvers<void>();
				// Formatted at once, the result's full output is in a file of the session left; a format step that still
				// runs at the move has no file yet.
				const formatStarted = formattingResult(f, formatting ? 2_000 : 0, ended.promise);
				const held = holdFlushAfterSort(f);
				const moving = move(f);
				await held.entered;
				ended.resolve();
				await formatStarted;
				if (!formatting) {
					for (let i = 0; i < 200 && !f.live.yieldQueue.has("async-result"); i++) await Bun.sleep(5);
				}
				held.open();
				await moving;
				idle.mockRestore();
				await settle(f);
				const told = notices.filter(notice => notice.startsWith(MISSED));
				const named = told.flatMap(notice => notice.match(/ Full output: (\S+)\.$/)?.[1] ?? []);
				expect({
					all: await allCopies(f),
					...calls(f.mock),
					told: told.length,
					named: named.filter(file => fs.existsSync(file)).length,
				}).toEqual({ all: 0, calls: 0, seen: 0, told: 1, named: formatting ? 0 : 1 });
				expect(await keptAtDispose(f)).toBe(0);
			}, 20_000);
		}
	}

	it("gives its one turn to a result still being formatted past the wait when an entry fork fails", async () => {
		const f = await start();
		const during = watchStarts(f);
		const idle = spyOn(f.live.yieldQueue, "flush").mockResolvedValue(undefined);
		await formattingResult(f, 3_000);
		spyOn(SessionManager.prototype, "createBranchedSession").mockImplementation(refuse);
		const outcome = await f.live.fork(f.a3).then(
			done => (done ? "forked" : "refused"),
			() => "failed",
		);
		idle.mockRestore();
		await settleTurn(f);
		const seen = { outcome, old: await copies(f.outgoingFile), ...calls(f.mock), during };
		expect(seen).toEqual({ outcome: "failed", old: 1, calls: 1, seen: 1, during: [false] });
		expect(await keptAtDispose(f)).toBe(0);
	}, 20_000);
});

/**
 * A `task` job of the launch, registered as the task tool registers one: with its call, its retained artifacts and a
 * hook for its settle. Counts the hook's calls and the manager's releases of the artifacts.
 */
function registerTaskJob(f: Fixture, run: Parameters<AsyncJobManager["register"]>[2]) {
	let settled = 0;
	let released = 0;
	const artifacts: RetainedArtifacts = {
		get held() {
			return released === 0;
		},
		release: async () => {
			released += 1;
		},
	};
	f.jobs.register("task", "launched task", run, {
		id: "job",
		ownerId: OWNER,
		toolCallId: CALL,
		retainedArtifacts: artifacts,
		onSettled: () => {
			settled += 1;
		},
	});
	return { settled: () => settled, released: () => released };
}

/** A completed `task` job's result of the launch, on the queue, its idle turn held until `release`. */
async function queueTaskResult(f: Fixture) {
	const flush = spyOn(f.live.yieldQueue, "flush").mockResolvedValue(undefined);
	const row = registerTaskJob(f, async () => MARKER);
	await f.jobs.waitForAll();
	for (let i = 0; i < 200 && !f.live.yieldQueue.has("async-result"); i++) await Bun.sleep(5);
	expect(f.live.yieldQueue.has("async-result")).toBe(true);
	return { ...row, release: () => flush.mockRestore() };
}

/** Wait a while for the artifacts' release, which runs once the row's delivery has settled. */
async function releaseSeen(row: { released: () => number }) {
	for (let i = 0; i < 200 && row.released() === 0; i++) await Bun.sleep(5);
}

describe("a move of the conversation and a task job's row", () => {
	it("sends a completed task job's result once with its launch at an entry fork, and settles and releases its row once", async () => {
		const f = await start();
		const q = await queueTaskResult(f);
		expect(await f.live.fork(f.a3)).toBe(true);
		const copyFile = f.live.sessionFile;
		q.release();
		await settle(f);
		await releaseSeen(q);
		const seen = { old: await copies(f.outgoingFile), new: await copies(copyFile), ...calls(f.mock) };
		expect({ ...seen, settled: q.settled(), released: q.released() }).toEqual({
			...newSession("after"),
			settled: 1,
			released: 1,
		});
		expect(await keptAtDispose(f)).toBe(0);
		expect({ settled: q.settled(), released: q.released() }).toEqual({ settled: 1, released: 1 });
	});

	it("keeps once a task job's result that an entry fork holds when a dispose comes, and settles and releases its row once", async () => {
		const f = await start();
		const q = await queueTaskResult(f);
		const held = holdFlushAfterSort(f);
		const forking = f.live.fork(f.a3).catch(() => false);
		await held.entered;
		const disposing = f.live.dispose();
		await Bun.sleep(100);
		held.open();
		await forking;
		await disposing;
		q.release();
		await releaseSeen(q);
		expect({
			old: await copies(f.outgoingFile),
			all: await allCopies(f),
			...calls(f.mock),
			settled: q.settled(),
			released: q.released(),
		}).toEqual({ old: 1, all: 1, calls: 0, seen: 0, settled: 1, released: 1 });
	});

	it("settles a running task job that an entry fork cancels once, at the fork, and releases its row once", async () => {
		const f = await start();
		const row = registerTaskJob(f, ({ signal }) => {
			const { promise, reject } = Promise.withResolvers<string>();
			signal.addEventListener("abort", () => reject(new Error("stopped by the move")), { once: true });
			return promise;
		});
		expect(await f.live.fork(f.a3)).toBe(true);
		await f.jobs.waitForAll();
		await settle(f);
		expect({ settled: row.settled(), all: await allCopies(f), ...calls(f.mock) }).toEqual({
			settled: 1,
			all: 0,
			calls: 0,
			seen: 0,
		});
		expect(await keptAtDispose(f)).toBe(0);
		await releaseSeen(row);
		expect({ settled: row.settled(), released: row.released() }).toEqual({ settled: 1, released: 1 });
	});
});

/** The wave key a `wake: "all"` task call gives its jobs. */
const WAVE = "wave:launch";

/** A job body that runs until its job is cancelled. */
function runUntilCancelled({ signal }: { signal: AbortSignal }): Promise<string> {
	const { promise, reject } = Promise.withResolvers<string>();
	signal.addEventListener("abort", () => reject(new Error("stopped by the move")), { once: true });
	return promise;
}

/**
 * Start two jobs of `owner` that `CALL` launched, as a `wake: "all"` task call does: `first` finishes with `text`,
 * `second` runs until a move stops it. `wave: false`: the same two jobs, with no wave.
 */
function registerWave(f: Fixture, owner: string, [first, second]: [string, string], text: string, wave = true) {
	const group = wave ? { deliveryGroup: WAVE } : {};
	f.jobs.register("task", second, runUntilCancelled, { id: second, ownerId: owner, toolCallId: CALL, ...group });
	f.jobs.register("task", first, async () => text, { id: first, ownerId: owner, toolCallId: CALL, ...group });
}

/**
 * The result of a finished job of the launch's wave, held by the wave while the other job still runs, its idle turn
 * held until `release`. `wave: false`: no wave holds it, and it waits on the queue. `windowOver`: the wave's window has
 * ended (the fixture's `waveHoldMs`), and it waits on the queue.
 */
async function heldWaveResult(f: Fixture, { wave = true, windowOver = false } = {}) {
	const flush = spyOn(f.live.yieldQueue, "flush").mockResolvedValue(undefined);
	registerWave(f, OWNER, ["t1", "t2"], MARKER, wave);
	for (let i = 0; i < 200 && f.jobs.getJob("t1")?.status !== "completed"; i++) await Bun.sleep(5);
	const queued = !wave || windowOver;
	for (let i = 0; i < 200 && queued && !f.live.yieldQueue.has("async-result"); i++) await Bun.sleep(5);
	await Bun.sleep(20);
	expect({
		held: f.jobs.getJob("t1")?.waveHeldUntil !== undefined,
		queued: f.live.yieldQueue.has("async-result"),
	}).toEqual({ held: !queued, queued });
	return { release: () => flush.mockRestore() };
}

describe("a move of the conversation keeps a result that a wave holds for a member still running", () => {
	// Before, the move's cancel of the running member released the wave after the move's sort, and the eviction that
	// follows the cancel dropped the result: no copy anywhere and no word.
	const MOVES = {
		"an entry fork after the launch": {
			where: "after",
			move: async (f: Fixture) => expect(await f.live.fork(f.a3)).toBe(true),
		},
		"an entry fork before the launch": {
			where: "before",
			move: async (f: Fixture) => expect(await f.live.fork(f.u1)).toBe(true),
		},
		"a branch after the launch": {
			where: "after",
			move: async (f: Fixture) => expect((await f.live.branch(f.u2)).cancelled).toBe(false),
		},
		"a branch before the launch": {
			where: "before",
			move: async (f: Fixture) => expect((await f.live.branch(f.u1)).cancelled).toBe(false),
		},
		"a /btw branch": { where: "after", move: btwBranch },
	} as const;
	for (const [name, { where, move }] of Object.entries(MOVES)) {
		it(`goes by its launch at ${name}`, async () => {
			const f = await start();
			const q = await heldWaveResult(f);
			await move(f);
			const copyFile = f.live.sessionFile;
			q.release();
			await settle(f);
			const seen = { old: await copies(f.outgoingFile), new: await copies(copyFile), ...calls(f.mock) };
			expect(seen).toEqual(newSession(where));
			expect(await keptAtDispose(f)).toBe(0);
		});
	}

	for (const where of ["after", "before"] as const) {
		it(`goes by its launch at a rewind in place ${where} the launch`, async () => {
			const f = await start();
			const q = await heldWaveResult(f);
			expect(await f.live.abortForRewind()).toBe(false);
			expect((await f.live.navigateTree(where === "after" ? f.u2 : f.u1, { requireIdle: true })).cancelled).toBe(
				false,
			);
			q.release();
			await settle(f);
			const seen = { file: await copies(f.outgoingFile), onBranch: onBranch(f), ...calls(f.mock) };
			expect(seen).toEqual(
				where === "after"
					? { file: 1, onBranch: 1, calls: 1, seen: 1 }
					: { file: 1, onBranch: 0, calls: 0, seen: 0 },
			);
			expect(await keptAtDispose(f)).toBe(0);
		});
	}

	it("gets its one turn where it is when an entry fork after the launch fails", async () => {
		const f = await start();
		const during = watchStarts(f);
		const q = await heldWaveResult(f);
		spyOn(SessionManager.prototype, "createBranchedSession").mockImplementation(refuse);
		const outcome = await f.live.fork(f.a3).then(
			done => (done ? "forked" : "refused"),
			() => "failed",
		);
		q.release();
		await settleTurn(f);
		const seen = { outcome, old: await copies(f.outgoingFile), ...calls(f.mock), during };
		expect(seen).toEqual({ outcome: "failed", old: 1, calls: 1, seen: 1, during: [false] });
		expect(await keptAtDispose(f)).toBe(0);
	});

	const CONTROLS = {
		"control: with no wave": { options: { wave: false }, waveHoldMs: undefined },
		"control: once the wave's window is over": { options: { windowOver: true }, waveHoldMs: 50 },
	} as const;
	for (const [name, { options, waveHoldMs }] of Object.entries(CONTROLS)) {
		it(`${name}, goes by its launch at an entry fork after the launch`, async () => {
			const f = await start({ waveHoldMs });
			const q = await heldWaveResult(f, options);
			expect(await f.live.fork(f.a3)).toBe(true);
			const copyFile = f.live.sessionFile;
			q.release();
			await settle(f);
			const seen = { old: await copies(f.outgoingFile), new: await copies(copyFile), ...calls(f.mock) };
			expect(seen).toEqual(newSession("after"));
			expect(await keptAtDispose(f)).toBe(0);
		});
	}

	// A wave is one owner's: another agent's jobs under the same wave key form its own wave, which this session's move
	// neither releases nor stops.
	it("leaves the wave of another owner under the same key as it is", async () => {
		const f = await start();
		const q = await heldWaveResult(f);
		registerWave(f, "Peer", ["p1", "p2"], "PEER-JOB-RESULT");
		for (let i = 0; i < 200 && f.jobs.getJob("p1")?.status !== "completed"; i++) await Bun.sleep(5);
		expect(await f.live.fork(f.a3)).toBe(true);
		const copyFile = f.live.sessionFile;
		q.release();
		await settle(f);
		const peer = { held: f.jobs.getJob("p1")?.waveHeldUntil !== undefined, running: f.jobs.getJob("p2")?.status };
		const seen = { old: await copies(f.outgoingFile), new: await copies(copyFile), ...calls(f.mock), peer };
		expect(seen).toEqual({ ...newSession("after"), peer: { held: true, running: "running" } });
		expect(await keptAtDispose(f)).toBe(0);
	});

	// A close stops the jobs too. Before, the wave went to no sink: the close unregisters it first. Any job's warning
	// that its result missed its conversation counts.
	for (const wave of [true, false]) {
		it(`${wave ? "" : "control: with no wave, "}goes into the conversation that a close ends`, async () => {
			const f = await start();
			const notices = watchNotices(f);
			await heldWaveResult(f, { wave });
			const kept = await keptAtDispose(f);
			const told = notices.filter(notice => notice.includes("did not reach the conversation")).length;
			expect({ kept, ...calls(f.mock), told }).toEqual({ kept: 1, calls: 0, seen: 0, told: 0 });
		});
	}
});

/**
 * Start jobs of a `wake: "all"` call that `CALL` launched, with nothing held yet: each of `ending` finishes with its
 * text once its end is called; with `runner`, "runner" runs until a move stops it. `wave: false`: the same jobs, with no
 * wave. Answers the end of each of `ending`, which resolves once that job has settled.
 */
function runningWave(
	f: Fixture,
	ending: Record<string, string>,
	{ wave = true, runner = true } = {},
): Record<string, () => Promise<void>> {
	const launch = { ownerId: OWNER, toolCallId: CALL, ...(wave ? { deliveryGroup: WAVE } : {}) };
	if (runner) f.jobs.register("task", "runner", runUntilCancelled, { id: "runner", ...launch });
	const ends: Record<string, () => Promise<void>> = {};
	for (const [id, text] of Object.entries(ending)) {
		const gate = Promise.withResolvers<void>();
		f.jobs.register("task", id, () => gate.promise.then(() => text), { id, ...launch });
		ends[id] = async () => {
			gate.resolve();
			for (let i = 0; i < 200 && f.jobs.getJob(id)?.status !== "completed"; i++) await Bun.sleep(5);
		};
	}
	return ends;
}

/** Another job's long result, of no recorded call, whose artifact takes `ms` to allocate; resolves once it formats. */
function savingResult(f: Fixture, ms: number): Promise<void> {
	const manager = f.live.sessionManager;
	const allocate = manager.allocateArtifactPath.bind(manager);
	const started = Promise.withResolvers<void>();
	spyOn(manager, "allocateArtifactPath").mockImplementation(
		async (...args: Parameters<SessionManager["allocateArtifactPath"]>) => {
			started.resolve();
			await Bun.sleep(ms);
			return allocate(...args);
		},
	);
	f.jobs.register("bash", "saving job", async () => "z".repeat(200_000), { id: "saving", ownerId: OWNER });
	return started.promise;
}

describe("a move of the conversation keeps the result of a job of a wave that held nothing when it started", () => {
	// Before, the release ended the batching only of a wave that held a result already: a job of a wave that held
	// nothing yet and ended during the move was held, and the stop of the jobs dropped it without a word.
	for (const wave of [true, false]) {
		const control = wave ? "" : "control: with no wave, ";

		it(`${control}tells of one that ends while an entry fork after the launch waits after its sort`, async () => {
			const f = await start();
			const notices = watchNotices(f);
			const idle = spyOn(f.live.yieldQueue, "flush").mockResolvedValue(undefined);
			const end = runningWave(f, { job: MARKER }, { wave });
			const held = holdFlushAfterSort(f);
			const moving = f.live.fork(f.a3);
			await held.entered;
			await end.job!();
			held.open();
			expect(await moving).toBe(true);
			idle.mockRestore();
			await settle(f);
			const told = notices.filter(notice => notice.startsWith(MISSED)).length;
			expect({ all: await allCopies(f), ...calls(f.mock), told }).toEqual({ all: 0, calls: 0, seen: 0, told: 1 });
			expect(await keptAtDispose(f)).toBe(0);
		}, 20_000);

		it(`${control}sends by its launch one that ends while a rewind in place waits for another result's save`, async () => {
			const f = await start();
			const notices = watchNotices(f);
			const idle = spyOn(f.live.yieldQueue, "flush").mockResolvedValue(undefined);
			const end = runningWave(f, { job: MARKER }, { wave });
			await savingResult(f, 1_000);
			const rewinding = f.live.abortForRewind();
			await Bun.sleep(300);
			await end.job!();
			expect(await rewinding).toBe(false);
			expect((await f.live.navigateTree(f.u2, { requireIdle: true })).cancelled).toBe(false);
			idle.mockRestore();
			await settle(f);
			const told = notices.filter(notice => notice.startsWith(MISSED)).length;
			const seen = { file: await copies(f.outgoingFile), onBranch: onBranch(f), ...calls(f.mock), told };
			expect(seen).toEqual({ file: 1, onBranch: 1, calls: 1, seen: 1, told: 0 });
			expect(await keptAtDispose(f)).toBe(0);
		}, 20_000);
	}

	// A fork that fails has ended the batching all the same: each job reports alone when it ends, once.
	it("gives each result of such a wave its own turn, once, after an entry fork fails", async () => {
		const second = "SECOND-JOB-RESULT";
		const f = await start();
		const end = runningWave(f, { job: MARKER, second }, { runner: false });
		spyOn(SessionManager.prototype, "createBranchedSession").mockImplementation(refuse);
		const outcome = await f.live.fork(f.a3).then(
			done => (done ? "forked" : "refused"),
			() => "failed",
		);
		await end.job!();
		await settleTurn(f);
		await end.second!();
		for (let i = 0; i < 200 && f.mock.calls.length < 2; i++) await Bun.sleep(10);
		await settle(f);
		const file = (await Bun.file(f.outgoingFile).text()).split(second).length - 1;
		const inRequest = Math.max(
			0,
			...f.mock.calls.map(call => JSON.stringify(call.context.messages).split(second).length - 1),
		);
		const seen = { outcome, job: { file: await copies(f.outgoingFile), seen: calls(f.mock).seen } };
		expect({ ...seen, second: { file, seen: inRequest }, turns: f.mock.calls.length }).toEqual({
			outcome: "failed",
			job: { file: 1, seen: 1 },
			second: { file: 1, seen: 1 },
			turns: 2,
		});
		expect(await keptAtDispose(f)).toBe(0);
	}, 20_000);
});
