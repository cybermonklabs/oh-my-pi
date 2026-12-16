import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	type AgentLoopConfig,
	type AgentMessage,
	type AgentTool,
	agentLoop,
	bindTurnScope,
} from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";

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
});
