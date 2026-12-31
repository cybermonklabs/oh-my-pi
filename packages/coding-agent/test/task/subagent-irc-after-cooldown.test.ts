/**
 * A peer messages parked subagents while every model they can use cools past `retry.maxDelayMs`. Each message revives
 * its subagent, and the wake turn ends on the route stop before any request goes out, so no turn answers it then. Once
 * the cooldown ends, each subagent answers both messages; a held message the bus cannot deliver then (its recipient was
 * removed meanwhile) is reported to its sender. The rows run one root session with the `task` tool against an
 * Anthropic Messages stub, the subagents on the root's thread (`task.workerThreads: 0`), parking through the
 * lifecycle's own idle timer and reviving from their transcripts, as in production. The rows wait in real time: the
 * cooldown is the model registry's own record against the wall clock, and the stub answers over real HTTP, which fake
 * timers cannot drive.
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

const workspace = useMockWorkspace("@omp-subagent-irc-after-cooldown-", "test/subagent-irc-after-cooldown", {
	irc: true,
});

/** In every prompt of the parent and in nothing a subagent sees; the stub tells the parent's requests by it. */
const PARENT_MARK = "IRC-AFTER-COOLDOWN-PARENT";
/** In each subagent's task: `irc-cooldown-sub-<n>`, which the stub tells its requests by. */
const SUBAGENT_PATTERN = /irc-cooldown-sub-(\d+)/;
const SUBAGENTS = 3;
/** The peer's two messages, sent at once: the second reaches each subagent while the wake the first started runs. */
const MESSAGES = ["A first message, while the model cools.", "A second message, right behind the first."];
/** What the bus tells the sender of a held message it could not deliver once the cooldown ended. */
const UNDELIVERED_NOTICE = "could not answer your message while every model it can use was cooling";
const MODEL = "stub-model";
const SELECTOR = `stub/${MODEL}`;
/**
 * The lifecycle's idle timer parks each finished subagent this long after it finishes. Longer than the session's 1 s
 * idle delivery window, whose close starts a revived subagent's wake turn: at 500 ms the timer's second firing met
 * that close, and one revived subagent parked without the turn.
 */
const IDLE_TTL_MS = 2_000;
/** How long the model cools from the first message: far past `retry.maxDelayMs`, so each wake turn stops. */
const COOLDOWN_MS = 12_000;
/** How long a step of a row may take. */
const STEP_DEADLINE_MS = 60_000;
/** How long past the cooldown's end a row waits for the answers. */
const ANSWER_WAIT_MS = 30_000;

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
 * An Anthropic Messages stub. The parent's first request of a prompt gets one batched `task` call of
 * {@link SUBAGENTS} subagents; a subagent's request gets `yield` (text when no `yield` is offered). It counts, per
 * subagent and message of {@link MESSAGES}, the requests that answer it (hold it after the conversation's last
 * answer), the requests that land while the model cools, and keeps the user text of each subagent's requests.
 */
class Stub {
	#messageId = 0;
	#toolId = 0;
	coolingUntil = 0;
	coolingRequests = 0;
	readonly answers = new Map<number, number[]>();
	readonly texts = new Map<number, string[]>();

