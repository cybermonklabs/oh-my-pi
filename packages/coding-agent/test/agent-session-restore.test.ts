import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	restoreTerminatedBashJobs,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	isRestoreSkippedCallResult,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { RESTORED_SUBAGENTS_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
<<<<<<< HEAD
import { BUILTIN_TOOLS, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { MAX_STATUS_EVENTS } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { EvalTool, type EvalToolParams } from "@oh-my-pi/pi-coding-agent/tools/eval";
||||||| 571236a1085b
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
=======
import { restoreRunsBatchAgain } from "@oh-my-pi/pi-coding-agent/task/restore";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
>>>>>>> 899836acd5f0
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";

const model = sonnet();
const user = (content: string): Message => ({ role: "user", content, timestamp: Date.now() });
const call = (id: string, name: string, args: Record<string, unknown>) =>
	assistantMessage(model, [{ type: "toolCall", id, name, arguments: args }]);
const abort = (overrides: Partial<AssistantMessage> = {}) =>
	assistantMessage(model, [], { stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR, ...overrides });
const userAbort = (overrides: Partial<AssistantMessage> = {}) =>
	abort({ errorMessage: "Interrupted by user", ...overrides });
const toolResult = (id: string, toolName: string, text: string, extra?: Partial<ToolResultMessage>): Message => ({
	role: "toolResult",
	toolCallId: id,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: Date.now(),
	...extra,
});
const backgrounded = (toolCallId: string, jobId: string) =>
	toolResult(toolCallId, "bash", `Backgrounded as job ${jobId}`, {
		details: { async: { state: "running", jobId, type: "bash" } },
	});
const reply = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });

/** A transcript step: a message to append, or a direct write to the manager. */
type Step = Message | ((manager: SessionManager) => void);

const signalExit = { reason: "sighup", kind: "signal", recordedAt: new Date().toISOString() };
const exit: Step = m => void m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, signalExit);
/** The marker a session persists as a tool call starts running. */
const startMarker =
	(toolCallId: string, toolName: string): Step =>
	m =>
		void m.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId,
			toolName,
			startedAt: new Date().toISOString(),
		});
const quit: Step = m =>
	void m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { ...signalExit, reason: "quit", kind: "normal" });
/** An eval state snapshot persisted as a custom message. */
const snapshot: Step = m =>
	void m.appendMessage({
		role: "custom",
		customType: EVAL_STATE_CONTEXT_TYPE,
		content: "<system-reminder>eval</system-reminder>",
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	});
/** An eval state snapshot persisted as a custom message entry. */
const snapshotEntry: Step = m =>
	void m.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "<system-reminder>eval</system-reminder>", false);
const extensionPrompt: Step = m => void m.appendCustomMessageEntry("extension-prompt", "check the build", true);
/** The records resume-time exit recovery (sdk.ts) closes a cut-off turn with. */
const recover: Step = m => {
	const branch = m.getBranch();
	const closing = createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true });
	if (!closing) throw new Error("Expected an unfinished turn to close");
	for (const result of createInterruptedToolResults(branch)) m.appendMessage(result);
	m.appendMessage(closing);
};
const answered: Step[] = [user("say hi"), assistantMessage(model, [{ type: "text", text: "hi" }])];

function transcript(...steps: Step[]): SessionManager {
	const manager = SessionManager.inMemory();
	for (const step of steps) {
		if (typeof step === "function") step(manager);
		else manager.appendMessage(step);
	}
	return manager;
}

const probeSchema = type({ value: "string" });

/** A `probe` tool handing each run's `value` to `run`. */
function probeTool(run: (value: string, signal?: AbortSignal) => unknown): AgentTool {
	const tool: AgentTool<typeof probeSchema, { value: string }> = {
		name: "probe",
		label: "Probe",
		description: "Probe tool",
		parameters: probeSchema,
		async execute(_toolCallId, params, signal) {
			await run(params.value, signal);
			return { content: [{ type: "text", text: `ok:${params.value}` }], details: params };
		},
	};
	return tool as AgentTool;
}

function asyncResultText(session: AgentSession): string | undefined {
	const msg = session.agent.state.messages.find(m => m.role === "custom" && m.customType === "async-result");
	return msg?.role === "custom" ? String(msg.content) : undefined;
}

async function restoreAndSettle(session: AgentSession) {
	await expect(session.restoreInterruptedTurn()).resolves.toBe(true);
	await session.waitForIdle();
}

