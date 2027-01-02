/**
 * A finished background job's result that still waits for its turn belongs to the conversation that started the job.
 * When the session leaves that conversation (a switch to another session, a new session, a clear), the result goes
 * into the conversation that is left, with no turn, and never into the one that follows. It reaches the conversation
 * once: a later return to it reads the result from the file and gets no second copy as a turn, and a switch that does
 * not go on gives it the one turn the queue would have. A result that comes only after the switch left the file is
 * told of, with where its full output is, and the warning stays on screen after the new conversation is drawn. A
 * result that a `wake: "all"` wave holds for a job still running is kept the same way.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager, type ReleasedPush } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as artifacts from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const OWNER = "Main";
const MARKER = "OUTGOING-JOB-RESULT";
/** The words of the warning for a result that missed its conversation, as AgentSession writes them. */
const MISSED = "Background job job finished, but its result did not reach the conversation it belongs to.";
/** The start of the result of a second job, beside the one {@link MARKER} marks. */
const FIRST = "FIRST-JOB-RESULT";

let session: AgentSession | undefined;
let authStorage: AuthStorage | undefined;
let harness: ModeHarness | undefined;

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	authStorage?.close();
	await harness?.dispose();
	session = authStorage = harness = undefined;
	AsyncJobManager.resetForTests();
});

async function store(dir: string, content: string, timestamp: number) {
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content, timestamp });
	await manager.flush();
	return manager;
}

/**
 * `slowFirst`: the first model request streams until it is stopped. `interactive`: the session is a terminal's, whose
 * queue gives an observed job's result (`holdsRun: false`) a turn when idle; without it, the session drops that result.
 */
async function start(dir: string, { slowFirst = false, interactive = false } = {}) {
	const sessionManager = await store(dir, "outgoing session", 1);
	const other = await store(dir, "other session", 2);
	const otherFile = other.getSessionFile()!;
	await other.close();
	const mock = createMockModel({
		...(slowFirst ? { responses: [{ content: ["working"], delayMs: 60_000 }] } : {}),
		handler: () => ({ content: ["Done"] }),
	});
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const jobs = new AsyncJobManager({ retentionMs: 60_000 });
	AsyncJobManager.setInstance(jobs);
	const settings = Settings.isolated();
	const live = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				systemPrompt: ["Test"],
				tools: [],
			},
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager,
		settings,
		modelRegistry: new ModelRegistry(authStorage, undefined, { settings }),
		agentId: OWNER,
		ownedAsyncJobManager: jobs,
		...(interactive
			? { evalToolSession: { backgroundLifecycle: "interactive", cwd: dir, settings } as ToolSession }
			: {}),
	});
	session = live;
	const notices: string[] = [];
	live.subscribe((event: AgentSessionEvent) => {
		if (event.type === "notice") notices.push(event.message);
	});
	return { live, jobs, mock, otherFile, outgoingFile: live.sessionFile!, notices };
}

async function copies(file: string | undefined): Promise<number> {
	if (!file || !(await Bun.file(file).exists())) return 0;
	return (await Bun.file(file).text()).split(MARKER).length - 1;
}

/** The most copies of the result that one model request carried. */
function mostInOneRequest(mock: MockModel): number {
	return Math.max(0, ...mock.calls.map(call => JSON.stringify(call.context.messages).split(MARKER).length - 1));
}

/** Resolve once `ready` holds, polling; throw after `timeoutMs`. */
async function until(ready: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!ready()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await Bun.sleep(10);
	}
}

/**
 * Register a job whose result is `text` and resolve once that result waits in the session's queue for its turn;
 * `observed`: the job holds no run (`holdsRun: false`).
 */
function queueResult(live: AgentSession, jobs: AsyncJobManager, text: string, { observed = false } = {}) {
	const queued = Promise.withResolvers<void>();
	const enqueue = live.yieldQueue.enqueueWithReceipt.bind(live.yieldQueue);
	vi.spyOn(live.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
		const receipt = enqueue(kind, entry);
		if (kind === (observed ? "passive-job-result" : "async-result")) queued.resolve();
		return receipt;
	});
	jobs.register("task", "outgoing", async () => text, {
		id: "job",
		ownerId: OWNER,
		...(observed ? { holdsRun: false } : {}),
	});
	return queued.promise;
}

/** A job that finishes with `text` right after `manager` loads the switch's target file. */
function endAfterLoad(
	manager: SessionManager,
	jobs: AsyncJobManager,
	text: string,
	{ afterEnd, agentId }: { afterEnd?: () => Promise<void>; agentId?: string } = {},
) {
	const gate = Promise.withResolvers<void>();
	jobs.register("task", "outgoing", async () => gate.promise.then(() => text), { id: "job", ownerId: OWNER, agentId });
	const load = manager.setSessionFile.bind(manager);
	vi.spyOn(manager, "setSessionFile").mockImplementation(async (...args) => {
		await load(...args);
		gate.resolve();
		await jobs.waitForAll();
		await (afterEnd?.() ?? jobs.drainDeliveries({ timeoutMs: 200, filter: { ownerId: OWNER } }));
	});
}

const LEAVE = {
	"switchSession()": (live: AgentSession, otherFile: string) => live.switchSession(otherFile),
	"newSession()": (live: AgentSession) => live.newSession(),
} as const;

