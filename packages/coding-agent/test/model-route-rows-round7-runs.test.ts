/**
 * The rows of LINUX-2309's `c-member-tests` for the seventh review of the member (e23d9142, GPT-6.2 Astra) that
 * concern a choice made inside a run: finding 7 (a plan-yolo approval hands the implementation to the executor),
 * finding 8 (a mid-run context promotion keeps every request inside the window of the route that receives it) and
 * finding 14 (the receipt of an answer a fallback produced names that fallback, whatever is selected while it
 * answers). Each row drives an AgentSession or a task subagent (`runSubprocess`, as the task tool starts one) and
 * asserts which route received which request and what the session or the task's caller reports.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { CyberPolicyClosure } from "@oh-my-pi/pi-coding-agent/session/cyber-policy-closure";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	lastAssistant,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	type RowSessionOptions,
	requestText,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const SONNET_WINDOW = 4_000;

const rows = useRouteRows({
	name: "model-route-rows-round7-runs",
	// A small window for Sonnet 4.5, whose context promotion goes to Opus 5.5 (finding 8).
	extraYml: `  anthropic:
    modelOverrides:
      claude-sonnet-4-5:
        contextWindow: ${SONNET_WINDOW}
        contextPromotionTarget: ${OPUS_ROUTE}
`,
});

const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

/** A tool named `name` that answers `text`. */
function tool(name: string, text: string): AgentTool {
	return {
		name,
		label: name,
		description: `The ${name} tool`,
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text", text }] }),
	};
}

/** A rough token count of what a request carried: four characters a token. */
const estimatedTokens = (request: RouteRequest): number => Math.ceil(requestText(request).length / 4);

