/**
 * A killed subagent of a parent without a session file keeps its transcript for the life of the process.
 *
 * A parent without a session file (`--no-session`, an SDK host) spawns a kept-alive subagent. Its transcript is written
 * into a temporary lease, `<tmpdir>/omp-task-<id>`. The subagent finishes and stays adopted by the lifecycle. Then the
 * parent kills it, as the Agent Hub does (`release(id, ref, { tombstone: true })`). `agent-lifecycle.ts` says a killed
 * agent is revived from its transcript, so after the kill the transcript must still be there: `history://<id>` reads it,
 * and a message reopens the agent. If the repair is missing, the kill runs the lease's last release hook
 * (`holdTemporaryArtifacts` in `task/structured-subagent.ts`), which deletes the directory with the transcript.
 *
 * The rows run one root session from `createAgentSession` with the `task` tool against an Anthropic Messages stub, the
 * subagent on the root's thread (`task.workerThreads: 0`), as `parked-subagent-wake-after-revive.test.ts` does. The
 * spawned agent is `blocking`, so the spawn runs in the parent's turn and its result is delivered inline.
 */
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("@omp-lease-kill-", "test/temporary-lease-kept-after-kill", { irc: true });

/** In the parent's prompt only; the stub tells the parent's requests by it. */
const PARENT_MARK = "LEASE-KILL-PARENT";
/** The subagent's task; the stub tells the subagent's requests by it, and its transcript holds it. */
const SUB_TASK = "lease-kill-sub: check the fixture rows and stop.";
/** The message the parent sends the killed subagent. */
const WAKE_BODY = "Main asks the killed subagent for one status line.";
const MODEL = "stub-model";
const SELECTOR = `stub/${MODEL}`;

/** The one agent discovery finds: blocking, so the spawn is not a background job. */
const AGENT: AgentDefinition = {
	name: "task",
	description: "Fixture task agent",
	systemPrompt: "You check fixture rows and report what you found.",
	source: "bundled",
	blocking: true,
};

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> };
type Message = { role?: string; content?: unknown };
type MessagesRequest = { system?: unknown; messages?: Message[]; tools?: Array<{ name?: string }> };

/** Text of the user turns: string content and text blocks, never tool results. */
function userTexts(messages: Message[]): string {
	return messages
		.filter(message => message.role === "user")
		.flatMap(message => {
			if (typeof message.content === "string") return [message.content];
			if (!Array.isArray(message.content)) return [];
			return message.content.flatMap(part =>
				part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
					? [part.text]
					: [],
			);
		})
		.join("\n");
}

/** An Anthropic Messages stub: the parent spawns one subagent, the subagent answers, a woken subagent says so. */
class Stub {
	#messageId = 0;
	#toolId = 0;
	subagentRequests = 0;
	wakeSeen = false;

	answer(raw: string): Response {
		const request = JSON.parse(raw) as MessagesRequest;
		const messages = request.messages ?? [];
		const tools = (request.tools ?? []).map(tool => tool.name ?? "");
		const texts = userTexts(messages);
		if (texts.includes(PARENT_MARK) && tools.includes("task")) {
			if (messages.some(message => message.role === "assistant"))
				return this.#stream([{ type: "text", text: "Done." }]);
			return this.#stream([
				{
					type: "tool_use",
					name: "task",
					input: {
						context: "One kept-alive subagent of a parent without a session file.",
						tasks: [{ name: "LeaseWorker", task: SUB_TASK, solutionSpace: "Answer at once; no edits." }],
					},
				},
			]);
		}
		if (texts.includes("lease-kill-sub")) {
			this.subagentRequests++;
			if (texts.includes(WAKE_BODY)) {
				this.wakeSeen = true;
				return this.#stream([{ type: "text", text: "Woken: rows checked." }]);
			}
			return this.#stream([{ type: "text", text: "Rows checked." }]);
		}
		return this.#stream([{ type: "text", text: "Stub reply." }]);
	}

	#stream(blocks: Block[]): Response {
		const stopReason = blocks.some(block => block.type === "tool_use") ? "tool_use" : "end_turn";
		const events: Array<Record<string, unknown>> = [
			{
				type: "message_start",
				message: {
					id: `msg_stub_${++this.#messageId}`,
					type: "message",
					role: "assistant",
					model: MODEL,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 0 },
				},
			},
		];
		blocks.forEach((block, index) => {
			if (block.type === "text") {
				events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
				events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
			} else {
				events.push({
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: `toolu_stub_${++this.#toolId}`, name: block.name, input: {} },
				});
				events.push({
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
				});
			}
			events.push({ type: "content_block_stop", index });
		});
		events.push({
			type: "message_delta",
			delta: { stop_reason: stopReason, stop_sequence: null },
			usage: { output_tokens: 20 },
		});
		events.push({ type: "message_stop" });
		const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
	}
}

/** Polls until `done` holds or `deadlineMs` passes; returns whether it held. */
async function waitFor(done: () => boolean, deadlineMs: number): Promise<boolean> {
	const deadline = Date.now() + deadlineMs;
	while (!done()) {
		if (Date.now() > deadline) return false;
		// Real time: the subagent's turn and the wake run on the real event loop against the HTTP stub.
		await Bun.sleep(50);
	}
	return true;
}