describe("a background result of the conversation that is left", () => {
	it("control: reaches its own session's file when no switch comes", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, outgoingFile } = await start(dir.path());
		jobs.register("task", "outgoing", async () => MARKER, { id: "job", ownerId: OWNER });
		await jobs.waitForOwnerJobs(OWNER);
		await jobs.drainDeliveries({ filter: { ownerId: OWNER } });
		await live.waitForRunEnd();
		await live.sessionManager.flush();
		expect(await copies(outgoingFile)).toBe(1);
	});

	for (const [name, leave] of Object.entries(LEAVE)) {
		for (const size of ["short", "long"] as const) {
			it(`waits for its turn (${size}) at ${name}`, async () => {
				using dir = TempDir.createSync("leave-result-");
				const { live, jobs, mock, otherFile, outgoingFile } = await start(dir.path());
				await queueResult(live, jobs, size === "long" ? `${MARKER}${"x".repeat(200_000)}` : MARKER);
				expect(mock.calls).toHaveLength(0);
				expect(live.hasPendingMessages).toBe(true);

				expect(await leave(live, otherFile)).toBe(true);
				// The result of the conversation that was left does not wait in the one that follows.
				expect(live.hasPendingMessages).toBe(false);
				await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
				await live.sessionManager.flush();

				expect(live.sessionFile).not.toBe(outgoingFile);
				expect({ outgoing: await copies(outgoingFile), next: await copies(live.sessionFile) }).toEqual({
					outgoing: 1,
					next: 0,
				});
				expect(mock.calls).toHaveLength(0);
			});
		}

		for (const formatting of [false, true]) {
			const what = formatting ? "a long job still being formatted" : "a job that ends";
			it(`of ${what} in the middle of ${name}, before the conversation is left`, async () => {
				using dir = TempDir.createSync("leave-result-");
				const { live, jobs, mock, otherFile, outgoingFile } = await start(dir.path());
				const manager = live.sessionManager;
				const gate = Promise.withResolvers<void>();
				const text = formatting ? `${MARKER}${"x".repeat(200_000)}` : MARKER;
				jobs.register("task", "outgoing", async () => gate.promise.then(() => text), { id: "job", ownerId: OWNER });
				// The long result's artifact takes a while: its format step still runs when the transition goes on.
				const started = Promise.withResolvers<void>();
				const allocate = manager.allocateArtifactPath.bind(manager);
				vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
					started.resolve();
					await Bun.sleep(300);
					return allocate(...args);
				});
				let ended = 0;
				const endJob = async () => {
					if (ended++ > 0) return;
					gate.resolve();
					await jobs.waitForAll();
					await (formatting
						? started.promise
						: jobs.drainDeliveries({ timeoutMs: 200, filter: { ownerId: OWNER } }));
				};
				// The last store step each transition awaits before it stops the jobs or leaves the file.
				const flushBeforeLeaving = manager.flushBeforeLeaving.bind(manager);
				vi.spyOn(manager, "flushBeforeLeaving").mockImplementation(async () => {
					await endJob();
					return flushBeforeLeaving();
				});
				const saveBeforeNewSession = manager.saveBeforeNewSession.bind(manager);
				vi.spyOn(manager, "saveBeforeNewSession").mockImplementation(async () => {
					await endJob();
					return saveBeforeNewSession();
				});

				expect(await leave(live, otherFile)).toBe(true);
				await live.sessionManager.flush();

				expect(ended).toBeGreaterThan(0);
				expect({ outgoing: await copies(outgoingFile), next: await copies(live.sessionFile) }).toEqual({
					outgoing: 1,
					next: 0,
				});
				expect(mock.calls).toHaveLength(0);
			});
		}
	}

	it("control: a job that newSession() stops before it ends leaves no result anywhere", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path());
		const gate = Promise.withResolvers<void>();
		jobs.register("task", "outgoing", async () => gate.promise.then(() => MARKER), { id: "job", ownerId: OWNER });
		const manager = live.sessionManager;
		const create = manager.newSession.bind(manager);
		vi.spyOn(manager, "newSession").mockImplementation(async (...args) => {
			gate.resolve();
			await jobs.waitForAll();
			await jobs.drainDeliveries({ timeoutMs: 200, filter: { ownerId: OWNER } });
			return create(...args);
		});

		expect(await live.newSession()).toBe(true);
		await live.sessionManager.flush();

		expect({ outgoing: await copies(outgoingFile), next: await copies(live.sessionFile) }).toEqual({
			outgoing: 0,
			next: 0,
		});
		expect(mock.calls).toHaveLength(0);
	});

	it("of a job that ends after switchSession() left the file names the job in a warning", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, otherFile, outgoingFile, notices } = await start(dir.path());
		endAfterLoad(live.sessionManager, jobs, MARKER);

		expect(await live.switchSession(otherFile)).toBe(true);
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await live.sessionManager.flush();

		expect({ outgoing: await copies(outgoingFile), next: await copies(live.sessionFile) }).toEqual({
			outgoing: 0,
			next: 0,
		});
		expect(mock.calls).toHaveLength(0);
		expect(notices.filter(notice => notice.startsWith(MISSED))).toEqual([MISSED]);
	});

	it("of a long job that ends after switchSession() left the file names the file that holds its full output", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, otherFile, outgoingFile, notices } = await start(dir.path());
		endAfterLoad(live.sessionManager, jobs, `${MARKER}${"x".repeat(200_000)}`);

		expect(await live.switchSession(otherFile)).toBe(true);
		await live.sessionManager.flush();

		expect({ outgoing: await copies(outgoingFile), next: await copies(live.sessionFile) }).toEqual({
			outgoing: 0,
			next: 0,
		});
		expect(mock.calls).toHaveLength(0);
		const told = notices.filter(notice => notice.startsWith(MISSED));
		expect(told).toHaveLength(1);
		const file = told[0]!.slice(`${MISSED} Full output: `.length, -1);
		expect(fs.existsSync(file) && fs.readFileSync(file, "utf8").startsWith(MARKER)).toBe(true);
	});

	it("of a subagent that ends after switchSession() left the file names its output in the session left", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, otherFile, notices } = await start(dir.path());
		// The subagent's output, where it writes it: beside the transcript of the session that started it.
		const output = path.join(live.sessionManager.getArtifactsDir()!, "Sub.md");
		fs.mkdirSync(path.dirname(output), { recursive: true });
		fs.writeFileSync(output, MARKER);
		endAfterLoad(live.sessionManager, jobs, MARKER, { agentId: "Sub" });

		expect(await live.switchSession(otherFile)).toBe(true);

		expect(notices.filter(notice => notice.startsWith(MISSED))).toEqual([`${MISSED} Full output: ${output}.`]);
	});

	it("still being formatted when switchSession() stops the jobs, after it left the file, names the job in a warning", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, otherFile, outgoingFile, notices } = await start(dir.path());
		const manager = live.sessionManager;
		const formatting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const allocate = manager.allocateArtifactPath.bind(manager);
		vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
			formatting.resolve();
			await release.promise;
			return allocate(...args);
		});
		endAfterLoad(manager, jobs, `${MARKER}${"x".repeat(200_000)}`, { afterEnd: () => formatting.promise });

		expect(await live.switchSession(otherFile)).toBe(true);
		release.resolve();
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await live.sessionManager.flush();

		expect({ outgoing: await copies(outgoingFile), next: await copies(live.sessionFile) }).toEqual({
			outgoing: 0,
			next: 0,
		});
		expect(mock.calls).toHaveLength(0);
		expect(notices.filter(notice => notice.startsWith(MISSED))).toEqual([MISSED]);
	});

	it("reaches the conversation once after a switch away and back", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, otherFile, outgoingFile } = await start(dir.path());
		await queueResult(live, jobs, MARKER);

		expect(await live.switchSession(otherFile)).toBe(true);
		expect(await live.switchSession(outgoingFile)).toBe(true);
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await live.waitForIdle();
		// No turn of its own: the result is in the file the switch back read.
		expect(mock.calls).toHaveLength(0);
		await live.prompt("next");
		await live.waitForIdle();
		await live.sessionManager.flush();

		expect({ outgoing: await copies(outgoingFile), other: await copies(otherFile) }).toEqual({
			outgoing: 1,
			other: 0,
		});
		expect(mock.calls).toHaveLength(1);
		expect(mostInOneRequest(mock)).toBe(1);
	});

	const REFUSED = {
		"a target file that cannot be loaded": async (live: AgentSession, dir: string) => {
			const broken = path.join(dir, "broken.jsonl");
			fs.mkdirSync(broken);
			return live.switchSession(broken).catch(() => false);
		},
		"a person who says no to the folder question": async (live: AgentSession, dir: string) => {
			const elsewhere = path.join(dir, "elsewhere");
			fs.mkdirSync(elsewhere);
			const target = SessionManager.create(elsewhere, path.join(dir, "other-sessions"));
			target.appendMessage({ role: "user", content: "session in another folder", timestamp: 3 });
			await target.rewriteEntries();
			const targetFile = target.getSessionFile()!;
			await target.close();
			return live.switchSession(targetFile, { onCwdChange: async () => false });
		},
	} as const;
	for (const [name, refuse] of Object.entries(REFUSED)) {
		it(`gets its one turn when a switch is refused by ${name}`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile } = await start(dir.path());
			await queueResult(live, jobs, MARKER);

			expect(await refuse(live, dir.path())).toBe(false);
			expect(live.sessionFile).toBe(outgoingFile);
			await until(() => mock.calls.length > 0);
			await live.waitForIdle();
			await Bun.sleep(200);
			await live.waitForIdle();
			await live.sessionManager.flush();

			expect({
				outgoing: await copies(outgoingFile),
				turns: mock.calls.length,
				inRequest: mostInOneRequest(mock),
			}).toEqual({ outgoing: 1, turns: 1, inRequest: 1 });
		});
	}

	it("stays before a clear and out of the conversation that follows it", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path());
		await queueResult(live, jobs, MARKER);
		expect(live.hasPendingMessages).toBe(true);

		expect(await live.resetSessionContext()).toBeDefined();
		expect(live.hasPendingMessages).toBe(false);
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await live.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		await live.prompt("after the clear");
		await live.waitForIdle();
		await live.sessionManager.flush();

		const lines = (await Bun.file(outgoingFile).text()).split("\n");
		const result = lines.findIndex(line => line.includes(MARKER));
		const boundary = lines.findIndex(line => line.includes('"reset_boundary"'));
		expect({ copies: await copies(outgoingFile), beforeBoundary: result >= 0 && result < boundary }).toEqual({
			copies: 1,
			beforeBoundary: true,
		});
		expect(mock.calls).toHaveLength(1);
		expect(mostInOneRequest(mock)).toBe(0);
	});

	const SETTLING = {
		"newSession()": (live: AgentSession) => live.newSession(),
		"resetSessionContext()": (live: AgentSession) => live.resetSessionContext(),
	} as const;
	for (const [name, leave] of Object.entries(SETTLING)) {
		it(`of a long job that ends while ${name} waits for another result's format step stays in the conversation left`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile } = await start(dir.path());
			const manager = live.sessionManager;
			// Each artifact waits for the test: the first while the transition waits for it, the second until the
			// transition has gone on.
			const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			let calls = 0;
			const allocate = manager.allocateArtifactPath.bind(manager);
			vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
				const call = calls++;
				started[call]?.resolve();
				await release[call]?.promise;
				return allocate(...args);
			});
			jobs.register("task", "first", async () => `${FIRST}${"y".repeat(200_000)}`, { id: "first", ownerId: OWNER });
			const gate = Promise.withResolvers<void>();
			const text = `${MARKER}${"x".repeat(200_000)}`;
			jobs.register("task", "outgoing", async () => gate.promise.then(() => text), { id: "job", ownerId: OWNER });
			await started[0]!.promise;

			const leaving = leave(live);
			// The transition waits for the first result's format step by now: the second job ends during that wait.
			await Bun.sleep(200);
			gate.resolve();
			await started[1]!.promise;
			release[0]!.resolve();
			expect(await leaving).toBeTruthy();
			release[1]!.resolve();
			await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
			await live.waitForIdle();
			await live.prompt("next");
			await live.waitForIdle();
			await live.sessionManager.flush();

			const outgoing = await Bun.file(outgoingFile).text();
			const boundary = outgoing.indexOf('"reset_boundary"');
			expect({
				first: outgoing.split(FIRST).length - 1,
				second: await copies(outgoingFile),
				beforeBoundary: boundary < 0 || outgoing.indexOf(MARKER) < boundary,
				next: live.sessionFile === outgoingFile ? 0 : await copies(live.sessionFile),
				turns: mock.calls.length,
				inRequest: mostInOneRequest(mock),
			}).toEqual({ first: 1, second: 1, beforeBoundary: true, next: 0, turns: 1, inRequest: 0 });
		});
	}

	/** Hold the wake turn of the next result in its wait for the extensions the startup deferred, until `release()`. */
	function holdWake(live: AgentSession) {
		const waiting = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		live.setDeferredExtensionLoader(async () => {
			waiting.resolve();
			await released.promise;
		});
		return { waiting: waiting.promise, release: () => released.resolve() };
	}

	// The transition's abort waits for the wake turn's preparation; once it ends, the wake finds the transition's window
	// open and leaves its records to it.
	for (const [name, leave] of Object.entries(LEAVE)) {
		it(`whose wake turn is still being prepared when ${name} starts stays in the conversation left, once`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, otherFile, outgoingFile } = await start(dir.path());
			const wake = holdWake(live);
			jobs.register("task", "outgoing", async () => MARKER, { id: "job", ownerId: OWNER });
			await wake.waiting;

			const leaving = leave(live, otherFile);
			await until(() => live.isSessionTransitioning);
			wake.release();
			expect(await leaving).toBe(true);
			await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
			await live.waitForIdle();
			await live.sessionManager.flush();

			expect({
				outgoing: await copies(outgoingFile),
				next: await copies(live.sessionFile),
				turns: mock.calls.length,
			}).toEqual({ outgoing: 1, next: 0, turns: 0 });
		});
	}

	for (const [name, refuse] of Object.entries(REFUSED)) {
		it(`whose wake turn is still being prepared gets its one turn when a switch is refused by ${name}`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile } = await start(dir.path());
			const wake = holdWake(live);
			jobs.register("task", "outgoing", async () => MARKER, { id: "job", ownerId: OWNER });
			await wake.waiting;

			const refusal = refuse(live, dir.path());
			await until(() => live.isSessionTransitioning);
			wake.release();
			expect(await refusal).toBe(false);
			await until(() => mock.calls.length > 0);
			await live.waitForIdle();
			await Bun.sleep(200);
			await live.waitForIdle();
			await live.sessionManager.flush();

			expect({
				outgoing: await copies(outgoingFile),
				turns: mock.calls.length,
				inRequest: mostInOneRequest(mock),
			}).toEqual({ outgoing: 1, turns: 1, inRequest: 1 });
		});
	}

	for (const allocated of [false, true]) {
		const where = allocated ? "writes its file" : "allocates its file";
		it(`whose format step never ${where} holds newSession() 2 s at most, once, its note says the conversation was being left, and a warning comes only without a file`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, outgoingFile, notices } = await start(dir.path());
			const manager = live.sessionManager;
			const formatting = Promise.withResolvers<void>();
			const never = Promise.withResolvers<void>();
			let file: string | undefined;
			const allocate = manager.allocateArtifactPath.bind(manager);
			vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
				if (!allocated) {
					formatting.resolve();
					await never.promise;
				}
				const reserved = await allocate(...args);
				file = reserved.path;
				return reserved;
			});
			vi.spyOn(artifacts, "writeArtifact").mockImplementation(async () => {
				formatting.resolve();
				await never.promise;
				return 0;
			});
			jobs.register("task", "outgoing", async () => `${MARKER}${"x".repeat(200_000)}`, {
				id: "job",
				ownerId: OWNER,
			});
			await formatting.promise;
			try {
				const first = performance.now();
				expect(await live.newSession()).toBe(true);
				const firstMs = performance.now() - first;
				const second = performance.now();
				expect(await live.newSession()).toBe(true);
				const secondMs = performance.now() - second;
				// The warning comes once storage has confirmed the preview, and only for a result whose note names no file.
				const warning = "Background job job finished while the conversation was being left;";
				await until(() => notices.some(notice => notice.startsWith(warning)), 2_000).catch(() => {});

				const outgoing = await Bun.file(outgoingFile).text();
				const note = allocated
					? `[Full output: ${file}, still being written while the conversation was being left.]`
					: "[Full output not saved: the conversation was being left before its artifact was allocated.]";
				expect({
					firstWithinBound: firstMs > 1_500 && firstMs < 4_000,
					secondAtOnce: secondMs < 1_000,
					copies: await copies(outgoingFile),
					noted: outgoing.includes(JSON.stringify(note).slice(1, -1)),
					told: notices.filter(notice => notice.startsWith(warning)).length,
				}).toEqual({ firstWithinBound: true, secondAtOnce: true, copies: 1, noted: true, told: allocated ? 0 : 1 });
			} finally {
				never.resolve();
			}
		});
	}

	it("whose note names its file, and whose write of that file then fails, is told of once", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, outgoingFile, notices } = await start(dir.path());
		const manager = live.sessionManager;
		const writing = Promise.withResolvers<void>();
		const failing = Promise.withResolvers<void>();
		let file: string | undefined;
		const allocate = manager.allocateArtifactPath.bind(manager);
		vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
			const reserved = await allocate(...args);
			file = reserved.path;
			return reserved;
		});
		vi.spyOn(artifacts, "writeArtifact").mockImplementation(async () => {
			writing.resolve();
			await failing.promise;
			throw new Error("the disk is full");
		});
		jobs.register("task", "outgoing", async () => `${MARKER}${"x".repeat(200_000)}`, { id: "job", ownerId: OWNER });
		await writing.promise;
		expect(await live.newSession()).toBe(true);
		// The keep at the bound named the file: no warning then. The write fails after it.
		failing.resolve();
		const warning = "Background job job finished while the conversation was being left;";
		await until(() => notices.some(notice => notice.startsWith(warning)), 2_000).catch(() => {});
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await Bun.sleep(200);

		const note = `[Full output: ${file}, still being written while the conversation was being left.]`;
		expect({
			copies: await copies(outgoingFile),
			noted: (await Bun.file(outgoingFile).text()).includes(JSON.stringify(note).slice(1, -1)),
			told: notices.filter(notice => notice.startsWith(warning)).length,
		}).toEqual({ copies: 1, noted: true, told: 1 });
	});

	it("kept by a newSession() that the store refuses afterwards gets its one turn", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path());
		await queueResult(live, jobs, MARKER);
		vi.spyOn(live.sessionManager, "isSavedForNewSession").mockReturnValue(false);

		expect(
			await live.newSession().then(
				() => "new",
				() => "refused",
			),
		).toBe("refused");
		expect(live.sessionFile).toBe(outgoingFile);
		await until(() => mock.calls.length > 0);
		await live.waitForIdle();
		await Bun.sleep(200);
		await live.waitForIdle();
		await live.sessionManager.flush();

		expect({
			outgoing: await copies(outgoingFile),
			turns: mock.calls.length,
			inRequest: mostInOneRequest(mock),
		}).toEqual({ outgoing: 1, turns: 1, inRequest: 1 });
	});

	/** A switch and a `/new` that do not go on; each answers whether it went on. */
	const REFUSING = {
		"a switch the folder question refuses": (live: AgentSession, dir: string) =>
			REFUSED["a person who says no to the folder question"](live, dir),
		"a newSession() the store refuses": (live: AgentSession) => {
			vi.spyOn(live.sessionManager, "isSavedForNewSession").mockReturnValue(false);
			return live.newSession().then(
				() => true,
				() => false,
			);
		},
	} as const;

	/** The copies of the result in the conversation's file and context, and the turns since `callsBefore`. */
	async function held(live: AgentSession, mock: MockModel, file: string | undefined, callsBefore = 0) {
		await live.waitForIdle();
		await live.sessionManager.flush();
		return {
			outgoing: await copies(file),
			inContext: JSON.stringify(live.agent.state.messages).split(MARKER).length - 1,
			turns: mock.calls.length - callsBefore,
			inRequest: mostInOneRequest(mock),
		};
	}

	/** Run one turn first: the store writes the conversation's file only once it holds an assistant message. */
	async function onDisk(live: AgentSession, mock: MockModel): Promise<number> {
		await live.prompt("prelude");
		await live.waitForIdle();
		return mock.calls.length;
	}

	// The 1 s step ends inside the transition's 2 s wait, and the result waits in the queue; the 4 s step does not, and
	// the result goes in with a note as the wait ends. A terminal session's queue gives an observed job's result
	// (`holdsRun: false`) its turn too.
	for (const [name, refuse] of Object.entries(REFUSING)) {
		for (const observed of [false, true]) {
			for (const stepMs of [1_000, 4_000]) {
				const whose = observed ? "an observed job's result in a terminal session" : "a result";
				it(`${whose} still being formatted ${stepMs / 1_000} s into ${name} gets its one turn, once`, async () => {
					using dir = TempDir.createSync("leave-result-");
					const { live, jobs, mock, outgoingFile } = await start(dir.path(), { interactive: observed });
					const callsBefore = await onDisk(live, mock);
					const manager = live.sessionManager;
					const formatting = Promise.withResolvers<void>();
					const allocate = manager.allocateArtifactPath.bind(manager);
					vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
						formatting.resolve();
						await Bun.sleep(stepMs);
						return allocate(...args);
					});
					jobs.register("task", "outgoing", async () => `${MARKER}${"x".repeat(200_000)}`, {
						id: "job",
						ownerId: OWNER,
						holdsRun: observed ? false : undefined,
					});
					await formatting.promise;

					expect(await refuse(live, dir.path())).toBe(false);
					expect(live.sessionFile).toBe(outgoingFile);
					// The format step ends meanwhile.
					await Bun.sleep(stepMs);
					await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
					await live.waitForIdle();
					await Bun.sleep(200);

					expect(await held(live, mock, outgoingFile, callsBefore)).toEqual({
						outgoing: 1,
						inContext: 1,
						turns: 1,
						inRequest: 1,
					});
				}, 30_000);
			}
		}
	}

	it("control: an observed job's result in an idle terminal session gets its one turn", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path(), { interactive: true });
		await queueResult(live, jobs, MARKER, { observed: true });
		await until(() => mock.calls.length > 0);
		await Bun.sleep(200);

		expect(await held(live, mock, outgoingFile)).toEqual({ outgoing: 1, inContext: 1, turns: 1, inRequest: 1 });
	});

	for (const [name, refuse] of Object.entries(REFUSING)) {
		it(`of an observed job, waiting in a terminal session, gets its one turn when ${name}`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile } = await start(dir.path(), { interactive: true });
			await queueResult(live, jobs, MARKER, { observed: true });

			expect(await refuse(live, dir.path())).toBe(false);
			await until(() => mock.calls.length > 0).catch(() => {});
			await Bun.sleep(200);

			expect(await held(live, mock, outgoingFile)).toEqual({ outgoing: 1, inContext: 1, turns: 1, inRequest: 1 });
		});
	}

	it("whose format step starts while a refused newSession() waits for another one's gets its one turn, once", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path());
		const callsBefore = await onDisk(live, mock);
		const manager = live.sessionManager;
		// The first step ends inside the 2 s wait, for a result that a read of the job has taken meanwhile; the other
		// step starts during the wait and ends after it.
		const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const stepMs = [800, 3_000];
		let calls = 0;
		const allocate = manager.allocateArtifactPath.bind(manager);
		vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
			const call = calls++;
			started[call]?.resolve();
			await Bun.sleep(stepMs[call] ?? 0);
			return allocate(...args);
		});
		jobs.register("task", "first", async () => `${FIRST}${"y".repeat(200_000)}`, { id: "first", ownerId: OWNER });
		const gate = Promise.withResolvers<void>();
		const text = `${MARKER}${"x".repeat(200_000)}`;
		jobs.register("task", "outgoing", async () => gate.promise.then(() => text), { id: "job", ownerId: OWNER });
		await started[0]!.promise;
		jobs.acknowledgeDeliveries(["first"]);

		const refusal = REFUSING["a newSession() the store refuses"](live);
		// The transition waits for the first format step by now: the other job ends during that wait.
		await Bun.sleep(200);
		gate.resolve();
		await started[1]!.promise;
		expect(await refusal).toBe(false);
		await Bun.sleep(stepMs[1]!);
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await live.waitForIdle();
		await Bun.sleep(200);

		expect({
			first: (await Bun.file(outgoingFile).text()).split(FIRST).length - 1,
			...(await held(live, mock, outgoingFile, callsBefore)),
		}).toEqual({ first: 0, outgoing: 1, inContext: 1, turns: 1, inRequest: 1 });
	}, 30_000);

	/** Ways the idle turn of the queue folds a result into context without a turn; `slowFirst` as {@link start} takes it. */
	const NO_IDLE_TURN = {
		"after Escape": {
			slowFirst: true,
			stop: async (live: AgentSession, mock: MockModel) => {
				const running = live.prompt("go").catch(() => {});
				await until(() => mock.calls.length > 0);
				await live.abort({ reason: USER_INTERRUPT_LABEL });
				await running;
				await live.waitForIdle();
			},
		},
		"under a client that defers agent turns": {
			slowFirst: false,
			stop: async (live: AgentSession, mock: MockModel) => {
				await onDisk(live, mock);
				live.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
			},
		},
	} as const;
	for (const [when, { slowFirst, stop }] of Object.entries(NO_IDLE_TURN)) {
		it(`control: ${when}, with no transition, is folded into context with no turn`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile } = await start(dir.path(), { slowFirst });
			await stop(live, mock);
			const callsBefore = mock.calls.length;
			await queueResult(live, jobs, MARKER);
			await Bun.sleep(1_500);

			expect(await held(live, mock, outgoingFile, callsBefore)).toMatchObject({
				outgoing: 1,
				inContext: 1,
				turns: 0,
			});
		});

		for (const [name, refuse] of Object.entries(REFUSING)) {
			it(`${when}, kept by ${name}, stays in the conversation once with no turn`, async () => {
				using dir = TempDir.createSync("leave-result-");
				const { live, jobs, mock, outgoingFile } = await start(dir.path(), { slowFirst });
				await stop(live, mock);
				const callsBefore = mock.calls.length;
				await queueResult(live, jobs, MARKER);

				expect(await refuse(live, dir.path())).toBe(false);
				await Bun.sleep(1_500);

				expect(await held(live, mock, outgoingFile, callsBefore)).toMatchObject({
					outgoing: 1,
					inContext: 1,
					turns: 0,
				});
			});
		}
	}

	// The idle turn's preparation holds a transition's abort as long as it lasts: a refusal comes only after it, and
	// the idle turn that then finds the window closed takes the result it holds once.
	for (const [name, refuse] of Object.entries(REFUSING)) {
		it(`whose idle turn is prepared for a while as ${name} gets its one turn, once`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile } = await start(dir.path());
			const wake = holdWake(live);
			jobs.register("task", "outgoing", async () => MARKER, { id: "job", ownerId: OWNER });
			await wake.waiting;

			const refusal = refuse(live, dir.path());
			await until(() => live.isSessionTransitioning);
			await Bun.sleep(800);
			wake.release();
			expect(await refusal).toBe(false);
			await until(() => mock.calls.length > 0);
			await live.waitForIdle();
			await Bun.sleep(1_000);

			expect(await held(live, mock, outgoingFile)).toEqual({ outgoing: 1, inContext: 1, turns: 1, inRequest: 1 });
		}, 30_000);
	}

	/** Each transition that keeps the result, and the turns the result then starts: one only where it does not go on. */
	const KEEPING = {
		"a newSession() that goes on": { turns: 0, run: (live: AgentSession) => live.newSession() },
		"a newSession() that the store refuses": {
			turns: 1,
			run: (live: AgentSession) => {
				vi.spyOn(live.sessionManager, "isSavedForNewSession").mockReturnValue(false);
				return live.newSession().catch(() => false);
			},
		},
		"a switchSession() that goes on": {
			turns: 0,
			run: (live: AgentSession, _dir: string, otherFile: string) => live.switchSession(otherFile),
		},
		"a switchSession() to a file that cannot be loaded": {
			turns: 1,
			run: (live: AgentSession, dir: string) => {
				const broken = path.join(dir, "broken.jsonl");
				fs.mkdirSync(broken);
				return live.switchSession(broken).catch(() => false);
			},
		},
		"a resetSessionContext() that goes on": { turns: 0, run: (live: AgentSession) => live.resetSessionContext() },
	} as const;
	for (const [name, { turns, run }] of Object.entries(KEEPING)) {
		it(`kept by ${name} starts ${turns === 1 ? "one turn" : "no turn"}, and none while a transition goes on`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, otherFile, outgoingFile } = await start(dir.path());
			// On disk first: a clear goes on in the same file, which the store writes only once it holds a reply.
			const callsBefore = await onDisk(live, mock);
			const during: boolean[] = [];
			live.subscribe(event => {
				if (event.type === "agent_start") during.push(live.isSessionTransitioning);
			});
			await queueResult(live, jobs, MARKER);

			await run(live, dir.path(), otherFile);
			if (turns > 0) await until(() => mock.calls.length > callsBefore);
			await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
			await live.waitForIdle();
			await Bun.sleep(200);
			await live.waitForIdle();
			await live.sessionManager.flush();

			expect({ outgoing: await copies(outgoingFile), turns: mock.calls.length - callsBefore, during }).toEqual({
				outgoing: 1,
				turns,
				during: Array(turns).fill(false),
			});
		});
	}

	// A switch that a refused switch starts as it rolls back (its mode reconciler) runs in that switch's window, which
	// stays open after the inner one ends: the turn the inner one owes waits for the outer window to close.
	it("kept by a switch that is refused inside a refused switch starts one turn once the outer switch ends", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path());
		const callsBefore = await onDisk(live, mock);
		const during: boolean[] = [];
		live.subscribe(event => {
			if (event.type === "agent_start") during.push(live.isSessionTransitioning);
		});
		const outer = path.join(dir.path(), "broken-outer.jsonl");
		const inner = path.join(dir.path(), "broken-inner.jsonl");
		fs.mkdirSync(outer);
		fs.mkdirSync(inner);
		let nested: Promise<boolean> | undefined;
		live.setSessionSwitchReconciler(async () => {
			if (nested) return;
			// The outer switch kept nothing: the result finishes during its rollback, and the inner switch keeps it.
			await queueResult(live, jobs, MARKER);
			nested = live.switchSession(inner).catch(() => false);
			await nested;
		});

		const switched = await live.switchSession(outer).catch(() => false);
		await until(() => mock.calls.length > callsBefore, 3_000).catch(() => {});
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await Bun.sleep(200);
		await live.waitForIdle();
		await live.sessionManager.flush();

		expect({
			switched,
			nested: await nested,
			outgoing: await copies(outgoingFile),
			turns: mock.calls.length - callsBefore,
			during,
		}).toEqual({ switched: false, nested: false, outgoing: 1, turns: 1, during: [false] });
	});

	it("kept in a write that storage refuses, at a switch that is refused, reaches the conversation once", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, notices } = await start(dir.path());
		await queueResult(live, jobs, MARKER);
		const manager = live.sessionManager;
		const flush = manager.flush.bind(manager);
		let refused = 0;
		vi.spyOn(manager, "flush").mockImplementation(async () => {
			if (refused === 0 && JSON.stringify(live.agent.state.messages).includes(MARKER)) {
				refused++;
				throw new Error("fixture refused the write");
			}
			return flush();
		});

		expect(await REFUSED["a person who says no to the folder question"](live, dir.path())).toBe(false);
		await until(() => mock.calls.length > 0);
		await live.waitForIdle();
		// The job manager tries a refused delivery again 500 to 700 ms later.
		await Bun.sleep(1_500);
		await live.waitForIdle();

		expect({
			refused,
			told: notices.filter(notice => notice.includes("could not be saved to the transcript")).length,
			turns: mock.calls.length,
			inRequest: mostInOneRequest(mock),
		}).toEqual({ refused: 1, told: 1, turns: 1, inRequest: 1 });
	});
});

