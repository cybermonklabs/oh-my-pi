import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentLoopConfig, type AgentTool, bindTurnScope } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

/**
 * An owner that keeps one async context per turn (`Agent.turnScope`) gives every piece of a turn that context:
 * the model send, the tool, every loop callback (whatever its name, so one added later too) and every event the
 * turn emits. No run-wide context is set here (`runScope`), so anything left unbound sees none and fails.
 */
interface TurnContext {
	turn: number;
}

describe("bindTurnScope", () => {
	it("binds every function the config holds, a callback no list names included", async () => {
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

		expect(bindTurnScope(config)).toBe(config);
		await config.beforeToolCall?.({} as never, undefined);
		expect(config.getToolChoice?.()).toBe("auto");
		expect(config.someFutureHook()).toBe("m");

		expect(seen).toEqual({ beforeToolCall: turn, getToolChoice: turn, someFutureHook: turn });
		expect((config as { model: unknown }).model).toEqual({ id: "m" });
	});

	it("binds a config once, and leaves a config with no turnScope as it is", () => {
		let scoped = 0;
		const config = {
			turnScope: <T>(fn: () => T): T => {
				scoped++;
				return fn();
			},
			onPauseChange: () => {},
		} as unknown as AgentLoopConfig;
		bindTurnScope(config);
		bindTurnScope(config);
		config.onPauseChange?.(true);
		expect(scoped).toBe(1);

		const onPauseChange = () => {};
		const plain = { onPauseChange } as unknown as AgentLoopConfig;
		expect(bindTurnScope(plain).onPauseChange).toBe(onPauseChange);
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
});
