/**
 * Runs a vibe worker's turn on a job manager that answers whether the turn's outcome was delivered as a subagent
 * worker's does, over the worker's link to main, and fails the turn's run before the run reads that answer: the first
 * run's job is cancelled before the run starts (`first`), or a follow-up turn's parked worker cannot be revived
 * (`follow-up`). The link then closes before main's answer comes back, which rejects the answer. Prints as JSON why
 * the turn's run failed and which rejections the process saw unhandled. It runs in a process of its own: Bun's test
 * runner fails a test on any unhandled rejection.
 */
import { spyOn } from "bun:test";
import * as os from "node:os";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { RpcClosedError } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { macrotask } from "../helpers/history-failure";

const [run] = process.argv.slice(2);
if (run !== "first" && run !== "follow-up") throw new Error("usage: vibe-early-failure-probe <first|follow-up>");

const unhandled: string[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason instanceof Error ? reason.message : String(reason));
});

/** A worker's job manager: main's answer to `awaitDelivery` crosses the link, which closes before it arrives. */
class WorkerLinkJobManager extends AsyncJobManager {
	readonly #answers: Array<(error: Error) => void> = [];

	override awaitDelivery(_jobId: string): Promise<boolean> {
		const { promise, reject } = Promise.withResolvers<boolean>();
		this.#answers.push(reject);
		return promise;
	}

	closeLink(): void {
		for (const reject of this.#answers.splice(0)) reject(RpcClosedError.forLink("worker↔main", "worker stopped"));
	}
}

const OWNER = "vibe-parent";
const manager = new WorkerLinkJobManager({});
const parent = {
	cwd: os.tmpdir(),
	settings: Settings.isolated({ "task.workerThreads": 0 }),
	asyncJobManager: manager,
	getAgentId: () => OWNER,
	getSessionId: () => "vibe-parent-session",
	getSessionFile: () => null,
	getArtifactsDir: () => null,
	taskDepth: 0,
	enableLsp: false,
} as unknown as ToolSession;
const registry = VibeSessionRegistry.global();

let jobId: string;
if (run === "first") {
	const spawned = await registry.spawn(parent, { cli: "fast", prompt: "initial work" });
	jobId = spawned.jobId;
	// Cancelled while the turn prepares its run's options, before the run starts.
	manager.cancel(jobId);
} else {
	const firstRun = Promise.withResolvers<void>();
	spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		options.resultTaken?.catch(() => {});
		await firstRun.promise;
		return {
			index: 0,
			id: options.id,
			agent: "task",
			agentSource: "bundled",
			task: "initial work",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 0,
		};
	});
	const spawned = await registry.spawn(parent, { cli: "fast", prompt: "initial work" });
	// The worker parks after its first turn, and nothing can revive it.
	AgentRegistry.global().register({
		id: spawned.id,
		displayName: spawned.id,
		kind: "sub",
		parentId: OWNER,
		session: null,
		status: "parked",
	});
	firstRun.resolve();
	await manager.getJob(spawned.jobId)!.promise;
	const sent = await registry.send(parent, { session: spawned.id, message: "next task" });
	if (sent.mode !== "turn") throw new Error(`the message did not start a turn: ${sent.mode}`);
	jobId = sent.jobId!;
}
await manager.getJob(jobId)!.promise;
const job = manager.getJob(jobId)!;
manager.closeLink();
await macrotask();
console.log(JSON.stringify({ failed: job.errorText ?? job.resultText, unhandled }));
await manager.dispose({ timeoutMs: 100 });
process.exit(0);