/** A job body that runs until its job is cancelled. */
function runUntilCancelled({ signal }: { signal: AbortSignal }): Promise<string> {
	const { promise, reject } = Promise.withResolvers<string>();
	signal.addEventListener("abort", () => reject(new Error("stopped by the transition")), { once: true });
	return promise;
}

/**
 * Start two jobs as a `wake: "all"` task call does: "job" finishes with {@link MARKER}, "runner" runs until the
 * transition stops it. Resolve once the wave holds the result of "job" while "runner" runs. `wave: false`: the same two
 * jobs with no wave; resolve once the result waits on the queue.
 */
async function heldWaveResult(live: AgentSession, jobs: AsyncJobManager, { wave = true } = {}) {
	const group = wave ? { deliveryGroup: "wave:launch" } : {};
	jobs.register("task", "runner", runUntilCancelled, { id: "runner", ownerId: OWNER, ...group });
	jobs.register("task", "outgoing", async () => MARKER, { id: "job", ownerId: OWNER, ...group });
	await until(() => jobs.getJob("job")?.status === "completed");
	if (!wave) await until(() => live.yieldQueue.has("async-result"));
	await Bun.sleep(20);
	expect({
		held: jobs.getJob("job")?.waveHeldUntil !== undefined,
		queued: live.yieldQueue.has("async-result"),
	}).toEqual({
		held: wave,
		queued: !wave,
	});
}

