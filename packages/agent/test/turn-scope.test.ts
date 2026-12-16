import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	type AgentEvent,
	type AgentLoopConfig,
	type AgentMessage,
	type AgentTool,
	agentLoop,
	agentLoopContinue,
	bindTurnScope,
	currentToolExecution,
	eventTurnContext,
} from "@oh-my-pi/pi-agent-core";
import type { DispatchHold, Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage } from "./helpers";

/**
 * An owner that keeps one async context per turn (`Agent.turnScope`) gives every piece of a turn that context:
 * the model send, the tool, every loop callback (whatever its name, so one added later too) and every event the
 * turn emits. No run-wide context is set here (`runScope`), so anything left unbound sees none and fails.
 */
interface TurnContext {
	turn: number;
}

describe("bindTurnScope", () => {
	it("runs every function the config holds in its turnScope, a callback no list names included", async () => {
		const storage = new AsyncLocalStorage<TurnContext>();
		const turn: TurnContext = { turn: 1 };
		const seen: Record<string, TurnContext | undefined> = {};
		const config = {
			model: { id: "m" },
			turnScope: <T>(fn: () => T): T => storage.run(turn, fn),
			beforeToolCall: async () => {
				seen.beforeToolCall = storage.getStore();
			},
			getToolChoice: () => {
				seen.getToolChoice = storage.getStore();
				return "auto";
			},
			someFutureHook(this: { model: { id: string } }) {
				seen.someFutureHook = storage.getStore();
				return this.model.id;
			},
		} as unknown as AgentLoopConfig & { someFutureHook(): string };

		const view = bindTurnScope(config) as typeof config;
		await view.beforeToolCall?.({} as never, undefined);
		expect(view.getToolChoice?.()).toBe("auto");
		expect(view.someFutureHook()).toBe("m");

		expect(seen).toEqual({ beforeToolCall: turn, getToolChoice: turn, someFutureHook: turn });
		expect((view as { model: unknown }).model).toBe(config.model);
	});

	it("leaves the caller's config as it is: its functions, its keys, and a frozen config", () => {
		const beforeToolCall = async () => undefined;
		const config = Object.freeze({
			turnScope: <T>(fn: () => T): T => fn(),
			beforeToolCall,
		}) as unknown as AgentLoopConfig;

		const view = bindTurnScope(config);

		expect(config.beforeToolCall).toBe(beforeToolCall);
		expect(Object.keys(config)).toEqual(["turnScope", "beforeToolCall"]);
		expect(Object.keys(view)).toEqual(["turnScope", "beforeToolCall"]);
		// Each read of one callback is the same function, so a caller comparing them sees one value.
		expect(view.beforeToolCall).toBe(view.beforeToolCall);
	});

	it("calls a callback with the receiver its caller used", () => {
		const receivers: unknown[] = [];
		const config = {
			turnScope: <T>(fn: () => T): T => fn(),
			onPauseChange(this: unknown) {
				receivers.push(this);
			},
		} as unknown as AgentLoopConfig;
		const view = bindTurnScope(config);
		const other = { other: true };

		view.onPauseChange?.(true);
		view.onPauseChange?.call(other, true);
		const { onPauseChange } = view;
		onPauseChange?.(true);

		expect(receivers).toEqual([config, other, undefined]);
	});

	it("reads turnScope when a callback is called, and calls it directly when none is set", () => {
		let scoped = 0;
		const config = { onPauseChange: () => {} } as unknown as AgentLoopConfig;
		const view = bindTurnScope(config);

		view.onPauseChange?.(true);
		expect(scoped).toBe(0);
		config.turnScope = <T>(fn: () => T): T => {
			scoped++;
			return fn();
		};
		view.onPauseChange?.(true);
		expect(scoped).toBe(1);
	});

	// A config function is the same function through the view, other than running in the turn's scope: its own
	// properties (a dispatch hold's `isClosed`, any other) read through, live.
	it("keeps a config function's own properties, live, a dispatch hold's isClosed included", () => {
		let closed = false;
		const hold: DispatchHold = async () => {};
		hold.isClosed = () => closed;
		const onPauseChange = Object.assign(() => {}, { label: "first" });
		const config = {
			turnScope: <T>(fn: () => T): T => fn(),
			beforeDispatch: hold,
			onPauseChange,
		} as unknown as AgentLoopConfig;
		const view = bindTurnScope(config);

		expect(view.beforeDispatch?.isClosed?.()).toBe(false);
		closed = true;
		expect(view.beforeDispatch?.isClosed?.()).toBe(true);
		expect((view.onPauseChange as unknown as { label: string }).label).toBe("first");
		onPauseChange.label = "second";
		expect((view.onPauseChange as unknown as { label: string }).label).toBe("second");
		expect("isClosed" in (view.beforeDispatch as object)).toBe(true);
	});

	// A `turnScope` that is a method of the config (a class reading its private state) is called as one.
	it("calls turnScope with the config as its receiver", () => {
		const storage = new AsyncLocalStorage<TurnContext>();
		class OwnerConfig {
			readonly #turn: TurnContext = { turn: 7 };
			seen: number | undefined;
			turnScope<T>(fn: () => T): T {
				return storage.run(this.#turn, fn);
			}
			onPauseChange(): void {
				this.seen = storage.getStore()?.turn;
			}
		}
		const config = new OwnerConfig();
		const view = bindTurnScope(config as unknown as AgentLoopConfig);

		view.onPauseChange?.(true);
		expect(config.seen).toBe(7);
		const turnScope = view.turnScope;
		expect(turnScope?.(() => storage.getStore()?.turn)).toBe(7);
	});

	// The view holds no property of its own: a property it cannot report as the config has it (one defined
	// non-configurable) is refused before the config is touched, and a frozen config reads through cleanly.
	it("refuses a non-configurable definition without changing the config, and reads a frozen config cleanly", () => {
		const config = { turnScope: <T>(fn: () => T): T => fn() } as unknown as AgentLoopConfig;
		const view = bindTurnScope(config);

		expect(() => Object.defineProperty(view, "pinned", { value: 1, configurable: false })).toThrow(TypeError);
		expect(Object.hasOwn(config, "pinned")).toBe(false);
		Object.defineProperty(view, "loose", { value: 2, configurable: true, writable: true, enumerable: true });
		expect((config as unknown as { loose: number }).loose).toBe(2);

		const frozen = Object.freeze({ turnScope: <T>(fn: () => T): T => fn(), onPauseChange: () => {} });
		const frozenView = bindTurnScope(frozen as unknown as AgentLoopConfig);
		expect(Object.keys(frozenView)).toEqual(["turnScope", "onPauseChange"]);
		expect("onPauseChange" in frozenView).toBe(true);
		expect(typeof Object.getOwnPropertyDescriptor(frozenView, "onPauseChange")?.value).toBe("function");
	});
});

/**
 * The loop reads its config through {@link bindTurnScope}'s view for the whole run: a callback the owner sets or
 * replaces after the loop started, an inherited one, and a frozen config all run in the turn's scope, and a
 * replaced `turnScope` takes effect at the next call. Turn 1 and turn 2 each call the `probe` tool; turn 3 answers.
 */
describe("the agent loop's turn scope", () => {
	function identityConverter(messages: AgentMessage[]): Message[] {
		return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
	}

	async function run(
		makeConfig: (fields: {
			model: AgentLoopConfig["model"];
			convertToLlm: AgentLoopConfig["convertToLlm"];
			turnScope: NonNullable<AgentLoopConfig["turnScope"]>;
			onTurnEnd: NonNullable<AgentLoopConfig["onTurnEnd"]>;
			beforeToolCall: NonNullable<AgentLoopConfig["beforeToolCall"]>;
		}) => AgentLoopConfig,
		duringFirstTool?: (config: AgentLoopConfig, helpers: { storage: AsyncLocalStorage<TurnContext> }) => void,
	) {
		const storage = new AsyncLocalStorage<TurnContext>();
		let current: TurnContext = { turn: 1 };
		const seen: Array<number | undefined> = [];
		const call = (id: string) => ({ content: [{ type: "toolCall" as const, id, name: "probe", arguments: {} }] });
		const mock = createMockModel({ responses: [call("t1"), call("t2"), { content: ["done"] }] });
		const config = makeConfig({
			model: mock.model,
			convertToLlm: identityConverter,
			turnScope: fn => storage.run(current, fn),
			onTurnEnd: () => {
				current = { turn: current.turn + 1 };
			},
			beforeToolCall: async () => {
				seen.push(storage.getStore()?.turn);
				return undefined;
			},
		});
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe",
			parameters: type({}),
			async execute() {
				if (current.turn === 1) duringFirstTool?.(config, { storage });
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const context = { systemPrompt: ["Test"], messages: [], tools: [tool] };
		await agentLoop(
			[{ role: "user", content: "go", timestamp: 0 }],
			context,
			config,
			undefined,
			mock.stream,
		).result();
		return { seen, storage, config };
	}

	it("runs a callback the owner replaces after the loop started in the turn's scope", async () => {
		const reassigned: Array<number | undefined> = [];
		const { seen } = await run(
			fields => ({ ...fields }),
			(config, { storage }) => {
				config.beforeToolCall = async () => {
					reassigned.push(storage.getStore()?.turn);
					return undefined;
				};
			},
		);
		expect(seen).toEqual([1]);
		expect(reassigned).toEqual([2]);
	});

	it("runs an inherited callback in the turn's scope", async () => {
		const { seen } = await run(({ beforeToolCall, ...own }) =>
			Object.assign(Object.create({ beforeToolCall }) as AgentLoopConfig, own),
		);
		expect(seen).toEqual([1, 2]);
	});

	it("runs a frozen config, its callbacks in the turn's scope", async () => {
		const { seen } = await run(fields => Object.freeze({ ...fields }));
		expect(seen).toEqual([1, 2]);
	});

	it("uses a turnScope the owner replaces from the next call on", async () => {
		const { seen } = await run(
			fields => ({ ...fields }),
			(config, { storage }) => {
				config.turnScope = fn => storage.run({ turn: 99 }, fn);
			},
		);
		expect(seen).toEqual([1, 99]);
	});

	it("leaves the owner's config functions as they were", async () => {
		let before: Array<[string, unknown]> = [];
		const { config } = await run(fields => {
			const config = { ...fields };
			before = Object.entries(config);
			return config;
		});
		expect(Object.entries(config)).toEqual(before);
		for (const [key, value] of before) expect((config as unknown as Record<string, unknown>)[key]).toBe(value);
	});

	// The caller's dispatch hold answers open, then its gate closes before the request goes out: the transport
	// reads the hold's `isClosed` after the awaited hold, and sees it closed.
	it("passes the caller's dispatch hold's isClosed through to the transport", async () => {
		let closed = false;
		const hold: DispatchHold = async () => {
			closed = true;
		};
		hold.isClosed = () => closed;
		const mock = createMockModel({ responses: [{ content: ["done"] }] });
		let seenClosed: boolean | undefined;
		await agentLoop(
			[{ role: "user", content: "go", timestamp: 0 }],
			{ systemPrompt: ["Test"], messages: [], tools: [] },
			{ model: mock.model, convertToLlm: identityConverter, turnScope: fn => fn(), beforeDispatch: hold },
			undefined,
			async (model, context, options) => {
				await options?.beforeDispatch?.();
				seenClosed = options?.beforeDispatch?.isClosed?.();
				return mock.stream(model, context, options);
			},
		).result();
		expect(seenClosed).toBe(true);
	});

	// Speculation starts a tool's work before the response ends; that work and its host's callbacks belong to the
	// turn whose response requested it, not to the run (here a run context of its own, turn 0).
	it("runs each turn's speculative tool and its host callbacks in that turn's scope", async () => {
		const storage = new AsyncLocalStorage<TurnContext>();
		let current: TurnContext = { turn: 1 };
		const speculated: Array<number | undefined> = [];
		const authorized: Array<number | undefined> = [];
		const schema = type({ path: "string" });
		const tool: AgentTool<typeof schema> = {
			name: "read_probe",
			label: "ReadProbe",
			description: "Reads a path",
			parameters: schema,
			speculation: {
				finalized: {
					assess: ({ args }) => ({
						eligible: true,
						effect: {
							kind: "local_read",
							resources: [{ scheme: "file", path: String(args.path), access: "read" }],
						},
					}),
					async execute() {
						speculated.push(storage.getStore()?.turn);
						return {
							kind: "result",
							result: { content: [{ type: "text", text: "speculated" }] },
							isError: false,
						};
					},
				},
			},
			async execute() {
				return { content: [{ type: "text", text: "ordinary" }] };
			},
		};
		const call = (id: string, path: string) => ({
			content: [{ type: "toolCall" as const, id, name: "read_probe", arguments: { path } }],
		});
		const mock = createMockModel({ responses: [call("s1", "/a"), call("s2", "/b"), { content: ["done"] }] });
		await storage.run({ turn: 0 }, () =>
			agentLoop(
				[{ role: "user", content: "go", timestamp: 0 }],
				{ systemPrompt: ["Test"], messages: [], tools: [tool] },
				{
					model: mock.model,
					convertToLlm: identityConverter,
					turnScope: fn => storage.run(current, fn),
					onTurnEnd: () => {
						current = { turn: current.turn + 1 };
					},
					speculativeToolExecution: {
						enabled: true,
						host: {
							authorize: () => {
								authorized.push(storage.getStore()?.turn);
								return { allowed: true };
							},
						},
					},
				},
				undefined,
				mock.stream,
			).result(),
		);
		expect(speculated).toEqual([1, 2]);
		expect(authorized).toEqual([1, 2]);
	});

	// A tool's update belongs to the tool's turn whoever calls `onUpdate`: here an outside callback that runs in
	// an unrelated context (99).
	it("delivers a tool's update in the tool's turn when an outside callback in another context sends it", async () => {
		const storage = new AsyncLocalStorage<TurnContext>();
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe",
			parameters: type({}),
			async execute(_id, _args, _signal, onUpdate) {
				storage.run({ turn: 99 }, () => onUpdate?.({ content: [{ type: "text", text: "progress" }] }));
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "t1", name: "probe", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const updates: Array<number | undefined> = [];
		const stream = agentLoop(
			[{ role: "user", content: "go", timestamp: 0 }],
			{ systemPrompt: ["Test"], messages: [], tools: [tool] },
			{ model: mock.model, convertToLlm: identityConverter, turnScope: fn => storage.run({ turn: 1 }, fn) },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type !== "tool_execution_update") continue;
			updates.push(eventTurnContext(event)?.(() => storage.getStore()?.turn));
		}
		expect(updates).toEqual([1]);
	});

	// `agent_start` is the run's first event; it carries the context it was emitted in, as every later one does.
	it.each(["agentLoop", "agentLoopContinue"] as const)(
		"records the context agent_start is emitted in (%s)",
		async entry => {
			const storage = new AsyncLocalStorage<TurnContext>();
			const mock = createMockModel({ responses: [{ content: ["done"] }] });
			const config: AgentLoopConfig = {
				model: mock.model,
				convertToLlm: identityConverter,
				turnScope: fn => storage.run({ turn: 1 }, fn),
			};
			const prompt: AgentMessage = { role: "user", content: "go", timestamp: 0 };
			const stream =
				entry === "agentLoop"
					? agentLoop(
							[prompt],
							{ systemPrompt: ["Test"], messages: [], tools: [] },
							config,
							undefined,
							mock.stream,
						)
					: agentLoopContinue(
							{ systemPrompt: ["Test"], messages: [prompt], tools: [] },
							config,
							undefined,
							mock.stream,
						);
			let started: AgentEvent | undefined;
			for await (const event of stream) if (event.type === "agent_start") started = event;
			expect(started && eventTurnContext(started)?.(() => storage.getStore()?.turn)).toBe(1);
		},
	);

	// A stream session (a tool's argument-stream speculation) is its turn's speculative work too: its open, update
	// and finalize callbacks run in the turn whose response streamed the call.
	it("runs each turn's stream session callbacks in that turn's scope", async () => {
		const storage = new AsyncLocalStorage<TurnContext>();
		let current: TurnContext = { turn: 1 };
		const seen: string[] = [];
		const record = (what: string): void => {
			seen.push(`${what}:${storage.getStore()?.turn}`);
		};
		const schema = type({ value: "string" });
		const tool: AgentTool<typeof schema> = {
			name: "streamed",
			label: "Streamed",
			description: "Streams its arguments",
			parameters: schema,
			speculation: {
				stream: {
					open: () => {
						record("open");
						return {
							update: () => record("update"),
							finalize: () => record("finalize"),
							commit: () => {},
							discard: () => {},
						};
					},
				},
			},
			async execute() {
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		let responses = 0;
		const streamFn = () => {
			const response = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const n = ++responses;
				if (n > 2) {
					const done = createAssistantMessage([{ type: "text", text: "done" }], "stop");
					response.push({ type: "start", partial: done });
					response.push({ type: "done", reason: "stop", message: done });
					return;
				}
				const streaming = { type: "toolCall" as const, id: `s${n}`, name: "streamed", arguments: {} };
				setStreamingPartialJson(streaming, '{"value":"ok"}');
				const streamingPartial = createAssistantMessage([streaming], "toolUse");
				const toolCall = { ...streaming, arguments: { value: "ok" } };
				const finalPartial = createAssistantMessage([toolCall], "toolUse");
				response.push({ type: "start", partial: streamingPartial });
				response.push({ type: "toolcall_start", contentIndex: 0, partial: streamingPartial });
				response.push({ type: "toolcall_delta", contentIndex: 0, delta: '"ok"}', partial: streamingPartial });
				response.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: finalPartial });
				response.push({ type: "done", reason: "toolUse", message: finalPartial });
			});
			return response;
		};
		await storage.run({ turn: 0 }, () =>
			agentLoop(
				[{ role: "user", content: "go", timestamp: 0 }],
				{ systemPrompt: ["Test"], messages: [], tools: [tool] },
				{
					model: createMockModel({ responses: [] }).model,
					convertToLlm: identityConverter,
					getToolContext: () => ({}),
					turnScope: fn => storage.run(current, fn),
					onTurnEnd: () => {
						current = { turn: current.turn + 1 };
					},
					speculativeToolExecution: { enabled: true },
				},
				undefined,
				streamFn,
			).result(),
		);
		expect(seen).toEqual(["open:1", "update:1", "finalize:1", "open:2", "update:2", "finalize:2"]);
	});
});

