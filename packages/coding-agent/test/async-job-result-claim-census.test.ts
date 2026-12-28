/**
 * A settled async job's result reaches its owner only inside the job manager's one claim on it (`claimResult`), and a
 * view shows it only inside the manager's inspection (`inspectResult`). If a route took the result another way, two
 * routes could hand the same result over, or a view could hand over a result whose claim another route holds. The
 * row's type has no result to read (test/async-job-result-payload.types.ts): the manager holds it beside the row, in a
 * map of its own module. This census checks at run time that each route takes it out of that map only through the
 * manager's claim or inspection.
 *
 * Each row settles a job in a real AsyncJobManager, with a result whose structured output is one known object, and
 * opens a census on its row while the route runs: every `WeakMap` read keyed by the row whose value holds that object
 * is a read of the row's result. Reads before the route starts (the job's own settle, and the queueing of its
 * delivery) are not recorded. The route runs through its real entry point, and each read it made must come from the
 * manager's `payloadOf` or `#resultRefusal` while the manager's `claimResult` (a route that hands the result over) or
 * `inspectResult` (a view) runs. A row whose route read nothing fails: a census that saw nothing is no pass.
 *
 * Why the census wraps the two methods instead of looking for them on the stack: JavaScriptCore drops the frame of a
 * caller whose call is in tail position, and `claimResult` returns `won()` so, so its `payloadOf` reads show no
 * `claimResult` frame. The census marks which of the two methods runs, and names the reader by the frame under the
 * census's `WeakMap.prototype.get`.
 *
 * Routes driven: `wait` (WaitTool), a kill (executeCancel), the session's delivery as its yield queue injects it (a
 * real AgentSession over a mock model), that delivery for a result whose row retention evicted, the marked owner
 * report (reportUndeliveredOwnerResult, the IRC bus's send stubbed), `proc://<id>` (ProcProtocolHandler), the jobs
 * sheet (inspectAsyncJob), an eval cell's `wait()` (runEvalWait), and `vibe_wait` (VibeWaitTool over a worker record
 * of the vibe registry's test seam: no worker CLI runs, the wait and its claim are the real ones).
 */
import { afterEach, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { executeCancel } from "@oh-my-pi/pi-coding-agent/async/job-control";
import {
	type AsyncJob,
	AsyncJobManager,
	type AsyncJobManagerOptions,
	type AsyncJobRegisterOptions,
	type AsyncJobType,
	reportUndeliveredOwnerResult,
} from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { inspectAsyncJob } from "@oh-my-pi/pi-coding-agent/session/async-job-views";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeWaitTool } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { StructuredSubagentOutput } from "@oh-my-pi/pi-tui/tools/task";
import { withTimeout } from "@oh-my-pi/pi-utils";

const OWNER = "CensusOwner";
const WORKER = "census-vibe-worker";
const MARKER = "CENSUS-RESULT-4417";
const STRUCTURED: StructuredSubagentOutput = {
	source: "caller",
	mode: "permissive",
	status: "valid",
	data: { census: "structured" },
};
/** A viewer that names no conversation: the job is bound to none, so it sees the result. */
const ANY_VIEWER = { instanceId: undefined, holdsEntry: undefined };

/** Undoes each census's `WeakMap.prototype.get`, newest first. */
const restores: Array<() => void> = [];

afterEach(() => {
	for (const restore of restores.splice(0).reverse()) restore();
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	VibeSessionRegistry.resetGlobalForTests();
});

type ResultApi = "claimResult" | "inspectResult";

/** The `WeakMap.prototype.get` a census installs; the frame under it made the read. */
const CENSUS_GETTER = "censusRead";
const MANAGER_FILE = /[\\/]src[\\/]async[\\/]job-manager\.ts$/;

interface CensusRead {
	/** The manager's method running when the read was made, if one was. */
	api: ResultApi | undefined;
	/** The stack frame that made the read. */
	reader: string;
}

/** The stack where this is called, deep enough to hold any route's frames. */
function stackNow(): string {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 64;
	try {
		return new Error("census read").stack ?? "";
	} finally {
		Error.stackTraceLimit = limit;
	}
}

/** The frame under the census getter in `stack`: the code that read the result. */
function readerOf(stack: string): string {
	const frames = stack
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.startsWith("at "));
	const getter = frames.findIndex(frame => frame.startsWith(`at ${CENSUS_GETTER} `));
	return (getter === -1 ? undefined : frames[getter + 1]) ?? "(no frame under the census getter)";
}

/**
 * Whether `read` came from the manager's own reader of a row's result (`payloadOf`, `#resultRefusal`) while its
 * `claimResult` or `inspectResult` ran.
 */
