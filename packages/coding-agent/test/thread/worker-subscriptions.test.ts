import { afterEach, describe, expect, it, vi } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { AsyncJobManager, type AsyncJobRegisterOptions, type AsyncJobRun } from "../../src/async/job-manager";
import { TextTap } from "../../src/job-widgets/text-tap";
import type { JobTextSource, JobWidgetInputs } from "../../src/job-widgets/types";
import type { RegistryEvent } from "../../src/registry/agent-registry";
import type { AgentProgress } from "../../src/task/task-details";
import { createTaskWidgetInputs } from "../../src/task/widget-inputs";
import { type RemoteObject, RpcClosedError, RpcTimeoutError, type RpcServe } from "../../src/thread/rpc";
import type { WorkerPeer } from "../../src/thread/services";
import type { AgentRegistryProtocol } from "../../src/thread/services/agents-protocol";
import { RemoteAgentRegistry } from "../../src/thread/services/agents-remote";
import { asyncJobsThreadService, workerArtifactRelease } from "../../src/thread/services/async-jobs";
import type {
	AsyncJobManagerProtocol,
	JobFeedDelta,
	JobFeedSource,
	WireJobFeed,
	WireJobRun,
	WireRegisterOptions,
	WireRunContext,
} from "../../src/thread/services/async-jobs-protocol";
import { RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import { PeerCleanups, trackWorkerSubscription } from "../../src/thread/services/support";

/** A listener-holding `off` that is only reachable through the returned WeakRef and `track`'s result. */
function subscribe(track: (off: () => void) => () => void): { unsubscribe: () => void; listener: WeakRef<object> } {
	const listener = { onEvent: () => {} };
	const calls: unknown[] = [];
	const unsubscribe = track(() => calls.push(listener));
	return { unsubscribe, listener: new WeakRef(listener) };
}

describe("worker subscriptions on main", () => {
	it("forget their listener once unsubscribed, though the worker still holds the unsubscribe", () => {
		const subscriptions = new Set<() => void>();
		const tracked = subscribe(off => trackWorkerSubscription(subscriptions, off));
		Bun.gc(true);
		expect(tracked.listener.deref()).toBeDefined();
		tracked.unsubscribe();
		expect(subscriptions.size).toBe(0);
		Bun.gc(true);
		// A held unsubscribe that kept its listener would pin the worker's listener scope through the link.
		expect(tracked.listener.deref()).toBeUndefined();
	});

	it("do the same through PeerCleanups, and run each cleanup once", () => {
		const cleanups = new PeerCleanups("test");
		let runs = 0;
		const tracked = subscribe(off =>
			cleanups.track("w1", () => {
				runs++;
				off();
			}),
		);
		tracked.unsubscribe();
		tracked.unsubscribe();
		cleanups.release("w1");
		expect(runs).toBe(1);
		Bun.gc(true);
		expect(tracked.listener.deref()).toBeUndefined();
	});
});

describe("a worker's agent registry proxy", () => {
	it("keeps no listener whose subscription to main threw", () => {
		let forward: ((event: RegistryEvent) => void) | undefined;
		let refuse = true;
		const remote = {
			id: 1,
			call: async () => undefined,
			callSync: (method: string, ...args: unknown[]) => {
				if (method !== "subscribe") throw new Error(`unexpected call ${method}`);
				// A sync call to main that gets no reply in time, as `RpcTimeoutError` reports it.
				if (refuse) throw new Error("Sync RPC subscribe got no reply");
				forward = args[0] as (event: RegistryEvent) => void;
				return () => {
					forward = undefined;
				};
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AgentRegistryProtocol>;
		const registry = new RemoteAgentRegistry(remote);
		const heard: string[] = [];

		expect(() => registry.onChange(() => heard.push("failed"))).toThrow("got no reply");
		refuse = false;
		const unsubscribe = registry.onChange(() => heard.push("later"));
		forward?.({ type: "removed", ref: { id: "Alpha" } } as unknown as RegistryEvent);

		// Only the listener whose add succeeded hears the event, and removing it closes the subscription.
		expect(heard).toEqual(["later"]);
		unsubscribe();
		expect(forward).toBeUndefined();
	});
});

describe("a worker's job manager proxy", () => {
	/**
	 * Registers `work` through a worker's proxy with `options`, over a fake link whose `register` call main answers
	 * with a receipt. Returns the body as main would call it and the options main received.
	 */
	function registerWorkerJob(work: AsyncJobRun, options?: AsyncJobRegisterOptions) {
		let wired: WireJobRun | undefined;
		let wireOptions: WireRegisterOptions | undefined;
		const remote = {
			id: 1,
			call: async () => undefined,
			callSync: (method: string, ...args: unknown[]) => {
				if (method !== "register") throw new Error(`unexpected call ${method}`);
				wired = args[2] as WireJobRun;
				wireOptions = args[3] as WireRegisterOptions | undefined;
				return { id: "Alpha", generation: 1 };
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		new RemoteAsyncJobManager(remote).register("task", "Alpha", work, options);
		if (!wired) throw new Error("the proxy sent no job body");
		return { wired, wireOptions };
	}

	/**
	 * Registers a job body through the worker's proxy with `options` and runs it as main would, with `context` over
	 * a context whose calls succeed. The body awaits a report before its work's result, as the task tool's does, then
	 * returns "Alpha output." or throws `failure`. Returns what main receives and the steps the body reached.
	 */
	async function runWorkerJob(context: Partial<WireRunContext>, options?: AsyncJobRegisterOptions, failure?: Error) {
		const steps: string[] = [];
		const { wired } = registerWorkerJob(async ({ reportProgress }) => {
			await reportProgress("Running background task Alpha...");
			steps.push("after the report");
			if (failure) throw failure;
			return "Alpha output.";
		}, options);
		const result = await wired({
			jobId: "Alpha",
			signal: new AbortController().signal,
			reportProgress: async () => undefined,
			markRunning: async () => undefined,
			...context,
		});
		return { result, steps };
	}

	/** Widget inputs whose sources list main's jobs, a sync call to main that times out here. */
	function unreadableInputs(counter: { reads: number }): JobWidgetInputs {
		const inputs = {
			brief: () => undefined,
			sources: () => {
				counter.reads++;
				throw new Error("Sync RPC getAllJobs got no reply");
			},
		};
		// The proxy reads nothing else of a job's widget inputs.
		return inputs as unknown as JobWidgetInputs;
	}

	/**
	 * Registers a job with `retainedArtifacts` through a worker's proxy, over a fake link whose `register` call main
	 * answers with generation 4, and records each notice the proxy sends main. `run` calls the body as main would.
	 */
	function registerArtifactsJob(retainedArtifacts: AsyncJobRegisterOptions["retainedArtifacts"]) {
		const notices: string[] = [];
		let wired: WireJobRun | undefined;
		const remote = {
			id: 1,
			call: () => Promise.withResolvers<void>().promise,
			callSync: (method: string, ...args: unknown[]) => {
				if (method !== "register") throw new Error(`unexpected call ${method}`);
				wired = args[2] as WireJobRun;
				return { id: "Alpha", generation: 4 };
			},
			notify: (method: string, ...args: unknown[]) => {
				notices.push(`${method} ${args.join(" ")}`);
			},
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		const id = new RemoteAsyncJobManager(remote).register("task", "Alpha", async () => "Alpha output.", {
			retainedArtifacts,
		});
		const run = () => {
			if (!wired) throw new Error("the proxy sent no job body");
			return wired({
				jobId: "Alpha",
				signal: new AbortController().signal,
				reportProgress: async () => undefined,
				markRunning: async () => undefined,
			});
		};
		return { id, notices, run };
	}

	it("finishes a job whose progress request to main rejects", async () => {
		const { result, steps } = await runWorkerJob({
			// The request fails before main's guarded callback runs, as one whose snapshot the link cannot encode.
			reportProgress: async () => {
				throw new DOMException("progress snapshot could not be cloned", "DataCloneError");
			},
		});

		expect(result).toBe("Alpha output.");
		expect(steps).toEqual(["after the report"]);
	});

	it("returns a job's result when its last widget snapshot cannot be built", async () => {
		const counter = { reads: 0 };
		const pushed: unknown[] = [];
		const { result } = await runWorkerJob(
			{
				pushFeed: async delta => {
					pushed.push(delta);
				},
			},
			{ widgetInputs: unreadableInputs(counter) },
		);

		expect(counter.reads).toBeGreaterThan(0);
		expect(result).toBe("Alpha output.");
		expect(pushed).toEqual([]);
	});

	it("throws a job's own failure when its last widget snapshot cannot be built", async () => {
		const counter = { reads: 0 };
		const failure = new Error("Alpha failed.");
		const run = runWorkerJob(
			{
				pushFeed: async () => {},
			},
			{ widgetInputs: unreadableInputs(counter) },
			failure,
		);

		await expect(run).rejects.toBe(failure);
		expect(counter.reads).toBeGreaterThan(0);
	});

	it.each([
		["throws", false],
		["rejects", true],
	] as const)("returns a job's result when sending its last widget delta %s", async (_, rejects) => {
		const sources: JobTextSource[] = [];
		const widgetInputs: JobWidgetInputs = {
			brief: () => ({ kind: "task", task: "Do A." }),
			sources: () => sources,
		};
		let sends = 0;
		let sent: JobFeedDelta | undefined;
		const { result } = await runWorkerJob(
			{
				pushFeed: delta => {
					sends++;
					sent = delta;
					if (rejects) return Promise.reject(new Error("the final delta was refused"));
					throw new Error("the final delta could not be sent");
				},
			},
			{ widgetInputs },
		);

		expect(sends).toBe(1);
		// Checked out here: the proxy logs what the callback throws, an assertion's failure included.
		expect(sent?.brief).toEqual({ kind: "task", task: "Do A." });
		expect(result).toBe("Alpha output.");
	});

	it.each([
		["main never acknowledged", false, "first"],
		["main acknowledged (control)", true, undefined],
	] as const)("sends a pulled delta's text again in the last delta when %s it", async (_, acked, expected) => {
		const tools = new TextTap("tools", "tools");
		tools.append("first");
		const widgetInputs: JobWidgetInputs = {
			brief: () => ({ kind: "task", task: "Do A." }),
			sources: () => [tools],
		};
		const { wired, wireOptions } = registerWorkerJob(async () => "Alpha output.", { widgetInputs });
		const pull = wireOptions?.feed?.pull;
		if (!pull) throw new Error("the proxy sent no feed");
		// The reply to this pull may never reach main: only main's next pull, with its `seq`, says it did.
		const pulled = await pull();
		expect(pulled.sources?.find(source => source.id === "tools")).toMatchObject({ text: "first", from: 0 });
		if (acked) await pull(pulled.seq);
		const pushed: JobFeedDelta[] = [];
		await wired({
			jobId: "Alpha",
			signal: new AbortController().signal,
			reportProgress: async () => undefined,
			markRunning: async () => undefined,
			pushFeed: async delta => {
				pushed.push(delta);
			},
		});

		expect(pushed).toHaveLength(1);
		const last = pushed[0]?.sources?.find(source => source.id === "tools");
		expect(last?.text).toBe(expected);
		if (expected) expect(last?.from).toBe(0);
	});

	it.each([
		["main may hold it from a pull it never acknowledged", true, ["tools"]],
		["main never pulled it (control)", false, undefined],
	] as const)("tells main in the last delta to drop a source gone since %s", async (_, pulls, expected) => {
		const tools = new TextTap("tools", "tools");
		tools.append("first");
		let sources: JobTextSource[] = [tools];
		const widgetInputs: JobWidgetInputs = {
			brief: () => ({ kind: "task", task: "Do A." }),
			sources: () => sources,
		};
		const { wired, wireOptions } = registerWorkerJob(async () => "Alpha output.", { widgetInputs });
		const pull = wireOptions?.feed?.pull;
		if (!pull) throw new Error("the proxy sent no feed");
		// The reply to this pull may reach main though no later pull acknowledges it.
		if (pulls) await pull();
		// The root evicted the child job: its source is no longer offered.
		sources = [];
		const pushed: JobFeedDelta[] = [];
		await wired({
			jobId: "Alpha",
			signal: new AbortController().signal,
			reportProgress: async () => undefined,
			markRunning: async () => undefined,
			pushFeed: async delta => {
				pushed.push(delta);
			},
		});

		expect(pushed).toHaveLength(1);
		expect(pushed[0]?.gone).toEqual(expected);
	});

	it.each([
		["main may hold the old one from a pull it never acknowledged", true, true],
		["main never pulled the old one (control)", false, undefined],
	] as const)("resets a source replaced under its id in the last delta when %s", async (_, pulls, expected) => {
		const old = new TextTap("tools", "tools");
		old.append("first");
		let sources: JobTextSource[] = [old];
		const widgetInputs: JobWidgetInputs = {
			brief: () => ({ kind: "task", task: "Do A." }),
			sources: () => sources,
		};
		const { wired, wireOptions } = registerWorkerJob(async () => "Alpha output.", { widgetInputs });
		const pull = wireOptions?.feed?.pull;
		if (!pull) throw new Error("the proxy sent no feed");
		if (pulls) await pull();
		// Another source now goes by the id: main must not keep the old one's text before the new one's.
		const replacement = new TextTap("tools", "tools");
		replacement.append("second");
		sources = [replacement];
		const pushed: JobFeedDelta[] = [];
		await wired({
			jobId: "Alpha",
			signal: new AbortController().signal,
			reportProgress: async () => undefined,
			markRunning: async () => undefined,
			pushFeed: async delta => {
				pushed.push(delta);
			},
		});

		expect(pushed).toHaveLength(1);
		const last = pushed[0]?.sources?.find(source => source.id === "tools");
		expect(last).toMatchObject({ text: "second", from: 0 });
		expect(last?.reset).toBe(expected);
	});

	it("tells main its job's artifacts are held again after the body, when the first notice failed", async () => {
		const steps: string[] = [];
		let wired: WireJobRun | undefined;
		let failNotice = true;
		const remote = {
			id: 1,
			call: () => Promise.withResolvers<void>().promise,
			callSync: (method: string, ...args: unknown[]) => {
				if (method !== "register") throw new Error(`unexpected call ${method}`);
				wired = args[2] as WireJobRun;
				return { id: "Alpha", generation: 4 };
			},
			notify: (method: string, ...args: unknown[]) => {
				steps.push(`${method} ${args.join(" ")}`);
				if (failNotice) {
					failNotice = false;
					throw new Error("the notice could not be sent");
				}
			},
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		let onHeld: (() => void) | undefined;
		let held = false;
		const retainedArtifacts = {
			get held() {
				return held;
			},
			release: async () => {},
			watchHeld: (listener: () => void) => {
				onHeld = listener;
			},
		};
		new RemoteAsyncJobManager(remote).register("task", "Alpha", async () => "Alpha output.", { retainedArtifacts });
		if (!wired || !onHeld) throw new Error("the proxy sent no job body or watched no artifacts");
		held = true;
		// The first notice fails: main's mirror would read the slot as empty and release its artifacts at once.
		expect(() => onHeld?.()).not.toThrow();
		const result = await wired({
			jobId: "Alpha",
			signal: new AbortController().signal,
			reportProgress: async () => undefined,
			markRunning: async () => undefined,
		});
		steps.push("reply");

		expect(result).toBe("Alpha output.");
		expect(steps).toEqual(["retainedArtifactsHeld Alpha 4", "retainedArtifactsHeld Alpha 4", "reply"]);
	});

	it("returns a job's result when reading whether its artifacts are held throws", async () => {
		let reads = 0;
		const retainedArtifacts = {
			get held(): boolean {
				reads++;
				throw new Error("the slot could not be read");
			},
			release: async () => {},
		};
		const { notices, run } = registerArtifactsJob(retainedArtifacts);
		const result = await run();

		expect(reads).toBe(1);
		expect(result).toBe("Alpha output.");
		expect(notices).toEqual([]);
	});

	it("returns the id of a job main admitted when watching its artifacts throws", async () => {
		let held = false;
		const retainedArtifacts = {
			get held() {
				return held;
			},
			release: async () => {},
			watchHeld: () => {
				throw new Error("the slot could not be watched");
			},
		};
		const { id, notices, run } = registerArtifactsJob(retainedArtifacts);
		expect(id).toBe("Alpha");
		held = true;
		const result = await run();

		// The notice after the body still tells main, before the reply.
		expect(result).toBe("Alpha output.");
		expect(notices).toEqual(["retainedArtifactsHeld Alpha 4"]);
	});

	/** A thrown value whose every inspection throws, `instanceof` included: a revoked proxy. */
	const uninspectable = (): unknown => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		return proxy;
	};
	const linkClosed = () => RpcClosedError.forLink("worker", "the worker exited");
	const requestFailed = () => new Error("the request could not be encoded");

	it.each([
		["main's row settles", "resolves", undefined, 1],
		["the link to main closes", "rejects", linkClosed, 1],
		["the request cannot even be sent on a closed link", "throws", linkClosed, 1],
		["the request fails with the link still up", "rejects", requestFailed, 0],
		["the request throws at once with the link still up", "throws", requestFailed, 0],
		["the request fails with a value that cannot be inspected", "rejects", uninspectable, 0],
		["the request throws a value that cannot be inspected", "throws", uninspectable, 0],
	] as const)("calls its job's settle hook when %s, bound to the receipt", async (_, answer, error, expected) => {
		const warn = vi.spyOn(logger, "warn");
		const calls: string[] = [];
		const settled = Promise.withResolvers<void>();
		const remote = {
			id: 1,
			call: (method: string, ...args: unknown[]) => {
				calls.push(`${method} ${args.join(" ")}`);
				if (answer === "throws") throw error?.();
				return settled.promise;
			},
			callSync: (method: string) => {
				if (method !== "register") throw new Error(`unexpected call ${method}`);
				return { id: "Alpha-2", generation: 7 };
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		let hooks = 0;
		const onSettled = () => {
			hooks++;
		};
		try {
			// Main admitted the job: whatever the watch meets, the registration returns the row's id.
			const id = new RemoteAsyncJobManager(remote).register("task", "Alpha", async () => "Alpha output.", {
				onSettled,
			});
			expect(id).toBe("Alpha-2");
			await Bun.sleep(0);
			if (answer !== "throws") expect(hooks).toBe(0);
			if (answer === "resolves") settled.resolve();
			if (answer === "rejects") settled.reject(error?.());
			await Bun.sleep(0);

			expect(calls).toEqual(["whenSettled Alpha-2 7"]);
			// A request that fails with the link up says nothing of the row: its body may still be on its way.
			expect(hooks).toBe(expected);
			const line = "Worker job could not learn that its row settled; its settle hook does not run";
			expect(warn.mock.calls.some(([message]) => message === line)).toBe(expected === 0);
		} finally {
			warn.mockRestore();
		}
	});

	it.each([
		["returns a promise that rejects", true],
		["returns a promise that resolves (control)", false],
	] as const)("logs a job's settle hook that %s once main's row settles, as main does", async (_, fault) => {
		const warn = vi.spyOn(logger, "warn");
		const settled = Promise.withResolvers<void>();
		const remote = {
			id: 1,
			call: () => settled.promise,
			callSync: (method: string) => {
				if (method !== "register") throw new Error(`unexpected call ${method}`);
				return { id: "Alpha-2", generation: 7 };
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		const hookSettled = Promise.withResolvers<void>();
		const onSettled = async () => {
			await Promise.resolve();
			hookSettled.resolve();
			if (fault) throw new Error("the settle hook failed after it returned");
		};
		try {
			new RemoteAsyncJobManager(remote).register("task", "Alpha", async () => "Alpha output.", { onSettled });
			settled.resolve();
			await hookSettled.promise;
			// The hook's rejection is read one turn after it settles; unread, it would fail the run as unhandled.
			await Bun.sleep(0);

			const failures = warn.mock.calls
				.filter(([message]) => message === "Worker job settled hook failed")
				.map(([, context]) => (context as Record<string, unknown> | undefined)?.error);
			expect(failures).toEqual(fault ? ["Error: the settle hook failed after it returned"] : []);
		} finally {
			warn.mockRestore();
		}
	});

	it("moves no read position for a widget delta it could not finish", async () => {
		const tools = new TextTap("tools", "tools");
		tools.append("first");
		let failRead = true;
		const flaky: JobTextSource = {
			id: "flaky",
			label: "flaky",
			read: from => {
				if (failRead) {
					failRead = false;
					throw new Error("the read failed");
				}
				return { start: from, end: from, text: "", open: true };
			},
		};
		const widgetInputs: JobWidgetInputs = {
			brief: () => ({ kind: "task", task: "Do A." }),
			sources: () => [tools, flaky],
		};
		const { wireOptions } = registerWorkerJob(async () => "Alpha output.", { widgetInputs });
		const pull = wireOptions?.feed?.pull;
		if (!pull) throw new Error("the proxy sent no feed");

		// The first pull reads `tools` and then fails on `flaky`: main got nothing, so `tools` is read again whole.
		expect(() => pull()).toThrow("the read failed");
		const delta = await pull();
		expect(delta.sources?.find(source => source.id === "tools")?.text).toBe("first");
	});

	it.each([
		["main's reply to the registration timed out", true],
		["main refused the registration (control)", false],
	] as const)("fails the registration when %s, and says so only when main may have the job", (_, timedOut) => {
		const warn = vi.spyOn(logger, "warn");
		let admitted: WireJobRun | undefined;
		const remote = {
			id: 1,
			call: async () => undefined,
			callSync: (method: string, ...args: unknown[]) => {
				if (method !== "register") throw new Error(`unexpected call ${method}`);
				if (!timedOut) throw new Error("Async job manager is disposed");
				// Main admitted the job; only its reply was lost.
				admitted = args[2] as WireJobRun;
				throw new RpcTimeoutError("Sync RPC register got no reply");
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		const manager = new RemoteAsyncJobManager(remote);
		try {
			expect(() => {
				manager.register("task", "Alpha", async () => "Alpha output.", { id: "Alpha", agentId: "Alpha" });
			}).toThrow(timedOut ? "got no reply" : "disposed");
			const line = "Worker job registration timed out; main may have started the job";
			if (timedOut) {
				expect(admitted).toBeDefined();
				expect(warn).toHaveBeenCalledWith(line, { type: "task", label: "Alpha", id: "Alpha", agentId: "Alpha" });
			} else {
				expect(warn.mock.calls.some(([message]) => message === line)).toBe(false);
			}
		} finally {
			warn.mockRestore();
		}
	});

	it("fails the registration with main's own refusal when that refusal cannot be inspected", () => {
		const refusal = uninspectable();
		const remote = {
			id: 1,
			call: async () => undefined,
			callSync: () => {
				throw refusal;
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		let caught: unknown;
		try {
			new RemoteAsyncJobManager(remote).register("task", "Alpha", async () => "Alpha output.");
		} catch (error) {
			caught = error;
		}

		// The caller gets main's refusal itself, not an error from the check for a timeout.
		expect(caught === refusal).toBe(true);
	});
});

describe("a worker task job's widget inputs", () => {
	it("list the subagent's own jobs without a sync call to main, one refresh at a time", async () => {
		const calls: string[] = [];
		const listings: Array<PromiseWithResolvers<unknown>> = [];
		const remote = {
			id: 1,
			call: (method: string) => {
				calls.push(`call ${method}`);
				const listing = Promise.withResolvers<unknown>();
				listings.push(listing);
				return listing.promise;
			},
			callSync: (method: string) => {
				if (method === "register") return { id: "Child", generation: 1 };
				calls.push(`callSync ${method}`);
				throw new Error(`Sync RPC ${method} got no reply`);
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		const manager = new RemoteAsyncJobManager(remote);
		// A job this worker registered with widget inputs: from then on a task job's widget lists the subagent's jobs.
		manager.register("bash", "child", async () => "done", {
			widgetInputs: { brief: () => ({ kind: "task", task: "Do A." }), sources: () => [] },
		});
		// The inputs read nothing of the progress record but its brief fields.
		const progress = { task: "Do A." } as AgentProgress;
		const inputs = createTaskWidgetInputs({ manager, agentId: "Alpha", tools: () => undefined, progress });

		expect(inputs.sources()).toEqual([]);
		expect(inputs.sources()).toEqual([]);
		expect(calls).toEqual(["call getAllJobs"]);
		listings[0]!.resolve([]);
		await Bun.sleep(0);
		inputs.sources();
		expect(calls).toEqual(["call getAllJobs", "call getAllJobs"]);
	});
});

describe("main's side of a worker's job registration", () => {
	type ManagerHandlers = RpcServe<AsyncJobManager, AsyncJobManagerProtocol>;
	const managers: AsyncJobManager[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1_000 });
	});

	/** The handlers main serves a worker's job managers with, from the service's install on a fake link. */
	function serveFor(retain?: () => () => void): ManagerHandlers {
		let handlers: ManagerHandlers | undefined;
		const fakeLink = {
			exportClass: (_kind: string, _guard: unknown, serve: ManagerHandlers) => {
				handlers = serve;
			},
		};
		// The service uses nothing of the link but `exportClass`.
		const link = fakeLink as unknown as WorkerPeer["link"];
		asyncJobsThreadService.installMain?.({ threadId: "w9", link, retain });
		if (!handlers) throw new Error("the service exported no job manager");
		return handlers;
	}

	function newManager(): AsyncJobManager {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		managers.push(manager);
		return manager;
	}

	/** A worker job body that never settles: the job stays running. */
	const pending = (): Promise<string> => {
		return Promise.withResolvers<string>().promise;
	};

	it.each([
		["no other row holds the id", undefined, "Alpha"],
		["another row holds the id", "Alpha", "Alpha-2"],
	] as const)(
		"returns the id and generation of the row it inserted when %s, though a later lookup throws",
		async (_, held, expected) => {
			const serve = serveFor();
			const manager = newManager();
			if (held) manager.register("bash", "placeholder", pending, { id: held });
			const lookup = manager.getJob.bind(manager);
			let inserted = false;
			manager.onJobsChanged(() => {
				inserted = true;
			});
			// A lookup once the row exists fails, as a reply-path step can; the receipt must not depend on one.
			vi.spyOn(manager, "getJob").mockImplementation(id => {
				if (inserted) throw new Error("lookup after the insert failed");
				return lookup(id);
			});
			const ran = Promise.withResolvers<void>();
			const receipt = await serve.register(
				manager,
				"task",
				"Alpha",
				async () => {
					ran.resolve();
					return "Alpha output.";
				},
				{ id: "Alpha" },
			);
			inserted = false;
			const row = lookup(expected);

			expect(receipt).toEqual({ id: expected, generation: row!.generation });
			await ran.promise;
			await row!.promise;
			expect(row!.status).toBe("completed");
			expect(row!.resultText).toBe("Alpha output.");
		},
	);

	it("refuses a worker's job on a disposed manager and inserts no row (control)", async () => {
		const serve = serveFor();
		const manager = newManager();
		await manager.dispose({ timeoutMs: 1_000 });

		expect(() => serve.register(manager, "task", "Alpha", pending, { id: "Alpha" })).toThrow("disposed");
		expect(manager.getJob("Alpha")).toBeUndefined();
	});

	it("keeps a worker job's last widget text when the job ends without its final delta", async () => {
		const serve = serveFor();
		const manager = newManager();
		const pulls: Array<PromiseWithResolvers<JobFeedDelta>> = [];
		const feed: WireJobFeed = {
			brief: { kind: "task", task: "Do A." },
			pull: () => {
				const pull = Promise.withResolvers<JobFeedDelta>();
				pulls.push(pull);
				return pull.promise;
			},
		};
		const finish = Promise.withResolvers<string>();
		await serve.register(manager, "task", "Alpha", () => finish.promise, { id: "Alpha", feed });
		const row = manager.getJob("Alpha")!;
		const inputs = row.widgetInputs!;
		inputs.sources();
		pulls[0]!.resolve({ sources: [{ id: "tools", label: "tools", text: "first", open: true }] });
		await Bun.sleep(0);
		inputs.sources();
		expect(pulls).toHaveLength(2);
		finish.resolve("Alpha output.");
		await row.promise;
		// The second pull answers after the job ended: the sealed view keeps what it had, and pulls no more. The late
		// delta replaces a source, adds one and changes the brief: a closed source alone would drop appended text.
		pulls[1]!.resolve({
			brief: { kind: "task", task: "Late." },
			sources: [
				{ id: "tools", label: "tools", text: "replaced", open: true, reset: true },
				{ id: "late", label: "late", text: "new", open: true },
			],
		});
		await Bun.sleep(0);
		const sources = inputs.sources();

		expect(pulls).toHaveLength(2);
		expect(sources.map(source => source.read(0))).toMatchObject([{ text: "first", open: false }]);
		expect(sources).toHaveLength(1);
		expect(inputs.brief()).toEqual({ kind: "task", task: "Do A." });
	});

	it("keeps a worker job's widget view when a pull throws before it starts", async () => {
		const serve = serveFor();
		const manager = newManager();
		let pulls = 0;
		const feed: WireJobFeed = {
			brief: { kind: "task", task: "Do A." },
			pull: () => {
				pulls++;
				throw new Error("Sync RPC pull got no reply");
			},
		};
		await serve.register(manager, "task", "Alpha", pending, { id: "Alpha", feed });
		const inputs = manager.getJob("Alpha")!.widgetInputs!;

		expect(inputs.sources()).toEqual([]);
		await Bun.sleep(0);
		expect(inputs.sources()).toEqual([]);
		expect(pulls).toBe(1);
	});

	it("holds the worker for a job's artifacts only once they exist, and releases them through it once", async () => {
		let holds = 0;
		let unholds = 0;
		const serve = serveFor(() => {
			holds++;
			return () => {
				unholds++;
			};
		});
		const manager = newManager();
		let releases = 0;
		const finish = Promise.withResolvers<string>();
		const receipt = await serve.register(manager, "task", "Alpha", () => finish.promise, {
			id: "Alpha",
			releaseRetainedArtifacts: async () => {
				releases++;
			},
		});
		const row = manager.getJob("Alpha")!;

		expect(row.retainedArtifacts?.held).toBe(false);
		expect(holds).toBe(0);
		// A notice for another generation of the id (a row that reused it) marks nothing.
		await serve.retainedArtifactsHeld(manager, "Alpha", receipt.generation + 1);
		expect(row.retainedArtifacts?.held).toBe(false);
		await serve.retainedArtifactsHeld(manager, "Alpha", receipt.generation);
		await serve.retainedArtifactsHeld(manager, "Alpha", receipt.generation);
		expect(row.retainedArtifacts?.held).toBe(true);
		expect(holds).toBe(1);
		finish.resolve("Alpha output.");
		await row.promise;
		await manager.dispose({ timeoutMs: 1_000 });
		for (let tries = 0; releases === 0 && tries < 200; tries++) await Bun.sleep(10);
		expect(releases).toBe(1);
		expect(unholds).toBe(1);
	});

	it("applies a worker job's last delta over a pulled one it resends, keeping each byte once", async () => {
		const serve = serveFor();
		const manager = newManager();
		const acks: Array<number | undefined> = [];
		const feed: WireJobFeed = {
			brief: { kind: "task", task: "Do A." },
			pull: async ack => {
				acks.push(ack);
				return { seq: 1, sources: [{ id: "tools", label: "tools", text: "first", open: true, from: 0 }] };
			},
		};
		const finish = Promise.withResolvers<void>();
		await serve.register(
			manager,
			"task",
			"Alpha",
			async ctx => {
				await finish.promise;
				// Main's acknowledgement of the pull may not have reached the worker: its last delta starts at 0 again.
				ctx.pushFeed?.({ sources: [{ id: "tools", label: "tools", text: "first second", open: false, from: 0 }] });
				return "Alpha output.";
			},
			{ id: "Alpha", feed },
		);
		const row = manager.getJob("Alpha")!;
		const inputs = row.widgetInputs!;
		inputs.sources();
		await Bun.sleep(0);
		inputs.sources();
		await Bun.sleep(0);
		finish.resolve();
		await row.promise;

		// Each pull acknowledges the delta main applied before it.
		expect(acks).toEqual([undefined, 1]);
		expect(inputs.sources().map(source => source.read(0))).toMatchObject([{ text: "first second", open: false }]);
	});

	it("keeps a worker job's last delta when an earlier pull failed", async () => {
		const serve = serveFor();
		const manager = newManager();
		let pulls = 0;
		const feed: WireJobFeed = {
			brief: { kind: "task", task: "Do A." },
			pull: async () => {
				pulls++;
				throw new Error("the pull's reply was lost");
			},
		};
		const finish = Promise.withResolvers<void>();
		await serve.register(
			manager,
			"task",
			"Alpha",
			async ctx => {
				await finish.promise;
				ctx.pushFeed?.({ sources: [{ id: "tools", label: "tools", text: "final", open: false, from: 0 }] });
				return "Alpha output.";
			},
			{ id: "Alpha", feed },
		);
		const row = manager.getJob("Alpha")!;
		const inputs = row.widgetInputs!;
		expect(inputs.sources()).toEqual([]);
		await Bun.sleep(0);
		finish.resolve();
		await row.promise;

		// A failed pull stops the pulls, not the job's last delta.
		expect(pulls).toBe(1);
		expect(inputs.sources().map(source => source.read(0))).toMatchObject([{ text: "final", open: false }]);
	});

	it("keeps a worker job's last delta when main cannot apply a pulled one", async () => {
		const serve = serveFor();
		const manager = newManager();
		let pulls = 0;
		// A source main cannot apply: it has no text.
		const broken = { id: "tools", label: "tools", open: true } as unknown as JobFeedSource;
		const feed: WireJobFeed = {
			brief: { kind: "task", task: "Do A." },
			pull: async () => {
				pulls++;
				return { seq: 1, sources: [broken] };
			},
		};
		const finish = Promise.withResolvers<void>();
		await serve.register(
			manager,
			"task",
			"Alpha",
			async ctx => {
				await finish.promise;
				ctx.pushFeed?.({ sources: [{ id: "tools", label: "tools", text: "final", open: false, from: 0 }] });
				return "Alpha output.";
			},
			{ id: "Alpha", feed },
		);
		const row = manager.getJob("Alpha")!;
		const inputs = row.widgetInputs!;
		inputs.sources();
		await Bun.sleep(0);
		inputs.sources();
		await Bun.sleep(0);
		finish.resolve();
		await row.promise;

		// The delta that failed to apply stops the pulls, not the job's last delta.
		expect(pulls).toBe(1);
		expect(row.status).toBe("completed");
		expect(inputs.sources().map(source => source.read(0))).toMatchObject([{ text: "final", open: false }]);
	});

	it("marks a worker job's artifacts held with no lookup of its row", async () => {
		const serve = serveFor(() => () => {});
		const manager = newManager();
		const receipt = await serve.register(manager, "task", "Alpha", pending, {
			id: "Alpha",
			releaseRetainedArtifacts: async () => {},
		});
		const row = manager.getJob("Alpha")!;
		let lookups = 0;
		vi.spyOn(manager, "getJob").mockImplementation(() => {
			lookups++;
			throw new Error("lookup failed");
		});
		await serve.retainedArtifactsHeld(manager, "Alpha", receipt.generation);

		expect(lookups).toBe(0);
		expect(row.retainedArtifacts?.held).toBe(true);
	});

	it.each([
		["waits from before the row settles", false],
		["asks only after the row settled", true],
	] as const)("answers a worker's wait for its job's row with no lookup of the row when it %s", async (_, late) => {
		const serve = serveFor();
		const manager = newManager();
		const finish = Promise.withResolvers<string>();
		const receipt = await serve.register(manager, "task", "Alpha", () => finish.promise, { id: "Alpha" });
		const row = manager.getJob("Alpha")!;
		let lookups = 0;
		vi.spyOn(manager, "getJob").mockImplementation(() => {
			lookups++;
			throw new Error("lookup failed");
		});
		if (late) {
			// Main settled the row before the worker's wait reached it: the answer must not depend on that order.
			finish.resolve("Alpha output.");
			await row.promise;
			await Bun.sleep(0);
		}
		let answered = false;
		const waited = Promise.try(() => serve.whenSettled(manager, "Alpha", receipt.generation)).then(() => {
			answered = true;
		});
		if (!late) {
			await Bun.sleep(0);
			expect(answered).toBe(false);
			finish.resolve("Alpha output.");
			await row.promise;
		}
		await waited;

		expect(answered).toBe(true);
		expect(lookups).toBe(0);
	});

	it.each([
		["never answers", false],
		["answers (control)", true],
	] as const)("lets the worker go when its release of a job's artifacts %s", async (_, answers) => {
		const deadline = workerArtifactRelease.deadlineMs;
		workerArtifactRelease.deadlineMs = 50;
		const warn = vi.spyOn(logger, "warn");
		try {
			let unholds = 0;
			const serve = serveFor(() => () => {
				unholds++;
			});
			const manager = newManager();
			let releases = 0;
			const finish = Promise.withResolvers<string>();
			const receipt = await serve.register(manager, "task", "Alpha", () => finish.promise, {
				id: "Alpha",
				releaseRetainedArtifacts: () => {
					releases++;
					// A disposal on the worker that never settles leaves this call to the worker unanswered.
					return answers ? Promise.resolve() : Promise.withResolvers<void>().promise;
				},
			});
			const row = manager.getJob("Alpha")!;
			await serve.retainedArtifactsHeld(manager, "Alpha", receipt.generation);
			expect(row.retainedArtifacts?.held).toBe(true);
			finish.resolve("Alpha output.");
			await row.promise;
			await manager.dispose({ timeoutMs: 1_000 });
			for (let tries = 0; unholds === 0 && tries < 200; tries++) await Bun.sleep(10);

			expect(releases).toBe(1);
			expect(unholds).toBe(1);
			const line = "Worker did not answer the release";
			const late = warn.mock.calls.some(([message]) => String(message).startsWith(line));
			expect(late).toBe(!answers);
		} finally {
			workerArtifactRelease.deadlineMs = deadline;
			warn.mockRestore();
		}
	});
});