describe("a background result that a wave holds for a job still running, in the conversation that is left", () => {
	// Before, the transition's cancel of the running job released the wave after the transition kept the queue, and
	// the eviction that follows the cancel dropped the result: no copy anywhere and no word.
	for (const [name, leave] of Object.entries(LEAVE)) {
		for (const wave of [true, false]) {
			it(`${wave ? "" : "control: with no wave, "}goes into the conversation left at ${name}`, async () => {
				using dir = TempDir.createSync("leave-result-");
				const { live, jobs, mock, otherFile, outgoingFile, notices } = await start(dir.path());
				await heldWaveResult(live, jobs, { wave });

				expect(await leave(live, otherFile)).toBe(true);
				expect(live.hasPendingMessages).toBe(false);
				await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
				await live.waitForIdle();
				await live.sessionManager.flush();

				expect({
					outgoing: await copies(outgoingFile),
					next: await copies(live.sessionFile),
					turns: mock.calls.length,
					told: notices.filter(notice => notice.startsWith(MISSED)).length,
				}).toEqual({ outgoing: 1, next: 0, turns: 0, told: 0 });
			});
		}
	}

	// The release ends the wave's batching: a job of the wave that ends between the release and the stop of the jobs
	// delivers alone at once, and the transition keeps it as the result of any job that ends during it.
	for (const [name, leave] of Object.entries(LEAVE)) {
		it(`keeps also the result of a job of the wave that ends after the release, at ${name}`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, otherFile, outgoingFile, notices } = await start(dir.path());
			const gate = Promise.withResolvers<void>();
			jobs.register("task", "second", () => gate.promise.then(() => FIRST), {
				id: "second",
				ownerId: OWNER,
				deliveryGroup: "wave:launch",
			});
			await heldWaveResult(live, jobs);
			const release = jobs.releaseOwnerWaves.bind(jobs);
			vi.spyOn(jobs, "releaseOwnerWaves").mockImplementation(async ownerId => {
				const ids = await release(ownerId);
				await until(() => live.yieldQueue.has("async-result"));
				gate.resolve();
				await until(() => jobs.getJob("second")?.status === "completed");
				return ids;
			});

			expect(await leave(live, otherFile)).toBe(true);
			await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
			await live.waitForIdle();
			await live.sessionManager.flush();

			const outgoing = await Bun.file(outgoingFile).text();
			expect({
				outgoing: await copies(outgoingFile),
				second: outgoing.split(FIRST).length - 1,
				next: await copies(live.sessionFile),
				turns: mock.calls.length,
				told: notices.filter(notice => notice.startsWith(MISSED)).length,
			}).toEqual({ outgoing: 1, second: 1, next: 0, turns: 0, told: 0 });
		});
	}

	// A worker's job manager can answer late, or its result can reach the session late: the transition goes on at the
	// end of the one wait it allows, and names the result it could not keep. That wait also bounds the one for a result
	// of another job still being formatted: the transition does not wait for it afresh.
	const LATE = {
		"whose release the job manager answers only after the transition": (jobs: AsyncJobManager) => {
			const answer = Promise.withResolvers<ReleasedPush[]>();
			const pushes = [{ id: "job", generation: jobs.getJob("job")!.generation }];
			vi.spyOn(jobs, "releaseOwnerWaves").mockImplementation(() => answer.promise);
			return () => answer.resolve(pushes);
		},
		"that does not reach the session within the transition's wait": (jobs: AsyncJobManager) => {
			vi.spyOn(jobs, "releaseOwnerWaves").mockResolvedValue([
				{ id: "job", generation: jobs.getJob("job")!.generation },
			]);
			return () => {};
		},
	} as const;
	for (const [name, late] of Object.entries(LATE)) {
		it(`is named in a notice, ${name}`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile, notices } = await start(dir.path());
			await heldWaveResult(live, jobs);
			const manager = live.sessionManager;
			const allocating = Promise.withResolvers<void>();
			const allocate = manager.allocateArtifactPath.bind(manager);
			vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
				allocating.resolve();
				await Bun.sleep(6_000);
				return allocate(...args);
			});
			jobs.register("task", "slow", async () => "y".repeat(200_000), { id: "slow", ownerId: OWNER });
			await allocating.promise;
			const answer = late(jobs);

			const started = Date.now();
			expect(await live.newSession()).toBe(true);
			const waited = Date.now() - started;
			answer();
			await Bun.sleep(50);
			await live.sessionManager.flush();

			expect({
				outgoing: await copies(outgoingFile),
				turns: mock.calls.length,
				told: notices.filter(notice => notice === MISSED).length,
				withinOneWait: waited < 3_000,
			}).toEqual({ outgoing: 0, turns: 0, told: 1, withinOneWait: true });
		});
	}

	// The release names the job of each push it queued. A push of another job under the id (an earlier job's, whose
	// row retention evicted while the push waited) that reaches the session during the wait is not the released result:
	// the transition still waits for that one, and names it when it does not come.
	it("waits for the released job's own push, not another job's under its id, and names it when it does not come", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile, notices } = await start(dir.path());
		await heldWaveResult(live, jobs);
		const release = jobs.releaseOwnerWaves.bind(jobs);
		// The release hands the held push of "job" to the session; its answer names another job under the id, whose push
		// never comes.
		vi.spyOn(jobs, "releaseOwnerWaves").mockImplementation(async ownerId =>
			(await release(ownerId)).map(push => ({ ...push, generation: push.generation + 1 })),
		);

		const started = Date.now();
		expect(await live.newSession()).toBe(true);
		const waited = Date.now() - started;
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await live.waitForIdle();
		await live.sessionManager.flush();

		expect({
			outgoing: await copies(outgoingFile),
			turns: mock.calls.length,
			told: notices.filter(notice => notice === MISSED).length,
			waitedOutTheBound: waited >= 1_500,
		}).toEqual({ outgoing: 1, turns: 0, told: 1, waitedOutTheBound: true });
	});

	// At the stop, a released result that did not come is named unless a caller took it, by the marks of the job the
	// release named. Before the stop, that job's row can go and another agent's job can take the id, with marks of its
	// own: a wait that took the later job's result says nothing of the released one, and the released one taken says
	// nothing of the later one.
	it.each([
		["the released result is not taken, and a wait took the later job's", false, 1],
		["a wait took the released result, and the later job's is not taken", true, 0],
	] as const)(
		"is named at the stop by the marks of its own job, not of a later job that took its id: %s",
		async (_, releasedTaken, told) => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, notices } = await start(dir.path());
			await heldWaveResult(live, jobs);
			const generation = jobs.getJob("job")!.generation;
			const other = "OtherAgent";
			// The release queues the push of "job", which does not reach the session within the leave's wait. Meanwhile
			// its row goes (retention would; a clear does it at once), and a job of another agent takes the id.
			const release = vi.spyOn(jobs, "releaseOwnerWaves").mockImplementation(async () => {
				if (releasedTaken) jobs.consumeJobResults(["job"], { job: generation });
				jobs.evictCompletedJobs({ ownerId: OWNER });
				jobs.register("task", "later", async () => FIRST, { id: "job", ownerId: other });
				await until(() => jobs.getJob("job")?.status === "completed");
				if (!releasedTaken) jobs.consumeJobResults(["job"]);
				return [{ id: "job", generation }];
			});

			expect(await live.newSession()).toBe(true);
			await Bun.sleep(50);

			expect({
				releases: release.mock.calls.length,
				laterHoldsTheId: jobs.getJob("job")?.ownerId === other && jobs.getJob("job")?.generation !== generation,
				turns: mock.calls.length,
				told: notices.filter(notice => notice === MISSED).length,
			}).toEqual({ releases: 1, laterHoldsTheId: true, turns: 0, told });
		},
	);

	it("stays before a clear and out of the conversation that follows it", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path());
		await heldWaveResult(live, jobs);

		expect(await live.resetSessionContext()).toBeDefined();
		expect(live.hasPendingMessages).toBe(false);
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: OWNER } });
		await live.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		await live.prompt("after the clear");
		await live.waitForIdle();
		await live.sessionManager.flush();

		const lines = (await Bun.file(outgoingFile).text()).split("\n");
		const result = lines.findIndex(line => line.includes(MARKER));
		const boundary = lines.findIndex(line => line.includes('"reset_boundary"'));
		expect({ copies: await copies(outgoingFile), beforeBoundary: result >= 0 && result < boundary }).toEqual({
			copies: 1,
			beforeBoundary: true,
		});
		expect(mock.calls).toHaveLength(1);
		expect(mostInOneRequest(mock)).toBe(0);
	});

	it("gets its one turn when a switch is refused by a target file that cannot be loaded", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path());
		await heldWaveResult(live, jobs);
		const broken = path.join(dir.path(), "broken.jsonl");
		fs.mkdirSync(broken);

		expect(await live.switchSession(broken).catch(() => false)).toBe(false);
		expect(live.sessionFile).toBe(outgoingFile);
		await until(() => mock.calls.length > 0);
		await live.waitForIdle();
		await Bun.sleep(200);
		await live.waitForIdle();
		await live.sessionManager.flush();

		expect({
			outgoing: await copies(outgoingFile),
			turns: mock.calls.length,
			inRequest: mostInOneRequest(mock),
		}).toEqual({ outgoing: 1, turns: 1, inRequest: 1 });
	});
});

