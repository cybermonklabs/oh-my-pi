import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	type AgentToolCall,
	type AgentTool,
	type SpeculativeLaunchAuthorizer,
	validateAgentToolArguments,
} from "@oh-my-pi/pi-agent-core";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSpeculativeToolExecutionConfig } from "@oh-my-pi/pi-coding-agent/speculation/host";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { BatchArgsScanner, type TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { mockDiscovery, taskResult, taskSession, testAgent, useJobManagers } from "../helpers/Ucodingagen10";
import { fakeSession, mockCreateAgentSession } from "../helpers/ucodingagen9";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";

const authorizer: SpeculativeLaunchAuthorizer = {
	authorizeLaunch: async () => ({ allowed: true }),
};

/** Observable lifecycle of one mocked subagent run, keyed by agent id. */
interface SpawnEvents {
	started: PromiseWithResolvers<void>;
	aborted: PromiseWithResolvers<void>;
	release: PromiseWithResolvers<void>;
}

const args = {
	context: "ctx",
	tasks: [
		{ name: "Alpha", agent: "task", task: "Do A." },
		{ name: "Beta", agent: "task", task: "Do B." },
	],
};
const json = JSON.stringify(args);
/** Streamed through Alpha's closing brace, mid-way into Beta. */
const alphaClosed = json.slice(0, json.indexOf('{"name":"Beta"') + 10);
const toolCall: AgentToolCall = { type: "toolCall", id: "tc-spec", name: "task", arguments: {} };

describe("BatchArgsScanner", () => {
	it("surfaces items only once their object closes, ignoring braces inside strings", () => {
		const raw =
			'{"context":"shared }\\" ctx","tasks":[{"name":"A","task":"use {x} and \\"}\\""},{"name":"B","task":"b"}]}';
		const scanner = new BatchArgsScanner();
		const seen: number[] = [];
		for (let end = 1; end <= raw.length; end++) {
			scanner.feed(raw.slice(0, end));
			seen.push(scanner.items.length);
		}

		expect(scanner.context).toBe('shared }" ctx');
		expect(scanner.items).toEqual([
			{ name: "A", task: 'use {x} and "}"' },
			{ name: "B", task: "b" },
		]);
		// Each item appears exactly at the byte that closes it.
		expect(seen.indexOf(1)).toBe(raw.indexOf('"},{"name":"B"') + 1);
		expect(seen.indexOf(2)).toBe(raw.length - 3);
	});

	it("scans appended deltas exactly like the growing buffer they add up to", () => {
		const raw =
			'{"context":"shared }\\" ctx","tasks":[{"name":"A","task":"use {x} and \\"}\\""},{"name":"B","task":"b"}]}';
		for (const size of [1, 3, 7]) {
			const fed = new BatchArgsScanner();
			const appended = new BatchArgsScanner();
			for (let start = 0; start < raw.length; start += size) {
				fed.feed(raw.slice(0, start + size));
				appended.append(raw.slice(start, start + size));
				expect([appended.context, appended.items, appended.itemsOpened]).toEqual([
					fed.context,
					fed.items,
					fed.itemsOpened,
				]);
			}
		}
	});
});

describe("task speculative launch", () => {
	const spawns = new Map<string, SpawnEvents>();
	const startedIds = new Set<string>();
	const spawn = (id: string): SpawnEvents => {
		let events = spawns.get(id);
		if (!events) {
			events = {
				started: Promise.withResolvers<void>(),
				aborted: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
			};
			spawns.set(id, events);
		}
		return events;
	};

	async function openSession(
		extraSettings: Record<string, unknown> = {},
	): Promise<{ tool: TaskTool; manager: AsyncJobManager; session: TaskLaunchSession }> {
		const manager = createManager();
		const tool = await TaskTool.create(
			taskSession(
<<<<<<< HEAD
				{ "task.batch": true },
||||||| 571236a1085b
				{ "async.enabled": true, "task.batch": true },
=======
				{ "async.enabled": true, "task.batch": true, ...extraSettings },
>>>>>>> 899836acd5f0
				{
					asyncJobManager: manager,
					getAgentId: () => null,
				},
			),
		);
		const session = await tool.speculation.stream.open({ coordinator: authorizer, parentToolCallId: toolCall.id });
		if (!session) throw new Error("expected a task launch session");
		return { tool, manager, session: session as TaskLaunchSession };
	}

	beforeEach(() => {
		mockDiscovery([testAgent()]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			const events = spawn(id);
			startedIds.add(id);
			options.signal?.addEventListener(
				"abort",
				() => {
					events.aborted.resolve();
					events.release.resolve();
				},
				{ once: true },
			);
			events.started.resolve();
			await events.release.promise;
			return taskResult(id);
		});
	});

	afterEach(() => {
		for (const events of spawns.values()) events.release.resolve();
		spawns.clear();
		startedIds.clear();
	});

	const createManager = useJobManagers();

	it("starts each item as it closes and dispatch adopts the running agents", async () => {
		const { tool, manager, session } = await openSession();

		session.update(toolCall, alphaClosed);
		await spawn("Alpha").started.promise;
		expect(startedIds.has("Beta")).toBe(false);

		session.finalize({ toolCall, args });
		await spawn("Beta").started.promise;

		const result = await tool.execute(toolCall.id, args);

		expect(executorModule.runSubprocess).toHaveBeenCalledTimes(2);
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		spawn("Alpha").release.resolve();
		spawn("Beta").release.resolve();
		await manager.getJob("Alpha")!.promise;
		await manager.getJob("Beta")!.promise;
		expect(manager.getJob("Alpha")!.status).toBe("completed");
		expect(manager.getJob("Beta")!.status).toBe("completed");
	});

	it("adopts an empty model placeholder without changing the submitted arguments", async () => {
		const { tool, manager, session } = await openSession();
		const submitted = {
			context: "ctx",
			tasks: [{ name: "Alpha", agent: "task", task: "Do A.", model: [] as string[] }],
		};
		const original = structuredClone(submitted);
		session.update(toolCall, JSON.stringify(submitted));
		await spawn("Alpha").started.promise;
		session.finalize({ toolCall, args: submitted });
		const result = await tool.execute(toolCall.id, submitted);
		expect(executorModule.runSubprocess).toHaveBeenCalledTimes(1);
		expect(submitted).toEqual(original);
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha"]);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")!.promise;
		expect(manager.getJob("Alpha")!.status).toBe("completed");
	});

	it.each([
		{
			label: "contains duplicate names",
			tasks: [
				{ name: "Alpha", task: "Do A." },
				{ name: "alpha", task: "dup" },
			],
		},
		{ label: "changes after launch", tasks: [{ ...args.tasks[0], task: "Do something else." }, args.tasks[1]] },
	])("aborts started agents when the final call $label", async ({ label, tasks }) => {
		const { session } = await openSession();
		session.update(toolCall, alphaClosed);
		await spawn("Alpha").started.promise;
		const finalArgs = { ...args, tasks };
		if (label === "changes after launch") expect(session.matchesFinalArgs(finalArgs)).toBe(false);
		session.finalize({ toolCall, args: finalArgs });

		await spawn("Alpha").aborted.promise;
		expect([...startedIds]).toEqual(["Alpha"]);
	});
	// A duplicate is invisible in `runSubprocess` call counts read at the moment `tool.execute`
	// returns: for an async batch it returns once the jobs are registered, before any *replacement*
	// run has reached the mocked executor. Both signals these tests use are settled by then — a
	// discarded child's replacement is announced in `progress` and registered as a job under
	// `<name>-2` — so they catch it without waiting on wall-clock time.
	function duplicateJobs(manager: AsyncJobManager, names: readonly string[]): string[] {
		return names.filter(name => manager.getJob(`${name}-2`) !== undefined);
	}

	// A placeholder is `model: ""` and the other fields a model fills in with nothing. Shared
	// validation leaves such a call byte-identical, so the launcher planning from the raw streamed
	// arguments and dispatch planning from the validated ones derive the same spawn and the started
	// child is adopted. (`outputSchema: null` is deliberately *not* in this fixture: validation does
	// discard it, which splits the two plans — that is the pre-existing route pinned further down,
	// not something a placeholder causes.)
	it("adopts a speculatively launched item whose fields are only placeholders, running it once", async () => {
		const placeholders = {
			context: "ctx",
			tasks: [{ name: "Alpha", agent: "task", solutionSpace: "one way", task: "Do A.", model: "" }],
		};
		const raw = JSON.stringify(placeholders);
		const { tool, manager, session } = await openSession();

		session.update(toolCall, raw.slice(0, raw.indexOf("}]") + 1));
		await spawn("Alpha").started.promise;

		session.finalize({ toolCall, args: placeholders });
		const validated = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: toolCall.id,
			name: tool.name,
			arguments: placeholders,
		});
		const result = await tool.execute(toolCall.id, validated as TaskParams);

		expect(result.isError).toBeFalsy();
		// The adopted child, not a replacement: a discarded Alpha would be reported as `Alpha-2`.
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha"]);
		expect(duplicateJobs(manager, ["Alpha"])).toEqual([]);
		expect([...startedIds]).toEqual(["Alpha"]);
	});

	// Regression: the launcher's `spawns` returning `undefined` means "this call is invalid", and at
	// finalize the session discards every run it already started. A later item carrying a placeholder
	// must not make the whole call look invalid: an earlier, ordinary item has already started, and
	// discarding it makes dispatch run it a second time — work already performed, done twice.
	it("keeps an already-launched item when a later item in the same batch carries a placeholder", async () => {
		const mixed = {
			context: "ctx",
			tasks: [
				{ name: "Alpha", agent: "task", solutionSpace: "one way", task: "Do A." },
				{ name: "Beta", agent: "task", solutionSpace: "one way", task: "Do B.", model: "" },
			],
		};
		const raw = JSON.stringify(mixed);
		const { tool, manager, session } = await openSession();

		session.update(toolCall, raw.slice(0, raw.indexOf('{"name":"Beta"') + 10));
		await spawn("Alpha").started.promise;
		expect(startedIds.has("Beta")).toBe(false);

		session.finalize({ toolCall, args: mixed });
		await spawn("Beta").started.promise;
		const validated = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: toolCall.id,
			name: tool.name,
			arguments: mixed,
		});
		const result = await tool.execute(toolCall.id, validated as TaskParams);

		expect(result.isError).toBeFalsy();
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		expect(duplicateJobs(manager, ["Alpha", "Beta"])).toEqual([]);
		expect([...startedIds].sort()).toEqual(["Alpha", "Beta"]);
	});

	it.each([
		{ stepsEnabled: false, work: { task: "Do B.", steps: [] } },
		{ stepsEnabled: true, work: { task: "", steps: ["Do B."] } },
	])("adopts a blank unadvertised work field with task.steps=$stepsEnabled", async ({ stepsEnabled, work }) => {
		const submitted = {
			context: "ctx",
			tasks: [
				{
					name: "Alpha",
					agent: "task",
					solutionSpace: "one way",
					...(stepsEnabled ? { steps: ["Do A."] } : { task: "Do A." }),
				},
				{ name: "Beta", agent: "task", solutionSpace: "one way", model: "", outputSchema: "  ", ...work },
			],
		};
		const raw = JSON.stringify(submitted);
		const { tool, manager, session } = await openSession({
			"task.steps": stepsEnabled,
			"task.structured": true,
		});

		session.update(toolCall, raw.slice(0, raw.indexOf('{"name":"Beta"') + 10));
		await spawn("Alpha").started.promise;
		session.update(toolCall, raw);
		session.finalize({ toolCall, args: submitted });
		const validated = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: toolCall.id,
			name: tool.name,
			arguments: submitted,
		});
		const result = await tool.execute(toolCall.id, validated as TaskParams);
		await spawn("Beta").started.promise;

		expect(result.isError).toBeFalsy();
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		expect(duplicateJobs(manager, ["Alpha", "Beta"])).toEqual([]);
		expect([...startedIds]).toEqual(["Alpha", "Beta"]);
		spawn("Alpha").release.resolve();
		spawn("Beta").release.resolve();
		await manager.getJob("Alpha")!.promise;
		await manager.getJob("Beta")!.promise;
	});

	it.each([
		{ stepsEnabled: true, work: { task: "Do B.", steps: [] }, refusal: /invalid `steps`/i },
		{ stepsEnabled: false, work: { task: "", steps: ["Do B."] }, refusal: /missing `task`/i },
	])(
		"does not start an item whose advertised work is blank (task.steps=$stepsEnabled)",
		async ({ stepsEnabled, work, refusal }) => {
			const submitted = {
				context: "ctx",
				tasks: [
					{
						name: "Alpha",
						agent: "task",
						solutionSpace: "one way",
						...(stepsEnabled ? { steps: ["Do A."] } : { task: "Do A." }),
					},
					{ name: "Beta", agent: "task", solutionSpace: "one way", ...work },
				],
			};
			const raw = JSON.stringify(submitted);
			const { tool, manager, session } = await openSession({ "task.steps": stepsEnabled });

			session.update(toolCall, raw.slice(0, raw.indexOf('{"name":"Beta"') + 10));
			await spawn("Alpha").started.promise;
			session.update(toolCall, raw);
			session.finalize({ toolCall, args: submitted });
			// Finalization discards Alpha when the raw work fields conflict. If planning instead
			// drops the advertised field, Beta starts before dispatch can refuse the validated call.
			// Either event settles this boundary without a delay or a test-only launch-queue API.
			const outcome = await Promise.race([
				spawn("Alpha").aborted.promise.then(() => "discarded"),
				spawn("Beta").started.promise.then(() => "started"),
			]);
			const validated = validateAgentToolArguments(tool as unknown as AgentTool, {
				type: "toolCall",
				id: toolCall.id,
				name: tool.name,
				arguments: submitted,
			});
			const result = await tool.execute(toolCall.id, validated as TaskParams);

			expect(result.isError).toBe(true);
			expect(result.content.find(part => part.type === "text")?.text).toMatch(refusal);
			expect(outcome).toBe("discarded");
			expect([...startedIds]).toEqual(["Alpha"]);
			expect(manager.getJob("Beta")).toBeUndefined();
		},
	);

	// PRE-EXISTING ROUTE, pinned so a fix flips this test rather than going unnoticed. Reproduces at
	// the inherited head `d6358699c872` with no placeholder in the call, and this change neither
	// opens nor closes it.
	//
	// Shared validation discards an optional field holding `null`, and the spawn carries
	// `outputSchema` by presence, so the launcher — which plans from the raw streamed arguments, as it
	// does on `main` — derives a plan one key larger than dispatch's. Reconciliation discards the
	// started child and dispatch runs the replacement as `Alpha-2`.
	//
	// Normalizing the launcher's arguments to what dispatch will see was tried and reverted: it closes
	// this case and opens a worse one, because validating a prefix that is schema-valid on its own
	// disagrees with a finished call whose lenient path fell back to raw, cancelling a child that had
	// already been adopted. That route would have been *this change's*, which is why it is not here.
	it("re-runs an item whose outputSchema is null, which this change does not address", async () => {
		const withNull = {
			context: "ctx",
			tasks: [
				{ name: "Alpha", agent: "task", solutionSpace: "one way", task: "Do A.", outputSchema: null },
				{ name: "Beta", agent: "task", solutionSpace: "one way", task: "Do B." },
			],
		};
		const raw = JSON.stringify(withNull);
		const { tool, manager, session } = await openSession();

		session.update(toolCall, raw.slice(0, raw.indexOf('{"name":"Beta"') + 10));
		await spawn("Alpha").started.promise;

		session.finalize({ toolCall, args: withNull });
		await spawn("Beta").started.promise;
		const validated = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: toolCall.id,
			name: tool.name,
			arguments: withNull,
		});
		const result = await tool.execute(toolCall.id, validated as TaskParams);

		expect(result.isError).toBeFalsy();
		// The route: Alpha is announced as its replacement, and a duplicate job exists for it.
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha-2", "Beta"]);
		expect(duplicateJobs(manager, ["Alpha", "Beta"])).toEqual(["Alpha"]);
	});

	// `TaskLaunchSession.update` does not plan from the call, it rebuilds one as `{ context, tasks }`,
	// so every top-level key is invisible to it: a value read from the top level on a batch call is
	// one the launcher's plan could never have, and the started child was discarded and re-run as
	// `Alpha-2`. The flag is refused on a batch call now, so both sides refuse and nothing launches.
	it.each([[false], [true]] as const)(
		"refuses a batch call carrying a top-level isolated %s, launching nothing",
		async isolated => {
			const call = {
				context: "ctx",
				isolated,
				tasks: [
					{ name: "Alpha", agent: "task", solutionSpace: "one way", task: "Do A." },
					{ name: "Beta", agent: "task", solutionSpace: "one way", task: "Do B." },
				],
			};
			const raw = JSON.stringify(call);
			const { tool, session } = await openSession();

			session.update(toolCall, raw.slice(0, raw.indexOf('{"name":"Beta"') + 10));
			session.finalize({ toolCall, args: call });
			const result = await tool.execute(toolCall.id, call as TaskParams);

			expect(result.isError).toBe(true);
			expect(result.content.find(part => part.type === "text")?.text).toContain(
				"Top-level `isolated` is not part of the batch shape",
			);
			expect([...startedIds]).toEqual([]);
		},
	);

	// The case that decided `asDispatched` had to go, kept as the guard against reintroducing it.
	//
	// Validation is whole-call and all-or-nothing, and its lenient path falls back to the raw
	// arguments when the call fails the schema. Beta here has no `solutionSpace` — required by the
	// wire schema, not by the runtime — so the finished call is dispatched from the raw arguments.
	// The launcher plans from the raw arguments too, so both sides see Alpha's `outputSchema: null`
	// and the started child is adopted. Normalizing the launcher's arguments breaks exactly this: a
	// prefix that is schema-valid on its own validates, loses the `null`, and no longer matches the
	// finished call, so an already-adopted Alpha is cancelled and re-run as `Alpha-2`.
	it("keeps an adopted item when a later one sends the finished call down the lenient path", async () => {
		const lenient = {
			context: "ctx",
			tasks: [
				{ name: "Alpha", agent: "task", solutionSpace: "one way", task: "Do A.", outputSchema: null },
				{ name: "Beta", agent: "task", task: "Do B." },
			],
		};
		const raw = JSON.stringify(lenient);
		const { tool, manager, session } = await openSession();

		session.update(toolCall, raw.slice(0, raw.indexOf('{"name":"Beta"') + 10));
		await spawn("Alpha").started.promise;

		session.finalize({ toolCall, args: lenient });
		const validated = validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: toolCall.id,
			name: tool.name,
			arguments: lenient,
		});
		const result = await tool.execute(toolCall.id, validated as TaskParams);

		expect(result.isError).toBeFalsy();
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		expect(duplicateJobs(manager, ["Alpha", "Beta"])).toEqual([]);
	});
});