function isClaimedRead(read: CensusRead): boolean {
	const frame = /^at (?:async )?(\S+) \((.+):\d+:\d+\)$/.exec(read.reader);
	return (
		read.api !== undefined &&
		frame !== null &&
		(frame[1] === "payloadOf" || frame[1] === "#resultRefusal") &&
		MANAGER_FILE.test(frame[2]!)
	);
}

/**
 * The reads of `row`'s result while the census is open, and which of `manager`'s `claimResult` and `inspectResult`
 * ran then. A read is a `WeakMap` read keyed by `row` whose value is the row's result; every map reads as before.
 */
class ResultCensus {
	readonly reads: CensusRead[] = [];
	readonly apis = new Set<ResultApi>();
	#open = false;
	readonly #running: ResultApi[] = [];

	constructor(manager: AsyncJobManager, row: AsyncJob) {
		for (const api of ["claimResult", "inspectResult"] as const) {
			const method = (Reflect.get(manager, api) as (...args: unknown[]) => unknown).bind(manager);
			Object.defineProperty(manager, api, {
				configurable: true,
				writable: true,
				value: (...args: unknown[]) => {
					if (this.#open) this.apis.add(api);
					this.#running.push(api);
					try {
						return method(...args);
					} finally {
						this.#running.pop();
					}
				},
			});
		}
		const census = this;
		const get = Object.getOwnPropertyDescriptor(WeakMap.prototype, "get")!;
		const read = get.value as (this: WeakMap<object, unknown>, key: object) => unknown;
		Object.defineProperty(WeakMap.prototype, "get", {
			...get,
			value: function censusRead(this: WeakMap<object, unknown>, key: object): unknown {
				const value = read.call(this, key);
				// The row's result is the value that holds the job's structured output, by identity.
				const result =
					typeof value === "object" && value !== null && Reflect.get(value, "structured") === STRUCTURED;
				if (census.#open && key === row && result) {
					census.reads.push({ api: census.#running.at(-1), reader: readerOf(stackNow()) });
				}
				return value;
			},
		});
		restores.push(() => Object.defineProperty(WeakMap.prototype, "get", get));
	}

	open(): void {
		this.#open = true;
	}

	close(): void {
		this.#open = false;
	}

	/** Runs `route` with the census open. */
	async during<T>(route: () => Promise<T>): Promise<T> {
		this.open();
		try {
			return await route();
		} finally {
			this.close();
		}
	}

	/** The reads neither the manager's claim nor its inspection made. */
	stray(): CensusRead[] {
		return this.reads.filter(read => !isClaimedRead(read));
	}
}

interface CensusJob {
	id: string;
	row: AsyncJob;
	census: ResultCensus;
	/** Settles once the job settled and queued its delivery. */
	settled: Promise<void>;
}

/** A job of `OWNER` that settles with the marker as its result, its row a census from before it settles. */
function startJob(manager: AsyncJobManager, type: AsyncJobType, options: AsyncJobRegisterOptions): CensusJob {
	const gate = Promise.withResolvers<void>();
	const id = manager.register(
		type,
		"census job",
		async () => {
			await gate.promise;
			return { text: MARKER, structured: STRUCTURED };
		},
		{ ownerId: OWNER, ...options },
	);
	const row = manager.getJob(id)!;
	const census = new ResultCensus(manager, row);
	gate.resolve();
	return { id, row, census, settled: row.promise };
}

function toolSession(manager: AsyncJobManager): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getAgentId: () => OWNER,
		// The vibe registry's test seam keys its records under this session.
		getSessionId: () => "test-parent-session",
		getSessionFile: () => null,
		asyncJobManager: manager,
		settings: Settings.isolated({ "launch.enabled": false }),
	} as unknown as ToolSession;
}

const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
	result.content.map(block => block.text ?? "").join("\n");

/**
 * `OWNER`'s session over `manager`, a real AgentSession whose model is a mock. `onSink` runs as the manager hands a
 * result to the session's delivery sink: where the delivery route starts, after the job's settle queued it.
 */
async function ownerSession(manager: AsyncJobManager, onSink: () => void) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const register = manager.registerDeliverySink.bind(manager);
	vi.spyOn(manager, "registerDeliverySink").mockImplementation((ownerId, sink, options) =>
		register(
			ownerId,
			(jobId, text, job) => {
				onSink();
				return sink(jobId, text, job);
			},
			options,
		),
	);
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: OWNER,
		asyncJobManager: manager,
	});
	return {
		session,
		mock,
		async dispose(): Promise<void> {
			await session.dispose();
			authStorage.close();
		},
	};
}