describe("AgentSession.restoreInterruptedTurn (omp --restore)", () => {
	const harness = useSessionHarness();

	/** A session over `sessionManager`'s transcript as `--resume` builds it, its model answering from `responses`. */
	function open(
		sessionManager: SessionManager,
		tools: AgentTool[] = [],
		responses: MockHandler[] = [],
		toolSession?: ToolSession,
	) {
		const created = harness.create({
			sessionManager,
			tools,
			messages: sessionManager.buildSessionContext().messages,
			mock: { responses },
			settings: { "compaction.enabled": false, "retry.enabled": false },
			evalToolSession: toolSession,
			agentId: toolSession?.getAgentId?.() ?? undefined,
			ownedAsyncJobManager:
				toolSession?.asyncJobManager instanceof AsyncJobManager ? toolSession.asyncJobManager : undefined,
		});
		created.session.subscribe(() => {});
		return created;
	}

	const toolSessionWith = (extra: Partial<ToolSession>): ToolSession => ({
		cwd: harness.dir.path(),
		hasUI: false,
		settings: Settings.isolated({ "launch.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		...extra,
	});

	/** A `wait` tool over a fresh job manager, recording the text of its last result. */
	function waitHarness() {
		const manager = new AsyncJobManager({});
		const toolSession = toolSessionWith({ getAgentId: () => "main", asyncJobManager: manager });
		let replayedText = "";
		const waitTool = new WaitTool(toolSession);
		const executeWait = waitTool.execute.bind(waitTool);
		waitTool.execute = async (toolCallId, params, signal, onUpdate) => {
			const result = await executeWait(toolCallId, params, signal, onUpdate);
			replayedText = result.content.find(block => block.type === "text")?.text ?? "";
			return result;
		};
		return { manager, toolSession, tools: [waitTool as AgentTool], replayedText: () => replayedText };
	}

	/** The model's answer to a cut-off `wait` whose outcome is unknown: it calls `wait` again. */
	const waitAgain: MockResponse = { content: [{ type: "toolCall", name: "wait", arguments: {} }] };

	/** A wait harness plus a session restoring a turn exit recovery closed in `wait` after backgrounding `command` as bg_1. */
	function openWait(command: string, responses: MockHandler[], ...between: Step[]) {
		const wait = waitHarness();
		const sessionManager = transcript(
			user("run"),
			call("call_bash", "bash", { command }),
			backgrounded("call_bash", "bg_1"),
			...between,
			call("call_wait", "wait", {}),
			recover,
		);
		return { ...wait, ...open(sessionManager, wait.tools, responses, wait.toolSession) };
	}

	/** Runs `prompt` in a session persisted to disk, stops it with `stop` once `started` settles, and returns its file. */
	async function runAndStop(
		prompt: string,
		tools: AgentTool[],
		responses: MockHandler[],
		started: Promise<void>,
		stop: (session: AgentSession) => Promise<void>,
	): Promise<string> {
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const { session } = open(sessionManager, tools, responses);
		const running = session.prompt(prompt).catch(() => {});
		await started;
		await stop(session);
		await running;
		return sessionManager.getSessionFile()!;
	}

	const reopen = async (file: string, tools?: AgentTool[], responses?: MockHandler[]) =>
		open(await SessionManager.open(file), tools, responses);

	const largeHeredoc = `cat <<'EOF'\n${"echo payload-line\n".repeat(1_200)}EOF_SENTINEL\nEOF`;

	it("goes on with a crash-cut turn without replaying the call whose outcome is unknown", async () => {
		const executed: string[] = [];
		// The process died with `probe` unanswered: no start marker, no tool result, no session_exit record.
		const { session, mock } = open(
			transcript(user("run the probe"), call("call_1", "probe", { value: "again" })),
			[probeTool(v => executed.push(v))],
			[reply("done after restore")],
		);
		await restoreAndSettle(session);
		expect(executed).toEqual([]);
		expect(mock.calls[0]?.context.messages.at(-1)).toMatchObject({
			role: "toolResult",
			toolCallId: "call_1",
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("outcome is unknown") }],
		});
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "done after restore" }] });
	});

	/** Exit recovery's closing of the cut-off batch, each result passed through `edit`. */
	const closedWith =
		(edit: (result: ToolResultMessage) => ToolResultMessage): ((manager: SessionManager) => void) =>
		m => {
			const branch = m.getBranch();
			const closing = createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true });
			if (!closing) throw new Error("Expected an unfinished turn to close");
			for (const result of createInterruptedToolResults(branch)) m.appendMessage(edit(result));
			m.appendMessage(closing);
		};

	it.each([false, true])("persists a child receipt without replaying an unknown sibling (closed=%s)", async closed => {
		const previousError = { type: "text" as const, text: "The request failed after the job started" };
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(
				user("run the probes"),
				assistantMessage(
					model,
					[
						{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "child" } },
						{ type: "toolCall", id: "call_2", name: "probe", arguments: { value: "write" } },
					],
					{ stopReason: "toolUse" },
				),
				// Startup's exit recovery may close the batch first; the child call keeps its own error.
				...(closed
					? [
							closedWith(result =>
								result.toolCallId === "call_1" ? { ...result, content: [previousError] } : result,
							),
						]
					: []),
			),
			[probeTool(v => executed.push(v))],
			[reply("recovered")],
		);
		const forecast = restoreRunsBatchAgain(session.sessionManager.getBranch(), new Set(["call_1", "call_2"]));
		await expect(session.restoreInterruptedTurn({ relaunched: { call_1: ["Worker"] } })).resolves.toBe(true);
		await session.waitForIdle();
		expect({ forecast, executed }).toEqual({ forecast: false, executed: [] });
		const sent = mock.calls[0]?.context.messages;
		expect(sent?.find(message => message.role === "toolResult" && message.toolCallId === "call_2")).toMatchObject({
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("outcome is unknown") }],
		});
		expect(sent?.find(message => message.role === "toolResult" && message.toolCallId === "call_1")).toMatchObject({
			isError: true,
			content: [
				{ type: "text", text: expect.stringContaining("Subagent Worker it started was relaunched") },
				closed ? previousError : { type: "text", text: expect.stringContaining("outcome is unknown") },
			],
		});
		const entry = session.sessionManager
			.getBranch()
			.findLast(
				entry =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "call_1",
			);
		expect(entry?.type === "message" && isRestoreSkippedCallResult(entry.message)).toBe(true);
	});

	it.each([{ __synthetic: true, executed: false }, { mcpOutcome: "not_sent" }])(
		"forecasts and replays a batch with explicit proof of non-dispatch: %j",
		async details => {
			const executed: string[] = [];
			const { session } = open(
				transcript(
					user("run the probe"),
					call("call_1", "probe", { value: "again" }),
					closedWith(result => ({ ...result, details })),
				),
				[probeTool(v => executed.push(v))],
				[reply("done")],
			);
			expect(restoreRunsBatchAgain(session.sessionManager.getBranch(), new Set(["call_1"]))).toBe(true);
			await restoreAndSettle(session);
			expect(executed).toEqual(["again"]);
		},
	);

	it("updates an earlier child receipt in the saved transcript without duplicating its tool result", async () => {
		const manager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		manager.appendMessage(user("run the probe"));
		manager.appendMessage(call("call_1", "probe", { value: "write" }));
		closedWith(result => ({
			...result,
			content: [{ type: "text", text: "Earlier child receipt" }, ...result.content],
			details: { restoreSkippedCall: true, existingEvidence: "previous restore" },
		}))(manager);
		const executed: string[] = [];
		const { session } = open(manager, [probeTool(v => executed.push(v))], [reply("done")]);

		await expect(session.restoreInterruptedTurn({ ran: { call_1: ["Worker"] } })).resolves.toBe(true);
		await session.waitForIdle();
		await manager.flush();

		const results = (await SessionManager.open(file))
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			toolCallId: "call_1",
			isError: true,
			content: [
				{ type: "text", text: expect.stringContaining("read it with `read agent://Worker`") },
				{ type: "text", text: expect.stringContaining("outcome is unknown") },
			],
			details: { restoreSkippedCall: true, existingEvidence: "previous restore" },
		});
		expect(executed).toEqual([]);
	});

	it.each([
		// A crash while `probe` ran: no tool result, no session_exit record.
		{ label: "a crash cut off", steps: [] },
		// The call took its own process down, which still persisted the call's result (an error) and the abort.
		{
			label: "its own process exit cut off",
			steps: [exit, toolResult("call_1", "probe", "raw output", { isError: true }), abort()],
		},
	])("never runs a call that started again after $label: the model answers from its outcome", async ({ steps }) => {
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(
				user("run the probe"),
				call("call_1", "probe", { value: "again" }),
				startMarker("call_1", "probe"),
				...steps,
			),
			[probeTool(v => executed.push(v))],
			[reply("checked the outcome")],
		);
		await restoreAndSettle(session);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "checked the outcome" }] });
	});

	it("names subagents going on as background jobs instead of running their cut-off spawning call again", async () => {
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(user("fan out"), call("call_1", "probe", { value: "spawn" })),
			[probeTool(v => executed.push(v))],
			[reply("waiting on Cut")],
		);
		await expect(
			session.restoreInterruptedTurn({ relaunched: { call_1: ["Cut"], call_old: ["Stale"] } }),
		).resolves.toBe(true);
		await session.waitForIdle();
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		const sent = JSON.stringify(mock.calls[0]!.context.messages);
		expect(sent).toContain("`Cut`");
		expect(sent).not.toContain("Stale");
	});

	it("reports an unfinished background bash job, its label bounded, with unknown outcome to the wait the model calls again and to proc", async () => {
		const { manager, toolSession, replayedText, session, mock } = openWait(largeHeredoc, [waitAgain, reply("done")]);
		await restoreAndSettle(session);

		const label = manager.getJob("bg_1")?.label ?? "";
		expect(label).toMatch(/^[^\n]{117}\.\.\.$/);
		const proc = await new ProcProtocolHandler().resolve(parseInternalUrl("proc://bg_1"), { session: toolSession });
		for (const text of ["bg_1", "Previous OMP process exited", "outcome is unknown", "verify before rerunning"]) {
			expect(replayedText()).toContain(text);
			expect(proc.content).toContain(text);
		}
		expect(proc.content).toContain("bg_1 [bash] — failed");
		expect(replayedText()).toContain(`Label: ${label}`);
		expect(proc.content).toContain(label);
		expect(`${replayedText()}${proc.content}`).not.toContain("EOF_SENTINEL");
		expect(replayedText()).not.toContain("Nothing to wait for");
		expect(mock.calls.length).toBe(2);
		expect(asyncResultText(session)).toBeUndefined();

		manager.evictCompletedJobs();
		const nextId = manager.register("bash", "next command", async () => "done");
		expect(nextId).toBe("next-command");
		await manager.getJob(nextId)?.promise;
	});