describe("Agent.turnScope", () => {
	it("runs each turn's send, tool, callbacks and events in that turn's context", async () => {
		const storage = new AsyncLocalStorage<TurnContext>();
		let current: TurnContext = { turn: 1 };
		const seen: Array<{ what: string; turn: number | undefined }> = [];
		const record = (what: string): void => {
			seen.push({ what, turn: storage.getStore()?.turn });
		};
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe",
			parameters: type({}),
			async execute() {
				record("tool");
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const call = (id: string) => ({ content: [{ type: "toolCall" as const, id, name: "probe", arguments: {} }] });
		const mock = createMockModel({ responses: [call("t1"), call("t2"), { content: ["done"] }] });
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool], messages: [] },
			streamFn: (...args) => {
				record("send");
				return mock.stream(...args);
			},
			transformContext: async messages => {
				record("transformContext");
				return messages;
			},
		});
		agent.turnScope = fn => storage.run(current, fn);
		agent.beforeToolCall = async () => {
			record("beforeToolCall");
			return undefined;
		};
		agent.afterToolCall = async () => {
			record("afterToolCall");
			return undefined;
		};
		agent.addBeforeModelCallHook(() => record("beforeModelCallHook"));
		agent.subscribe(event => {
			if (event.type === "tool_execution_end") record("event");
		});
		// A new turn starts once the answered turn's tools are done.
		agent.setOnTurnEnd(() => {
			record("onTurnEnd");
			current = { turn: current.turn + 1 };
		});

		await agent.prompt("start");

		// Every record carries a turn: nothing ran outside a turn's context.
		expect(seen.filter(entry => entry.turn === undefined)).toEqual([]);
		// Each turn's own pieces ran in that turn's context.
		const byTurn = (n: number) => seen.filter(entry => entry.turn === n).map(entry => entry.what);
		for (const n of [1, 2]) {
			for (const what of [
				"transformContext",
				"beforeModelCallHook",
				"send",
				"beforeToolCall",
				"tool",
				"afterToolCall",
				"event",
				"onTurnEnd",
			]) {
				expect({ n, what, present: byTurn(n).includes(what) }).toEqual({ n, what, present: true });
			}
		}
		expect(byTurn(3)).toEqual(expect.arrayContaining(["transformContext", "beforeModelCallHook", "send"]));
	});

	/**
	 * An owner like `AgentSession`: its `turnScope` reads the current turn, which its turn-end hook moves on at
	 * once, before anything awaits. The loop's events reach listeners a microtask after the loop emits them.
	 */
	function sessionLikeAgent(tools: AgentTool[], responses: MockModelOptions["responses"]) {
		const storage = new AsyncLocalStorage<TurnContext>();
		const state = { current: { turn: 1 } as TurnContext };
		const mock = createMockModel({ responses });
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools, messages: [] },
			streamFn: mock.stream,
		});
		agent.turnScope = fn => storage.run(state.current, fn);
		agent.setOnTurnEnd(() => {
			state.current = { turn: state.current.turn + 1 };
		});
		return { agent, storage, state };
	}
	const probe = (execute: AgentTool["execute"]): AgentTool => ({
		name: "probe",
		label: "Probe",
		description: "Probe",
		parameters: type({}),
		execute,
	});
	const callProbe = (id: string) => ({
		content: [{ type: "toolCall" as const, id, name: "probe", arguments: {} }],
	});

	it("delivers each event in the turn it was emitted in, turn_end included", async () => {
		const { agent, storage } = sessionLikeAgent(
			[probe(async () => ({ content: [{ type: "text", text: "ok" }] }))],
			[callProbe("t1"), callProbe("t2"), { content: ["done"] }],
		);
		const delivered: Record<string, Array<number | undefined>> = {};
		agent.subscribe(event => {
			(delivered[event.type] ??= []).push(storage.getStore()?.turn);
		});

		await agent.prompt("start");

		expect(delivered.turn_start).toEqual([1, 2, 3]);
		expect(delivered.turn_end).toEqual([1, 2, 3]);
		expect(delivered.tool_execution_end).toEqual([1, 2]);
		// `agent_end` is emitted after the last turn's end moved the owner on: it is delivered in that next context,
		// the one no turn of this run uses.
		expect(delivered.agent_end).toEqual([4]);
	});

	it("delivers a tool update that arrives after the run in the turn that started the tool", async () => {
		const reported = Promise.withResolvers<void>();
		const { agent, storage, state } = sessionLikeAgent(
			[
				probe(async (_id, _args, _signal, onUpdate) => {
					// A background job of the tool reports once the run is over.
					void reported.promise.then(() => onUpdate?.({ content: [{ type: "text", text: "later" }] }));
					return { content: [{ type: "text", text: "started" }] };
				}),
			],
			[callProbe("t1"), { content: ["done"] }],
		);
		const updates: Array<number | undefined> = [];
		const updated = Promise.withResolvers<void>();
		agent.subscribe(event => {
			if (event.type !== "tool_execution_update") return;
			updates.push(storage.getStore()?.turn);
			updated.resolve();
		});

		await agent.prompt("start");
		expect(state.current.turn).toBe(3);
		reported.resolve();
		await updated.promise;

		expect(updates).toEqual([1]);
	});

	/**
	 * An Agent whose one tool sends an update while it runs and stays running until a listener has it, then sends
	 * another once the run is over; `seen` records, for each event a listener gets, the live tool execution the
	 * listener runs in.
	 */
	async function toolExecutionSeenByListeners(withTurnScope: boolean) {
		const reported = Promise.withResolvers<void>();
		const firstUpdateSeen = Promise.withResolvers<void>();
		const mock = createMockModel({ responses: [callProbe("t1"), { content: ["done"] }] });
		const agent = new Agent({
			initialState: {
				model: mock.model,
				systemPrompt: ["Test"],
				messages: [],
				tools: [
					probe(async (_id, _args, _signal, onUpdate) => {
						onUpdate?.({ content: [{ type: "text", text: "while running" }] });
						// The tool is still running when its listener gets the update.
						await firstUpdateSeen.promise;
						void reported.promise.then(() => onUpdate?.({ content: [{ type: "text", text: "later" }] }));
						return { content: [{ type: "text", text: "ok" }] };
					}),
				],
			},
			streamFn: mock.stream,
		});
		if (withTurnScope) {
			const storage = new AsyncLocalStorage<TurnContext>();
			agent.turnScope = fn => storage.run({ turn: 1 }, fn);
		}
		const seen: string[] = [];
		const lateUpdate = Promise.withResolvers<void>();
		let updates = 0;
		agent.subscribe(event => {
			seen.push(`${event.type}:${currentToolExecution(agent)?.toolCallId ?? "none"}`);
			if (event.type !== "tool_execution_update") return;
			updates++;
			if (updates === 1) firstUpdateSeen.resolve();
			if (updates === 2) lateUpdate.resolve();
		});
		await agent.prompt("start");
		reported.resolve();
		await lateUpdate.promise;
		return seen;
	}

	// A listener is the Agent's consumer, not part of the tool: a dialog an update listener opens must not be
	// attributed to the tool call. Only the turn's scope is applied where an event is delivered.
	it("runs no listener inside the tool's execution, an update listener included", async () => {
		const seen = await toolExecutionSeenByListeners(true);
		expect(seen.filter(entry => entry.startsWith("tool_execution_update"))).toEqual([
			"tool_execution_update:none",
			"tool_execution_update:none",
		]);
		expect(seen.filter(entry => !entry.endsWith(":none"))).toEqual([]);
	});

	// Control: without a turnScope the Agent delivers every event in its own context, outside the tool.
	it("runs no listener inside the tool's execution without a turnScope (control)", async () => {
		const seen = await toolExecutionSeenByListeners(false);
		expect(seen.filter(entry => !entry.endsWith(":none"))).toEqual([]);
		expect(seen.filter(entry => entry.startsWith("tool_execution_update"))).toHaveLength(2);
	});
});