describe("discarded speculative launch", () => {
	const createManager = useJobManagers();
	beforeEach(() => mockDiscovery([testAgent()]));

	// #22001: an agent aborted mid-turn because its call changed after launch
	// has no job and no call result, so nothing ever reports it. It must end
	// killed, not idle → parked as a resumable child that never reported back.
	it("kills the agent it started instead of leaving it resumable", async () => {
		const manager = createManager();
		const tool = await TaskTool.create(
			taskSession(
				{ "task.batch": true },
				{
					asyncJobManager: manager,
					getAgentId: () => "Main",
					agentRegistry: AgentRegistry.global(),
					agentLifecycle: () => AgentLifecycleManager.global(),
				},
			),
		);
		const session = (await tool.speculation.stream.open({
			coordinator: authorizer,
			parentToolCallId: toolCall.id,
		})) as TaskLaunchSession;

		const reading = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const fake = fakeSession({
			onPrompt: async child => {
				child.say({
					role: "assistant",
					content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src" } }],
					stopReason: "toolUse",
				});
				reading.resolve();
				await aborted.promise;
			},
			onAbort: () => aborted.resolve(),
			extra: { model: { api: "anthropic-messages" } },
		});
		mockCreateAgentSession(() => {
			AgentRegistry.global().register({
				id: "Alpha",
				displayName: "Alpha",
				kind: "sub",
				parentId: "Main",
				session: fake.session,
				status: "running",
			});
			return fake.session;
		});
		const killed = Promise.withResolvers<void>();
		AgentRegistry.global().onChange(event => {
			if (event.ref.id === "Alpha" && event.ref.status === "aborted") killed.resolve();
		});

		session.update(toolCall, alphaClosed);
		await reading.promise;
		session.finalize({
			toolCall,
			args: { ...args, tasks: [{ ...args.tasks[0], task: "Do something else." }, args.tasks[1]] },
		});
		await killed.promise;

		expect(AgentRegistry.global().get("Alpha")?.session).toBeFalsy();
		expect(AgentLifecycleManager.global().has("Alpha")).toBe(false);
		expect(fake.disposes).toBe(1);
	});
});

describe("speculative launch authorization", () => {
	it("allows launches only under auto-allow approval without lifecycle handlers", async () => {
		const launch = { tool: { name: "task", approval: "exec" as const }, toolCall, args: { context: "ctx" } };
		const authorize = (approvalMode: string, handler?: string) => {
			const settings = Settings.isolated({ "tools.approvalMode": approvalMode });
			const session = {
				cwd: "/tmp",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
			};
			return createSpeculativeToolExecutionConfig(settings, session, {
				hasHandlers: event => event === handler,
			}).host?.authorizeLaunch(launch);
		};

		expect(await authorize("yolo")).toMatchObject({ allowed: true });
		expect(await authorize("yolo", "tool_call")).toMatchObject({ allowed: false });
		expect(await authorize("yolo", "tool_call_final")).toMatchObject({ allowed: false });
		expect(await authorize("always-ask")).toMatchObject({ allowed: false });
	});
});