	answer(raw: string): Response {
		const request = JSON.parse(raw) as MessagesRequest;
		const messages = request.messages ?? [];
		const tools = (request.tools ?? []).map(tool => tool.name ?? "");
		const texts = userTexts(messages);
		if (Date.now() < this.coolingUntil) this.coolingRequests++;
		if (texts.includes(PARENT_MARK) && tools.includes("task")) {
			const prompt = messages.findLastIndex(m => m.role === "user" && userTexts([m]).includes(PARENT_MARK));
			if (messages.slice(prompt + 1).some(m => m.role === "assistant"))
				return this.#stream([{ type: "text", text: "Done." }]);
			const tasks = Array.from({ length: SUBAGENTS }, (_, index) => ({
				name: subagentId(index + 1),
				task: `irc-cooldown-sub-${pad(index + 1)}: yield at once.`,
				solutionSpace: "Yield at once; no edits.",
			}));
			return this.#stream([
				{ type: "tool_use", name: "task", input: { context: "IRC messages during a model cooldown.", tasks } },
			]);
		}
		const match = SUBAGENT_PATTERN.exec(systemText(request.system)) ?? SUBAGENT_PATTERN.exec(texts);
		if (!match) return this.#stream([{ type: "text", text: "Stub reply." }]);
		const sub = Number(match[1]);
		this.texts.set(sub, [...(this.texts.get(sub) ?? []), texts]);
		const unanswered = userTexts(messages.slice(messages.findLastIndex(m => m.role === "assistant") + 1));
		const answers = this.answers.get(sub) ?? MESSAGES.map(() => 0);
		MESSAGES.forEach((body, index) => {
			if (unanswered.includes(body)) answers[index] = (answers[index] ?? 0) + 1;
		});
		this.answers.set(sub, answers);
		const done = `subagent ${pad(sub)} done`;
		return tools.includes("yield")
			? this.#stream([{ type: "tool_use", name: "yield", input: { data: done } }])
			: this.#stream([{ type: "text", text: done }]);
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

/** Sends `message` from `from` to each of `ids`; returns the failed sends. */
async function send(from: string, ids: readonly string[], message: string): Promise<unknown[]> {
	const deps = { registry: AgentRegistry.global(), senderId: from };
	const results = await Promise.all(ids.map(to => executeSend(deps, { to, message })));
	return results.filter(result => result.isError);
}

interface Run {
	stub: Stub;
	/** When the cooldown ended (epoch ms), when the row cooled the model. */
	cooledUntil: number | undefined;
	messaged: string[];
}

/**
 * Starts {@link SUBAGENTS} subagents, waits until each finished and parked, then (with `cooling`) cools the model for
 * {@link COOLDOWN_MS}, and has `Sub0001` send both {@link MESSAGES} at once to each other subagent. Waits until every
 * wake turn ended, runs `beforeEnd` (still inside the cooldown), and returns once `settled` holds or
 * {@link ANSWER_WAIT_MS} after the cooldown's end (or after the sends, without one) passed.
 */
