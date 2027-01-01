/**
 * A finished background job's result that still waits for its turn belongs to the conversation that started the job.
 * When the session leaves that conversation (a switch to another session, a new session, a clear), the result goes
 * into the conversation that is left, with no turn, and never into the one that follows. It reaches the conversation
 * once: a later return to it reads the result from the file and gets no second copy as a turn, and a switch that does
 * not go on gives it the one turn the queue would have. A result that comes only after the switch left the file is
 * told of, with where its full output is, and the warning stays on screen after the new conversation is drawn.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const OWNER = "Main";
const MARKER = "OUTGOING-JOB-RESULT";
/** The words of the warning for a result that missed its conversation, as AgentSession writes them. */
const MISSED = "Background job job finished, but its result did not reach the conversation it belongs to.";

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

async function start(dir: string) {
	const sessionManager = await store(dir, "outgoing session", 1);
	const other = await store(dir, "other session", 2);
	const otherFile = other.getSessionFile()!;
	await other.close();
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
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

/** Register a job whose result is `text` and resolve once that result waits in the session's queue for its turn. */
function queueResult(live: AgentSession, jobs: AsyncJobManager, text: string) {
	const queued = Promise.withResolvers<void>();
	const enqueue = live.yieldQueue.enqueueWithReceipt.bind(live.yieldQueue);
	vi.spyOn(live.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
		const receipt = enqueue(kind, entry);
		if (kind === "async-result") queued.resolve();
		return receipt;
	});
	jobs.register("task", "outgoing", async () => text, { id: "job", ownerId: OWNER });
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
