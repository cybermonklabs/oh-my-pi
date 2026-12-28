import { describe, expect, it } from "bun:test";
import {
	Agent,
	type AgentMessage,
	type AgentRouteCommit,
	type AgentRouteRequest,
	type AgentRouteStop,
	type AgentSessionRouteHook,
	type PreparedModel,
} from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

/**
 * A host that commits its own selections chooses each run's route through a session route hook: `prepare` (async)
 * builds the candidate with nothing visible changed, `commit` (sync) installs route, effort and history together. The
 * agent writes no route and no effort itself on that path; the plain route hook keeps the agent's own install.
 */

const STOP: AgentRouteStop = {
	code: "no_route",
	reason: "fixture: no route serves this run",
	retryable: false,
	route: "mock/mock-model",
};

function userMessage(text: string): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

/** The route and effort the agent holds at one moment. */
interface RouteState {
	model: string | undefined;
	effort: Effort | undefined;
	disableReasoning: boolean | undefined;
}

interface SentRequest {
	model: string;
	effort: Effort | undefined;
	disableReasoning: boolean | undefined;
	context: string;
}

/**
 * An agent on a mock model at effort low with reasoning off, holding history built for that model; each request is
 * recorded with the route it went to, the agent's effort when it went, and its messages.
 */
function mockAgent(): { agent: Agent; model: Model; other: Model; requests: SentRequest[] } {
	const mock = createMockModel({ handler: { content: ["done"] } });
	const other: Model = { ...mock.model, id: "other-route" };
	const requests: SentRequest[] = [];
	const agent: Agent = new Agent({
		initialState: {
			model: mock.model,
			thinkingLevel: Effort.Low,
			disableReasoning: true,
			messages: [userMessage("history built for mock-model")],
		},
		streamFn: (model, context, options) => {
			requests.push({
				model: model.id,
				effort: agent.state.thinkingLevel,
				disableReasoning: agent.state.disableReasoning,
				context: JSON.stringify(context.messages),
			});
			return mock.stream(mock.model, context, options);
		},
	});
	return { agent, model: mock.model, other, requests };
}

/** Records the agent's route and effort writes, each marked by its writer: the session hook's commit, or the agent. */
function recordWrites(agent: Agent): { writes: string[]; inCommit(commit: () => AgentRouteCommit): AgentRouteCommit } {
	const writes: string[] = [];
	let committing = false;
	const record = (name: string) => writes.push(`${committing ? "commit" : "agent"}:${name}`);
	const setModel = agent.setModel.bind(agent);
	agent.setModel = (model, options) => {
		record("setModel");
		setModel(model, options);
	};
	const setThinkingLevel = agent.setThinkingLevel.bind(agent);
	agent.setThinkingLevel = level => {
		record("setThinkingLevel");
		setThinkingLevel(level);
	};
	const setDisableReasoning = agent.setDisableReasoning.bind(agent);
	agent.setDisableReasoning = disabled => {
		record("setDisableReasoning");
		setDisableReasoning(disabled);
	};
	const installPrepared = agent.installPrepared.bind(agent);
	agent.installPrepared = prepared => {
		record("installPrepared");
		installPrepared(prepared);
	};
	return {
		writes,
		inCommit: commit => {
			committing = true;
			try {
				return commit();
			} finally {
				committing = false;
			}
		},
	};
}

