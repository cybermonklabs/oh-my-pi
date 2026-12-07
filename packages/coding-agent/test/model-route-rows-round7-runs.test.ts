/**
 * The rows of LINUX-2309's `c-member-tests` for the seventh review of the member (e23d9142, GPT-6.2 Astra) that
 * concern a choice made inside a run: finding 7 (a plan-yolo approval hands the implementation to the executor),
 * finding 8 (a mid-run context promotion keeps every request inside the window of the route that receives it) and
 * finding 14 (the receipt of an answer a fallback produced names that fallback, whatever is selected while it
 * answers). Each row drives an AgentSession or a task subagent (`runSubprocess`, as the task tool starts one) and
 * asserts which route received which request and what the session or the task's caller reports.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	lastAssistant,
	OK,
	OPUS_ROUTE,
	type RouteRequest,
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
		let live: AgentSession | undefined = undefined;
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
					? {
							content: [
								{ type: "toolCall", name: "write", arguments: { path: "xd://propose", content: "demo" } },
							],
						}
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
});