interface RouteRow {
	route: string;
	/** The manager's method the route takes the result through. */
	api: ResultApi;
	/** The manager the row runs on, when not the default one. */
	options?: AsyncJobManagerOptions;
	/** Settles a job, runs the route over it, and returns the census and what the route handed over or showed. */
	drive(manager: AsyncJobManager): Promise<{ census: ResultCensus; shown: string }>;
}

const ROUTES: RouteRow[] = [
	{
		route: "wait",
		api: "claimResult",
		async drive(manager) {
			const job = startJob(manager, "bash", { id: "census-wait" });
			await job.settled;
			const shown = await job.census.during(async () =>
				textOf(await new WaitTool(toolSession(manager)).execute("census-wait", {})),
			);
			return { census: job.census, shown };
		},
	},
	{
		route: "a kill",
		api: "claimResult",
		async drive(manager) {
			const job = startJob(manager, "bash", { id: "census-kill" });
			await job.settled;
			const shown = await job.census.during(async () =>
				textOf(await executeCancel(toolSession(manager), manager, OWNER, [job.id])),
			);
			return { census: job.census, shown };
		},
	},
	{
		route: "the session's delivery as its yield queue injects it",
		api: "claimResult",
		async drive(manager) {
			let census: ResultCensus | undefined;
			AsyncJobManager.setInstance(manager);
			const owner = await ownerSession(manager, () => census?.open());
			try {
				const job = startJob(manager, "bash", { id: "census-delivery" });
				census = job.census;
				await job.settled;
				await withTimeout(owner.session.settleAsyncWork(), 10_000, "the owner's session did not settle");
				job.census.close();
				return { census: job.census, shown: JSON.stringify(owner.mock.calls.map(call => call.context.messages)) };
			} finally {
				await owner.dispose();
				AsyncJobManager.resetForTests();
			}
		},
	},
	{
		// Retention drops the row as the job settles, right after its delivery queued: the delivery keeps the row's
		// result, and the injection takes it through the claim on that registration, never from a copy of the row.
		route: "the session's delivery of a result whose row retention evicted",
		api: "claimResult",
		options: { retentionMs: 0 },
		async drive(manager) {
			let census: ResultCensus | undefined;
			AsyncJobManager.setInstance(manager);
			const owner = await ownerSession(manager, () => census?.open());
			try {
				const job = startJob(manager, "bash", { id: "census-evicted-delivery" });
				census = job.census;
				await job.settled;
				expect(manager.getJob(job.id)).toBeUndefined();
				await withTimeout(owner.session.settleAsyncWork(), 10_000, "the owner's session did not settle");
				job.census.close();
				return { census: job.census, shown: JSON.stringify(owner.mock.calls.map(call => call.context.messages)) };
			} finally {
				await owner.dispose();
				AsyncJobManager.resetForTests();
			}
		},
	},
	{
		route: "the marked owner report",
		api: "claimResult",
		async drive(manager) {
			// Bound to no conversation, the job's own dead-lettered delivery sends no report; the row keeps its result.
			const job = startJob(manager, "bash", { id: "census-report" });
			await job.settled;
			const sent = Promise.withResolvers<IrcSend>();
			vi.spyOn(IrcBus.global(), "send").mockImplementation(async message => {
				sent.resolve(message);
				return { to: message.to, outcome: "injected" as const };
			});
			// The report settles its claim once its send is answered: the route's last step.
			const settled = Promise.withResolvers<boolean>();
			const settle = manager.settleResultClaim.bind(manager);
			vi.spyOn(manager, "settleResultClaim").mockImplementation((ref, delivered) => {
				settle(ref, delivered);
				settled.resolve(delivered);
			});
			const shown = await job.census.during(async () => {
				reportUndeliveredOwnerResult(
					{
						id: job.id,
						registration: job.row.registration,
						ownerId: OWNER,
						ownerInstanceId: "census-instance",
						agentId: "CensusAgent",
					},
					manager,
				);
				const message = await withTimeout(sent.promise, 5_000, "the marked owner report was not sent");
				expect(await withTimeout(settled.promise, 5_000, "the report did not settle its claim")).toBe(true);
				return message.body;
			});
			return { census: job.census, shown };
		},
	},
	{
		route: "proc://<id>",
		api: "inspectResult",
		async drive(manager) {
			const job = startJob(manager, "bash", { id: "census-proc" });
			await job.settled;
			const shown = await job.census.during(async () => {
				const resource = await new ProcProtocolHandler().resolve(parseInternalUrl(`proc://${job.id}`), {
					session: toolSession(manager),
				});
				return resource.content;
			});
			return { census: job.census, shown };
		},
	},
	{
		route: "the jobs sheet",
		api: "inspectResult",
		async drive(manager) {
			const job = startJob(manager, "bash", { id: "census-sheet" });
			await job.settled;
			const shown = await job.census.during(
				async () => inspectAsyncJob(manager, OWNER, job.id, ANY_VIEWER)?.output ?? "",
			);
			return { census: job.census, shown };
		},
	},
	{
		route: "an eval cell's wait()",
		api: "claimResult",
		async drive(manager) {
			const job = startJob(manager, "task", { id: "census-eval", agentId: "CensusAgent" });
			await job.settled;
			const shown = await job.census.during(async () =>
				JSON.stringify(
					await runEvalWait({ items: [{ kind: "agent", id: job.id }] }, { session: toolSession(manager) }),
				),
			);
			return { census: job.census, shown };
		},
	},
	{
		route: "vibe_wait",
		api: "claimResult",
		async drive(manager) {
			const job = startJob(manager, "task", { id: "census-vibe" });
			await job.settled;
			VibeSessionRegistry.global().registerRecordForTests({ id: WORKER, ownerId: OWNER, jobId: job.id });
			const shown = await job.census.during(async () =>
				textOf(await new VibeWaitTool(toolSession(manager)).execute("census-vibe", { sessions: [WORKER] })),
			);
			return { census: job.census, shown };
		},
	},
];