describe("Agent.prepareModel and Agent.installPrepared", () => {
	it("installPrepared changes the route without calling the tokenizer callback; prepareModel calls it with the intended route", () => {
		const mock = createMockModel({ handler: { content: ["done"] } });
		const other: Model = { ...mock.model, id: "other-route" };
		const resolvedOther: Model = { ...other, contextWindow: 123_456 };
		const callbacks: Array<{ argument: string; installed: string | undefined }> = [];
		let refuse = false;
		let resolves = 0;
		// The callback runs in the constructor too, before `agent` is bound: it reads the agent through this holder.
		const holder: { agent?: Agent } = {};
		const agent = new Agent({
			initialState: { model: mock.model },
			imagePlaceholder: model => {
				callbacks.push({ argument: model.id, installed: holder.agent?.state.model?.id });
				if (model.id !== other.id) return undefined;
				if (refuse) throw new Error("tokenizer host failed");
				return "[image for other-route]";
			},
		});
		holder.agent = agent;
		agent.setModelResolver(model => {
			resolves++;
			return model.id === other.id ? resolvedOther : model;
		});
		const tokenizerBefore = agent.tokenizer;

		// A callback that refuses the intended route fails the preparation and leaves the agent as it was.
		refuse = true;
		callbacks.length = 0;
		expect(() => agent.prepareModel(other)).toThrow("tokenizer host failed");
		expect(callbacks).toEqual([{ argument: other.id, installed: mock.model.id }]);
		expect(agent.state.model).toBe(mock.model);
		expect(agent.tokenizer).toBe(tokenizerBefore);

		refuse = false;
		callbacks.length = 0;
		resolves = 0;
		const prepared = agent.prepareModel(other);
		// The resolver once, and the callback with the intended route while the agent still holds its own.
		expect(resolves).toBe(1);
		expect(callbacks).toEqual([{ argument: other.id, installed: mock.model.id }]);
		expect(agent.state.model).toBe(mock.model);
		expect(prepared.owner).toBe(agent);
		expect(prepared.requested).toBe(other);
		expect(prepared.resolved).toBe(resolvedOther);
		expect(prepared.resolverRevision).toBe(agent.modelResolverRevision);
		expect(prepared.tokenizer.imagePlaceholder).toBe("[image for other-route]");

		callbacks.length = 0;
		agent.installPrepared(prepared);
		expect(callbacks).toEqual([]);
		expect(resolves).toBe(1);
		expect(agent.state.model).toBe(resolvedOther);
		expect(agent.tokenizer).toBe(prepared.tokenizer);
	});

	it("installPrepared refuses a route another agent prepared, or one prepared before the model resolver changed", () => {
		const { agent, model, other } = mockAgent();
		const { agent: stranger } = mockAgent();
		expect(() => agent.installPrepared(stranger.prepareModel(other))).toThrow(
			"This prepared model belongs to another agent",
		);
		const prepared = agent.prepareModel(other);
		const revision = agent.modelResolverRevision;
		agent.setModelResolver(candidate => candidate);
		expect(agent.modelResolverRevision).toBe(revision + 1);
		expect(() => agent.installPrepared(prepared)).toThrow(
			"The model resolver changed after this model was prepared; prepare it again",
		);
		expect(agent.state.model).toBe(model);
		agent.installPrepared(agent.prepareModel(other));
		expect(agent.state.model).toBe(other);
	});
});

describe("a session route hook", () => {
	it("a session hook's kept route ends prepare→commit with kept", async () => {
		const { agent, model, requests } = mockAgent();
		const { writes, inCommit } = recordWrites(agent);
		const token = { candidate: "mock-model" };
		const asked: string[] = [];
		const committed: Array<{ token: unknown; model: string; aborted: boolean }> = [];
		agent.setSessionRouteHook({
			prepare: async request => {
				asked.push(request.model.id);
				return { kind: "route", token };
			},
			commit: (prepared, run) =>
				inCommit(() => {
					committed.push({ token: prepared.token, model: run.model.id, aborted: run.signal.aborted });
					return { kind: "kept" };
				}),
		});
		await agent.prompt("go");
		expect(asked).toEqual([model.id]);
		expect(committed).toEqual([{ token, model: model.id, aborted: false }]);
		expect(committed[0]?.token).toBe(token);
		expect(writes).toEqual([]);
		expect(agent.state.model).toBe(model);
		expect(requests).toEqual([
			{
				model: model.id,
				effort: Effort.Low,
				disableReasoning: true,
				context: expect.stringContaining("history built for mock-model"),
			},
		]);
		expect(agent.lastRunStop).toBeUndefined();
	});

	it("a stop from prepare ends the run blocked and calls no commit", async () => {
		const { agent, model, requests } = mockAgent();
		const { writes } = recordWrites(agent);
		let commits = 0;
		const stops: Array<AgentRouteStop | undefined> = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") stops.push(event.stop);
		});
		agent.setSessionRouteHook({
			prepare: async () => ({ blocked: STOP }),
			commit: () => {
				commits++;
				return { kind: "kept" };
			},
		});
		await agent.prompt("go");
		expect(commits).toBe(0);
		expect(writes).toEqual([]);
		expect(requests).toEqual([]);
		expect(stops).toEqual([STOP]);
		expect(agent.lastRunStop).toEqual(STOP);
		expect(agent.state.model).toBe(model);
	});

	it("a changed route installs the commit's model and history", async () => {
		const { agent, other, requests } = mockAgent();
		const { writes, inCommit } = recordWrites(agent);
		const rebuilt = [userMessage("history built for other-route")];
		agent.setSessionRouteHook({
			prepare: async () => ({ kind: "route", token: agent.prepareModel(other) }),
			commit: prepared =>
				inCommit(() => {
					const route = prepared.token as PreparedModel;
					agent.installPrepared(route);
					agent.replaceMessages(rebuilt);
					return { kind: "installed", model: route.resolved, history: rebuilt };
				}),
		});
		await agent.prompt("go");
		expect(writes).toEqual(["commit:installPrepared"]);
		expect(agent.state.model).toBe(other);
		expect(requests).toEqual([
			{
				model: other.id,
				effort: Effort.Low,
				disableReasoning: true,
				context: expect.stringContaining("history built for other-route"),
			},
		]);
		expect(requests[0]?.context).not.toContain("history built for mock-model");
		expect(agent.state.messages[0]).toEqual(rebuilt[0]);
	});

	it("a kept route with a new effort and reasoning flag commits them; a plain keep writes nothing", async () => {
		for (const newEffort of [true, false]) {
			const { agent, model, requests } = mockAgent();
			const { writes, inCommit } = recordWrites(agent);
			const atCommit: RouteState[] = [];
			agent.setSessionRouteHook({
				prepare: async () => ({
					kind: "route",
					token: newEffort ? { effort: Effort.High, disableReasoning: false } : undefined,
				}),
				commit: prepared =>
					inCommit(() => {
						atCommit.push({
							model: agent.state.model?.id,
							effort: agent.state.thinkingLevel,
							disableReasoning: agent.state.disableReasoning,
						});
						const effort = prepared.token as { effort: Effort; disableReasoning: boolean } | undefined;
						if (effort) {
							agent.setThinkingLevel(effort.effort);
							agent.setDisableReasoning(effort.disableReasoning);
						}
						return { kind: "kept" };
					}),
			});
			await agent.prompt("go");
			// Nothing was written before the commit: it found the route and effort the run started with.
			expect(atCommit).toEqual([{ model: model.id, effort: Effort.Low, disableReasoning: true }]);
			expect(writes).toEqual(newEffort ? ["commit:setThinkingLevel", "commit:setDisableReasoning"] : []);
			expect(requests).toEqual([
				{
					model: model.id,
					effort: newEffort ? Effort.High : Effort.Low,
					disableReasoning: !newEffort,
					context: expect.any(String),
				},
			]);
			expect(agent.state.model).toBe(model);
		}
	});

	it("a thrown route preparation ends the run with an assistant error: no install, no send, no lastRunStop", async () => {
		const { agent, model, requests } = mockAgent();
		const { writes } = recordWrites(agent);
		let commits = 0;
		agent.setSessionRouteHook({
			prepare: async () => {
				throw new Error("cannot prepare requested route");
			},
			commit: () => {
				commits++;
				return { kind: "kept" };
			},
		});
		await agent.prompt("go").catch(() => undefined);
		expect(commits).toBe(0);
		expect(writes).toEqual([]);
		expect(requests).toEqual([]);
		expect(agent.state.model).toBe(model);
		expect(agent.lastRunStop).toBeUndefined();
		expect(agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: expect.stringContaining("cannot prepare requested route"),
		});
	});
});