<<<<<<< HEAD
	it("keeps proc handles for shell children and Eval-launched Bash jobs after a JSON round trip", async () => {
		const dir = TempDir.createSync("omp-restore-bash-jobs-");
		const cwd = dir.path();
		const live = new AsyncJobManager({});
		const fresh = new AsyncJobManager({});
		const settings = Settings.isolated({ "launch.enabled": false, "eval.py": false, "eval.autoProvision": false });
		const toolSession: ToolSession = {
			cwd,
			settings,
			hasUI: false,
			backgroundLifecycle: "interactive",
			asyncJobManager: live,
			getAgentId: () => "main",
			getSessionId: () => cwd,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getEvalKernelOwnerId: () => cwd,
			getAdvertisedEvalToolNames: () => ["bash"],
		};
		const bash = new BashTool(toolSession);
		const child = { command: "sleep 30 &" };
		const cell: EvalToolParams = {
			language: "js",
			code: `
				await tool.bash({ command: "printf inline", async: true });
				await sh("sleep 31 &");
				await tool.bash({ command: "sleep 34 &" });
				for (let i = 0; i <= ${MAX_STATUS_EVENTS}; i++) log("later");
				await tool.bash({ command: "sleep 32", timeout: 1.2 });
			`,
		};
		const root = { command: "sleep 33", timeout: 1.2 };
		const journal = transcript(
			user("start jobs"),
			assistantMessage(model, [
				{ type: "toolCall", id: "child", name: "bash", arguments: child },
				{ type: "toolCall", id: "cell", name: "eval", arguments: cell },
				{ type: "toolCall", id: "root", name: "bash", arguments: root },
			]),
		);
		try {
			const bridgedBash = (await BUILTIN_TOOLS.bash(toolSession)) ?? undefined;
			toolSession.getToolForEvalBridge = name => (name === "bash" ? bridgedBash : undefined);
			const results = [
				{ id: "child", name: "bash", result: await bash.execute("child", child) },
				{ id: "cell", name: "eval", result: await new EvalTool(toolSession).execute("cell", cell) },
				{ id: "root", name: "bash", result: await bash.execute("root", root) },
			];
			for (const { id, name, result } of results) {
				expect(result.isError).not.toBe(true);
				journal.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: name,
					isError: false,
					timestamp: Date.now(),
					...result,
				});
			}

			const branch = JSON.parse(JSON.stringify(journal.getBranch()));
			expect(hasRestorableTurn(branch)).toBe(true);
			const jobs = live.getRunningJobs();
			expect(jobs.map(job => job.label).sort()).toEqual([
				"sleep 30",
				"sleep 31",
				"sleep 32",
				"sleep 33",
				"sleep 34",
			]);

			restoreTerminatedBashJobs(branch, fresh, "main");
			const proc = new ProcProtocolHandler();
			const restoredSession = { ...toolSession, asyncJobManager: fresh };
			for (const { id, label } of jobs) {
				const result = await proc.resolve(parseInternalUrl(`proc://${id}`), { session: restoredSession });
				expect(result.content).toContain(`${id} [bash] — failed — ${label}`);
				expect(result.content).toContain("its outcome is unknown");
			}
			expect(new Set(fresh.getAllJobs().map(job => job.id))).toEqual(new Set(jobs.map(job => job.id)));
		} finally {
			live.cancelAll();
			await Promise.all([live.dispose(), fresh.dispose(), journal.close(), disposeVmContextsByOwner(cwd)]);
			releaseShellSessions(cwd);
			releaseShellSessions(`eval:${cwd}`);
			await dir.remove();
		}
	});

	it("replays a cut-off tool batch before delivering orphaned bash jobs' batched async-result with bounded labels", async () => {
||||||| 571236a1085b
	it("replays a cut-off tool batch before delivering orphaned bash jobs' batched async-result with bounded labels", async () => {
=======
	it("answers a cut-off tool batch from its unknown outcome before delivering orphaned bash jobs' batched async-result with bounded labels", async () => {
>>>>>>> 899836acd5f0
		const executed: string[] = [];
		const { manager, toolSession } = waitHarness();
		const batch = open(
			transcript(
				user("run two background jobs and probe"),
				assistantMessage(model, [
					{ type: "toolCall", id: "call_bash_1", name: "bash", arguments: { command: largeHeredoc } },
					{ type: "toolCall", id: "call_bash_2", name: "bash", arguments: { command: "sleep 60" } },
				]),
				backgrounded("call_bash_1", "bg_1"),
				backgrounded("call_bash_2", "bg_2"),
				call("call_probe", "probe", { value: "again" }),
				recover,
			),
			[probeTool(v => executed.push(v))],
			[reply("probe done"), reply("noted batch")],
			toolSession,
		);
		await restoreAndSettle(batch.session);
		expect(executed).toEqual([]);
		const batchText = asyncResultText(batch.session);
		expect(batchText).toContain("outcome is unknown");
		expect(batchText).toContain(`── Job bg_1 (${manager.getJob("bg_1")?.label}) ──`);
		expect(batchText).toContain("── Job bg_2 (sleep 60) ──");
		expect(batchText).not.toContain("EOF_SENTINEL");
	});

	it("does not publish lost bash jobs when restoreInterruptedTurn declines without a model", async () => {
		const { manager, session } = openWait("sleep 60", []);
		session.agent.state.model = undefined as unknown as typeof model;
		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(manager.getJob("bg_1")).toBeUndefined();
	});

<<<<<<< HEAD
	it("does not turn delivered Bash results into process-exit failures", async () => {
		const { manager, replayedText, session } = openWait("sleep 1", [reply("done")], m => {
			m.appendMessage(call("child", "bash", { command: "sleep 2 &" }));
			m.appendMessage(
				toolResult("child", "bash", "proc://sleep-2", {
					details: { backgroundJobs: [{ id: "sleep-2", label: "sleep 2" }] },
||||||| 571236a1085b
	it("does not turn an already delivered bash result into a process-exit failure", async () => {
		const { manager, replayedText, session } = openWait(
			"sleep 1",
			[reply("done")],
			m =>
				void m.appendCustomMessageEntry("async-result", "Background job bg_1 completed", true, {
					jobs: [{ jobId: "bg_1", type: "bash", status: "completed", label: "sleep 1" }],
=======
	it("does not turn an already delivered bash result into a process-exit failure", async () => {
		const { manager, replayedText, session } = openWait(
			"sleep 1",
			[waitAgain, reply("done")],
			m =>
				void m.appendCustomMessageEntry("async-result", "Background job bg_1 completed", true, {
					jobs: [{ jobId: "bg_1", type: "bash", status: "completed", label: "sleep 1" }],
>>>>>>> 899836acd5f0
				}),
			);
			m.appendMessage(call("cell", "eval", { language: "js", code: 'await sh("sleep 3 &")' }));
			m.appendMessage(
				toolResult("cell", "eval", "proc://sleep-3", {
					details: { backgroundJobs: [{ id: "sleep-3", label: "sleep 3" }] },
				}),
			);
			m.appendCustomMessageEntry("async-result", "Background jobs completed", true, {
				jobs: ["bg_1", "sleep-2", "sleep-3"].map(jobId => ({ jobId, type: "bash", status: "completed" })),
			});
		});
		await restoreAndSettle(session);
		expect(replayedText()).toContain("Nothing to wait for");
		expect(manager.getAllJobs()).toEqual([]);
	});

	for (const [label, skipped] of [
		["records a relaunched subagent without rerunning either crash-cut call", { relaunched: { call_1: ["Worker"] } }],
		[
			"does not run again a cut-off call an earlier restore did not run again, whose subagent ran since, and says where its result is",
			{ ran: { call_1: ["Worker"] } },
		],
		["reports ordinary unknown outcomes when restore relaunched no subagent", { relaunched: {} }],
	] as const) {
		it(label, async () => {
			// If this regresses, a call that started a subagent `--restore` relaunched, now or at an earlier restore,
			// runs again: its subagent's work starts a second time, and the parent gets two results for it.
			const executed: string[] = [];
			// The process died while both calls ran: no tool results, no session_exit record.
			const { session, mock } = open(
				transcript(
					user("run both probes"),
					assistantMessage(
						model,
						[
							{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "first" } },
							{ type: "toolCall", id: "call_2", name: "probe", arguments: { value: "second" } },
						],
						{ stopReason: "toolUse" },
					),
				),
				[probeTool(value => executed.push(value))],
				[{ content: ["done after restore"], stopReason: "stop" }],
			);

			await expect(session.restoreInterruptedTurn(skipped)).resolves.toBe(true);
			await session.waitForIdle();

			expect(executed).toEqual([]);
			expect(mock.calls.length).toBe(1);
			const first = session.agent.state.messages.findLast(
				message => message.role === "toolResult" && message.toolCallId === "call_1",
			);
			const text =
				first?.role === "toolResult"
					? first.content.map(part => (part.type === "text" ? part.text : "")).join("")
					: "";
			if ("relaunched" in skipped && "call_1" in skipped.relaunched) {
				expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("`Worker`");
				expect(text).toContain("is not run again");
				expect(text).toContain("Subagent Worker it started was relaunched by --restore and goes on with its work.");
				expect(text).toContain("as its own follow-up turn unless a `wait` takes it");
				expect(text).toContain(
					"Any of this call's work that had not started when it was cut off did not run either",
				);
			} else if ("ran" in skipped) {
				expect(text).toContain("is not run again");
				expect(text).toContain("Subagent Worker it started is not running");
				expect(text).toContain("read it with `read agent://Worker`");
			} else {
				expect(text).not.toContain("is not run again");
			}
			// The skip is marked in its details, which a later `--restore` reads, in memory and in the transcript.
			const isSkip = ("relaunched" in skipped && "call_1" in skipped.relaunched) || "ran" in skipped;
			expect(first !== undefined && isRestoreSkippedCallResult(first)).toBe(isSkip);
			await session.sessionManager.flush();
			const persisted = session.sessionManager
				.getBranch()
				.findLast(
					entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === "call_1",
				);
			expect(persisted?.type === "message" && isRestoreSkippedCallResult(persisted.message)).toBe(isSkip);
			if ("relaunched" in skipped && "call_1" in skipped.relaunched) {
				expect(
					session.sessionManager
						.getBranch()
						.filter(
							entry => entry.type === "custom_message" && entry.customType === RESTORED_SUBAGENTS_MESSAGE_TYPE,
						),
				).toEqual([
					expect.objectContaining({
						content: expect.stringContaining("`Worker`"),
						display: false,
					}),
				]);
			}
		});
	}

	it("goes on with a turn exit recovery closed when the eval state snapshot follows it, answering from its outcome (#16195)", async () => {
		const executed: string[] = [];
		// Eval history makes the reopened session persist an eval state snapshot right
		// after the turn the previous process's exit cut off and resume recovery closed.
		const { session, mock } = open(
			transcript(
				user("eval something"),
				call("call_eval", "eval", { code: "1" }),
				toolResult("call_eval", "eval", "1"),
				assistantMessage(model, [{ type: "text", text: "evaluated" }]),
				user("run the probe"),
				call("call_1", "probe", { value: "again" }),
				recover,
			),
			[probeTool(v => executed.push(v))],
			[reply("done")],
			toolSessionWith({ getEvalSessionId: () => "restore-eval-state" }),
		);
		const tail = session.sessionManager.getBranch().at(-1);
		expect(tail?.type === "custom_message" && tail.customType).toBe("eval-state-context");
		// The idle "F5 to Retry" row sees the closed turn through the snapshot too.
		expect(session.hasAbortedToolCallTail).toBe(true);

		await restoreAndSettle(session);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
	});

	it.each([
		// Lifecycle teardown of a running revived agent: the dispose itself cuts the request off.
		{ label: "process-exit dispose", reason: postmortem.Reason.EXIT, restored: true },
		// A host ending the process (a terminal restarting its panes, a closed pty).
		{ label: "SIGTERM dispose", reason: postmortem.Reason.SIGTERM, restored: true },
		{ label: "SIGHUP dispose", reason: postmortem.Reason.SIGHUP, restored: true },
		{ label: "SIGINT dispose", reason: postmortem.Reason.SIGINT, restored: false },
		// Task executor on manager shutdown: the run aborts first, then its session is released.
		{ label: "shutdown abort, then exit dispose", reason: postmortem.Reason.EXIT, abortFirst: true, restored: true },
		{ label: "normal quit", reason: undefined, restored: false },
	])("restores a request only a shutdown cut off: $label", async ({ reason, abortFirst, restored }) => {
		const requested = Promise.withResolvers<void>();
		const hanging = () => {
			requested.resolve();
			return { delayMs: 60_000, content: ["never streamed"] };
		};
		const file = await runAndStop("work", [], [hanging], requested.promise, async first => {
			if (abortFirst) await first.abort({ reason: INTERRUPTED_TURN_ERROR });
			await first.dispose(reason ? { reason } : undefined);
		});
		const { session, mock } = await reopen(file, [], [reply("done")]);
		expect(await session.restoreInterruptedTurn()).toBe(restored);
		await session.waitForIdle();
		expect(mock.calls.length).toBe(restored ? 1 : 0);
	});

	it("goes on again with a restored turn a second shutdown cut off, never running its started call again", async () => {
		let runs = 0;
		const started = Promise.withResolvers<void>();
		const hang = probeTool(async (_value, signal) => {
			runs++;
			started.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			throw new Error("probe aborted");
		});
		const probeCall = { content: [{ type: "toolCall" as const, name: "probe", arguments: { value: "again" } }] };
		const file = await runAndStop("run the probe", [hang], [probeCall], started.promise, first =>
			first.dispose({ reason: postmortem.Reason.EXIT }),
		);

		// The restored turn asks the model about the cut-off call's outcome, and the next shutdown cuts that request off.
		const requested = Promise.withResolvers<void>();
		const hanging = () => {
			requested.resolve();
			return { delayMs: 60_000, content: ["never streamed"] };
		};
		const { session: second } = await reopen(file, [hang], [hanging]);
		await expect(second.restoreInterruptedTurn()).resolves.toBe(true);
		await requested.promise;
		await second.dispose({ reason: postmortem.Reason.EXIT });

		const executed: string[] = [];
		const { session: third, mock } = await reopen(file, [probeTool(v => executed.push(v))], [reply("done")]);
		await restoreAndSettle(third);
		expect(runs).toBe(1);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
	});

	// An idle compaction persisted an eval snapshot after the finished turn, then omp got SIGHUP.
	const idleCompacted = [...answered, snapshot, exit];
	const declined: Record<string, Step[]> = {
		"a turn the user interrupted": [
			user("run the probe"),
			call("call_1", "probe", { value: "x" }),
			toolResult("call_1", "probe", "Execution interrupted", { isError: true }),
			userAbort(),
		],
		"a finished turn": answered,
		"a finished turn followed by an idle compaction's eval snapshot": idleCompacted,
		// An older release's resume read that snapshot as an unfinished tail and closed it; then another restart.
		"a finished turn whose idle snapshot an older release closed": [...idleCompacted, abort(), exit],
	};

	it.each(Object.entries(declined))("leaves %s as it is", async (_label, steps) => {
		const { session, mock } = open(transcript(...steps));
		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(mock.calls.length).toBe(0);
	});

	// An extension's prompt hit a context overflow; recovery compacted, wrote an eval snapshot,
	// and a hard kill (no exit recorded) cut off the retried request.
	const overflowKilled = [...answered, extensionPrompt, snapshot];
	// An idle compaction's snapshot, then an extension's prompt a kill cut off before any answer.
	const promptAfterSnapshot = [...answered, snapshot, extensionPrompt, exit];
	const restorable: Record<string, Step[]> = {
		// A compaction mid-turn: the prompt was never answered, then the snapshot, then a shutdown cut it off.
		"shutdown abort after a mid-turn snapshot": [user("go on"), snapshot, exit, abort()],
		// A restored request a second shutdown cut off: the first abort stays on disk before the second.
		"second shutdown abort": [user("go on"), abort(), exit, abort()],
		"second shutdown abort after the reopen's snapshot": [user("go on"), abort(), snapshotEntry, exit, abort()],
		// A `/retry` after a clean quit and reopen, cut off by SIGHUP: a live abort (it has `completedAt`).
		"live /retry abort after reopen": [
			user("go on"),
			userAbort(),
			quit,
			snapshotEntry,
			exit,
			abort({ completedAt: 1 }),
		],
		"shutdown abort of an extension prompt": [...answered, extensionPrompt, exit, abort()],
		"hard-killed extension prompt after overflow compaction": overflowKilled,
		// Killed again after `--restore` closed that turn with its recovery abort.
		"the same, killed again after its recovery abort": [...overflowKilled, recover],
		// Esc, then `/retry` that overflowed; recovery's snapshot follows the old user abort.
		"hard-killed /retry after overflow": [user("go on"), userAbort({ completedAt: 1 }), snapshot],
		"hard-killed extension prompt after quit and reopen": [...answered, quit, extensionPrompt, snapshot],
		"extension prompt after an idle snapshot": promptAfterSnapshot,
		"the same, closed by exit recovery": [...promptAfterSnapshot, recover],
	};
	// Rendered and saved, never sent to the model: it cannot have started a turn.
	const displayOnly: Step = m => void m.appendCustomMessageEntry("bash-row", "ls", true, undefined, "user", 1, true);
	const notRestorable: Record<string, Step[]> = {
		"older release's abort after a snapshot entry": [...answered, snapshotEntry, exit, abort()],
		"idle snapshot followed only by a display-only custom message": [...answered, snapshot, displayOnly, exit],
	};

	it.each(Object.entries(restorable))("hasRestorableTurn: %s", (_label, steps) => {
		expect(hasRestorableTurn(transcript(...steps).getBranch())).toBe(true);
	});

	it.each(Object.entries(notRestorable))("hasRestorableTurn rejects: %s", (_label, steps) => {
		expect(hasRestorableTurn(transcript(...steps).getBranch())).toBe(false);
	});

	/** The exit record a quit or a `/restart` writes as its session is disposed. */
	function appendDisposeExit(manager: SessionManager): void {
		const pendingToolCalls = collectPendingToolCalls(manager.getBranch());
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: new Date().toISOString(),
			...(pendingToolCalls.length > 0 ? { pendingToolCalls } : {}),
		});
	}

	/** Exit recovery as a process starts on the session: it closes a turn the recorded exit left unfinished. */
	function appendExitRecovery(manager: SessionManager): void {
		const branch = manager.getBranch();
		const abort = createInterruptedTurnAbortMessage(branch);
		if (abort) {
			for (const result of createInterruptedToolResults(branch)) manager.appendMessage(result);
			manager.appendMessage(abort);
		}
	}

	/** What a process writes as it starts on an eval session: exit recovery's closing of a cut-off turn, then a snapshot. */
	function appendProcessStart(manager: SessionManager): void {
		appendExitRecovery(manager);
		manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
	}

	it("runs a cut-off batch again exactly when restoreRunsBatchAgain says so, for each shape writers leave after its reply", async () => {
		// `task/restore` reads the first run of a batch a replay left only when restore runs that batch again
		// (`restoreRunsBatchAgain`). If this regresses, that decision and what `restoreInterruptedTurn` does part ways:
		// a subagent is relaunched beside a batch that runs again, or left while nothing runs its work again.
		const shapes: Array<{ label: string; after: (manager: SessionManager) => void; runsAgain: boolean }> = [
			{ label: "nothing after the reply (a crash mid call)", after: () => {}, runsAgain: false },
			{
				label: "a model change (a /retry replay's fallback revert), then a kill",
				after: manager => {
					manager.appendModelChange(`${model.provider}/${model.id}`);
				},
				runsAgain: false,
			},
			{
				label: "exit recovery's closing, then the startup snapshot",
				after: manager => {
					appendDisposeExit(manager);
					appendProcessStart(manager);
				},
				runsAgain: false,
			},
			{
				label: "an eval snapshot (a /tree move to the reply), then a kill",
				after: manager => {
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
				},
				runsAgain: false,
			},
			{
				label: "a model change, then a quit and the next start's exit recovery",
				after: manager => {
					manager.appendModelChange(`${model.provider}/${model.id}`);
					appendDisposeExit(manager);
					appendExitRecovery(manager); // the reply calls `probe`, not eval: the start writes no eval snapshot
				},
				runsAgain: false,
			},
			{
				label: "a model change, then a quit, omp -c and a /restart with no input, in a session with no eval call",
				after: manager => {
					manager.appendModelChange(`${model.provider}/${model.id}`);
					appendDisposeExit(manager);
					appendExitRecovery(manager);
					appendDisposeExit(manager);
					appendExitRecovery(manager);
				},
				runsAgain: false,
			},
			{
				label: "a model change, then the startup snapshot",
				after: manager => {
					manager.appendModelChange(`${model.provider}/${model.id}`);
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
				},
				runsAgain: false,
			},
			{
				label: "a /tree move's snapshot and summary, then a kill",
				after: manager => {
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
					manager.branchWithSummary(manager.getLeafId(), "S: what the branch did.");
				},
				runsAgain: false,
			},
			{
				label: "a /tree move's snapshot, then a /restart",
				after: manager => {
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
					appendDisposeExit(manager);
					appendProcessStart(manager);
				},
				runsAgain: false,
			},
			{
				label: "a /tree move's snapshot, then a quit, omp -c and a /restart with no input",
				after: manager => {
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
					appendDisposeExit(manager);
					appendProcessStart(manager);
					appendDisposeExit(manager);
					appendProcessStart(manager);
				},
				runsAgain: false,
			},
			{
				label: "a compaction and the eval snapshot it stores as a message, then a kill",
				after: manager => {
					const kept = manager.getLeafId();
					if (!kept) throw new Error("Expected the reply to keep");
					manager.appendCompaction("S: the work so far.", undefined, kept, 10_000);
					manager.appendMessage({
						role: "custom",
						customType: EVAL_STATE_CONTEXT_TYPE,
						content: "eval runtime state",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					});
				},
				runsAgain: false,
			},
			{
				label: "a session switch's closing: the interrupted-turn abort with no results",
				after: manager => {
					const abort = createInterruptedTurnAbortMessage(manager.getBranch(), undefined, { assumeExit: true });
					if (!abort) throw new Error("Expected the switch to close the turn");
					manager.appendMessage(abort);
				},
				runsAgain: false,
			},
			{
				label: "a compaction, then a reply that failed on its key",
				after: manager => {
					const kept = manager.getLeafId();
					if (!kept) throw new Error("Expected the reply to keep");
					manager.appendCompaction("S: the work so far.", undefined, kept, 10_000);
					manager.appendMessage(
						assistantMessage(model, [], {
							stopReason: "error",
							errorMessage: "No API key for provider: anthropic",
							credentialUnavailable: true,
						}),
					);
				},
				runsAgain: false,
			},
		];
		const seen: Array<{ label: string; rule: boolean; ran: boolean }> = [];
		for (const { label, after } of shapes) {
			const manager = SessionManager.inMemory();
			manager.appendMessage({ role: "user", content: "run the probe", timestamp: Date.now() });
			manager.appendMessage(
				assistantMessage(
					model,
					[{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "again" } }],
					{ stopReason: "toolUse" },
				),
			);
			after(manager);
			const rule = restoreRunsBatchAgain(manager.getBranch(), new Set(["call_1"]));
			const executed: string[] = [];
			const { session: restored } = open(
				manager,
				[probeTool(value => executed.push(value))],
				[{ content: ["done after restore"], stopReason: "stop" }],
			);
			if (await restored.restoreInterruptedTurn()) await restored.waitForIdle();
			await restored.dispose();
			seen.push({ label, rule, ran: executed.includes("again") });
		}

		expect(seen).toEqual(shapes.map(({ label, runsAgain }) => ({ label, rule: runsAgain, ran: runsAgain })));
	});
});
