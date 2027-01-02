/**
 * Child process of unsent-exit-workers.test.ts: a lead runs 20 subagents at once, so subagent worker threads host
 * most of them (the pool starts workers from 9 runs in flight on); then the session store goes away, each subagent's
 * last entries are refused, and the process waits for the SIGTERM the test sends.
 *
 * Usage: bun unsent-exit-workers-child.ts DIR ORDER, with the environment unreachable-store-hook.ts reads, which
 * watches DIR/artifacts, where the subagents' transcripts are.
 * - ORDER `retire`: the exit's cleanup disposes of the worker pool, as the command line's does
 *   (`subagentWorkerPool`), so each worker ends before the main thread's exit report runs.
 * - ORDER `main-first`: nothing disposes of the pool, so every worker still runs when the main thread's exit report
 *   runs.
 * Each subagent's task names it (`omp-test-unsent-<id>`). Its first model call waits until every run made one; then
 * the store goes away, and each call answers with a `read` of DIR/work/<id>.txt, whose assistant message and tool
 * result the store refuses; the next call waits until it is aborted. The child then writes DIR/placement.json: the
 * ids, and the runs in flight on the main thread and on each worker.
 */
import "../fixtures/unreachable-store-hook";
import * as fs from "node:fs";
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { CostGate } from "../../src/session/cost-gate";
import { SessionManager } from "../../src/session/session-manager";
import { runSubprocess } from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "../../src/thread/subagent-worker";
import { EventBus } from "../../src/utils/event-bus";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const [dir, order] = process.argv.slice(2) as [string, "retire" | "main-first"];
const SUBAGENTS = 20;
const MODEL = "fake/fake-model";
/** In the subagents' system prompt only, so a side request quoting a task is never a run's own call. */
const AGENT_MARKER = `omp-test-unsent-agent-${Bun.randomUUIDv7("hex")}`;
const TASK = /omp-test-unsent-(s\d\d)\b/;
const work = path.join(dir, "work");
const marker = process.env.OMP_TEST_STORE_AWAY_MARKER;
const agentDir = process.env.PI_CODING_AGENT_DIR;
if (!marker || !agentDir) throw new Error("OMP_TEST_STORE_AWAY_MARKER and PI_CODING_AGENT_DIR must be set");

const ids = Array.from({ length: SUBAGENTS }, (_, index) => `s${String(index).padStart(2, "0")}`);

type Reply = { text: string } | { tool: string; args: Record<string, unknown> };

/** `reply` as an OpenAI-compatible server streams it. */
function streamed(reply: Reply): Response {
	const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
	const delta =
		"text" in reply
			? { role: "assistant", content: reply.text }
			: {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: `call_${reply.tool}`,
							type: "function",
							function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
						},
					],
				};
	const frames = [
		{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" }] },
		{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
	];
	const body = `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

interface ChatMessage {
	role: string;
	content?: unknown;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

function isChatMessage(value: unknown): value is ChatMessage {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "role") === "string";
}

/** Resolves once every id of {@link ids} is in `seen`. */
function everyRun(): { seen: Set<string>; all: Promise<void>; add(id: string): void } {
	const seen = new Set<string>();
	const all = Promise.withResolvers<void>();
	return {
		seen,
		all: all.promise,
		add(id) {
			seen.add(id);
			if (seen.size === SUBAGENTS) all.resolve();
		},
	};
}

const firstCalls = everyRun();
const secondCalls = everyRun();
const storeAway = Promise.withResolvers<void>();

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) {
			return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
		}
		if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const body: unknown = await request.json();
		const raw: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "messages") : undefined;
		const messages = Array.isArray(raw) ? raw.filter(isChatMessage) : [];
		const system = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		const lastUser = messages.findLast(message => message.role === "user");
		const id = system.includes(AGENT_MARKER) ? TASK.exec(messageText(lastUser?.content))?.[1] : undefined;
		const last = messages.at(-1);
		if (id && last?.role === "user") {
			firstCalls.add(id);
			await storeAway.promise;
			return streamed({ tool: "read", args: { path: path.join(work, `${id}.txt`) } });
		}
		if (id && last?.role === "tool") {
			secondCalls.add(id);
			const aborted = Promise.withResolvers<void>();
			request.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			return streamed({ text: "stopped" });
		}
		return streamed({ text: "pong" });
	},
});

postmortem.installProcessHandlers();
SessionManager.keepUnsentAtExit(path.join(dir, "unsent-sessions"));
fs.mkdirSync(work, { recursive: true });
for (const id of ids) fs.writeFileSync(path.join(work, `${id}.txt`), `tool result of ${id}\n`);
const modelsPath = path.join(agentDir, "models.yml");
await Bun.write(
	modelsPath,
	`providers:
  fake:
    baseUrl: http://127.0.0.1:${server.port}/v1
    auth: none
    api: openai-completions
    models:
      - id: fake-model
        name: Fake Model
        reasoning: false
        cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }
`,
);
const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage, modelsPath);
await modelRegistry.refresh();
const settings = Settings.isolated({
	"task.agentIdleTtlMs": 0,
	"task.completionProbe": false,
	"compaction.enabled": false,
	"retry.enabled": false,
	"todo.enabled": false,
	"todo.reminders": false,
	"advisor.enabled": false,
	modelRoles: { default: MODEL },
});
const pool = new SubagentWorkerPool({
	maxWorkers: () => 4,
	idleMs: 600_000,
	worker: { entry: new URL("../fixtures/unreachable-store-worker.ts", import.meta.url), initTimeoutMs: 60_000 },
});
setSubagentWorkerPoolForTests(pool);
if (order === "retire") postmortem.register("subagent-worker-pool", () => pool.dispose(), { exitOnly: true });

const agent: AgentDefinition = {
	name: "task",
	description: "exit record test agent",
	systemPrompt: `You are a test agent (${AGENT_MARKER}).`,
	source: "bundled",
	tools: ["read"],
};
const costGate = new CostGate(settings, 0, () => {});
const eventBus = new EventBus();
const jobs = new AsyncJobManager({ maxRunningJobs: 4 });
for (const [index, id] of ids.entries()) {
	// The runs end only with the process.
	void runSubprocess({
		cwd: work,
		agent,
		task: `omp-test-unsent-${id}`,
		index,
		id,
		description: `exit records ${id}`,
		modelOverride: MODEL,
		settings,
		authStorage,
		modelRegistry,
		costGate,
		asyncJobManager: jobs,
		eventBus,
		artifactsDir: path.join(dir, "artifacts"),
		enableLsp: false,
		enableMCP: false,
		taskDepth: 0,
	}).catch(() => undefined);
}
await firstCalls.all;
fs.writeFileSync(marker, "");
storeAway.resolve();
await secondCalls.all;
await Bun.write(
	path.join(dir, "placement.json"),
	JSON.stringify({ ids, main: pool.mainRuns, workers: pool.workers().map(worker => worker.runs) }),
);
process.stdout.write("placed\n");
