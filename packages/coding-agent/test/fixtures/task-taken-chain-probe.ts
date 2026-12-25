/**
 * Runs a background `task` run on a subagent worker's job manager, whose answer to whether the job's outcome was
 * delivered comes over the worker's link to main, and whose link then closes before that answer arrives, which rejects
 * it. `attach-throws`: the call adopts a speculative run that already ended and retained its artifacts, and the job's
 * hand-over of them fails (a sync call to main that got no reply), so `attach` throws and discards the run.
 * `setup-throws`: the call's isolated run cannot prepare its isolation (its directory is no git checkout), so the
 * subagent setup throws before the executor starts. `run-ends-early`: a `SpawnRun` alone, adopted, ends without reading
 * the answer. Prints as JSON how the job or run ended and which rejections the process saw unhandled. It runs in a
 * process of its own: Bun's test runner fails a test on any unhandled rejection.
 */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolCall, AgentToolResult, SpeculativeOperationSink } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TextTap } from "@oh-my-pi/pi-coding-agent/job-widgets/text-tap";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { SpawnRun } from "@oh-my-pi/pi-coding-agent/task/spawn-run";
import type { TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { RpcClosedError, RpcTimeoutError } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { TaskToolDetails } from "@oh-my-pi/pi-tui/tools/task";
import { macrotask } from "../helpers/history-failure";

const [mode] = process.argv.slice(2);
if (mode !== "attach-throws" && mode !== "setup-throws" && mode !== "run-ends-early") {
	throw new Error("usage: task-taken-chain-probe <attach-throws|setup-throws|run-ends-early>");
}

const unhandled: string[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason instanceof Error ? reason.message : String(reason));
});

const linkClosed = () => RpcClosedError.forLink("worker↔main", "worker stopped");

if (mode === "run-ends-early") {
	const answer = Promise.withResolvers<boolean>();
	const failed = { content: [{ type: "text", text: "Task execution failed: setup refused" }], isError: true };
	const run = new SpawnRun(
		{ acquire: async () => {}, release: () => {} },
		async () => failed as AgentToolResult<TaskToolDetails>,
		{ detached: true },
	);
	run.attach({ resultTaken: answer.promise });
	const result = await run.result;
	answer.reject(linkClosed());
	await macrotask();
	console.log(JSON.stringify({ ended: result.content[0]?.type === "text" ? result.content[0].text : "", unhandled }));
	process.exit(0);
}

/** A worker's job manager: main's answers cross the link, which closes before `awaitDelivery`'s answer arrives. */
class WorkerLinkJobManager extends AsyncJobManager {
	readonly #answers: Array<(error: Error) => void> = [];
	#nextSyncCallFails = false;

	override awaitDelivery(_jobId: string): Promise<boolean> {
		const { promise, reject } = Promise.withResolvers<boolean>();
		this.#answers.push(reject);
		return promise;
	}

	override getJob(id: string) {
		if (this.#nextSyncCallFails) {
			this.#nextSyncCallFails = false;
			throw new RpcTimeoutError(`RPC link worker↔main: getJob got no reply within its deadline`);
		}
		return super.getJob(id);
	}

	failNextSyncCall(): void {
		this.#nextSyncCallFails = true;
	}

	closeLink(): void {
		for (const reject of this.#answers.splice(0)) reject(linkClosed());
	}
}

const manager = new WorkerLinkJobManager({ onJobComplete: () => {} });
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-taken-chain-"));
const session = {
	cwd,
	hasUI: false,
	settings: Settings.isolated({
		"async.enabled": true,
		"task.batch": true,
		...(mode === "setup-throws" ? { "task.isolation.enabled": true } : {}),
	}),
	getSessionFile: () => null,
	getSessionSpawns: () => "*",
	getAgentId: () => null,
	asyncJobManager: manager,
} as unknown as ToolSession;
spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
	agents: [{ name: "task", description: "General-purpose task agent", systemPrompt: "task", source: "bundled" }],
	projectAgentsDir: null,
});
let executorStarted = false;
spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
	executorStarted = true;
	return {
		index: 0,
		id: options.id ?? "?",
		agent: "task",
		agentSource: "bundled",
		task: "task prompt",
		assignment: "Do A.",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
});
// The speculative run closes its tools tap once it settled, its artifacts retained by then.
const settled = Promise.withResolvers<void>();
spyOn(TextTap.prototype, "close").mockImplementation(() => settled.resolve());

const sink: SpeculativeOperationSink = {
	maxInFlight: 2,
	admit: async () => undefined,
	authorizeLaunch: async () => ({ allowed: true }),
	close: () => {},
};
const toolCall: AgentToolCall = { type: "toolCall", id: "tc-taken-chain", name: "task", arguments: {} };
const single = {
	context: "ctx",
	tasks: [{ name: "Alpha", agent: "task", task: "Do A.", ...(mode === "setup-throws" ? { isolated: true } : {}) }],
};
const tool = await TaskTool.create(session);
if (mode === "attach-throws") {
	const launch = (await tool.speculation.stream?.open({ coordinator: sink, parentToolCallId: toolCall.id })) as
		| TaskLaunchSession
		| undefined;
	if (!launch) throw new Error("expected a task launch session");
	launch.update(toolCall, JSON.stringify(single));
	await settled.promise;
	manager.failNextSyncCall();
	launch.finalize({ toolCall, args: single });
}
await tool.execute(toolCall.id, single);
const job = manager.getJob("Alpha");
if (!job) throw new Error("the call registered no job for Alpha");
await job.promise;
manager.closeLink();
await macrotask();
console.log(
	JSON.stringify({ status: job.status, failed: job.errorText ?? job.resultText, executorStarted, unhandled }),
);
await manager.dispose({ timeoutMs: 100 });
fs.rmSync(cwd, { recursive: true, force: true });
process.exit(0);