/**
 * Start jobs as a `wake: "all"` task call does, with nothing held yet: each of `ending` finishes with its text once its
 * end is called; with `runner`, "runner" runs until the transition stops it. `wave: false`: the same jobs, with no
 * wave. Answers the end of each of `ending`, which resolves once that job has settled.
 */
function runningWave(
	jobs: AsyncJobManager,
	ending: Record<string, string>,
	{ wave = true, runner = true } = {},
): Record<string, () => Promise<void>> {
	const group = wave ? { deliveryGroup: "wave:launch" } : {};
	if (runner) jobs.register("task", "runner", runUntilCancelled, { id: "runner", ownerId: OWNER, ...group });
	const ends: Record<string, () => Promise<void>> = {};
	for (const [id, text] of Object.entries(ending)) {
		const gate = Promise.withResolvers<void>();
		jobs.register("task", id, () => gate.promise.then(() => text), { id, ownerId: OWNER, ...group });
		ends[id] = async () => {
			gate.resolve();
			await until(() => jobs.getJob(id)?.status === "completed");
		};
	}
	return ends;
}

/** Another job's long result whose artifact takes `ms` to allocate; resolves once its format step runs. */
function savingResult(live: AgentSession, jobs: AsyncJobManager, ms: number): Promise<void> {
	const manager = live.sessionManager;
	const allocating = Promise.withResolvers<void>();
	const allocate = manager.allocateArtifactPath.bind(manager);
	vi.spyOn(manager, "allocateArtifactPath").mockImplementation(async (...args) => {
		allocating.resolve();
		await Bun.sleep(ms);
		return allocate(...args);
	});
	jobs.register("task", "saving", async () => "z".repeat(200_000), { id: "saving", ownerId: OWNER });
	return allocating.promise;
}