it("keeps a killed subagent's transcript in its parent's temporary lease: history:// reads it and a message reopens the agent", async () => {
	const stub = new Stub();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname.endsWith("/v1/messages"))
				return stub.answer(await request.text());
			return Response.json({ data: [], has_more: false });
		},
	});
	const cwd = workspace.join("home", "work");
	const modelsPath = workspace.join("models.yml");
	await Bun.write(
		modelsPath,
		[
			"providers:",
			"  stub:",
			`    baseUrl: http://127.0.0.1:${server.port}`,
			"    apiKey: placeholder-not-a-credential",
			"    api: anthropic-messages",
			"    auth: apiKey",
			"    disableStrictTools: true",
			"    models:",
			`      - id: ${MODEL}`,
			"        name: Stub",
			"        reasoning: false",
			"        input: [text]",
			"        contextWindow: 1000000",
			"        maxTokens: 8192",
			"        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
			"",
		].join("\n"),
	);
	// Leases go to `os.tmpdir()`: a root of this test's own.
	const savedTmpdir = process.env.TMPDIR;
	const tmp = workspace.join("tmp");
	fs.mkdirSync(tmp, { recursive: true });
	process.env.TMPDIR = tmp;
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
	const authStorage = createInMemoryAuthStorage();
	let root: AgentSession | undefined;
	try {
		const modelRegistry = new ModelRegistry(authStorage, modelsPath);
		await modelRegistry.refresh();
		const model = modelRegistry.find("stub", MODEL);
		if (!model) throw new Error(`setup: models.yml at ${modelsPath} gave no ${SELECTOR}`);
		const settings = Settings.isolated({
			// No idle timer: the finished subagent stays idle and adopted until the kill.
			"task.agentIdleTtlMs": 0,
			"task.workerThreads": 0,
			"compaction.enabled": false,
			"retry.enabled": false,
			"providers.cacheWarming": "off",
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"marketplace.autoUpdate": "off",
			modelRoles: { default: SELECTOR },
		});
		// The parent has no session file: `SessionManager.inMemory`, as `--no-session` runs.
		({ session: root } = await createAgentSession({
			cwd,
			authStorage,
			modelRegistry,
			model,
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			toolNames: ["task", "read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
		}));
		if (root.sessionManager.getSessionFile()) throw new Error("setup: the parent has a session file");
		// As main.ts installs it: a parked or killed subagent revives from its transcript.
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: root,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
			}),
			() => 0,
		);

		await root.prompt(`${PARENT_MARK}: start the subagent.`);
		await root.waitForIdle();
		const parentId = root.getAgentId() ?? "main";
		const sub = AgentRegistry.global()
			.list()
			.find(ref => ref.id !== parentId && ref.kind !== "main");
		if (!sub) throw new Error("setup: the spawn registered no subagent");
		const id = sub.id;
		const sessionFile = sub.sessionFile;
		if (!sessionFile) throw new Error(`setup: subagent ${id} has no session file`);
		if (!path.basename(path.dirname(sessionFile)).startsWith("omp-task-")) {
			throw new Error(`setup: subagent ${id}'s transcript ${sessionFile} is not in a temporary lease`);
		}
		if (!fs.existsSync(sessionFile)) throw new Error(`setup: subagent ${id}'s transcript is missing before the kill`);
		if (!(await waitFor(() => AgentRegistry.global().get(id)?.status === "idle", 30_000))) {
			throw new Error(`setup: subagent ${id} did not go idle: ${AgentRegistry.global().get(id)?.status}`);
		}
		const router = InternalUrlRouter.instance();
		const caller = { cwd, sessionId: root.sessionManager.getSessionId() };
		const readHistory = async (): Promise<string> => {
			try {
				const resource = await router.resolve(`history://${id}`, caller);
				return String(resource.content);
			} catch (error) {
				return `history:// failed: ${error instanceof Error ? error.message : String(error)}`;
			}
		};
		if (!(await readHistory()).includes(SUB_TASK))
			throw new Error("setup: history:// lacks the task before the kill");

		// The parent kills the finished subagent, as the Agent Hub does.
		const ref = AgentRegistry.global().get(id);
		if (!ref) throw new Error(`setup: subagent ${id} left the registry before the kill`);
		expect(await AgentLifecycleManager.global().release(id, ref, { tombstone: true })).toBe(true);

		const transcriptKept = fs.existsSync(sessionFile);
		const history = await readHistory();
		const receipt = await IrcBus.global().send({ from: parentId, to: id, body: WAKE_BODY });
		const woken = receipt.outcome !== "failed" && (await waitFor(() => stub.wakeSeen, 30_000));

		expect({
			transcriptKeptAfterKill: transcriptKept,
			historyReadsTranscriptAfterKill: history.includes(SUB_TASK) ? true : history.slice(0, 200),
			messageReopensKilledAgent: receipt.outcome === "failed" ? `failed: ${receipt.error}` : receipt.outcome,
			reopenedAgentReadsMessage: woken,
		}).toEqual({
			transcriptKeptAfterKill: true,
			historyReadsTranscriptAfterKill: true,
			messageReopensKilledAgent: "revived",
			reopenedAgentReadsMessage: true,
		});
	} finally {
		await AgentLifecycleManager.global().dispose();
		await root?.dispose();
		authStorage.close();
		await server.stop(true);
		if (savedTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmpdir;
	}
}, 120_000);