describe("c-member-tests rows: review round 7 of the member (e23d9142), a choice made inside a run", () => {
	it("round 7, finding 7 (end the planner run when plan-yolo hands off): a plan Sol proposes and plan-yolo approves is implemented by the executor: every request that carries the implementation instructions goes to Opus", async () => {
		// A line of the plan-yolo hand-off (`prompts/system/plan-yolo-handoff.md`): the implementation instructions.
		const HANDOFF = "Implement plan now, exactly as written";
		let live: AgentSession | undefined;
		const read = tool("read", "nothing to read");
		const writeParameters = type({ path: "string", content: "string" });
		// The write tool's `xd://propose` hands the plan's title to the session's plan-proposal handler
		// (`dispatchResolutionDevice`), which plan-yolo installs and which approves the plan inside this call.
		const write: AgentTool<typeof writeParameters> = {
			name: "write",
			label: "write",
			description: "Writes a file, or a device under xd://",
			parameters: writeParameters,
			execute: async (_id, params) => {
				const handler = params.path === "xd://propose" ? live?.peekPlanProposalHandler() : undefined;
				if (!handler) return { content: [{ type: "text", text: "wrote" }] };
				return handler(params.content);
			},
		};
		const session = rows.session({
			model: rows.sol,
			tools: [read],
			sessionManager: SessionManager.inMemory(rows.dir),
			extra: {
				planYolo: { target: rows.opus },
				toolRegistry: new Map<string, AgentTool>([
					["read", read],
					["write", write],
				]),
				builtInToolNames: ["read", "write"],
			},
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE && attempt === 1
					? { content: [{ type: "toolCall", name: "write", arguments: { path: "xd://propose", content: "demo" } }] }
					: OK,
		});
		live = session.live;
		const notices: string[] = [];
		live.subscribe(event => {
			if (event.type === "notice" && event.source === "plan-yolo") notices.push(event.message);
		});
		const sessionManager = live.sessionManager;
		const planPath = resolveLocalUrlToPath("local://demo-plan.md", {
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		});
		await Bun.write(planPath, "# Demo plan\n\nImplement it.\n");

		await turn(live, "Plan the change, then implement it");

		const agentRequests = session.requests.filter(request => request.by === "agent");
		const implementing = agentRequests.filter(request => requestText(request).includes(HANDOFF));
		expect({
			announced: notices.some(notice => notice.includes(`switched to ${OPUS_ROUTE}`)),
			planner: routesOf(agentRequests.slice(0, 1)),
			implementedBy: [...new Set(routesOf(implementing))],
		}).toEqual({ announced: true, planner: [SOL_ROUTE], implementedBy: [OPUS_ROUTE] });
	});

	it("round 7, finding 8 (do not count a deferred context promotion as a larger window): a tool turn that crosses Sonnet's compaction threshold promotes the session to Opus: no request of the run goes out larger than the window of the route that receives it", async () => {
		// About 15,000 tokens: far past Sonnet's 4,000-token window, far inside Opus's.
		const LOG = `${"lorem ipsum ".repeat(5_000)}END-OF-LOG`;
		const { live, requests } = rows.session({
			model: rows.model("anthropic", "claude-sonnet-4-5"),
			tools: [tool("dump", LOG)],
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.asyncEnabled": false,
				"compaction.thresholdPercent": 80,
				"compaction.thresholdTokens": -1,
				"contextPromotion.enabled": true,
			},
			// Sonnet's tool turn bills 3,500 tokens, past its threshold (80% of 4,000): the boundary after it promotes.
			answer: (model, attempt) =>
				routeOf(model) === SONNET_ROUTE && attempt === 1
					? { content: [{ type: "toolCall", name: "dump", arguments: {} }], usage: { input: 3_500 } }
					: OK,
		});

		await turn(live, "Dump the log, then summarize it");

		const windowOf = (route: string): number => {
			const [provider, id] = route.split("/");
			return rows.model(provider, id).contextWindow ?? 0;
		};
		const agentRequests = requests.filter(request => request.by === "agent");
		const overWindow = agentRequests
			.filter(request => estimatedTokens(request) > windowOf(request.route))
			.map(request => ({ route: request.route, tokens: estimatedTokens(request), window: windowOf(request.route) }));
		const reply = lastAssistant(live);
		expect({
			firstRequest: routesOf(agentRequests.slice(0, 1)),
			answeredAfterTheToolTurn: agentRequests.length >= 2 && reply?.stopReason === "stop",
			overWindow,
		}).toEqual({ firstRequest: [SONNET_ROUTE], answeredAfterTheToolTurn: true, overWindow: [] });
	});

	describe("round 7, finding 14 (bind the fallback receipt to the run that produced the answer)", () => {
		it("a model a person selects while fallback Opus answers for overloaded Sol leaves that answer attributed to Opus as a fallback, and Opus's success is announced", async () => {
			let live: AgentSession | undefined;
			let selected = false;
			const answer = (async (model: Model) => {
				if (routeOf(model) === SOL_ROUTE) return OVERLOADED;
				if (routeOf(model) === OPUS_ROUTE && live && !selected) {
					// The person's choice (RPC `set_model`) lands while Opus's answer is in flight.
					selected = true;
					await withTimeout(live.setModel(rows.model("openai", "gpt-4o-mini")), 5_000, "The selection hung");
				}
				return OK;
			}) as RowSessionOptions["answer"];
			const session = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer });
			live = session.live;
			const succeeded: string[] = [];
			live.subscribe(event => {
				if (event.type === "retry_fallback_succeeded") succeeded.push(event.model);
			});

			await turn(live, "Sol is overloaded: Opus answers");

			const reply = lastAssistant(live);
			const serving = live.servingModel;
			expect({
				answeredBy: reply && `${reply.provider}/${reply.model}`,
				selectedWhileItAnswered: selected,
				receipt: { model: serving?.modelIdentity, isFallback: serving?.isFallback },
				succeeded: succeeded.filter(model => model.startsWith(OPUS_ROUTE)).length,
			}).toEqual({
				answeredBy: OPUS_ROUTE,
				selectedWhileItAnswered: true,
				receipt: { model: OPUS_ROUTE, isFallback: true },
				succeeded: 1,
			});
		});

		it("a task whose model A is overloaded is answered by its fallback B; a model C selected for the task while B answers leaves the task's receipt naming B as a fallback", async () => {
			const run = await runFallbackTask({ selectWhileBAnswers: true });

			expect({
				exitCode: run.exitCode,
				answeredBy: run.requests.at(-1),
				selected: run.selected,
				receipt: run.receipt,
			}).toEqual({
				exitCode: 0,
				answeredBy: "route-b",
				selected: true,
				receipt: { model: "mock/route-b", isFallback: true },
			});
		}, 30_000);

		it("control, no selection: a task whose model A is overloaded is answered by its fallback B, and the task's receipt names B as a fallback", async () => {
			const run = await runFallbackTask({ selectWhileBAnswers: false });

			expect({
				exitCode: run.exitCode,
				answeredBy: run.requests.at(-1),
				selected: run.selected,
				receipt: run.receipt,
			}).toEqual({
				exitCode: 0,
				answeredBy: "route-b",
				selected: false,
				receipt: { model: "mock/route-b", isFallback: true },
			});
		}, 30_000);
	});
});