describe("the result of a job of a wave that held nothing when the transition started", () => {
	// Before, the release ended the batching only of a wave that held a result already: a job of a wave that held
	// nothing yet and ended during the transition was held, and the stop of the jobs dropped it without a word.
	for (const wave of [true, false]) {
		const control = wave ? "" : "control: with no wave, ";

		it(`${control}that ends after switchSession() loaded the target is named in a warning`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, otherFile, outgoingFile, notices } = await start(dir.path());
			const end = runningWave(jobs, { job: MARKER }, { wave });
			const load = live.sessionManager.setSessionFile.bind(live.sessionManager);
			vi.spyOn(live.sessionManager, "setSessionFile").mockImplementation(async (...args) => {
				await load(...args);
				await end.job!();
				await jobs.drainDeliveries({ timeoutMs: 200, filter: { ownerId: OWNER } });
			});

			expect(await live.switchSession(otherFile)).toBe(true);
			await live.waitForIdle();
			await live.sessionManager.flush();

			expect({
				outgoing: await copies(outgoingFile),
				next: await copies(live.sessionFile),
				turns: mock.calls.length,
				told: notices.filter(notice => notice.startsWith(MISSED)).length,
			}).toEqual({ outgoing: 0, next: 0, turns: 0, told: 1 });
		});

		it(`${control}that ends while newSession() waits for another result's save goes into the conversation left`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile, notices } = await start(dir.path());
			const end = runningWave(jobs, { job: MARKER }, { wave });
			await savingResult(live, jobs, 1_000);

			const leaving = live.newSession();
			await Bun.sleep(300);
			await end.job!();
			expect(await leaving).toBe(true);
			await live.waitForIdle();
			await live.sessionManager.flush();

			expect({
				outgoing: await copies(outgoingFile),
				next: await copies(live.sessionFile),
				turns: mock.calls.length,
				told: notices.filter(notice => notice.startsWith(MISSED)).length,
			}).toEqual({ outgoing: 1, next: 0, turns: 0, told: 0 });
		});

		it(`${control}that ends while a clear waits for another result's save stays before the clear`, async () => {
			using dir = TempDir.createSync("leave-result-");
			const { live, jobs, mock, outgoingFile, notices } = await start(dir.path());
			const end = runningWave(jobs, { job: MARKER }, { wave });
			await savingResult(live, jobs, 1_000);

			const clearing = live.resetSessionContext();
			await Bun.sleep(300);
			await end.job!();
			expect(await clearing).toBeDefined();
			await live.waitForIdle();
			expect(mock.calls).toHaveLength(0);
			await live.prompt("after the clear");
			await live.waitForIdle();
			await live.sessionManager.flush();

			const lines = (await Bun.file(outgoingFile).text()).split("\n");
			const result = lines.findIndex(line => line.includes(MARKER));
			const boundary = lines.findIndex(line => line.includes('"reset_boundary"'));
			expect({
				copies: await copies(outgoingFile),
				beforeBoundary: result >= 0 && result < boundary,
				turns: mock.calls.length,
				inRequest: mostInOneRequest(mock),
				told: notices.filter(notice => notice.startsWith(MISSED)).length,
			}).toEqual({ copies: 1, beforeBoundary: true, turns: 1, inRequest: 0, told: 0 });
		});
	}

	// A switch that is refused has ended the batching all the same: each job reports alone when it ends, once.
	it("gives each result of such a wave its own turn, once, after a switch is refused", async () => {
		using dir = TempDir.createSync("leave-result-");
		const { live, jobs, mock, outgoingFile } = await start(dir.path());
		const end = runningWave(jobs, { job: MARKER, second: FIRST }, { runner: false });
		const broken = path.join(dir.path(), "broken.jsonl");
		fs.mkdirSync(broken);

		expect(await live.switchSession(broken).catch(() => false)).toBe(false);
		await end.job!();
		const firstAlone = await until(() => mock.calls.length === 1, 2_000).then(
			() => true,
			() => false,
		);
		await live.waitForIdle();
		await end.second!();
		await until(() => mock.calls.length === (firstAlone ? 2 : 1));
		await live.waitForIdle();
		await Bun.sleep(200);
		await live.waitForIdle();
		await live.sessionManager.flush();

		const outgoing = await Bun.file(outgoingFile).text();
		const inOneRequest = (marker: string) =>
			Math.max(0, ...mock.calls.map(call => JSON.stringify(call.context.messages).split(marker).length - 1));
		expect({
			firstAlone,
			turns: mock.calls.length,
			job: { file: outgoing.split(MARKER).length - 1, inRequest: inOneRequest(MARKER) },
			second: { file: outgoing.split(FIRST).length - 1, inRequest: inOneRequest(FIRST) },
		}).toEqual({ firstAlone: true, turns: 2, job: { file: 1, inRequest: 1 }, second: { file: 1, inRequest: 1 } });
	});
});

