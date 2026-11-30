/**
 * A returned background `task` call has no later tool result, so
 * `AgentSession.activeToolExecutionUpdates()` keeps its settled frame for the
 * session's life and focus rebuilds settle the card from it. That kept frame
 * holds only what the settled card draws: a finished row drops its recent
 * tools, recent output, current tool arguments, stage and the other fields a
 * card draws only while the row runs, and the rendered prompt its assignment
 * stands in for.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import type { ToolExecutionUpdateEvent } from "../src/session/agent-session-handle";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import type { AgentProgress, TaskParams, TaskToolDetails } from "../src/task/task-details";
import "../src/ui/styles/tools/task";
import { taskPresenter } from "../src/ui/tools/task";
import { ToolCall } from "../src/ui/transcript/tool-block";
import { plainToolRows } from "./ui/tools/screens";

const CALL_ID = "task-bg";
const NOW = 1_700_000_000_000;
const NAMES = ["Alpha", "Beta", "Gamma"];
/** Every live-only value below carries this marker; none of it may stay in a kept settled row. */
const LIVE_ONLY = "live-only";
const LIVE_ONLY_KEYS = [
	"currentToolArgs",
	"currentToolArgsKey",
	"currentToolIntent",
	"currentToolStartMs",
	"streaming",
	"stage",
	"retryState",
	"completionPercent",
	"watch",
] as const;

const args: TaskParams = {
	tasks: NAMES.map(name => ({
		name,
		agent: "task",
		task: `Audit the ${name} module for unbounded caches and report each one with its owner.`,
	})),
};

/** Item `index`'s row as the job reports it once its subagent finished: stats plus the live fields its last update left. */
function finishedRow(index: number, status: AgentProgress["status"]): AgentProgress {
	const item = args.tasks![index]!;
	const id = item.name!;
	const assignment = item.task!;
	return {
		index,
		id,
		agent: "task",
		agentSource: "bundled",
		status,
		task: `Complete assignment thoroughly:\n\n${assignment}`,
		assignment,
		lastIntent: "Reported the caches",
		currentTool: "bash",
		currentToolArgs: `${LIVE_ONLY} current args`,
		currentToolArgsKey: "command",
		currentToolIntent: `${LIVE_ONLY} current intent`,
		currentToolStartMs: NOW - 9_000,
		streaming: { kind: "call", tool: "bash", args: `${LIVE_ONLY} streamed args` },
		recentTools: [1, 2, 3, 4, 5].map(step => ({
			tool: "bash",
			args: `${LIVE_ONLY} tool args ${step}`,
			argsKey: "command",
			intent: `${LIVE_ONLY} tool intent ${step}`,
			endMs: NOW - step * 1_000,
		})),
		recentOutput: [1, 2, 3, 4, 5, 6, 7, 8].map(line => `${LIVE_ONLY} output line ${line}`),
		toolCount: 12,
		requests: 9,
		tokens: 18_400,
		contextTokens: 9_200,
		contextWindow: 200_000,
		cost: 0.12,
		durationMs: 40_000 + index * 1_000,
		resolvedModel: "anthropic/claude-sonnet-4-5",
		resolvedModelIdentity: "anthropic/claude-sonnet-4-5",
		stage: `${LIVE_ONLY} stage`,
		watch: `${LIVE_ONLY} watch`,
		completionPercent: 90,
		retryState: {
			attempt: 1,
			maxAttempts: 3,
			delayMs: 5_000,
			errorMessage: `${LIVE_ONLY} retry`,
			startedAtMs: NOW - 2_000,
		},
	};
}

/** The job's update once its background spawns reported (`buildAsyncDetails` in task/index.ts). */
function jobUpdate(progress: AgentProgress[], state: "completed" | "failed"): ToolExecutionUpdateEvent {
	return {
		type: "tool_execution_update",
		toolCallId: CALL_ID,
		toolName: "task",
		args,
		partialResult: {
			content: [{ type: "text", text: `Background task ${progress[0]!.id} ${state}.` }],
			details: {
				projectAgentsDir: null,
				results: [],
				totalDurationMs: 45_000,
				progress,
				async: { state, jobId: "Alpha", type: "task" },
			} satisfies TaskToolDetails,
		},
	};
}

