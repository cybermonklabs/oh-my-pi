/**
 * A finished background job's result that still waits for its turn when the conversation moves (an entry fork, a
 * branch, a /btw branch, a rewind in place) goes by where the tool call that launched its job is. When the
 * conversation the move leads to holds that call too, the result gets its one turn there; when only the conversation
 * being left holds it, the result goes into that one, with no turn. A rewind that does not move, or a move that fails,
 * gives it its one turn where it is, once the move has ended. Read from the session files on disk, the current branch
 * and the model calls.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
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
}

/**
 * A session whose history is: a prompt, the call that launches the job and its result, a reply, a prompt, a reply.
 * `firstReplyMs`: the first model reply streams that long.
 */
async function start({ firstReplyMs }: { firstReplyMs?: number } = {}): Promise<Fixture> {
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
	const jobs = new AsyncJobManager({ retentionMs: 60_000 });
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
	return { live, jobs, mock, outgoingFile: live.sessionFile!, u1, u2, a3 };
}

async function copies(file: string | undefined): Promise<number> {
	if (!file || !(await Bun.file(file).exists())) return 0;
	return (await Bun.file(file).text()).split(MARKER).length - 1;
}

function onBranch(f: Fixture): number {
	return JSON.stringify(f.live.sessionManager.getBranch()).split(MARKER).length - 1;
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
		});
	}
});