it.each(ROUTES.map(row => [row.route, row] as const))(
	"%s reads a settled job's result only inside the job manager's claim or inspection",
	async (_route, row) => {
		const manager = new AsyncJobManager(row.options ?? {});
		try {
			const { census, shown } = await row.drive(manager);
			expect({
				handedOver: shown.includes(MARKER),
				census: census.reads.length > 0 ? "saw reads" : "UNKNOWN: the route read nothing",
				apis: [...census.apis],
				stray: census
					.stray()
					.map(read => `read ${read.api ? `during ${read.api}` : "outside them"} by ${read.reader}`),
			}).toEqual({ handedOver: true, census: "saw reads", apis: [row.api], stray: [] });
		} finally {
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);

it("reports a read of the row's result the manager made outside its claim and its inspection", async () => {
	// Control: if the census accepted any read, every row above would pass whatever its route read. A work pool's
	// `consumeJobResults` takes the claim on results its caller hands over itself, and reads whether the row holds one
	// with neither `claimResult` nor `inspectResult` running.
	const manager = new AsyncJobManager({});
	try {
		const job = startJob(manager, "bash", { id: "census-control" });
		await job.settled;
		const shown = await job.census.during(async () => {
			const inspected = inspectAsyncJob(manager, OWNER, job.id, ANY_VIEWER)?.output ?? "";
			manager.consumeJobResults([job.id]);
			return inspected;
		});
		expect({
			handedOver: shown.includes(MARKER),
			stray: job.census
				.stray()
				.map(read => `${read.api ?? "outside"} ${read.reader.replace(/^at (?:async )?(\S+) .*$/, "$1")}`),
		}).toEqual({ handedOver: true, stray: ["outside #resultRefusal"] });
	} finally {
		await manager.dispose({ timeoutMs: 1_000 });
	}
});

it("keeps a settled job's result off its row: the row, a spread of it and its JSON hold none of it", async () => {
	const manager = new AsyncJobManager({});
	try {
		const job = startJob(manager, "bash", { id: "census-copy" });
		await job.settled;
		/** Whether `value` is the result's text or structured output, or holds one within a few levels. */
		const holdsResult = (value: unknown, depth: number): boolean =>
			value === MARKER ||
			value === STRUCTURED ||
			(depth > 0 &&
				typeof value === "object" &&
				value !== null &&
				!(value instanceof AbortController) &&
				!(value instanceof Promise) &&
				Reflect.ownKeys(value).some(key => holdsResult(Reflect.get(value, key), depth - 1)));
		const copy = { ...job.row };
		expect({
			row: Reflect.ownKeys(job.row).filter(key => holdsResult(Reflect.get(job.row, key), 3)),
			spread: Reflect.ownKeys(copy).filter(key => holdsResult(Reflect.get(copy, key), 3)),
			json: JSON.stringify(job.row).includes(MARKER),
			// A descriptor read by the old field names (round 9's escape) finds no property: the row has none.
			descriptors: ["resultText", "errorText", "structured"].map(
				key => Object.getOwnPropertyDescriptor(job.row, key)?.value,
			),
			// The result is there, for the manager's claim or inspection.
			inspected: inspectAsyncJob(manager, OWNER, job.id, ANY_VIEWER)?.output?.includes(MARKER),
		}).toEqual({ row: [], spread: [], json: false, descriptors: [undefined, undefined, undefined], inspected: true });
	} finally {
		await manager.dispose({ timeoutMs: 1_000 });
	}
});