describe("the plain route hook beside the session route hook", () => {
	it("a plain route hook installs the chosen route and effort before its installer runs", async () => {
		const { agent, model, other, requests } = mockAgent();
		const atInstall: unknown[] = [];
		agent.setRouteHook(
			async () => ({ model: other, thinkingLevel: Effort.High, disableReasoning: false }),
			async ({ from, to }) => {
				atInstall.push({
					from: from.id,
					to: to.id,
					installed: agent.state.model?.id,
					effort: agent.state.thinkingLevel,
					disableReasoning: agent.state.disableReasoning,
				});
			},
		);
		await agent.prompt("go");
		expect(atInstall).toEqual([
			{ from: model.id, to: other.id, installed: other.id, effort: Effort.High, disableReasoning: false },
		]);
		expect(requests).toEqual([
			{ model: other.id, effort: Effort.High, disableReasoning: false, context: expect.any(String) },
		]);
	});

	it("setRouteHook(hook) throws on an agent with a session hook; setRouteHook(undefined) clears both", async () => {
		const { agent, requests } = mockAgent();
		let prepares = 0;
		let choices = 0;
		const plain = async ({ model }: AgentRouteRequest) => {
			choices++;
			return { model };
		};
		const session: AgentSessionRouteHook = {
			prepare: async () => {
				prepares++;
				return { kind: "route", token: undefined };
			},
			commit: () => ({ kind: "kept" }),
		};
		agent.setRouteHook(plain);
		agent.setSessionRouteHook(session);
		// While the session hook is set it alone chooses the run's route.
		await agent.prompt("one");
		expect({ prepares, choices }).toEqual({ prepares: 1, choices: 0 });
		expect(() => agent.setRouteHook(plain)).toThrow(
			"This agent has a session route hook; a plain route hook would install routes around its commit",
		);
		agent.setRouteHook(undefined);
		await agent.prompt("two");
		expect({ prepares, choices }).toEqual({ prepares: 1, choices: 0 });
		agent.setRouteHook(plain);
		await agent.prompt("three");
		expect({ prepares, choices }).toEqual({ prepares: 1, choices: 1 });
		expect(requests).toHaveLength(3);
	});
});