describe("the warning for a result that missed its conversation, in the terminal", () => {
	async function resumeHarness() {
		const jobs = new AsyncJobManager({ retentionMs: 60_000 });
		AsyncJobManager.setInstance(jobs);
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		harness = await createModeHarness({
			agent: { streamFn: mock.stream, getApiKey: () => "test-key" },
			session: () => ({ agentId: OWNER, ownedAsyncJobManager: jobs }),
			terminal: { rows: 60 },
		});
		const { dir, mode, session: live } = harness;
		live.sessionManager.appendMessage({ role: "user", content: "outgoing session", timestamp: 1 });
		await live.sessionManager.flush();
		const other = await store(dir, "other session", 2);
		const otherFile = other.getSessionFile()!;
		await other.close();
		await mode.init();
		await mode.renderInitialMessages();
		return { ...harness, jobs, mock, otherFile };
	}

	const shown = (text: string) => text.replace(/\s+/g, " ");

	it("is still on screen after /resume has drawn the new conversation", async () => {
		const { mode, session: live, term, jobs, mock, otherFile } = await resumeHarness();
		endAfterLoad(live.sessionManager, jobs, MARKER);

		await mode.handleResumeSession(otherFile);
		await term.settle();

		expect(live.sessionFile).toBe(otherFile);
		expect(shown(term.text())).toContain(MISSED);
		expect(mock.calls).toHaveLength(0);
	}, 30_000);

	it("is shown when /resume fails", async () => {
		const { mode, session: live, term, otherFile } = await resumeHarness();
		const outgoingFile = live.sessionFile;
		vi.spyOn(live.sessionManager, "setSessionFile").mockImplementation(async () => {
			live.emitNotice("warning", MISSED, "background-results");
			throw new Error("the target cannot be loaded");
		});

		await mode.handleResumeSession(otherFile).catch(() => undefined);
		await term.settle();

		expect(live.sessionFile).toBe(outgoingFile);
		expect(shown(term.text())).toContain(MISSED);
	}, 30_000);
});
