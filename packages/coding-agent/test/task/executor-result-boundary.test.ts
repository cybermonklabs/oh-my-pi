import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CostCapError } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import {
	createMCPProxyTools,
	type FinalizeSubagentLifecycleArgs,
	finalizeSubagentLifecycle,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { errorText, logger } from "@oh-my-pi/pi-utils";
import { assistantText, executorOptions, fakeSession, mockCreateAgentSession, yieldEnd } from "../helpers/ucodingagen9";

/** A step the run takes after its child answered; each row fails one of them. */
type Step = "accept" | "reap" | "drain" | "unregister" | "history" | "release";

/**
 * How the child answers: a `yield` under an output schema, or a final report turn with no schema. A yield result is
 * read from the yield, whatever error the run recorded; a report-turn result keeps the run's exit code and error.
 */
type ResultKind = "yield" | "message";

let scratch: string;

beforeEach(async () => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-result-boundary-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	await fs.rm(scratch, { recursive: true, force: true });
});

/** A thrown value `String()` cannot convert: a step that formats it with `String()` throws again. */
function unprintable(): unknown {
	return Object.create(null);
}

/** A thrown value no check can inspect: `instanceof` and `String()` both throw on a revoked proxy. */
function uninspectable(): unknown {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

type WarnSpy = { mock: { calls: unknown[][] } };

/** The context of each warning logged under `message`, in order. */
function warnings(warn: WarnSpy, message: string): Array<Record<string, unknown>> {
	return warn.mock.calls
		.filter(([logged]) => logged === message)
		.map(([, context]) => (context ?? {}) as Record<string, unknown>);
}

/** The `step` and `error` of each failed bookkeeping step's warning, in order. */
function bookkeepingFailures(warn: WarnSpy): Array<{ step: unknown; error: unknown }> {
	return warnings(warn, "Subagent run bookkeeping failed").map(({ step, error }) => {
		return { step, error };
	});
}

/** The `id` and `error` of each late cleanup's failure, in order. */
function lateFailures(warn: WarnSpy): Array<{ id: unknown; error: unknown }> {
	return warnings(warn, "Deferred cleanup failed").map(({ id, error }) => {
		return { id, error };
	});
}

/** How `promise` settled, as data: "resolved", or the text of its rejection. */
function settledText(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "resolved",
		(error: unknown) => `rejected: ${errorText(error)}`,
	);
}

/**
 * Runs one one-shot child that answers "child answer 42" the `kind` way. Records, in order, each registry and job
 * manager step the run takes for the child's id, with whether the child had answered by then; the step named `fault`
 * throws an unprintable value (the first reap rejects with one).
 */