/** The rows the transcript paints for the task call once `frame` reached it. */
function paintedCard(frame: ToolExecutionUpdateEvent, expanded: boolean, partial: boolean): string[] {
	const call = new ToolCall({ id: CALL_ID, name: "task", args, presenter: taskPresenter, now: () => NOW });
	call.setExecutionStarted();
	call.setExpanded(expanded);
	call.updateResult(frame.partialResult, partial);
	return plainToolRows(call, corpusEnvironment("dark"), 120);
}

describe("AgentSession keeps a settled background task frame as its settled card", () => {
	let session: AgentSession | undefined;
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		for (const authStorage of authStorages.splice(0)) authStorage.close();
	});

	async function makeSession(): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		return new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			agentId: "Main",
		});
	}

	/** The update the session keeps for the call after `frame`, the call having returned while its job ran. */
	function keptAfter(live: AgentSession, frame: ToolExecutionUpdateEvent): ToolExecutionUpdateEvent {
		live.agent.emitExternalEvent({
			type: "tool_execution_end",
			toolCallId: CALL_ID,
			toolName: "task",
			result: {
				content: [{ type: "text", text: "Spawned 3 agents..." }],
				details: { async: { state: "running", jobId: "Alpha", type: "task" } },
			},
		});
		live.agent.emitExternalEvent(frame);
		const [kept] = live.activeToolExecutionUpdates();
		if (!kept) throw new Error("the session kept no frame");
		return kept;
	}

	it("drops the finished rows' live progress and paints the same settled card", async () => {
		// If this regresses, a session keeps every finished subagent's recent tool calls and
		// output for its whole life, or a focus switch paints the settled task card differently.
		session = await makeSession();
		const alpha = finishedRow(0, "completed");
		alpha.extractedToolData = { yield: [{ type: "summary", data: "Alpha keeps two caches" }] };
		const beta = finishedRow(1, "failed");
		beta.description = "Beta cache audit";
		beta.retryFailure = { attempt: 3, errorMessage: "rate limited" };
		const full = jobUpdate([alpha, beta, finishedRow(2, "aborted")], "failed");
		const kept = keptAfter(session, full);

		const keptRows = (kept.partialResult.details as TaskToolDetails).progress ?? [];
		expect(keptRows.map(row => row.id)).toEqual(NAMES);
		for (const row of keptRows) {
			for (const key of LIVE_ONLY_KEYS) expect(row).not.toHaveProperty(key);
			// The collab view's finished rows draw the last intent, else the current tool.
			expect(row).toMatchObject({
				task: "",
				recentTools: [],
				recentOutput: [],
				lastIntent: "Reported the caches",
				currentTool: "bash",
			});
		}
		expect(JSON.stringify(kept)).not.toContain(LIVE_ONLY);

		for (const expanded of [false, true]) {
			const fromFull = paintedCard(full, expanded, false);
			expect(paintedCard(kept, expanded, false)).toEqual(fromFull);
			const drawn = fromFull.join("\n");
			for (const name of NAMES) expect(drawn).toContain(name);
		}
		expect(paintedCard(kept, true, false).join("\n")).toContain("unbounded caches");
	});

	it("keeps a still-running row whole while a mixed call's background subset has settled", async () => {
		// If this regresses, a focus switch during a mixed task call's blocking spawn loses that
		// spawn's current tool from the live card.
		session = await makeSession();
		const blocking = finishedRow(1, "running");
		blocking.currentToolIntent = "Reading the Beta cache table";
		session.agent.emitExternalEvent(jobUpdate([finishedRow(0, "completed"), blocking], "completed"));
		const [kept] = session.activeToolExecutionUpdates();
		if (!kept) throw new Error("the session kept no frame");

		const keptRows = (kept.partialResult.details as TaskToolDetails).progress ?? [];
		expect(keptRows[1]).toEqual(blocking);
		expect(paintedCard(kept, true, true).join("\n")).toContain("Reading the Beta cache table");
	});
});
