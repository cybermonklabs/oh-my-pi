/**
 * The parent messages parked subagents. Each message revives its subagent, and the session holds the message for its
 * 1 s idle delivery window; the window's close starts the wake turn that answers it. The lifecycle's idle timer, armed
 * when the revive left the subagent idle, must not park it again before that turn has started and ended. The rows
 * run one root session with the `task` tool against an Anthropic Messages stub, the subagents on the root's thread
 * (`task.workerThreads: 0`), parking through the lifecycle's own idle timer and reviving from their transcripts, as
 * in production, in real time.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("@omp-parked-subagent-wake-", "test/parked-subagent-wake-after-revive", {
	irc: true,
});

/** In every prompt of the parent and in nothing a subagent sees; the stub tells the parent's requests by it. */
const PARENT_MARK = "PARKED-WAKE-PARENT";
/** In each subagent's task: `parked-wake-sub-<n>`, which the stub tells its requests by. */
const SUBAGENT_PATTERN = /parked-wake-sub-(\d+)/;
const MODEL = "stub-model";
const SELECTOR = `stub/${MODEL}`;
/** How long a step of a row may take. */
const STEP_DEADLINE_MS = 60_000;

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> };
type Message = { role?: string; content?: unknown };
type MessagesRequest = { system?: unknown; messages?: Message[]; tools?: Array<{ name?: string }> };

function pad(index: number): string {
	return String(index).padStart(4, "0");
}

function subagentId(index: number): string {
	return `Sub${pad(index)}`;
}

function systemText(system: unknown): string {
	if (typeof system === "string") return system;
	if (!Array.isArray(system)) return "";
	return system.map(block => (typeof block?.text === "string" ? block.text : "")).join("\n");
}

/** Text of the user turns: string content and text blocks, never tool results. */
function userTexts(messages: Message[]): string {
	const texts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") {
			texts.push(message.content);
			continue;
		}
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content)
			if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
	}
	return texts.join("\n");
}

/**
 * An Anthropic Messages stub. The parent's first request of a prompt gets one batched `task` call of `subagents`
 * subagents; a subagent's request gets a text answer. Per round (one message the parent sends), it records which
 * subagents sent a request that answers that round's message (holds it after the conversation's last answer), and
 * per message which subagents sent any request that holds it.
 */
class Stub {
	#messageId = 0;
	#toolId = 0;
	/** The round under way, and its message. */
	round = -1;
	body = "";
	readonly answeredInRound = new Map<number, Set<number>>();
	readonly seen = new Map<string, Set<number>>();

	constructor(readonly subagents: number) {}

