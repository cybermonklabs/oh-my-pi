import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import {
	type AgentLifecycleApi,
	AgentLifecycleManager,
	type CorpseReclaimOptions,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import {
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-tui/overlays/session-observer-registry";

afterEach(() => {
	vi.useRealTimers();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** Runs every queued promise callback. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 100; turn++) await Promise.resolve();
}

/** Whether a launch could reserve `id` now: it takes the reservation and gives it back. */
function reservationFree(registry: AgentRegistryApi, id: string): boolean {
	const token = registry.reserveLaunch(id);
	if (token === undefined) return false;
	registry.releaseLaunch(id, token);
	return true;
}

const FIXTURE_AGENT: AgentDefinition = {
	name: "task",
	description: "fixture",
	systemPrompt: "fixture",
	source: "bundled",
};

/** A parked agent whose transcript only one reviver factory, which answers when the test says, can read. */
interface SlowParked {
	registry: AgentRegistryApi;
	lifecycle: AgentLifecycleApi;
	ref: AgentRef;
	/** Resolves once the factory is asked. */
	entered: PromiseWithResolvers<void>;
	/** The factory's answer; `undefined` says the parked agent cannot come back. */
	answer: PromiseWithResolvers<undefined>;
}

/** A {@link SlowParked} agent `id`, its factory named `factory`, its roster activity `activity`. */
function parkedBehindSlowFactory(id: string, factory: string, activity?: string): SlowParked {
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const ref = registry.register({
		id,
		displayName: id,
		kind: "sub",
		status: "parked",
		session: null,
		sessionFile: `/${id}.jsonl`,
		...(activity ? { activity } : {}),
	});
	const entered = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<undefined>();
	lifecycle.addSessionReviverFactory(() => {
		entered.resolve();
		return answer.promise;
	}, factory);
	return { registry, lifecycle, ref, entered, answer };
}

/**
 * `lifecycle`, whose reclaims hear a spawn's cancel only once `heard` settles, as a worker's lifecycle does: it is main's,
 * and the cancel crosses to main as a message, which main reads when it gets to it.
 */
function hearingCancelLate(lifecycle: AgentLifecycleApi, heard: Promise<void>): AgentLifecycleApi {
	return new Proxy(lifecycle, {
		get(target, key) {
			if (key === "reclaimDeadCorpseVerdict") {
				return (id: string, expected: AgentRef, options: CorpseReclaimOptions = {}) => {
					const late = new AbortController();
					options.signal?.addEventListener(
						"abort",
						() => void heard.then(() => late.abort(options.signal?.reason)),
						{ once: true },
					);
					return target.reclaimDeadCorpseVerdict(id, expected, { ...options, signal: late.signal });
				};
			}
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** A job of the parked owner that runs until the test ends it. */
interface OwnerJob {
	jobId: string;
	/** Ends the job. */
	done: PromiseWithResolvers<string>;
	/** Resolves once the job runs. */
	started: Promise<void>;
	/** How many aborts the job got. */
	counts: { aborts: number };
}

/** An {@link OwnerJob} of the agent `ownerId` in `jobs`. */
function ownerJob(jobs: AsyncJobManager, ownerId: string): OwnerJob {
	const done = Promise.withResolvers<string>();
	const started = Promise.withResolvers<void>();
	const counts = { aborts: 0 };
	const jobId = jobs.register(
		"bash",
		"the parked owner's job",
		({ signal }) => {
			const cancelled = Promise.withResolvers<string>();
			signal.addEventListener(
				"abort",
				() => {
					counts.aborts++;
					cancelled.reject(signal.reason);
				},
				{ once: true },
			);
			started.resolve();
			return Promise.race([done.promise, cancelled.promise]);
		},
		{ ownerId },
	);
	return { jobId, done, started: started.promise, counts };
}

/** The observers' frames a launch sends on its event bus, by channel. */
interface FrameRecorder {
	eventBus: EventBus;
	frames: string[];
}

/** A {@link FrameRecorder} that records each progress and lifecycle frame. */
function frameRecorder(): FrameRecorder {
	const eventBus = new EventBus();
	const frames: string[] = [];
	eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, () => frames.push("progress"));
	eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, () => frames.push("lifecycle"));
	return { eventBus, frames };
}

it("shows what a spawn waits for from 3 s, and a cancel ends the wait at once and keeps the parked agent", async () => {
	// If this regresses, a spawn over a parked agent's id says nothing while it waits, and a cancel holds the launch
	// reservation until the reviver factories' deadline, or frees the parked agent's id after the spawn has gone.
	vi.useFakeTimers();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	const registry = AgentRegistry.global();
	const ref = registry.register({
		id: "Parked",
		displayName: "Parked",
		kind: "sub",
		status: "parked",
		session: null,
		sessionFile: "/parked-spawn-wait.jsonl",
	});
	const entered = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<undefined>();
	AgentLifecycleManager.global().addSessionReviverFactory(() => {
		entered.resolve();
		return answer.promise;
	}, "the executor's slow factory");
	const cancel = new AbortController();
	const intents: string[] = [];
	let settled = false;
	const agent = { name: "task", description: "fixture", systemPrompt: "fixture", source: "bundled" };
	const run = runSubprocess({
		id: ref.id,
		index: 0,
		cwd: tmpdir(),
		agent: agent as Parameters<typeof runSubprocess>[0]["agent"],
		task: "fixture task",
		enableLsp: false,
		signal: cancel.signal,
		onProgress: progress => {
			if (progress.lastIntent) intents.push(progress.lastIntent);
		},
	}).then(result => {
		settled = true;
		return result;
	});
	await entered.promise;
	const reservedWhileWaiting = !reservationFree(registry, ref.id);
	vi.advanceTimersByTime(2_999);
	await settle();
	const before = [...intents];
	vi.advanceTimersByTime(201);
	await settle();
	const notice = intents.at(-1);
	cancel.abort("the user cancelled the spawn");
	vi.advanceTimersByTime(1_000);
	await settle();
	const afterCancel = { settled, released: reservationFree(registry, ref.id) };
	answer.resolve(undefined);
	await settle();
	const end = await run;
	expect({
		reservedWhileWaiting,
		before,
		notice,
		afterCancel,
		aborted: end.aborted ?? false,
		kept: registry.get(ref.id) === ref,
	}).toEqual({
		reservedWhileWaiting: true,
		before: [],
		notice: "waiting up to 30 s for the executor's slow factory to say whether parked agent Parked may revive",
		afterCancel: { settled: true, released: true },
		aborted: true,
		kept: true,
	});
});

it("a cancel ends a spawn's wait at once while its lifecycle has not heard the cancel yet, and keeps the parked agent", async () => {
	// If this regresses, a spawn whose lifecycle hears the cancel late (a worker's: main reads the cancel when it gets
	// to it) holds its result and its launch reservation until the lifecycle answers.
	vi.useFakeTimers();
	const { registry, lifecycle, ref, entered, answer } = parkedBehindSlowFactory("ParkedLate", "the slow factory");
	const heard = Promise.withResolvers<void>();
	AgentLifecycleManager.installGlobal(hearingCancelLate(lifecycle, heard.promise));
	const cancel = new AbortController();
	let settled = false;
	const run = runSubprocess({
		id: ref.id,
		index: 0,
		cwd: tmpdir(),
		agent: FIXTURE_AGENT,
		task: "fixture task",
		enableLsp: false,
		signal: cancel.signal,
	}).then(result => {
		settled = true;
		return result;
	});
	await entered.promise;
	cancel.abort("the user cancelled the spawn");
	vi.advanceTimersByTime(1_000);
	await settle();
	const beforeHeard = { settled, released: reservationFree(registry, ref.id) };
	heard.resolve();
	await settle();
	answer.resolve(undefined);
	await settle();
	const end = await run;
	expect({ beforeHeard, aborted: end.aborted ?? false, kept: registry.get(ref.id) === ref }).toEqual({
		beforeHeard: { settled: true, released: true },
		aborted: true,
		kept: true,
	});
});

it("cancelling a waiting launch leaves the parked owner's running job, roster activity and observers' row alone", async () => {
	// If this regresses, a launch cancelled while it waits for a parked agent's id cancels that agent's jobs, which
	// it reaps as its own, and sends progress frames under that agent's id.
	vi.useFakeTimers();
	const { registry, ref, entered, answer } = parkedBehindSlowFactory(
		"ParkedWithJob",
		"the slow reader",
		"the parked owner's activity",
	);
	const jobs = new AsyncJobManager({});
	const job = ownerJob(jobs, ref.id);
	const cancel = new AbortController();
	const notices: string[] = [];
	const { eventBus, frames } = frameRecorder();
	try {
		await job.started;
		const before = jobs.getJob(job.jobId)?.status;
		const run = runSubprocess({
			id: ref.id,
			index: 0,
			cwd: tmpdir(),
			agent: FIXTURE_AGENT,
			task: "fixture",
			enableLsp: false,
			asyncJobManager: jobs,
			eventBus,
			signal: cancel.signal,
			onProgress: progress => {
				if (progress.lastIntent) notices.push(progress.lastIntent);
			},
		});
		await entered.promise;
		vi.advanceTimersByTime(3_200);
		await settle();
		const activityDuringWait = registry.get(ref.id)?.activity;
		cancel.abort("cancel only the launch");
		await settle();
		const result = await run;
		answer.resolve(undefined);
		await settle();
		expect({
			before,
			ownerAborts: job.counts.aborts,
			after: jobs.getJob(job.jobId)?.status,
			activityDuringWait,
			activityAfter: registry.get(ref.id)?.activity,
			kept: registry.get(ref.id) === ref,
			aborted: result.aborted,
			noticeShown: notices.some(text => text.includes("the slow reader")),
			frames,
		}).toEqual({
			before: "running",
			ownerAborts: 0,
			after: "running",
			activityDuringWait: "the parked owner's activity",
			activityAfter: "the parked owner's activity",
			kept: true,
			aborted: true,
			noticeShown: true,
			frames: [],
		});
	} finally {
		answer.resolve(undefined);
		job.done.resolve("the owner's job ended by the test");
		await jobs.dispose();
	}
});

it("a waiting launch leaves the jobs and roster activity of an owner that resumed while it waited alone", async () => {
	// If this regresses, a launch cancelled while it waits cancels the jobs of the agent that resumed meanwhile, and
	// writes its wait notice over that agent's roster activity.
	vi.useFakeTimers();
	const { registry, ref, entered, answer } = parkedBehindSlowFactory(
		"ResumedWithJob",
		"the slow reader",
		"the parked owner's activity",
	);
	const jobs = new AsyncJobManager({});
	const cancel = new AbortController();
	const notices: string[] = [];
	let job: OwnerJob | undefined;
	try {
		const run = runSubprocess({
			id: ref.id,
			index: 0,
			cwd: tmpdir(),
			agent: FIXTURE_AGENT,
			task: "fixture",
			enableLsp: false,
			asyncJobManager: jobs,
			signal: cancel.signal,
			onProgress: progress => {
				if (progress.lastIntent) notices.push(progress.lastIntent);
			},
		});
		await entered.promise;
		// A revive of the holder, which no reclaim waits for, can resume it before the launch's transcript read answers.
		const resumed = registry.setStatus(ref.id, "running", ref);
		registry.setActivity(ref.id, "the resumed owner's activity");
		job = ownerJob(jobs, ref.id);
		await job.started;
		const before = jobs.getJob(job.jobId)?.status;
		vi.advanceTimersByTime(3_200);
		await settle();
		const activityDuringWait = registry.get(ref.id)?.activity;
		cancel.abort("cancel only the launch");
		await settle();
		const result = await run;
		answer.resolve(undefined);
		await settle();
		expect({
			resumed,
			before,
			ownerAborts: job.counts.aborts,
			after: jobs.getJob(job.jobId)?.status,
			activityDuringWait,
			activityAfter: registry.get(ref.id)?.activity,
			kept: registry.get(ref.id) === ref,
			aborted: result.aborted,
			noticeShown: notices.some(text => text.includes("the slow reader")),
		}).toEqual({
			resumed: true,
			before: "running",
			ownerAborts: 0,
			after: "running",
			activityDuringWait: "the resumed owner's activity",
			activityAfter: "the resumed owner's activity",
			kept: true,
			aborted: true,
			noticeShown: true,
		});
	} finally {
		answer.resolve(undefined);
		job?.done.resolve("the owner's job ended by the test");
		await jobs.dispose();
	}
});

it("an isolated spawn cancelled while it waits for a parked agent's id ends at once and opens no workspace", async () => {
	// If this regresses, an isolated spawn cancelled while it waits holds its launch reservation until the reviver
	// factories answer, and a late answer that the parked agent cannot come back frees the id and opens a workspace for
	// a launch that was cancelled.
	const { registry, ref, entered, answer } = parkedBehindSlowFactory(
		"IsolatedParked",
		"the isolation transcript reader",
	);
	const cancel = new AbortController();
	const cwd = tmpdir();
	let opened = 0;
	let settled = false;
	const run = runIsolatedSubprocess({
		baseOptions: { cwd, id: ref.id, index: 0, signal: cancel.signal, task: "fixture", agent: FIXTURE_AGENT },
		context: { repoRoot: cwd },
		agentId: ref.id,
		mergeMode: "patch",
		artifactsDir: cwd,
		openWorkspace: async () => {
			opened++;
			throw new Error("a workspace opened for a cancelled launch");
		},
		buildFailureResult: error => ({
			index: 0,
			id: ref.id,
			agent: "task",
			agentSource: "bundled",
			task: "fixture",
			assignment: "fixture",
			exitCode: 1,
			output: "",
			stderr: "",
			truncated: false,
			durationMs: 0,
			tokens: 0,
			requests: 0,
			error: error instanceof Error ? error.message : String(error),
		}),
	}).then(result => {
		settled = true;
		return result;
	});
	await entered.promise;
	const reservedWhileWaiting = !reservationFree(registry, ref.id);
	cancel.abort("the user cancelled the spawn");
	const nextTurn = Promise.withResolvers<void>();
	setImmediate(nextTurn.resolve);
	await nextTurn.promise;
	const afterCancel = { settled, released: reservationFree(registry, ref.id), kept: registry.get(ref.id) === ref };
	answer.resolve(undefined);
	await settle();
	const end = await run;
	expect({
		reservedWhileWaiting,
		afterCancel,
		kept: registry.get(ref.id) === ref,
		opened,
		result: { aborted: end.aborted, abortReason: end.abortReason, error: end.error, isolated: end.isolated },
	}).toEqual({
		reservedWhileWaiting: true,
		afterCancel: { settled: true, released: true, kept: true },
		kept: true,
		opened: 0,
		result: {
			aborted: true,
			abortReason: "Cancelled before start",
			error: "Cancelled before start",
			isolated: true,
		},
	});
});

/**
 * The message every death line carries, as `SUBAGENT_RUN_DEATH_MESSAGE` (src/task/run-death.ts) sets it. Written out
 * here, as test/task/subagent-death-log.test.ts writes it.
 */
const DEATH_MESSAGE = "Subagent run ended on an error";

/** The parked owner's output in an artifacts directory, and its history record pointing at it. */
function ownerArtifacts(registry: AgentRegistryApi, ref: AgentRef, dir: TempDir) {
	const output = path.join(dir.path(), `${ref.id}.md`);
	fs.writeFileSync(output, "the parked owner's output");
	registry.setHistory(ref.id, { outputPath: output });
	const history = JSON.stringify(registry.get(ref.id)?.history ?? null);
	return {
		/** What the artifacts directory and the roster hold for the owner now. */
		seen: () => ({
			output: fs.readFileSync(output, "utf8"),
			files: fs.readdirSync(dir.path()).sort(),
			historyKept: JSON.stringify(registry.get(ref.id)?.history ?? null) === history,
		}),
		/** What they held before the launch. */
		before: { output: "the parked owner's output", files: [`${ref.id}.md`], historyKept: true },
	};
}

it("a launch cancelled while it waits for a parked agent's id leaves the holder's artifacts and record alone", async () => {
	// If this regresses, a launch cancelled while it waits writes its empty result over the parked owner's output
	// (`<id>.md`), adds a sidecar beside it, and points the owner's history record at what it wrote.
	vi.useFakeTimers();
	const { registry, ref, entered, answer } = parkedBehindSlowFactory("ParkedArtifacts", "the slow reader");
	using dir = TempDir.createSync("@omp-spawn-wait-artifacts-");
	const owner = ownerArtifacts(registry, ref, dir);
	const cancel = new AbortController();
	try {
		const run = runSubprocess({
			id: ref.id,
			index: 0,
			cwd: tmpdir(),
			agent: FIXTURE_AGENT,
			task: "fixture",
			enableLsp: false,
			artifactsDir: dir.path(),
			signal: cancel.signal,
		});
		await entered.promise;
		vi.advanceTimersByTime(3_200);
		await settle();
		cancel.abort("cancel only the launch");
		await settle();
		const result = await run;
		answer.resolve(undefined);
		await settle();
		expect({
			aborted: result.aborted ?? false,
			kept: registry.get(ref.id) === ref,
			released: reservationFree(registry, ref.id),
			owner: owner.seen(),
		}).toEqual({ aborted: true, kept: true, released: true, owner: owner.before });
	} finally {
		answer.resolve(undefined);
	}
});

it("a launch whose check of a parked agent's id throws reports the error and its death line, and leaves the holder's artifacts alone", async () => {
	// If this regresses, a launch whose spawn check fails on an error of its own (a worker's lifecycle call that
	// fails) ends as if the id were refused: the caller gets the error, but no death line records the run.
	const { registry, lifecycle, ref } = parkedBehindSlowFactory("ParkedCheckFails", "the slow reader");
	const failure = new Error("the lifecycle call failed");
	const check = vi.spyOn(lifecycle, "reclaimDeadCorpseVerdict").mockRejectedValue(failure);
	using dir = TempDir.createSync("@omp-spawn-check-fails-");
	const owner = ownerArtifacts(registry, ref, dir);
	const deaths: logger.SinkLogEvent[] = [];
	const stopCapture = logger.registerLogSink(event => {
		if (event.message === DEATH_MESSAGE) deaths.push(event);
	});
	try {
		const result = await runSubprocess({
			id: ref.id,
			index: 0,
			cwd: tmpdir(),
			agent: FIXTURE_AGENT,
			task: "fixture",
			enableLsp: false,
			artifactsDir: dir.path(),
		});
		const death = deaths.map(event => event.context ?? {});
		expect({
			// The control that the check ran and threw.
			checked: check.mock.calls.length,
			aborted: result.aborted ?? false,
			error: result.error?.includes("the lifecycle call failed") ?? false,
			deaths: death.map(line => ({
				id: line.id,
				stage: line.stage,
				error: String(line.error).includes("the lifecycle call failed"),
			})),
			kept: registry.get(ref.id) === ref,
			released: reservationFree(registry, ref.id),
			owner: owner.seen(),
		}).toEqual({
			checked: 1,
			aborted: false,
			error: true,
			deaths: [{ id: ref.id, stage: "setup", error: true }],
			kept: true,
			released: true,
			owner: owner.before,
		});
	} finally {
		stopCapture();
		check.mockRestore();
	}
});