/** A task subagent's run: what it sent, whether C was selected while B answered, and its receipt. */
interface FallbackTaskRun {
	exitCode: number;
	error: string | undefined;
	/** The mock model ids that received a request, in order. */
	requests: string[];
	selected: boolean;
	/** The model the task's result names as the one that served it, and whether it reports it as a fallback. */
	receipt: { model: string | undefined; isFallback: boolean | undefined };
}

/**
 * Runs a task subagent on `mock/route-a`, whose retry fallback chain is `mock/route-b` (`runSubprocess`, as the
 * task tool starts one; the setup of `runTaskSubagent` in the row helper). Route A answers every request with a
 * 503; B answers. With `selectWhileBAnswers`, `mock/route-c` is selected for the task's session (as a person's
 * choice through the session publisher, `setModelTemporary`) while B's first request is in flight.
 */
async function runFallbackTask(options: { selectWhileBAnswers: boolean }): Promise<FallbackTaskRun> {
	const envKeys = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
	const setEnv = (key: string, value: string | undefined): void => {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
		} else {
			process.env[key] = value;
			Bun.env[key] = value;
		}
	};
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-model-route-rows-round7-task-"));
	const home = path.join(root, "home");
	const cwd = path.join(home, "work");
	await fsp.mkdir(cwd, { recursive: true });
	setEnv("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "mock-test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const requests: string[] = [];
	let selected = false;
	const ids = ["route-a", "route-b", "route-c"];
	const mocks = ids.map(id =>
		createMockModel({
			id,
			handler: async (): Promise<MockResponse> => {
				requests.push(id);
				if (id === "route-a") return OVERLOADED;
				if (id === "route-b" && options.selectWhileBAnswers && !selected) {
					const child = AgentRegistry.global()
						.list()
						.find(ref => ref.id !== MAIN_AGENT_ID && ref.session)?.session;
					const chosen = mocks.find(mock => mock.id === "route-c");
					if (child && chosen) {
						selected = true;
						await withTimeout(child.setModelTemporary(chosen), 5_000, "The selection hung");
					}
				}
				return { content: [`done by ${id}`] };
			},
		}),
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...catalogAvailable(kind)]);
	const catalogFind = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation(
		(provider, id) => (provider === "mock" && mocks.find(mock => mock.id === id)) || catalogFind(provider, id),
	);
	const sessionFile = path.join(root, "child.jsonl");
	try {
		const result = await runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "Review the change and report.",
			index: 0,
			id: "Reviewer",
			modelOverride: "mock/route-a",
			parentAgentId: MAIN_AGENT_ID,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"task.agentIdleTtlMs": 0,
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.maxRetries": 2,
				"retry.modelFallback": true,
				"retry.fallbackChains": { "mock/route-a": ["mock/route-b"] },
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
			}),
			cyberPolicyClosure: new CyberPolicyClosure(),
			sessionFile,
			structured: false,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		return {
			exitCode: result.exitCode,
			error: result.error,
			requests,
			selected,
			receipt: { model: result.resolvedModel, isFallback: result.resolvedModelIsFallback },
		};
	} finally {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		for (const key of envKeys) setEnv(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		authStorage.close();
		if (fs.existsSync(root)) await removeWithRetries(root);
	}
}