async function run(
	cooling: boolean,
	settled: (stub: Stub, messaged: string[]) => boolean,
	beforeEnd?: (messaged: string[]) => Promise<void>,
): Promise<Run> {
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
	await fs.mkdir(cwd, { recursive: true });
	const authStorage = createInMemoryAuthStorage();
	let session: AgentSession | undefined;
	try {
		const modelRegistry = new ModelRegistry(authStorage, modelsPath);
		await modelRegistry.refresh();
		const model = modelRegistry.find("stub", MODEL);
		if (!model) throw new Error(`models.yml at ${modelsPath} gave no ${SELECTOR}`);
		const settings = Settings.isolated({
			"task.agentIdleTtlMs": IDLE_TTL_MS,
			"task.workerThreads": 0,
			"compaction.enabled": false,
			"retry.enabled": false,
			// A run that meets a cooldown longer than this ends on a route stop, as it does past the 30-minute default.
			"retry.maxDelayMs": 1_000,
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
			() => IDLE_TTL_MS,
		);
		const jobs = root.asyncJobManager;
		if (!jobs) throw new Error("the root session has no async job manager");

		await root.prompt(`${PARENT_MARK}: start the subagents.`);
		await waitUntil("every subagent's first run", () => {
			const subs = subagentRefs();
			const delivery = jobs.getDeliveryState();
			return (
				subs.length === SUBAGENTS &&
				subs.every(ref => ref.status === "idle" || ref.status === "parked") &&
				jobs.getRunningJobs().length === 0 &&
				delivery.queued === 0 &&
				!delivery.delivering &&
				!root.isStreaming
			);
		});
		await root.waitForIdle();
		await waitUntil("every subagent parked", allParked);

		// By id: the registry lists an agent that registered again (a park and revive) last.
		const ids = subagentRefs().map(ref => ref.id);
		const [sender, ...messaged] = ids.sort();
		expect([sender, ...messaged]).toEqual(Array.from({ length: SUBAGENTS }, (_, index) => subagentId(index + 1)));
		const cooledUntil = cooling ? Date.now() + COOLDOWN_MS : undefined;
		if (cooledUntil !== undefined) {
			stub.coolingUntil = cooledUntil;
			modelRegistry.suppressSelector(SELECTOR, cooledUntil, { cause: "test: a rate limit" });
		}
		const sentAt = Date.now();
		const failed = (await Promise.all(MESSAGES.map(body => send(sender!, messaged, body)))).flat();
		expect(failed).toEqual([]);
		await waitUntil("the messaged subagents' revival", () =>
			messaged.every(id => {
				const ref = AgentRegistry.global().get(id);
				return ref !== undefined && ref.status !== "parked";
			}),
		);
		await Bun.sleep(1_000);
		await waitUntil("the wake turns' end", noSubagentRunning);
		if (cooledUntil !== undefined) {
			await Bun.sleep(1_000);
			await waitUntil("the wake turns' end", noSubagentRunning);
			await beforeEnd?.(messaged);
			// A wake turn that started after the end found the route instead of stopping: the scenario did not happen.
			expect(Date.now()).toBeLessThan(cooledUntil);
			await Bun.sleep(cooledUntil - Date.now());
		}
		const waitFrom = cooledUntil ?? sentAt;
		const answerDeadline = waitFrom + ANSWER_WAIT_MS;
		while (!settled(stub, messaged) && Date.now() < answerDeadline) await Bun.sleep(100);
		// Let what the answers set going end before the teardown.
		await waitUntil("the last turns' end", noSubagentRunning);
		return { stub, cooledUntil, messaged };
	} finally {
		await AgentLifecycleManager.global().dispose();
		await session?.dispose();
		authStorage.close();
		await server.stop(true);
	}
}

/** Per messaged subagent, whether each of {@link MESSAGES} drew at least one answering request. */
function answered(stub: Stub, messaged: string[]): boolean[][] {
	return messaged.map(id => {
		const sub = Number(id.slice(3));
		return MESSAGES.map((_, index) => (stub.answers.get(sub)?.[index] ?? 0) > 0);
	});
}

function allAnswered(stub: Stub, messaged: string[]): boolean {
	return answered(stub, messaged).every(row => row.every(Boolean));
}

function report(result: Run): string {
	return JSON.stringify({
		answers: [...result.stub.answers],
		coolingRequests: result.stub.coolingRequests,
		senderRequests: result.stub.texts.get(1)?.length ?? 0,
	});
}

// The control: with no cooldown, each message revives its subagent and the wake turn answers it at once.
it("answers a peer's two messages to parked subagents when no model cools", async () => {
	const result = await run(false, allAnswered);
	expect(answered(result.stub, result.messaged), report(result)).toEqual(
		result.messaged.map(() => MESSAGES.map(() => true)),
	);
}, 180_000);

// If this regresses, a peer's message that reaches a parked subagent during a model cooldown is never answered: the
// wake turn it started ends on the route stop, the subagent parks, and nothing wakes it when the cooldown ends.
it("answers a peer's two messages to parked subagents once the cooldown that stopped their wake turns ends", async () => {
	const result = await run(true, allAnswered);
	// The cooldown held: no request went out while the model cooled.
	expect(result.stub.coolingRequests, report(result)).toBe(0);
	expect(answered(result.stub, result.messaged), report(result)).toEqual(
		result.messaged.map(() => MESSAGES.map(() => true)),
	);
}, 180_000);

// If this regresses, a held message whose recipient is gone when the cooldown ends is dropped, and its sender never
// learns that nobody answered it.
it("tells the sender when a message held through the cooldown cannot be delivered after it", async () => {
	const removed = subagentId(SUBAGENTS);
	const noticed = (stub: Stub): boolean => (stub.texts.get(1) ?? []).some(text => text.includes(UNDELIVERED_NOTICE));
	const result = await run(true, noticed, async () => {
		await waitUntil("every subagent parked", allParked);
		expect(await AgentLifecycleManager.global().release(removed)).toBe(true);
		expect(AgentRegistry.global().get(removed)).toBeUndefined();
	});
	expect(result.stub.coolingRequests, report(result)).toBe(0);
	expect(noticed(result.stub), report(result)).toBe(true);
}, 180_000);
