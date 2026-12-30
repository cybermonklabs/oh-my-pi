/**
 * Drives four temporary leases of a parent without a session file through the ends that used to remove one: a
 * one-shot run's end, a failed eval run's end, a detached run whose job row is evicted and whose manager is disposed,
 * and a run whose late cleanup writes after it returns. Prints `{ leases, files }`, then exits through the process's
 * own cleanup (`postmortem.quit`), exit-only callbacks included. The caller checks what is left on disk.
 *
 * With `planted`, a deleter of the four leases is registered in the exit cleanup: the control, in which none is left.
 */
import { vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	runStructuredSubagent,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { postmortem } from "@oh-my-pi/pi-utils";

const mode = process.argv[2];
if (mode !== "plain" && mode !== "planted") throw new Error("usage: temporary-lease-lifetime-probe <plain|planted>");

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read"],
};

const session = {
	cwd: "/tmp",
	hasUI: false,
	settings: Settings.isolated({
		"task.maxRecursionDepth": 2,
		"task.isolation.enabled": false,
		"isolation.backend": "rcopy",
	}),
	getSessionFile: () => null,
	getSessionSpawns: () => "*",
	getSessionAgents: () => [],
	getPlanModeState: () => undefined,
} as unknown as ToolSession;

function result(id: string, failed: boolean): SingleResult {
	return {
		index: 0,
		id,
		agent: "worker",
		agentSource: "bundled",
		task: "Inspect the target.",
		exitCode: failed ? 1 : 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
		...(failed ? { error: "agent failed" } : {}),
	};
}

const files: string[] = [];
const leases: string[] = [];
function publish(dir: string, id: string): void {
	for (const name of [`${id}.md`, `${id}.jsonl`]) {
		const file = path.join(dir, name);
		fs.writeFileSync(file, `${id}\n`);
		files.push(file);
	}
}

/** How the next run ends: as it returns, failed, or in a late cleanup the probe lets go on after it returns. */
let next: "publish" | "fail" | "late" = "publish";
const lateGate = Promise.withResolvers<void>();
let lateWrite: Promise<void> | undefined;
vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
	const dir = options.artifactsDir ?? "";
	leases.push(dir);
	if (next === "late") {
		lateWrite = lateGate.promise.then(() => publish(dir, options.id));
		options.onCleanupDeferred?.(lateWrite);
	} else {
		publish(dir, options.id);
	}
	return result(options.id, next === "fail");
});

function request(overrides: Partial<StructuredSubagentRequest> = {}): StructuredSubagentRequest {
	return { session, invocationKind: "task", assignment: "Inspect the target.", agent: "worker", ...overrides };
}

await runStructuredSubagent(request());
next = "fail";
await runStructuredSubagent(request({ invocationKind: "eval" }));

next = "publish";
const manager = new AsyncJobManager({ onJobComplete: () => {}, retentionMs: 0 });
const jobId = manager.register("task", "detached worker", async () => {
	await runStructuredSubagent(request({ detached: true }));
	return "done";
});
await manager.getJob(jobId)?.promise;
await manager.drainDeliveries({ timeoutMs: 2_000 });
if (manager.getJob(jobId)) throw new Error("the job's row was not evicted");
await manager.dispose();

next = "late";
await runStructuredSubagent(request());
lateGate.resolve();
await lateWrite;

if (mode === "planted") {
	postmortem.register(
		"planted-lease-deleter",
		() => {
			for (const dir of leases) fs.rmSync(dir, { recursive: true, force: true });
		},
		{ exitOnly: true },
	);
}

process.stdout.write(`${JSON.stringify({ leases, files })}\n`);
await postmortem.quit(0);