async function runChild(id: string, fault: Step | undefined, kind: ResultKind) {
	const registry = AgentRegistry.global();
	const manager = new AsyncJobManager({});
	let answered = false;
	const fake = fakeSession({
		onPrompt: session => {
			if (kind === "yield") session.emit(yieldEnd({ answer: "child answer 42" }));
			else session.say(assistantText("child answer 42"));
			answered = true;
		},
	});
	mockCreateAgentSession(() => {
		// Session creation registers the spawned agent.
		registry.register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
		return fake.session;
	});
	const steps: Array<{ step: Step; answered: boolean; detail?: unknown }> = [];
	const reach = (step: Step, detail?: unknown): boolean => {
		steps.push({ step, answered, ...(detail === undefined ? {} : { detail }) });
		return fault === step;
	};
	// The advisor drain is the lifecycle finalization's first step, before the session is disposed.
	const prepareDrain = fake.session.prepareForHeadlessAdvisorDrain.bind(fake.session);
	vi.spyOn(fake.session, "prepareForHeadlessAdvisorDrain").mockImplementation(() => {
		if (reach("drain")) throw unprintable();
		prepareDrain();
	});

	const markResultAccepted = registry.markResultAccepted.bind(registry);
	vi.spyOn(registry, "markResultAccepted").mockImplementation((agentId, expected, responseAt) => {
		if (agentId === id && reach("accept")) throw unprintable();
		return markResultAccepted(agentId, expected, responseAt);
	});
	const setHistory = registry.setHistory.bind(registry);
	vi.spyOn(registry, "setHistory").mockImplementation((agentId, history, expectedSessionFile) => {
		if (agentId === id && history.outputPath !== undefined && reach("history", history.outputPath)) {
			throw unprintable();
		}
		return setHistory(agentId, history, expectedSessionFile);
	});
	const unregister = registry.unregister.bind(registry);
	vi.spyOn(registry, "unregister").mockImplementation((agentId, expected) => {
		if (agentId === id && reach("unregister")) throw unprintable();
		return unregister(agentId, expected);
	});
	const granted: string[] = [];
	const reserveLaunch = registry.reserveLaunch.bind(registry);
	vi.spyOn(registry, "reserveLaunch").mockImplementation((agentId, token) => {
		const reserved = reserveLaunch(agentId, token);
		if (agentId === id && token === undefined && reserved !== undefined) granted.push(reserved);
		return reserved;
	});
	const launchReleased = Promise.withResolvers<void>();
	const releaseLaunch = registry.releaseLaunch.bind(registry);
	vi.spyOn(registry, "releaseLaunch").mockImplementation((agentId, token) => {
		if (agentId !== id) return releaseLaunch(agentId, token);
		launchReleased.resolve();
		if (reach("release", token)) throw unprintable();
		releaseLaunch(agentId, token);
	});
	let reaps = 0;
	const reapOwnerJobs = manager.cancelAndReapOwnerJobs.bind(manager);
	vi.spyOn(manager, "cancelAndReapOwnerJobs").mockImplementation((ownerId, deadlineAt) => {
		if (ownerId === id && reach("reap") && ++reaps === 1) return Promise.reject(unprintable());
		return reapOwnerJobs(ownerId, deadlineAt);
	});
	let releases = 0;

	const run = await runSubprocess(
		executorOptions({
			id,
			// Either answer is the run's result, which the run then stamps as accepted.
			...(kind === "yield" ? { outputSchema: {} } : {}),
			artifactsDir: scratch,
			keepAlive: false,
			asyncJobManager: manager,
			onRelease: async () => {
				releases += 1;
			},
		}),
	).then(
		result => ({
			settled: "resolved",
			exitCode: result.exitCode,
			error: result.error,
			aborted: result.aborted === true,
			answered: result.output.includes("child answer 42"),
			outputPath: result.outputPath,
		}),
		(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
	);
	// The launch reservation goes once the run's late cleanups settle, which may be after the run returned; every
	// path through the run reaches it.
	await launchReleased.promise;
	await manager.dispose();
	return { run, steps, token: granted[0], disposes: fake.disposes, releases };
}

const FAULTS: Array<Step | undefined> = ["accept", "reap", "drain", "unregister", "history", "release", undefined];
const KINDS: ResultKind[] = ["yield", "message"];

describe("a subagent run's result after its child answered", () => {
	it.each(KINDS.flatMap(kind => FAULTS.map(fault => ({ kind, fault }))))(
		"stays the child's $kind result when step $fault fails, and every cleanup step still runs",
		async ({ kind, fault }) => {
			const id = `${kind}-${fault ?? "healthy"}-child`;
			const { run, steps, token, disposes, releases } = await runChild(id, fault, kind);
			const outputPath = path.join(scratch, `${id}.md`);

			expect({ run, steps, disposes, releases }).toEqual({
				run: {
					settled: "resolved",
					exitCode: 0,
					error: undefined,
					aborted: false,
					answered: true,
					outputPath,
				},
				// Each step ran once for this child, after it answered, the failing one included.
				steps: [
					{ step: "accept", answered: true },
					{ step: "reap", answered: true },
					{ step: "drain", answered: true },
					{ step: "unregister", answered: true },
					{ step: "reap", answered: true },
					{ step: "history", answered: true, detail: outputPath },
					{ step: "release", answered: true, detail: token },
				],
				disposes: 1,
				// A finalization that failed before the lifecycle took the release hook leaves it to the run's caller.
				releases: fault === "drain" ? 0 : 1,
			});
			expect(token).toBeString();
		},
	);
});

describe("a run whose session disposal outlasts its cleanup window", () => {
	it.each<{ hook: "takes" | "throws" | "rejects"; ending: "resolves" | "rejects" }>([
		{ hook: "throws", ending: "resolves" },
		{ hook: "rejects", ending: "resolves" },
		{ hook: "takes", ending: "resolves" },
		{ hook: "takes", ending: "rejects" },
	])(
		"keeps the child's result when the caller's late-cleanup hook $hook and the disposal $ending",
		async ({ hook, ending }) => {
			const warn = vi.spyOn(logger, "warn");
			const id = `handoff-${hook}-${ending}`;
			const registry = AgentRegistry.global();
			const fake = fakeSession({
				onPrompt: session => {
					session.emit(yieldEnd({ answer: "child answer 42" }));
				},
				// What the structured run's disposers read as the session is disposed, so a disposal that settles has
				// nothing to log: its header, sibling candidate, system prompt blocks and skill visibility.
				extra: {
					sessionManager: {
						appendSessionInit: () => {},
						getHeader: () => undefined,
						getTaskSiblingCandidate: () => undefined,
					},
					baseSystemPrompt: [],
					snapshotSkillVisibility: () => undefined,
				},
			});
			const disposal = Promise.withResolvers<void>();
			let disposalSettled = false;
			const dispose = fake.session.dispose.bind(fake.session);
			vi.spyOn(fake.session, "dispose").mockImplementation(async options => {
				try {
					await disposal.promise;
					await dispose(options);
				} finally {
					// Set as the mocked disposal ends, so the reservation's order below is read against it.
					disposalSettled = true;
				}
			});
			mockCreateAgentSession(() => {
				registry.register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
				return fake.session;
			});
			const launchReleased = Promise.withResolvers<boolean>();
			const releaseLaunch = registry.releaseLaunch.bind(registry);
			vi.spyOn(registry, "releaseLaunch").mockImplementation((agentId, token) => {
				releaseLaunch(agentId, token);
				if (agentId === id) launchReleased.resolve(disposalSettled);
			});
			const handed: Array<{ completion: Promise<void>; disposalPending: boolean }> = [];

			const run = await runSubprocess(
				executorOptions({
					id,
					outputSchema: {},
					artifactsDir: scratch,
					keepAlive: false,
					// The session's disposal outlasts a zero window, so the run hands it on as late cleanup.
					cleanupGraceMs: 0,
					onCleanupDeferred: completion => {
						handed.push({ completion, disposalPending: !disposalSettled });
						if (hook === "throws") throw unprintable();
						if (hook === "rejects") return Promise.reject(unprintable());
					},
				}),
			).then(
				result => ({
					settled: "resolved",
					exitCode: result.exitCode,
					error: result.error,
					answered: result.output.includes("child answer 42"),
				}),
				(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
			);
			if (ending === "rejects") disposal.reject(new Error("disposal failed"));
			else disposal.resolve();
			await Promise.all(handed.map(hand => hand.completion));
			const launchReleasedAfterDisposal = await launchReleased.promise;
			await scheduler.yield();

			expect({
				run,
				handed: handed.map(hand => hand.disposalPending),
				launchReleasedAfterDisposal,
				bookkeeping: bookkeepingFailures(warn),
				lateFailures: lateFailures(warn),
			}).toEqual({
				run: { settled: "resolved", exitCode: 0, error: undefined, answered: true },
				// The hook got the late cleanup once, while the disposal still ran.
				handed: [true],
				// The id stays reserved until that cleanup settles, whatever the hook did.
				launchReleasedAfterDisposal: true,
				bookkeeping:
					hook === "takes" ? [] : [{ step: "hand over late cleanup", error: "[unprintable thrown value]" }],
				// Each late cleanup is tracked on its own, so the disposal's own failure is logged with its text.
				lateFailures: ending === "rejects" ? [{ id, error: "disposal failed" }] : [],
			});
		},
	);
});

describe("a run whose observers fail after its outcome is decided", () => {
	type Observer = "progress callback" | "final progress frame" | "settled frame";

	it.each<{ observer?: Observer }>([
		{ observer: "progress callback" },
		{ observer: "final progress frame" },
		{ observer: "settled frame" },
		{ observer: undefined },
	])("returns the child's result when the $observer fails", async ({ observer }) => {
		const warn = vi.spyOn(logger, "warn");
		const id = `observed-${(observer ?? "healthy").replaceAll(" ", "-")}`;
		const registry = AgentRegistry.global();
		const fake = fakeSession({
			onPrompt: session => {
				session.emit(yieldEnd({ answer: "child answer 42" }));
			},
		});
		mockCreateAgentSession(() => {
			registry.register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
			return fake.session;
		});
		// A bus whose link to main closed after the run decided its outcome: only the frames sent after that fail.
		const eventBus = new EventBus();
		const emit = eventBus.emit;
		eventBus.emit = (channel, data) => {
			const frame = data as { status?: string; progress?: { status?: string } };
			const settledFrame = channel === TASK_SUBAGENT_LIFECYCLE_CHANNEL && frame.status !== "started";
			if (observer === "settled frame" && settledFrame) throw unprintable();
			if (
				observer === "final progress frame" &&
				channel === TASK_SUBAGENT_PROGRESS_CHANNEL &&
				frame.progress?.status === "completed"
			) {
				throw unprintable();
			}
			emit(channel, data);
		};

		const run = await runSubprocess(
			executorOptions({
				id,
				outputSchema: {},
				artifactsDir: scratch,
				keepAlive: false,
				eventBus,
				onProgress: () => {
					if (observer === "progress callback") throw unprintable();
				},
			}),
		).then(
			result => ({
				settled: "resolved",
				exitCode: result.exitCode,
				error: result.error,
				answered: result.output.includes("child answer 42"),
			}),
			(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
		);

		const step = observer === "final progress frame" ? "final progress" : "settled frame";
		expect({
			run,
			refused: warnings(warn, "Subagent progress callback failed; snapshot dropped").map(({ error }) => error),
			bookkeeping: bookkeepingFailures(warn),
		}).toEqual({
			run: { settled: "resolved", exitCode: 0, error: undefined, answered: true },
			// One warning a run, however many snapshots the callback refused.
			refused: observer === "progress callback" ? ["<object that cannot be converted to a string>"] : [],
			bookkeeping:
				observer === "final progress frame" || observer === "settled frame"
					? [{ step, error: "[unprintable thrown value]" }]
					: [],
		});
	});
});

describe("a run whose child fails with an Error whose stack cannot be read", () => {
	it.each<{ stack: string; id: string; read: () => unknown }>([
		{
			stack: "throws",
			id: "unreadableStackChild",
			read: () => {
				throw new Error("no stack");
			},
		},
		{ stack: "has no string form", id: "formlessStackChild", read: () => Object.create(null) },
	])("reports the child's own failure (the stack getter $stack)", async ({ id, read }) => {
		const registry = AgentRegistry.global();
		const fake = fakeSession({
			onPrompt: () => {
				const failure = new Error("it broke");
				Object.defineProperty(failure, "stack", { get: read });
				throw failure;
			},
		});
		mockCreateAgentSession(() => {
			registry.register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
			return fake.session;
		});

		const run = await runSubprocess(executorOptions({ id, artifactsDir: scratch, keepAlive: false })).then(
			result => ({
				settled: "resolved",
				exitCode: result.exitCode,
				error: typeof result.error,
				ownFailure: String(result.error).includes("it broke"),
				getterFailure: String(result.error).includes("no stack"),
			}),
			(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
		);

		expect(run).toEqual({
			settled: "resolved",
			exitCode: 1,
			error: "string",
			ownFailure: true,
			getterFailure: false,
		});
	});
});

/** A cost-cap refusal whose message getter throws. */
function unreadableRefusal(): CostCapError {
	const refusal = new CostCapError({ spent: 2, cap: 1, message: "over the cap" });
	Object.defineProperty(refusal, "message", {
		get: () => {
			throw new Error("refusal message getter");
		},
	});
	return refusal;
}

describe("a run whose session's wait for idle rejects with a value no check or read can use", () => {
	it.each<{ thrown: string; id: string; value: () => unknown }>([
		{ thrown: "a revoked proxy", id: "uninspectableChild", value: uninspectable },
		{ thrown: "an unreadable cost-cap refusal", id: "unreadableRefusalChild", value: unreadableRefusal },
	])("reports the run's own failure ($thrown)", async ({ id, value }) => {
		const registry = AgentRegistry.global();
		let failed = false;
		const fake = fakeSession({
			// The wait after the first prompt rejects straight into the catch that builds the run's outcome.
			onWaitForIdle: session => {
				if (failed || session.prompts.length === 0) return;
				failed = true;
				throw value();
			},
		});
		mockCreateAgentSession(() => {
			registry.register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
			return fake.session;
		});

		const run = await runSubprocess(executorOptions({ id, artifactsDir: scratch, keepAlive: false })).then(
			result => ({
				settled: "resolved",
				exitCode: result.exitCode,
				unprintable: result.error?.includes("[unprintable thrown value]"),
				getterFailure: result.error?.includes("refusal message getter"),
			}),
			(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
		);

		expect(run).toEqual({ settled: "resolved", exitCode: 1, unprintable: true, getterFailure: false });
	});
});

describe("a run its caller cancels with a reason no check or read can use", () => {
	it.each<{ reason: string; id: string; value: () => unknown }>([
		{ reason: "a revoked proxy", id: "uninspectableCancel", value: uninspectable },
		{
			reason: "an Error whose message getter throws",
			id: "unreadableCancel",
			value: () => {
				const reason = new Error("unread");
				Object.defineProperty(reason, "message", {
					get: () => {
						throw new Error("reason message getter");
					},
				});
				return reason;
			},
		},
		{
			reason: "an Error whose message has no string form",
			id: "formlessCancel",
			value: () => {
				const reason = new Error("formless");
				Object.defineProperty(reason, "message", { get: () => Object.create(null) });
				return reason;
			},
		},
	])("reports the caller's cancellation ($reason)", async ({ id, value }) => {
		const registry = AgentRegistry.global();
		const controller = new AbortController();
		const fake = fakeSession({ onPrompt: () => controller.abort(value()) });
		mockCreateAgentSession(() => {
			registry.register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
			return fake.session;
		});
		const options = executorOptions({ id, artifactsDir: scratch, keepAlive: false, signal: controller.signal });

		const run = await runSubprocess(options).then(
			result => ({
				settled: "resolved",
				exitCode: result.exitCode,
				aborted: result.aborted,
				abortReason: result.abortReason,
			}),
			(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
		);

		expect(run).toEqual({ settled: "resolved", exitCode: 1, aborted: true, abortReason: "Cancelled by caller" });
	});
});

describe("a run whose session creation rejects with a value no check can inspect", () => {
	it("reports the run's own failure", async () => {
		const id = "uninspectableStartup";
		mockCreateAgentSession(() => {
			throw uninspectable();
		});

		const run = await runSubprocess(executorOptions({ id, artifactsDir: scratch, keepAlive: false })).then(
			result => ({
				settled: "resolved",
				exitCode: result.exitCode,
				unprintable: result.error?.includes("[unprintable thrown value]"),
			}),
			(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
		);

		expect(run).toEqual({ settled: "resolved", exitCode: 1, unprintable: true });
	});
});

describe("an MCP proxy tool whose source tool throws a value no check can inspect", () => {
	it("answers with an MCP error", async () => {
		const source = {
			name: "mcp_probe",
			label: "probe",
			description: "",
			parameters: { type: "object", properties: {} },
			mcpServerName: "probe-server",
			mcpToolName: "probe",
			execute: async () => {
				throw uninspectable();
			},
		};
		const manager = {
			getTools: () => [source],
			trackToolCall: () => () => {},
		} as unknown as Parameters<typeof createMCPProxyTools>[0];
		const [proxy] = createMCPProxyTools(manager, "child");
		if (!proxy?.execute) throw new Error("Missing proxy tool");

		const answer = await proxy.execute("call-1", {}, undefined, {} as CustomToolContext).then(
			result => result,
			(error: unknown) => `rejected: ${errorText(error)}`,
		);

		expect(answer).toEqual({
			content: [{ type: "text", text: "MCP error: [unprintable thrown value]" }],
			details: { serverName: "probe-server", mcpToolName: "probe", isError: true },
		});
	});
});

describe("an isolated run whose shell writers outlast the cleanup deadline", () => {
	it("returns the child's result while the writer runs, and keeps the id reserved until it ends", async () => {
		const warn = vi.spyOn(logger, "warn");
		const id = "writerChild";
		const registry = AgentRegistry.global();
		const manager = new AsyncJobManager({});
		const fake = fakeSession({
			onPrompt: session => {
				session.emit(yieldEnd({ answer: "child answer 42" }));
			},
		});
		mockCreateAgentSession(() => {
			registry.register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
			return fake.session;
		});
		const writerExit = Promise.withResolvers<string>();
		const markResultAccepted = registry.markResultAccepted.bind(registry);
		vi.spyOn(registry, "markResultAccepted").mockImplementation((agentId, expected, responseAt) => {
			const accepted = markResultAccepted(agentId, expected, responseAt);
			// A shell writer of the isolated checkout, still running when the run's cleanup starts.
			if (agentId === id && manager.getJob("writer") === undefined) {
				manager.register("bash", "writer", () => writerExit.promise, {
					id: "writer",
					ownerId: id,
					origin: "shellChild",
					holdsRun: false,
				});
			}
			return accepted;
		});
		let released = false;
		const launchReleased = Promise.withResolvers<void>();
		const releaseLaunch = registry.releaseLaunch.bind(registry);
		vi.spyOn(registry, "releaseLaunch").mockImplementation((agentId, token) => {
			releaseLaunch(agentId, token);
			if (agentId !== id) return;
			released = true;
			launchReleased.resolve();
		});

		const run = await runSubprocess(
			executorOptions({
				id,
				outputSchema: {},
				artifactsDir: scratch,
				keepAlive: false,
				worktree: scratch,
				asyncJobManager: manager,
				cleanupGraceMs: 0,
			}),
		).then(
			result => ({
				settled: "resolved",
				exitCode: result.exitCode,
				error: result.error,
				answered: result.output.includes("child answer 42"),
			}),
			(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
		);
		const writer = manager.getJob("writer");
		const atReturn = { writer: writer?.status, released };
		writerExit.resolve("exit 0");
		await launchReleased.promise;
		const afterExit = writer?.status;
		await manager.dispose();

		expect({
			run,
			atReturn,
			afterExit,
			outlasted: warnings(warn, "Subagent's isolated writers outlasted the cleanup deadline").length,
		}).toEqual({
			run: { settled: "resolved", exitCode: 0, error: undefined, answered: true },
			// Past the deadline the run neither waited for the writer nor killed it, and the id stayed reserved.
			atReturn: { writer: "running", released: false },
			afterExit: "completed",
			outlasted: 1,
		});
	});
});

/** A subagent registered under `id` with a scriptable session, as the run that spawned it leaves it. */
function registeredSession(id: string) {
	const fake = fakeSession();
	const ref = AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		session: fake.session,
		status: "running",
	});
	return { fake, ref };
}

/** Arguments of a lifecycle finalization of `session` for a finished one-shot run; `overrides` win. */
function finalizeArgs(
	id: string,
	session: AgentSession,
	overrides: Partial<FinalizeSubagentLifecycleArgs> = {},
): FinalizeSubagentLifecycleArgs {
	return {
		id,
		session,
		aborted: false,
		keepAlive: false,
		isolated: false,
		agentIdleTtlMs: 60_000,
		maxIdleAgents: 0,
		reviveSession: null,
		...overrides,
	};
}

describe("a lifecycle finalization that fails before it disposed or handed on its session", () => {
	it.each([{ replaced: true }, { replaced: false }])(
		"disposes the session and removes the entry only while it names that session (replaced $replaced)",
		async ({ replaced }) => {
			const id = replaced ? "replacedChild" : "ownedChild";
			const registry = AgentRegistry.global();
			const { fake, ref } = registeredSession(id);
			vi.spyOn(fake.session, "prepareForHeadlessAdvisorDrain").mockImplementation(() => {
				throw unprintable();
			});
			const replacement = fakeSession().session;
			const unregister = registry.unregister.bind(registry);
			vi.spyOn(registry, "unregister").mockImplementation((agentId, expected) => {
				// Another run attaches its session to the same ref before the removal reaches main.
				if (replaced && agentId === id) registry.attachSession(id, replacement, undefined, ref);
				return unregister(agentId, expected);
			});

			const finalized = await settledText(finalizeSubagentLifecycle(finalizeArgs(id, fake.session)));

			expect({
				finalized,
				disposes: fake.disposes,
				entry: registry.get(id) === undefined ? "removed" : registry.get(id)?.session === replacement,
			}).toEqual({
				finalized: "rejected: [unprintable thrown value]",
				disposes: 1,
				// The entry the replacement holds stays; the one that still names the failed run's session goes.
				entry: replaced ? true : "removed",
			});
		},
	);

	it.each<{ hook: "takes" | "throws" | "absent" }>([{ hook: "takes" }, { hook: "throws" }, { hook: "absent" }])(
		"hands a disposal still running at the deadline on, and logs its failure (hook $hook)",
		async ({ hook }) => {
			const warn = vi.spyOn(logger, "warn");
			const id = `slowDispose-${hook}`;
			const registry = AgentRegistry.global();
			const { fake } = registeredSession(id);
			vi.spyOn(fake.session, "prepareForHeadlessAdvisorDrain").mockImplementation(() => {
				throw unprintable();
			});
			const disposal = Promise.withResolvers<void>();
			vi.spyOn(fake.session, "dispose").mockImplementation(() => disposal.promise);
			const handed: Array<Promise<void>> = [];
			const onCleanupDeferred = (completion: Promise<void>): void => {
				handed.push(completion);
				if (hook === "throws") throw unprintable();
			};

			const finalized = await settledText(
				finalizeSubagentLifecycle(
					finalizeArgs(id, fake.session, {
						cleanupDeadlineAt: Date.now(),
						...(hook === "absent" ? {} : { onCleanupDeferred }),
					}),
				),
			);
			const entryAtReturn = registry.get(id) !== undefined;
			disposal.reject(new Error("disposal failed"));
			await Promise.allSettled(handed);
			await scheduler.yield();

			expect({
				finalized,
				handed: handed.length,
				entryAtReturn,
				bookkeeping: bookkeepingFailures(warn),
				lateFailures: lateFailures(warn),
			}).toEqual({
				finalized: "rejected: [unprintable thrown value]",
				handed: hook === "absent" ? 0 : 1,
				entryAtReturn: false,
				bookkeeping:
					hook === "throws" ? [{ step: "hand over session disposal", error: "[unprintable thrown value]" }] : [],
				// A disposal no hook took is tracked here, so its failure is still logged.
				lateFailures: hook === "takes" ? [] : [{ id, error: "disposal failed" }],
			});
		},
	);
});

describe("a finalization that disposes its session while another run attaches one to the same ref", () => {
	it.each<{ route: "one-shot" | "shutdown fallback"; replaced: boolean }>([
		{ route: "one-shot", replaced: true },
		{ route: "one-shot", replaced: false },
		{ route: "shutdown fallback", replaced: true },
		{ route: "shutdown fallback", replaced: false },
	])("unregisters only the disposed session ($route, replaced $replaced)", async ({ route, replaced }) => {
		const id = `${route === "one-shot" ? "oneShot" : "shutdownFallback"}-${replaced ? "replaced" : "owned"}`;
		const registry = AgentRegistry.global();
		const { fake, ref } = registeredSession(id);
		const replacement = fakeSession().session;
		const dispose = fake.session.dispose.bind(fake.session);
		vi.spyOn(fake.session, "dispose").mockImplementation(async (...args) => {
			// Another run attaches its session to the same ref while this one is disposed.
			if (replaced) registry.attachSession(id, replacement, undefined, ref);
			await dispose(...args);
		});
		if (route === "shutdown fallback") {
			// The lifecycle release fails, so the finalization disposes the session itself.
			vi.spyOn(AgentLifecycleManager.global(), "release").mockImplementation(async () => {
				throw unprintable();
			});
		}
		const overrides: Partial<FinalizeSubagentLifecycleArgs> =
			route === "shutdown fallback" ? { aborted: true, abortKind: "shutdown" } : {};

		const finalized = await settledText(finalizeSubagentLifecycle(finalizeArgs(id, fake.session, overrides)));

		expect({
			finalized,
			disposes: fake.disposes,
			entry: registry.get(id) === undefined ? "removed" : registry.get(id)?.session === replacement,
		}).toEqual({
			finalized: "resolved",
			disposes: 1,
			// The entry the replacement holds stays; the one that still names the disposed session goes.
			entry: replaced ? true : "removed",
		});
	});
});

describe("a kept-alive subagent's adoption", () => {
	it.each<{ fault?: "adopt" | "acknowledgement" }>([
		{ fault: "adopt" },
		{ fault: "acknowledgement" },
		{ fault: undefined },
	])("leaves the session with the lifecycle when the $fault fails after the adoption took it", async ({ fault }) => {
		const warn = vi.spyOn(logger, "warn");
		const id = `adopted-${fault ?? "healthy"}`;
		const { fake } = registeredSession(id);
		const lifecycle = AgentLifecycleManager.global();
		if (fault === "adopt") {
			const adopt = lifecycle.adopt.bind(lifecycle);
			vi.spyOn(lifecycle, "adopt").mockImplementation((agentId, options, expected) => {
				adopt(agentId, options, expected);
				throw unprintable();
			});
		}

		const finalized = await settledText(
			finalizeSubagentLifecycle(
				finalizeArgs(id, fake.session, {
					keepAlive: true,
					onReleaseAdopted: () => {
						if (fault === "acknowledgement") throw unprintable();
					},
				}),
			),
		);

		expect({
			finalized,
			adopted: lifecycle.has(id, fake.session),
			disposes: fake.disposes,
			adoptionFailures: warnings(warn, "Subagent adoption failed after it took the agent").map(({ error }) => error),
			ackFailures: warnings(warn, "AgentLifecycleManager: onAdopted hook failed").map(({ error }) => error),
		}).toEqual({
			finalized: "resolved",
			adopted: true,
			disposes: 0,
			adoptionFailures: fault === "adopt" ? ["[unprintable thrown value]"] : [],
			ackFailures: fault === "acknowledgement" ? ["[unprintable thrown value]"] : [],
		});
	});
});

describe("a lifecycle step still running at the cleanup deadline", () => {
	it.each<{ abortKind?: "shutdown" }>([{ abortKind: undefined }, { abortKind: "shutdown" }])(
		"hands an aborted run's lifecycle release on (abort $abortKind)",
		async ({ abortKind }) => {
			const id = `stuckRelease-${abortKind ?? "kill"}`;
			const { fake } = registeredSession(id);
			const lifecycle = AgentLifecycleManager.global();
			const release = vi.spyOn(lifecycle, "release").mockImplementation(() => new Promise<boolean>(() => {}));
			const handed: Array<Promise<void>> = [];

			const finalized = await settledText(
				finalizeSubagentLifecycle(
					finalizeArgs(id, fake.session, {
						aborted: true,
						abortKind,
						cleanupDeadlineAt: Date.now(),
						onCleanupDeferred: completion => {
							handed.push(completion);
						},
					}),
				),
			);

			const releases = release.mock.calls.length;
			expect({ finalized, releases, handed: handed.length, disposes: fake.disposes }).toEqual({
				finalized: "resolved",
				releases: 1,
				handed: 1,
				// The release still owns the session: nothing here disposes it.
				disposes: 0,
			});
		},
	);

	it("hands a release hook on", async () => {
		const id = "stuckReleaseHook";
		// An agent that left the registry during its run: the finalization disposes its session and runs the hook.
		const fake = fakeSession();
		const handed: Array<Promise<void>> = [];

		const finalized = await settledText(
			finalizeSubagentLifecycle(
				finalizeArgs(id, fake.session, {
					aborted: true,
					cleanupDeadlineAt: Date.now(),
					onRelease: () => new Promise<void>(() => {}),
					onCleanupDeferred: completion => {
						handed.push(completion);
					},
				}),
			),
		);

		expect({ finalized, handed: handed.length, disposes: fake.disposes }).toEqual({
			finalized: "resolved",
			handed: 1,
			disposes: 1,
		});
	});
});