	answer(raw: string): Response {
		const request = JSON.parse(raw) as MessagesRequest;
		const messages = request.messages ?? [];
		const tools = (request.tools ?? []).map(tool => tool.name ?? "");
		const texts = userTexts(messages);
		if (texts.includes(PARENT_MARK) && tools.includes("task")) {
			const prompt = messages.findLastIndex(m => m.role === "user" && userTexts([m]).includes(PARENT_MARK));
			if (messages.slice(prompt + 1).some(m => m.role === "assistant"))
				return this.#stream([{ type: "text", text: "Done." }]);
			const tasks = Array.from({ length: this.subagents }, (_, index) => ({
				name: subagentId(index + 1),
				task: `parked-wake-sub-${pad(index + 1)}: answer and stop.`,
				solutionSpace: "Answer at once; no edits.",
			}));
			return this.#stream([
				{ type: "tool_use", name: "task", input: { context: "Messages to parked subagents.", tasks } },
			]);
		}
		const match = SUBAGENT_PATTERN.exec(systemText(request.system)) ?? SUBAGENT_PATTERN.exec(texts);
		if (!match) return this.#stream([{ type: "text", text: "Stub reply." }]);
		const sub = Number(match[1]);
		for (const [body, subs] of this.seen) if (texts.includes(body)) subs.add(sub);
		const unanswered = userTexts(messages.slice(messages.findLastIndex(m => m.role === "assistant") + 1));
		if (this.round >= 0 && unanswered.includes(this.body)) this.answeredInRound.get(this.round)?.add(sub);
		return this.#stream([{ type: "text", text: `subagent ${pad(sub)} answered` }]);
	}

	startRound(round: number, body: string): void {
		this.round = round;
		this.body = body;
		this.answeredInRound.set(round, new Set());
		this.seen.set(body, new Set());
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

function subagentRefs(): AgentRef[] {
	return AgentRegistry.global()
		.list()
		.filter(ref => ref.kind === "sub");
}

/** Polls until `done` holds; throws after `deadlineMs`, naming `what` and each subagent's state. */
async function waitUntil(what: string, done: () => boolean, deadlineMs = STEP_DEADLINE_MS): Promise<void> {
	const deadline = Date.now() + deadlineMs;
	while (!done()) {
		if (Date.now() > deadline) {
			const states = subagentRefs()
				.map(ref => `${ref.id}:${ref.status}${ref.session ? "" : "(no session)"}`)
				.join(" ");
			throw new Error(`${what} did not happen within ${deadlineMs} ms (${states})`);
		}
		await Bun.sleep(20);
	}
}

function noSubagentRunning(): boolean {
	return subagentRefs().every(ref => ref.status !== "running");
}

function allParked(): boolean {
	const subs = subagentRefs();
	return subs.length > 0 && subs.every(ref => ref.status === "parked" && ref.session === null);
}

interface Options {
	subagents: number;
	/** `task.agentIdleTtlMs`: the lifecycle parks a subagent this long after it went idle. */
	idleTtlMs: number;
	/** Sent in turn by the parent, each to every subagent at once; each round waits until every subagent parked again. */
	messages: string[];
}

/**
 * Starts the subagents, waits until each finished and parked, then for each of `messages` in turn has the parent send
 * it to every subagent at once, waits until each revived, and then until each parked again.
 */
async function run(options: Options): Promise<Stub> {
	const stub = new Stub(options.subagents);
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
	await fs.mkdir(cwd, { recursive: true });
	const authStorage = createInMemoryAuthStorage();
	let session: AgentSession | undefined;
	try {
		const modelRegistry = new ModelRegistry(authStorage, modelsPath);
		await modelRegistry.refresh();
		const model = modelRegistry.find("stub", MODEL);
		if (!model) throw new Error(`models.yml at ${modelsPath} gave no ${SELECTOR}`);
		const settings = Settings.isolated({
			"task.agentIdleTtlMs": options.idleTtlMs,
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
		({ session } = await createAgentSession({
			cwd,
			authStorage,
			modelRegistry,
			model,
			sessionManager: SessionManager.create(cwd, workspace.join("sessions")),
			settings,
			toolNames: ["task", "read", "bash", "write"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
		}));
		const root = session;
		// As main.ts installs it: a parked subagent revives from its transcript.
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: root,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
			}),
			() => options.idleTtlMs,
		);
		const jobs = root.asyncJobManager;
		if (!jobs) throw new Error("the root session has no async job manager");

		await root.prompt(`${PARENT_MARK}: start the subagents.`);
		await waitUntil("every subagent's first run", () => {
			const subs = subagentRefs();
			const delivery = jobs.getDeliveryState();
			return (
				subs.length === options.subagents &&
				subs.every(ref => ref.status === "idle" || ref.status === "parked") &&
				jobs.getRunningJobs().length === 0 &&
				delivery.queued === 0 &&
				!delivery.delivering &&
				!root.isStreaming
			);
		});
		await root.waitForIdle();
		await waitUntil("every subagent parked", allParked);

		const ids = subagentRefs().map(ref => ref.id);
		const parentId = root.getAgentId() ?? "main";
		for (const [round, body] of options.messages.entries()) {
			stub.startRound(round, body);
			const awake = new Set<string>();
			const deps = { registry: AgentRegistry.global(), senderId: parentId };
			const sends = Promise.all(ids.map(to => executeSend(deps, { to, message: body })));
			await waitUntil(`round ${round}: every subagent revived`, () => {
				for (const ref of subagentRefs()) if (ref.status !== "parked") awake.add(ref.id);
				return awake.size === ids.length;
			});
			const failed = (await sends).filter(result => result.isError);
			expect(failed).toEqual([]);
			await waitUntil(`round ${round}: every subagent parked again`, allParked);
		}
		return stub;
	} finally {
		await AgentLifecycleManager.global().dispose();
		await session?.dispose();
		authStorage.close();
		await server.stop(true);
	}
}

/** Subagents (by number) that did not answer round `round`'s message in that round. */
function unanswered(stub: Stub, round: number): number[] {
	const answered = stub.answeredInRound.get(round) ?? new Set<number>();
	return Array.from({ length: stub.subagents }, (_, index) => index + 1).filter(sub => !answered.has(sub));
}

const FIRST = "A message from your parent: answer it.";
const SECOND = "A second message from your parent, after you parked again.";

// The control: an idle TTL well past the 1 s delivery window. Each subagent answers the message it was revived for.
it("answers the parent's message to each of eight parked subagents, idle TTL 2 s", async () => {
	const stub = await run({ subagents: 8, idleTtlMs: 2_000, messages: [FIRST] });
	expect(unanswered(stub, 0)).toEqual([]);
}, 120_000);

// If this regresses, a parked subagent that a message revives can park again before the wake turn the message started
// has run, and nothing answers the message until another one wakes the subagent. The second round shows whether the
// first message was kept for that later turn.
it("answers the parent's message to each of eight parked subagents, idle TTL 1 s", async () => {
	const stub = await run({ subagents: 8, idleTtlMs: 1_000, messages: [FIRST, SECOND] });
	const missed = unanswered(stub, 0);
	const keptForLater = missed.filter(sub => stub.seen.get(FIRST)?.has(sub) === true);
	expect({ missed, keptForLater, secondRoundMissed: unanswered(stub, 1) }).toEqual({
		missed: [],
		keptForLater: [],
		secondRoundMissed: [],
	});
}, 180_000);

// One message at a time to one parked subagent: each revives it, and its wake turn answers it.
it("answers each of six messages to one parked subagent, sent in turn, idle TTL 1 s", async () => {
	const messages = Array.from({ length: 6 }, (_, index) => `Message ${index + 1} from your parent: answer it.`);
	const stub = await run({ subagents: 1, idleTtlMs: 1_000, messages });
	expect(messages.map((_, round) => unanswered(stub, round).length)).toEqual(messages.map(() => 0));
}, 180_000);
