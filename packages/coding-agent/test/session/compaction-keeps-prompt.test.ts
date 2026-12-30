/**
 * A prompt the session accepted stands in the transcript once, in its place, also when its turn is cut before its request
 * went out. A manual compaction goes on in the same session, so the model then answers the prompt once, whatever becomes
 * of that compaction. Before, such a prompt was in no session file, and a compaction that committed also took it from the
 * model, with no word to anyone.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type as schemaType } from "@oh-my-pi/omptype";
import type { ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { endpoint, sse, textEvents } from "../../../ai/test/fixtures/openai-responses-server";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { installFullDisk } from "../helpers/refusing-session-stores";

const MODEL = buildModel({
	id: "gpt-4o-mini",
	name: "gpt-4o-mini",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

/** What becomes of the compaction. */
type Outcome = "succeeds" | "has nothing to compact" | "fails" | "is cancelled";
/** Where the turn that takes `SECOND` stands when the interruption starts. */
type Moment =
	| "its run has started"
	| "its credential is awaited"
	| "a listener gets its start event"
	| "a listener gets its end event"
	| "its request is out";

const FILLER = "filler ".repeat(1500);
const count = (text: string, word: string): number => text.split(word).length - 1;

/** The text of an entry a model reads as input: a user message or a custom one. */
function inputText(entry: SessionEntry): string {
	const content =
		entry.type === "message" && entry.message.role === "user"
			? entry.message.content
			: entry.type === "custom_message"
				? entry.content
				: "";
	return typeof content === "string" ? content : content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** A custom message that a user sent. */
const probe = (content: string) => ({ customType: "probe", content, display: true, attribution: "user" as const });

class Rig {
	session!: AgentSession;
	manager!: SessionManager;
	/** Bodies of the turns' own requests, without the compaction's. */
	readonly requests: string[] = [];
	/** Input messages the session's listeners saw end. */
	readonly seen: string[] = [];
	readonly #dir = TempDir.createSync("@compaction-keeps-prompt-");
	readonly #auth = createInMemoryAuthStorage();
	#credential?: { readonly asked: PromiseWithResolvers<void>; readonly given: PromiseWithResolvers<void> };
	#request?: PromiseWithResolvers<void>;
	/** Runs when the compaction asks for its summary, which then never comes. */
	onSummary?: () => void;

	private constructor(readonly outcome: Outcome) {}

	/**
	 * Opens a session on `model` (MODEL by default) that answered three turns. `opening: false` opens one that has
	 * answered none.
	 */
	static async open(
		outcome: Outcome,
		settings: {
			autoContinue?: boolean;
			extension?: ExtensionFactory;
			/** Recall from Hindsight memory before each turn. */
			hindsight?: boolean;
			model?: Model;
			opening?: boolean;
			responsesWebsockets?: boolean;
		} = {},
	): Promise<Rig> {
		const rig = new Rig(outcome);
		rig.#auth.keys.setRuntime("openai", "test-key");
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch((input, init) => rig.#answer(input, init)));
		rig.manager = SessionManager.create(rig.#dir.path(), rig.#dir.path());
		({ session: rig.session } = await createAgentSession({
			cwd: rig.#dir.path(),
			agentDir: rig.#dir.path(),
			authStorage: rig.#auth,
			modelRegistry: new ModelRegistry(rig.#auth, rig.#dir.join("models.yml")),
			sessionManager: rig.manager,
			settings: Settings.isolated({
				"compaction.keepRecentTokens": 100,
				"compaction.methodOrder": ["soft"],
				"compaction.autoContinue": settings.autoContinue ?? true,
				"providers.openaiResponsesWebsockets": settings.responsesWebsockets ?? false,
				...(settings.hindsight ? { "memory.backend": "hindsight" as const } : {}),
			}),
			model: settings.model ?? MODEL,
			disableExtensionDiscovery: true,
			extensions: settings.extension ? [settings.extension] : [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			getApiKey: async () => {
				const credential = rig.#credential;
				rig.#credential = undefined;
				credential?.asked.resolve();
				await credential?.given.promise;
				return "test-key";
			},
		}));
		const opening =
			settings.opening === false
				? []
				: outcome === "has nothing to compact"
					? ["EARLIER"]
					: ["EARLIER", "more", "again"];
		for (const text of opening) {
			await rig.session.prompt(outcome === "has nothing to compact" ? text : `${text} ${FILLER}`);
			await rig.session.waitForIdle();
		}
		rig.requests.length = 0;
		rig.session.subscribe(event => {
			if (event.type !== "message_end") return;
			const { message } = event;
			if (message.role !== "user" && message.role !== "custom") return;
			rig.seen.push(
				typeof message.content === "string"
					? message.content
					: message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
			);
		});
		return rig;
	}

	async #answer(input: string | URL | Request, init: RequestInit | undefined): Promise<Response> {
		const url = input instanceof Request ? input.url : String(input);
		const body = String(init?.body ?? "");
		const untilAborted = (): Promise<never> => {
			const aborted = Promise.withResolvers<never>();
			if (init?.signal?.aborted) aborted.reject(init.signal.reason);
			init?.signal?.addEventListener("abort", () => aborted.reject(init.signal?.reason), { once: true });
			return aborted.promise;
		};
		if (body.includes("<conversation>")) {
			if (this.outcome === "fails") return new Response('{"error":{"message":"no summary"}}', { status: 400 });
			const stop = this.outcome === "is cancelled" ? () => this.session.abortCompaction() : this.onSummary;
			if (stop) {
				const never = untilAborted();
				stop();
				return never;
			}
		} else {
			this.requests.push(body);
			const held = body.includes("SECOND") ? this.#request : undefined;
			if (held) {
				this.#request = undefined;
				held.resolve();
				return untilAborted();
			}
		}
		if (url.endsWith("/responses")) return sse(textEvents("ok", `resp_${this.requests.length}`));
		if (url.endsWith("/v1/pi/stream")) {
			const message = { ...createAssistantMessage("ok"), api: MODEL.api, provider: MODEL.provider, model: MODEL.id };
			return new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		}
		const chunk = {
			choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		};
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	}

	/**
	 * Starts `prompt`, starts a compaction (or `by`) at `moment` of its turn, runs `during` as soon as that runs, and
	 * waits for everything. Answers how the compaction ended and what the prompt returned.
	 */
	async interrupt<T>(
		moment: Moment,
		prompt: () => Promise<T>,
		steps: {
			before?: () => Promise<unknown>;
			during?: () => Promise<unknown>;
			by?: () => Promise<unknown>;
		} = {},
	): Promise<{ prompted: T; compaction: string }> {
		const credential = { asked: Promise.withResolvers<void>(), given: Promise.withResolvers<void>() };
		const reached = moment === "its credential is awaited" ? credential.asked : Promise.withResolvers<void>();
		let compacting: Promise<string> | undefined;
		const compact = () =>
			(compacting ??= (steps.by?.() ?? this.session.compact()).then(
				() => "done",
				(error: Error) => error.name,
			));
		if (moment === "its credential is awaited") this.#credential = credential;
		if (moment === "its request is out") this.#request = reached;
		const unsubscribe = this.session.subscribe(event => {
			if (moment === "its run has started" && event.type === "agent_start") reached.resolve();
			if (
				(moment === "a listener gets its start event" && event.type === "message_start") ||
				(moment === "a listener gets its end event" && event.type === "message_end")
			) {
				unsubscribe();
				// At once: the run delivers its next event, and the session stores the message, right after this.
				void compact();
				reached.resolve();
			}
		});
		const prompting = prompt();
		await reached.promise;
		unsubscribe();
		await steps.before?.();
		void compact();
		const during = steps.during?.();
		await nextTurn();
		credential.given.resolve();
		const prompted = await prompting;
		const compaction = await compact();
		await during;
		await this.session.waitForIdle();
		return { prompted, compaction };
	}

	/** Holds the first credential asked for after the next reply. Resolves, once it is asked for, to what gives it. */
	holdCredentialAfterReply(): Promise<() => void> {
		const credential = { asked: Promise.withResolvers<void>(), given: Promise.withResolvers<void>() };
		const unsubscribe = this.session.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			unsubscribe();
			this.#credential = credential;
		});
		return credential.asked.promise.then(() => credential.given.resolve);
	}

	/** Records a message without a turn, as the session does for an aside it folds into the transcript. */
	record(content: string): void {
		const message = { role: "custom" as const, ...probe(content), timestamp: Date.now() };
		this.session.agent.emitExternalEvent({ type: "message_start", message });
		this.session.agent.emitExternalEvent({ type: "message_end", message });
	}

	/** Position on the branch of each input entry that holds `text`. */
	entriesWith(text: string): number[] {
		return this.manager.getBranch().flatMap((entry, index) => (inputText(entry).includes(text) ? [index] : []));
	}

	/** Position on the branch of each finished reply. */
	replies(): number[] {
		return this.manager
			.getBranch()
			.flatMap((entry, index) =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop"
					? [index]
					: [],
			);
	}

	/** The context a process that opens the session file again starts with. */
	async reopened(): Promise<string> {
		const file = this.manager.getSessionFile();
		if (!file) throw new Error("the session has no file");
		await this.session.dispose();
		return JSON.stringify(await contextIn(file));
	}

	async [Symbol.asyncDispose](): Promise<void> {
		if (!this.session.isDisposed) await this.session.dispose();
		await this.manager.close();
		this.#auth.close();
		this.#dir.removeSync();
	}
}

/** Records a tool call and its result as the session's last turn: the model has not seen the result yet. */
function appendToolTurn(manager: SessionManager, result: string): void {
	const toolCall = { type: "toolCall" as const, id: "call_target", name: "read", arguments: { path: "probe" } };
	manager.appendMessage({
		...createAssistantMessage(""),
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		content: [toolCall],
		stopReason: "toolUse",
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: [{ type: "text", text: result }],
		isError: false,
		timestamp: Date.now(),
	});
}

/**
 * Gives the transcript turns of its own and a tool result the model has not seen, then has a compaction cut the run that
 * takes the result before its request goes out. Answers how the compaction ended.
 */
async function compactRunOnNewHistory(rig: Rig): Promise<string> {
	for (const text of ["NEW_A", "NEW_B", "NEW_C"]) {
		rig.manager.appendMessage({ role: "user", content: `${text} ${FILLER}`, timestamp: Date.now() });
		rig.manager.appendMessage(createAssistantMessage("ok"));
	}
	appendToolTurn(rig.manager, "NEW_TOOL_RESULT");
	rig.session.agent.replaceMessages(rig.manager.buildSessionContext().messages);
	const { compaction } = await rig.interrupt("its credential is awaited", () => rig.session.agent.continue());
	return compaction;
}

/** The file of a new session in another project: a switch to it asks `onCwdChange`. */
async function sessionIn(project: TempDir): Promise<string> {
	const manager = SessionManager.create(project.path(), project.path());
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	await manager.close();
	if (!file) throw new Error("the session has no file");
	return file;
}

/** The context a process that opens `file` starts with. */
async function contextIn(file: string): Promise<unknown> {
	const manager = await SessionManager.open(file);
	try {
		return manager.buildSessionContext().messages;
	} finally {
		await manager.close();
	}
}

function nextTurn(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	return turn.promise;
}

const ENDS: Record<Outcome, string> = {
	succeeds: "done",
	"has nothing to compact": "ManualCompactionNoOpError",
	fails: "ProviderHttpError",
	"is cancelled": "CompactionCancelledError",
};
const OUTCOMES = Object.keys(ENDS) as Outcome[];
const UNSENT = ["its run has started", "its credential is awaited"] as const;

describe("a prompt whose turn a manual compaction interrupts", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const outcome of OUTCOMES) {
		it.each(UNSENT)(
			`is stored and answered once when the compaction ${outcome} (it starts when %s)`,
			async moment => {
				await using rig = await Rig.open(outcome);
				const { prompted, compaction } = await rig.interrupt(moment, () => rig.session.prompt("SECOND"));

				expect({ prompted, compaction }).toEqual({ prompted: true, compaction: ENDS[outcome] });
				// One request carries it, once: none left before the compaction.
				expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
				expect(rig.seen).toEqual(["SECOND"]);
				const stored = rig.entriesWith("SECOND");
				expect(stored).toHaveLength(1);
				// In its place: after every earlier turn, before the compaction and before its own reply.
				const branch = rig.manager.getBranch();
				const compactionAt = branch.findIndex(entry => entry.type === "compaction");
				expect(compactionAt === -1 ? outcome !== "succeeds" : compactionAt > stored[0]).toBe(true);
				const replies = rig.replies();
				expect(replies.filter(at => at > stored[0])).toEqual([replies.at(-1)!]);
				expect(count(await rig.reopened(), "SECOND")).toBe(1);
			},
		);

		it(`is stored once when the compaction ${outcome} after the request went out`, async () => {
			await using rig = await Rig.open(outcome);
			const { prompted, compaction } = await rig.interrupt("its request is out", () => rig.session.prompt("SECOND"));

			expect({ prompted, compaction }).toEqual({ prompted: true, compaction: ENDS[outcome] });
			// The model had it before the interruption: only a compaction that leaves a session to go on with resumes.
			const resumes = outcome === "succeeds" || outcome === "has nothing to compact";
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual(resumes ? [1, 1] : [1]);
			expect(rig.seen).toEqual(["SECOND"]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			expect(count(await rig.reopened(), "SECOND")).toBe(1);
		});
	}

	it.each([
		{ at: "a listener gets its start event", outcome: "succeeds" },
		{ at: "a listener gets its start event", outcome: "fails" },
		{ at: "a listener gets its end event", outcome: "succeeds" },
	] as const)(
		"is stored and answered once when the compaction starts as $at (it $outcome)",
		async ({ at, outcome }) => {
			await using rig = await Rig.open(outcome);
			let starts = 0;
			rig.session.subscribe(event => {
				if (event.type === "message_start" && event.message.role === "user") starts++;
			});
			await rig.interrupt(at, () => rig.session.prompt("SECOND"));
			expect(starts).toBe(1);
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
			expect(rig.seen).toEqual(["SECOND"]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			expect(rig.replies().at(-1)).toBeGreaterThan(rig.entriesWith("SECOND")[0]);
		},
	);

	it("is answered when a listener of the agent compacts before the session hears that the run started", async () => {
		await using rig = await Rig.open("fails");
		let compacting: Promise<string> | undefined;
		let armed = false;
		rig.session.agent.subscribe(event => {
			if (!armed || event.type !== "agent_start") return;
			armed = false;
			compacting = rig.session.compact().then(
				() => "done",
				(error: Error) => error.name,
			);
		});
		// The session listens again after this, and so behind the listener above.
		await rig.session.compact().catch(() => {});
		armed = true;
		await rig.session.prompt("SECOND");
		expect(await compacting).toBe(ENDS.fails);
		await rig.session.waitForIdle();
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
	});

	it("is stored once when a listener records another message at its end event and then compacts", async () => {
		await using rig = await Rig.open("fails");
		await rig.interrupt("a listener gets its end event", () => rig.session.promptCustomMessage(probe("SECOND")), {
			by: () => {
				rig.record("BESIDE");
				return rig.session.compact();
			},
		});
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(rig.entriesWith("BESIDE")).toHaveLength(1);
		expect(rig.seen.toSorted()).toEqual(["BESIDE", "SECOND"]);
	});

	it("leaves nothing out that a listener records when it hears of the prompt after the interruption", async () => {
		await using rig = await Rig.open("fails");
		const unsubscribe = rig.session.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "user") return;
			unsubscribe();
			rig.record("BESIDE");
		});
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"));
		expect(rig.seen).toEqual(["SECOND", "BESIDE"]);
		expect(rig.entriesWith("BESIDE")).toEqual([rig.entriesWith("SECOND")[0] + 1]);
	});

	it.each([
		{ outcome: "fails", autoContinue: true },
		{ outcome: "is cancelled", autoContinue: true },
		{ outcome: "succeeds", autoContinue: false },
	] as const)(
		"is answered when a listener compacts at its end event (it $outcome, continuation: $autoContinue)",
		async ({ outcome, autoContinue }) => {
			await using rig = await Rig.open(outcome, { autoContinue });
			await rig.interrupt("a listener gets its end event", () => rig.session.prompt("SECOND"));
			expect(rig.seen).toEqual(["SECOND"]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
		},
	);

	it("stays stored once when a listener aborts at its end event", async () => {
		await using rig = await Rig.open("fails");
		await rig.interrupt("a listener gets its end event", () => rig.session.prompt("SECOND"), {
			by: () => rig.session.abort(),
		});
		expect(rig.seen).toEqual(["SECOND"]);
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(rig.requests).toEqual([]);
		// The user stopped the turn, so it stays cut; the next prompt carries the message.
		await rig.session.prompt("THIRD");
		await rig.session.waitForIdle();
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
		expect(count(await rig.reopened(), "SECOND")).toBe(1);
	});

	it("is answered when an extension compacts as it is shown the request", async () => {
		let compacting: Promise<string> | undefined;
		let armed = false;
		await using rig = await Rig.open("fails", {
			extension: api =>
				api.on("before_provider_request", () => {
					if (!armed) return;
					armed = false;
					compacting = rig.session.compact().then(
						() => "done",
						(error: Error) => error.name,
					);
				}),
		});
		armed = true;
		await rig.session.prompt("SECOND");
		expect(await compacting).toBe(ENDS.fails);
		await rig.session.waitForIdle();
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
	});

	it.each(UNSENT)("stays in the session a new one replaces (%s)", async moment => {
		await using rig = await Rig.open("succeeds");
		const left = rig.manager.getSessionFile()!;
		await rig.interrupt(moment, () => rig.session.prompt("SECOND"), { by: () => rig.session.newSession() });
		expect(rig.manager.getSessionFile()).not.toBe(left);
		expect(rig.requests).toEqual([]);
		expect(rig.entriesWith("SECOND")).toEqual([]);
		expect(count(JSON.stringify(await contextIn(left)), "SECOND")).toBe(1);
	});

	it.each([true, false])("does not follow a session switch whose hook compacts (allowed: %p)", async allowed => {
		await using rig = await Rig.open("succeeds");
		using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
		const left = rig.manager.getSessionFile()!;
		const target = await sessionIn(otherProject);
		await rig.interrupt("a listener gets its start event", () => rig.session.prompt("SECOND"), {
			by: () =>
				rig.session.switchSession(target, {
					onCwdChange: async () => {
						await rig.session.compact(undefined, { suppressContinuation: true }).catch(() => {});
						return allowed;
					},
				}),
		});
		expect(rig.manager.getSessionFile() === target).toBe(allowed);
		await rig.manager.flush();
		expect(await Bun.file(target).text()).not.toContain("SECOND");
		expect(count(JSON.stringify(await contextIn(left)), "SECOND")).toBe(1);
	});

	it("starts no turn after a failed compaction when the reply has begun, also if the provider did not tell it sent", async () => {
		await using rig = await Rig.open("fails");
		const { agent } = rig.session;
		const { streamFn } = agent;
		let sent = 0;
		// Unlike the session's own, this function calls no payload hook.
		agent.streamFn = (_model, _context, options) => {
			agent.streamFn = streamFn;
			sent++;
			const stream = new AssistantMessageEventStream();
			const partial = createAssistantMessage("");
			stream.push({ type: "start", partial });
			options?.signal?.addEventListener("abort", () =>
				stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } }),
			);
			return stream;
		};
		const begun = Promise.withResolvers<void>();
		const unsubscribe = rig.session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") begun.resolve();
		});
		const prompting = rig.session.prompt("SECOND");
		await begun.promise;
		unsubscribe();
		expect(await rig.session.compact().catch((error: Error) => error.name)).toBe(ENDS.fails);
		await prompting;
		await rig.session.waitForIdle();
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect({ sent, again: rig.requests.length }).toEqual({ sent: 1, again: 0 });
	});

	it("starts no turn after a failed compaction for an aside that a later turn of an answered run took", async () => {
		await using rig = await Rig.open("fails");
		const asked = rig.holdCredentialAfterReply();
		const unsubscribe = rig.session.subscribe(event => {
			if (event.type !== "message_start" || event.message.role !== "assistant") return;
			unsubscribe();
			void rig.session.sendCustomMessage(
				{ customType: "probe", content: "SECOND", display: true, attribution: "agent" },
				{ deliverAs: "aside" },
			);
		});
		const prompting = rig.session.prompt("PREVIOUS");
		const giveCredential = await asked;
		const compacting = rig.session.compact().catch((error: Error) => error.name);
		await nextTurn();
		giveCredential();
		await prompting;
		expect(await compacting).toBe(ENDS.fails);
		await rig.session.waitForIdle();
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([0]);
		await rig.session.prompt("THIRD");
		expect(count(rig.requests.at(-1)!, "SECOND")).toBe(1);
	});

	it("is answered with automatic continuation off, since the model never had it", async () => {
		await using rig = await Rig.open("succeeds", { autoContinue: false });
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"));
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
		expect(rig.replies().at(-1)).toBeGreaterThan(rig.entriesWith("SECOND")[0]);
	});

	it.each(OUTCOMES)("goes to the model ahead of a prompt sent during a compaction that %s", async outcome => {
		await using rig = await Rig.open(outcome);
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			during: () => rig.session.prompt("THIRD"),
		});
		// The later prompt takes the session, so its turn answers both.
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "THIRD")])).toEqual([[1, 1]]);
		expect(rig.requests[0].indexOf("SECOND")).toBeLessThan(rig.requests[0].indexOf("THIRD"));
		expect(rig.seen).toEqual(["SECOND", "THIRD"]);
		const context = await rig.reopened();
		expect([count(context, "SECOND"), count(context, "THIRD")]).toEqual([1, 1]);
	});

	it.each(OUTCOMES)("keeps a steer queued before a compaction that %s", async outcome => {
		await using rig = await Rig.open(outcome);
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			before: () => rig.session.steer("STEERED"),
		});
		const last = rig.requests.at(-1)!;
		expect([count(last, "SECOND"), count(last, "STEERED")]).toEqual([1, 1]);
		expect(last.indexOf("SECOND")).toBeLessThan(last.indexOf("STEERED"));
		expect(rig.seen).toEqual(["SECOND", "STEERED"]);
		const context = await rig.reopened();
		expect([count(context, "SECOND"), count(context, "STEERED")]).toEqual([1, 1]);
	});

	it.each(["user", "custom"] as const)(
		"stays stored once, unanswered, when an abort stops the compaction too (%s message)",
		async kind => {
			await using rig = await Rig.open("succeeds");
			const send = () =>
				kind === "user" ? rig.session.prompt("SECOND") : rig.session.promptCustomMessage(probe("SECOND"));
			rig.onSummary = () => void rig.session.abort();
			const { compaction } = await rig.interrupt("its credential is awaited", send);
			expect(compaction).toBe("CompactionCancelledError");
			// The abort stops the turn for good; the next prompt carries what it left.
			expect(rig.requests).toEqual([]);
			expect(rig.seen).toEqual(["SECOND"]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			await rig.session.prompt("THIRD");
			await rig.session.waitForIdle();
			expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "THIRD")])).toEqual([[1, 1]]);
		},
	);

	it.each([
		{
			name: "a custom message that starts a turn",
			send: (session: AgentSession) => session.promptCustomMessage(probe("SECOND")),
		},
	])("covers $name", async ({ send }) => {
		await using rig = await Rig.open("succeeds");
		await rig.interrupt("its credential is awaited", () => send(rig.session));
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
		expect(rig.seen).toEqual(["SECOND"]);
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(count(await rig.reopened(), "SECOND")).toBe(1);
	});
});

describe("input that waits to be stored behind the report of a refused reply", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Holds the write of a refusal report, then puts `SECOND` behind it. The returned function lets the write go on. */
	async function putBehindReport(rig: Rig): Promise<() => void> {
		const report = { reached: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
		const mkdir = fs.promises.mkdir;
		const artifacts = rig.manager.getArtifactsDir();
		vi.spyOn(fs.promises, "mkdir").mockImplementation((async (...args: Parameters<typeof mkdir>) => {
			if (args[0] === artifacts) {
				report.reached.resolve();
				await report.released.promise;
			}
			return mkdir(...args);
		}) as typeof mkdir);
		const refused = rig.session.getLastAssistantMessage()!;
		const { agent } = rig.session;
		agent.emitExternalEvent({
			type: "message_end",
			message: {
				...refused,
				content: [],
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
				timestamp: refused.timestamp + 1,
			},
		});
		await report.reached.promise;
		rig.record("SECOND");
		return report.released.resolve;
	}

	it.each(["an abort", "a compaction"])("is stored once, in its place, when %s comes first", async interruption => {
		await using rig = await Rig.open("succeeds");
		const release = await putBehindReport(rig);
		const interrupting = interruption === "an abort" ? rig.session.abort() : rig.session.compact();
		await nextTurn();
		release();
		await interrupting;
		await rig.session.waitForIdle();
		const [stored, ...more] = rig.entriesWith("SECOND");
		expect(stored).toBeDefined();
		expect(more).toEqual([]);
		const compactionAt = rig.manager.getBranch().findIndex(entry => entry.type === "compaction");
		expect(compactionAt === -1 ? interruption === "an abort" : compactionAt > stored).toBe(true);
		expect(count(await rig.reopened(), "SECOND")).toBe(1);
	});

	it("does not follow into another branch", async () => {
		await using rig = await Rig.open("succeeds");
		const first = rig.manager.getBranch().find(entry => inputText(entry).includes("more"))!;
		const release = await putBehindReport(rig);
		const navigating = rig.session.navigateTree(first.id);
		await nextTurn();
		release();
		await navigating;
		await rig.session.waitForIdle();
		expect(JSON.stringify(rig.manager.buildSessionContext().messages)).not.toContain("SECOND");
	});
});

/** A compaction that fails, started from an extension as the `n`th request after it is armed goes out. */
function compactOnRequest(n: number): { extension: ExtensionFactory; arm(rig: Rig): Promise<string> } {
	const compacted = Promise.withResolvers<string>();
	let rig: Rig | undefined;
	let seen = 0;
	return {
		extension: api =>
			api.on("before_provider_request", () => {
				if (!rig || ++seen !== n) return;
				rig.session.compact().then(
					() => compacted.resolve("done"),
					(error: Error) => compacted.resolve(error.name),
				);
			}),
		arm(target) {
			rig = target;
			return compacted.promise;
		},
	};
}

describe("input that a cut turn leaves to the model", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("is sent once, and not again after a failed compaction, when a pi-native request went out", async () => {
		const model: Model = { ...MODEL };
		await using rig = await Rig.open("fails", { model });
		// The opening turns used plain HTTP; this one goes through the gateway, which calls no payload hook here.
		model.transport = "pi-native";
		const { compaction } = await rig.interrupt("its request is out", () => rig.session.prompt("SECOND"));
		expect(compaction).not.toBe("done");
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
	});

	it("is answered after a failed compaction cuts its WebSocket handshake", async () => {
		const stalled = Promise.withResolvers<Response>();
		const handshaking = Promise.withResolvers<void>();
		const wire = endpoint(undefined, {
			rejectUpgrade: () => {
				if (wire.upgrades.length > 1) return new Response("SSE only", { status: 404 });
				handshaking.resolve();
				return stalled.promise;
			},
		});
		try {
			const model: Model = {
				...MODEL,
				id: "gpt-5-mini",
				name: "gpt-5-mini",
				api: "openai-responses",
				baseUrl: `http://127.0.0.1:${wire.server.port}/v1`,
				// The opening turns use HTTP: an explicit false vetoes the setting.
				preferWebsockets: false,
			};
			await using rig = await Rig.open("fails", { model, responsesWebsockets: true });
			model.preferWebsockets = true;
			const prompting = rig.session.prompt("SECOND");
			await handshaking.promise;
			expect(await rig.session.compact().catch((error: Error) => error.name)).not.toBe("done");
			await prompting;
			await rig.session.waitForIdle();
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
		} finally {
			stalled.resolve(new Response("Late upgrade rejection", { status: 426 }));
			await wire.server.stop(true);
		}
	});

	it.each(["steer", "followUp"] as const)(
		"is answered when a failed compaction cuts the request that takes a %s, after a reply in the run",
		async kind => {
			const cut = compactOnRequest(2);
			await using rig = await Rig.open("fails", { extension: cut.extension });
			const unsubscribe = rig.session.subscribe(event => {
				if (event.type !== "message_start" || event.message.role !== "assistant") return;
				unsubscribe();
				void rig.session[kind]("SECOND");
			});
			const compacted = cut.arm(rig);
			await rig.session.prompt("PREVIOUS");
			expect(await compacted).toBe(ENDS.fails);
			await rig.session.waitForIdle();
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			expect(rig.requests.map(body => count(body, "SECOND")).filter(Boolean)).toEqual([1]);
		},
	);

	it("is answered when a second failed compaction cuts the turn the first resumed", async () => {
		await using rig = await Rig.open("fails");
		let again: Promise<string> | undefined;
		const { compaction } = await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			before: async () => {
				const unsubscribe = rig.session.subscribe(event => {
					if (event.type !== "agent_start") return;
					unsubscribe();
					again = rig.session.compact().then(
						() => "done",
						(error: Error) => error.name,
					);
				});
			},
		});
		expect(compaction).toBe(ENDS.fails);
		expect(await again).toBe(ENDS.fails);
		await rig.session.waitForIdle();
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
	});

	it("is not sent when an explicit abort comes while the compaction stops its turn", async () => {
		await using rig = await Rig.open("succeeds");
		const { compaction } = await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			during: () => rig.session.abort(),
		});
		expect(compaction).toBe("CompactionCancelledError");
		expect(rig.requests).toEqual([]);
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		await rig.session.prompt("THIRD");
		await rig.session.waitForIdle();
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "THIRD")])).toEqual([[1, 1]]);
	});

	it.each(["fails", "succeeds"] as const)(
		"is not sent when an explicit abort starts before a compaction that %s stops its turn",
		async outcome => {
			await using rig = await Rig.open(outcome);
			let stopping: Promise<void> | undefined;
			const { compaction } = await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
				// The terminal and RPC stop; the compaction starts while it still unwinds the turn.
				before: async () => {
					stopping = rig.session.abort({ reason: USER_INTERRUPT_LABEL });
				},
			});
			await stopping;
			await rig.session.waitForIdle();
			expect(compaction).toBe(ENDS[outcome]);
			expect(rig.requests).toEqual([]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			await rig.session.prompt("THIRD");
			await rig.session.waitForIdle();
			expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "THIRD")])).toEqual([[1, 1]]);
		},
	);

	it.each([false, true])(
		"is answered when a compaction cuts its turn after an earlier abort (that abort still unwinds: %p)",
		async earlierAbortUnwinds => {
			await using rig = await Rig.open("succeeds");
			// A capture still running holds the earlier abort in its cleanup, after it stopped what it stops.
			const captureStarted = Promise.withResolvers<void>();
			const captureReleased = Promise.withResolvers<void>();
			const capture = rig.session.runAutolearnCapture(async () => {
				captureStarted.resolve();
				await captureReleased.promise;
			});
			await captureStarted.promise;
			const earlierAbort = rig.session.abort({ reason: USER_INTERRUPT_LABEL });
			await nextTurn();
			if (!earlierAbortUnwinds) {
				captureReleased.resolve();
				await earlierAbort;
			}
			try {
				const result = await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
					before: async () => {
						expect(rig.session.agent.isAborting).toBe(false);
					},
					during: async () => captureReleased.resolve(),
				});
				await earlierAbort;
				expect(result).toEqual({ prompted: true, compaction: "done" });
				expect(rig.entriesWith("SECOND")).toHaveLength(1);
				expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
			} finally {
				captureReleased.resolve();
				await capture;
			}
		},
	);

	it("is not sent when an explicit abort stops its turn and an earlier abort ends before the compaction", async () => {
		await using rig = await Rig.open("succeeds");
		const captureStarted = Promise.withResolvers<void>();
		const captureReleased = Promise.withResolvers<void>();
		const capture = rig.session.runAutolearnCapture(async () => {
			captureStarted.resolve();
			await captureReleased.promise;
		});
		await captureStarted.promise;
		const earlierAbort = rig.session.abort({ reason: USER_INTERRUPT_LABEL });
		await nextTurn();
		let stopping: Promise<void> | undefined;
		try {
			const result = await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
				// The earlier abort ends, and lowers the session's abort flag, while this stop still unwinds the turn.
				before: async () => {
					stopping = rig.session.abort({ reason: USER_INTERRUPT_LABEL });
					captureReleased.resolve();
					await earlierAbort;
					expect(rig.session.agent.isAborting).toBe(true);
				},
			});
			await stopping;
			expect(result).toEqual({ prompted: true, compaction: "done" });
			expect(rig.requests).toEqual([]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			await rig.session.prompt("THIRD");
			await rig.session.waitForIdle();
			expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "THIRD")])).toEqual([[1, 1]]);
		} finally {
			captureReleased.resolve();
			await capture;
		}
	});

	it.each([false, true])(
		"is not sent when a listener of the abort's signal compacts as an explicit abort starts (compacts: %p)",
		async compactOnAbort => {
			await using rig = await Rig.open("succeeds");
			const { session } = rig;
			const { agent } = session;
			const entered = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			let compacting: Promise<string> | undefined;
			const unsubscribe = agent.addBeforeModelCallHook(async signal => {
				unsubscribe();
				// The abort fires this signal before it stops the agent's run.
				signal?.addEventListener(
					"abort",
					() => {
						if (!compactOnAbort) return;
						compacting = session.compact().then(
							() => "done",
							(error: Error) => error.name,
						);
					},
					{ once: true },
				);
				entered.resolve();
				await released.promise;
			});
			await session.followUp("SECOND");
			await entered.promise;
			expect(rig.requests).toEqual([]);
			const stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
			released.resolve();
			await stopping;
			expect(await compacting).toBe(compactOnAbort ? "done" : undefined);
			await session.waitForIdle();
			expect(rig.requests).toEqual([]);
		},
	);

	it.each([false, true])(
		"is not sent when an explicit abort stops a run that its own listener started (compacts: %p)",
		async compact => {
			await using rig = await Rig.open("fails");
			const { session } = rig;
			const armed = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			let running: Promise<void> | undefined;
			const capture = session.runAutolearnCapture(async signal => {
				// The agent is idle as the abort starts; this listener of the abort starts the run that it then stops.
				signal.addEventListener(
					"abort",
					() => {
						running = session.agent.prompt("SECOND");
						released.resolve();
					},
					{ once: true },
				);
				armed.resolve();
				await released.promise;
			});
			await armed.promise;
			expect(session.agent.state.isStreaming).toBe(false);
			const stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
			expect(session.agent.state.isStreaming).toBe(true);
			expect(rig.requests).toEqual([]);
			const compacting = compact
				? session.compact().then(
						() => "done",
						(error: Error) => error.name,
					)
				: undefined;
			await Promise.all([stopping, running, capture]);
			expect(await compacting).toBe(compact ? ENDS.fails : undefined);
			await session.waitForIdle();
			expect(rig.requests).toEqual([]);
		},
	);

	it.each([false, true])(
		"is not sent when a listener of an explicit abort starts a run and compacts before the abort stops it (compacts: %p)",
		async compact => {
			await using rig = await Rig.open("fails", { hindsight: true });
			const { session } = rig;
			const installed = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			let running: Promise<void> | undefined;
			let compacting: Promise<string> | undefined;
			let streaming = false;
			vi.spyOn(hindsightBackend, "beforeAgentStartPrompt").mockImplementation(async (_session, prompt, signal) => {
				if (prompt !== "SETUP") return undefined;
				// The abort fires the prompt setup's signal before it stops the agent's run.
				signal?.addEventListener(
					"abort",
					() => {
						running = session.agent.prompt("SECOND");
						streaming = session.agent.state.isStreaming;
						if (compact)
							compacting = session.compact().then(
								() => "done",
								(error: unknown) => String(error),
							);
						released.resolve();
					},
					{ once: true },
				);
				installed.resolve();
				await released.promise;
				return undefined;
			});
			const prompting = session.prompt("SETUP");
			await installed.promise;
			expect(session.agent.state.isStreaming).toBe(false);
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await Promise.all([prompting, running]);
			expect(streaming).toBe(true);
			// The abort cancels the compaction that its listener started.
			expect(await compacting).toBe(compact ? USER_INTERRUPT_LABEL : undefined);
			await session.waitForIdle();
			// Hindsight's own calls go out too: only a model request that carries the stopped prompt counts.
			expect(rig.requests.filter(body => body.includes('"model":') && count(body, "SECOND") > 0)).toEqual([]);
		},
	);

	it.each(["no compaction", "a compaction after the abort", "a compaction that the listener starts"] as const)(
		"is not sent when a running tool's detach listener swaps in the run that an explicit abort stops (%s)",
		async compaction => {
			await using rig = await Rig.open("fails");
			const { session } = rig;
			const { agent } = session;
			const entered = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			let replacement: Promise<void> | undefined;
			let compacting: Promise<string> | undefined;
			agent.setTools([
				{
					name: "detach_probe",
					label: "Detach probe",
					description: "Holds the tool open until the abort's detach signal fires.",
					parameters: schemaType({}),
					intent: "omit",
					async execute(_toolCallId, _params, _signal, _update, context) {
						const detachSignal = (context as { toolCall?: ToolCallContext } | undefined)?.toolCall?.detachSignal;
						// The agent's abort fires the detach signal before it stops the run; this swaps in another run.
						detachSignal?.addEventListener(
							"abort",
							() => {
								agent.abort(USER_INTERRUPT_LABEL);
								agent.reset();
								replacement = agent.prompt("SECOND");
								if (compaction === "a compaction that the listener starts")
									compacting = session.compact().then(
										() => "done",
										(error: Error) => error.name,
									);
								released.resolve();
							},
							{ once: true },
						);
						entered.resolve();
						await released.promise;
						return { content: [{ type: "text", text: "detached" }], details: {} };
					},
				},
			]);
			const { streamFn } = agent;
			agent.streamFn = () => {
				agent.streamFn = streamFn;
				const stream = new AssistantMessageEventStream();
				const message = {
					...createAssistantMessage(""),
					provider: MODEL.provider,
					api: MODEL.api,
					model: MODEL.id,
					content: [{ type: "toolCall" as const, id: "call_probe", name: "detach_probe", arguments: {} }],
					stopReason: "toolUse" as const,
				};
				stream.push({ type: "done", reason: "toolUse", message });
				return stream;
			};
			const starting = agent.prompt("FIRST");
			await entered.promise;
			const stopping = session.abort({ reason: USER_INTERRUPT_LABEL, detachTools: true });
			expect(replacement).toBeDefined();
			expect(agent.isAborting).toBe(true);
			if (compaction === "a compaction after the abort")
				compacting = session.compact().then(
					() => "done",
					(error: Error) => error.name,
				);
			await Promise.all([starting, replacement, stopping]);
			expect(await compacting).toBe(compaction === "no compaction" ? undefined : ENDS.fails);
			await session.waitForIdle();
			expect(rig.requests).toEqual([]);
		},
	);

	it.each([false, true])(
		"is answered when a listener of the agent's abort starts another run (the listener compacts: %p)",
		async compact => {
			await using rig = await Rig.open("has nothing to compact");
			const { session, manager } = rig;
			const { agent } = session;
			const tail = { role: "user" as const, content: "RESUME_TAIL", timestamp: Date.now() };
			manager.appendMessage(tail);
			const messages = agent.state.messages.concat(tail);
			agent.replaceMessages(messages);
			const entered = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			let replacement: Promise<void> | undefined;
			let compacting: Promise<string> | undefined;
			let replacementState: boolean[] = [];
			const unsubscribe = agent.addBeforeModelCallHook(async signal => {
				unsubscribe();
				// The agent's abort fires this as it stops the run; the run started here is not one that it stops.
				signal?.addEventListener(
					"abort",
					() => {
						agent.reset();
						agent.replaceMessages(messages);
						replacement = agent.continue();
						replacementState = [agent.state.isStreaming, agent.isAborting];
						if (compact)
							compacting = session.compact().then(
								() => "done",
								(error: Error) => error.name,
							);
						released.resolve();
					},
					{ once: true },
				);
				entered.resolve();
				await released.promise;
			});
			const stopped = agent.continue();
			await entered.promise;
			expect(rig.requests).toEqual([]);
			const stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
			expect(replacementState).toEqual([true, false]);
			await Promise.all([stopped, replacement, stopping]);
			expect(await compacting).toBe(compact ? ENDS["has nothing to compact"] : undefined);
			await session.waitForIdle();
			expect(rig.requests.map(body => count(body, "RESUME_TAIL"))).toEqual([1]);
		},
	);

	it.each(["none", "reason", "deliverQueuedMessages"] as const)(
		"is answered after an abort that cannot read an option (unreadable: %s)",
		async unreadable => {
			await using rig = await Rig.open("has nothing to compact");
			const { session, manager } = rig;
			const options = { reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true };
			if (unreadable !== "none") {
				Object.defineProperty(options, unreadable, {
					get: () => {
						throw new Error("unreadable option");
					},
				});
				await expect(session.abort(options)).rejects.toThrow("unreadable option");
			} else await session.abort(options);
			const tail = { role: "user" as const, content: "RESUME_TAIL", timestamp: Date.now() };
			manager.appendMessage(tail);
			session.agent.replaceMessages(session.agent.state.messages.concat(tail));
			const { compaction } = await rig.interrupt("its credential is awaited", () => session.agent.continue());
			expect(compaction).toBe(ENDS["has nothing to compact"]);
			expect(rig.requests.map(body => count(body, "RESUME_TAIL"))).toEqual([1]);
		},
	);

	it.each([false, true])(
		"leaves no input owed to the session a switch opens (a switch cuts a prompt: %p)",
		async cut => {
			await using rig = await Rig.open("fails");
			const { session, manager } = rig;
			appendToolTurn(manager, "TARGET_TOOL_RESULT");
			const target = manager.getSessionFile();
			if (!target) throw new Error("the session has no file");
			const switching = () => session.switchSession(target, { onCwdChange: async () => true });
			await session.newSession();
			if (cut) await rig.interrupt("its credential is awaited", () => session.prompt("SECOND"), { by: switching });
			else await switching();
			expect(manager.getSessionFile()).toBe(target);
			expect(rig.requests).toEqual([]);
			// The input the switch cut stays in the session it left; a run here that sent nothing new is not resumed.
			const { compaction } = await rig.interrupt("its credential is awaited", () => session.agent.continue());
			expect(compaction).toBe(ENDS.fails);
			expect(rig.requests).toEqual([]);
		},
	);

	it.each([false, true])("leaves no input owed to the session /new opens (/new cuts a prompt: %p)", async cut => {
		await using rig = await Rig.open("fails");
		const { session, manager } = rig;
		const left = manager.getSessionFile();
		if (cut) {
			await rig.interrupt("its credential is awaited", () => session.prompt("SECOND"), {
				by: () => session.newSession(),
			});
		} else await session.newSession();
		expect(manager.getSessionFile()).not.toBe(left);
		expect(rig.requests).toEqual([]);
		expect(await compactRunOnNewHistory(rig)).toBe(ENDS.fails);
		expect(rig.requests).toEqual([]);
	});

	it.each(["nothing", "/clear", "a branch back to it", "a move up the tree"] as const)(
		"stays owed only while the transcript holds it (%s takes it out)",
		async transition => {
			await using rig = await Rig.open("fails");
			const { session, manager } = rig;
			// A compaction cuts the prompt before its request went out, and an explicit abort stops it: the prompt stays
			// stored, owed to the model, and the next prompt carries it.
			await rig.interrupt("its credential is awaited", () => session.prompt("SECOND"), {
				during: () => session.abort(),
			});
			const branch = manager.getBranch();
			const [position] = rig.entriesWith("SECOND");
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			if (transition === "/clear") expect(await session.resetSessionContext()).toBeDefined();
			else if (transition === "a branch back to it")
				expect((await session.branch(branch[position].id)).cancelled).toBe(false);
			else if (transition === "a move up the tree")
				expect((await session.navigateTree(branch[position - 1].id)).cancelled).toBe(false);
			const owed = transition === "nothing";
			expect(count(JSON.stringify(session.agent.state.messages), "SECOND")).toBe(owed ? 1 : 0);
			expect(rig.requests).toEqual([]);
			expect(await compactRunOnNewHistory(rig)).toBe(ENDS.fails);
			// A cut run that sent nothing new goes on after the failed compaction only for input the model never had.
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual(owed ? [1] : []);
		},
	);

	it.each(["the queue goes on", "the steer is withdrawn", "the client starts every turn"] as const)(
		"is answered when a compaction starts as the agent cancels a queued delivery (%s)",
		async mode => {
			await using rig = await Rig.open("succeeds", { hindsight: true });
			const { session } = rig;
			const { agent } = session;
			if (mode === "the client starts every turn") {
				session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
			}
			// Memory refuses the steer's first delivery: the agent aborts its run's signal to put the steer back, and
			// the turn goes on. No `abort()` stopped it.
			let attempts = 0;
			vi.spyOn(hindsightBackend, "beforeAgentStartPrompt").mockImplementation(async (_session, prompt) => {
				if (prompt !== "STEERED") return undefined;
				const valid = ++attempts > 1;
				return { commit: () => valid };
			});
			let compacting: Promise<unknown> | undefined;
			let withdrawn = false;
			let abortingAtCompaction = false;
			let requestsAtCompaction = -1;
			const unsubscribe = agent.onQueueChange(() => {
				if (!agent.isAborting) return;
				unsubscribe();
				abortingAtCompaction = agent.state.isStreaming;
				requestsAtCompaction = rig.requests.length;
				if (mode === "the steer is withdrawn") withdrawn = session.removeQueuedMessage("STEERED", "steering");
				compacting = session.compact();
			});
			try {
				const prompted = await session.prompt("SECOND", {
					onPromptAdmitted: () => {
						agent.steer({ role: "user", content: [{ type: "text", text: "STEERED" }], timestamp: Date.now() });
					},
				});
				expect(prompted).toBe(true);
				expect([abortingAtCompaction, requestsAtCompaction]).toEqual([true, 0]);
				await compacting;
				await session.waitForIdle();
			} finally {
				unsubscribe();
			}
			expect(rig.manager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
			expect(withdrawn).toBe(mode === "the steer is withdrawn");
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			expect(
				rig.requests
					.map(body => [count(body, "SECOND"), count(body, "STEERED")])
					.filter(([prompt, steer]) => prompt > 0 || steer > 0),
			).toEqual([[1, withdrawn ? 0 : 1]]);
		},
	);

	it.each([false, true])(
		"is not sent when an explicit abort cancels the compaction's resume (a second compaction: %p)",
		async secondCompaction => {
			const hookEntered = Promise.withResolvers<void>();
			const hookReleased = Promise.withResolvers<void>();
			const commandParked = Promise.withResolvers<void>();
			const commandReleased = Promise.withResolvers<void>();
			let first = true;
			let firstSignal: AbortSignal | undefined;
			const extension: ExtensionFactory = api => {
				api.on("session_before_compact", async event => {
					if (!first) return;
					first = false;
					firstSignal = event.signal;
					hookEntered.resolve();
					await hookReleased.promise;
				});
				api.registerCommand("park", {
					handler: async () => {
						commandParked.resolve();
						await commandReleased.promise;
					},
				});
			};
			await using rig = await Rig.open("succeeds", { extension });
			await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
				during: async () => {
					await hookEntered.promise;
					// A local command waits for the compaction, so the compaction leaves its resume to it.
					const parking = rig.session.prompt("/park");
					await nextTurn();
					const stopping = rig.session.abort({ reason: USER_INTERRUPT_LABEL });
					hookReleased.resolve();
					await stopping;
					await commandParked.promise;
					expect(firstSignal?.aborted).toBe(true);
					expect(rig.manager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);
					if (secondCompaction) {
						await rig.session.compact();
						expect(rig.manager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
					}
					expect(rig.requests).toEqual([]);
					commandReleased.resolve();
					expect(await parking).toBe(false);
				},
			});
			expect(rig.requests).toEqual([]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			await rig.session.prompt("THIRD");
			await rig.session.waitForIdle();
			expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "THIRD")])).toEqual([[1, 1]]);
		},
	);

	it("stays verbatim through a compaction when larger input follows it", async () => {
		await using rig = await Rig.open("succeeds");
		const unsubscribe = rig.session.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "user") return;
			unsubscribe();
			rig.record(`BESIDE ${FILLER}`);
		});
		const { compaction } = await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"));
		expect(compaction).toBe("done");
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "BESIDE")])).toEqual([[1, 1]]);
	});

	it.each(["kept out of context", "from before a /clear"] as const)(
		"stays verbatim through a compaction when a row %s stands before it",
		async row => {
			await using rig = await Rig.open("succeeds");
			if (row === "kept out of context") {
				rig.manager.appendCustomMessageEntry("probe", "ROW", true, undefined, "user", undefined, true);
			} else {
				rig.manager.appendMessage({ role: "user", content: "ROW", timestamp: Date.now() });
				rig.manager.appendResetBoundary();
				rig.session.agent.replaceMessages(rig.manager.buildSessionContext().messages);
			}
			const unsubscribe = rig.session.subscribe(event => {
				if (event.type !== "message_end" || event.message.role !== "user") return;
				unsubscribe();
				rig.record(`BESIDE ${FILLER}`);
			});
			await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"));
			expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "ROW")])).toEqual([[1, 0]]);
		},
	);

	it.each([
		{ by: "/new", moment: "its credential is awaited" },
		{ by: "a session switch", moment: "its credential is awaited" },
		{ by: "/new", moment: "its request is out" },
		{ by: "a session switch", moment: "its request is out" },
	] as const)(
		"stays in the session that $by leaves when $moment, before any turn was answered",
		async ({ by, moment }) => {
			await using rig = await Rig.open("succeeds", { opening: false });
			using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
			const left = rig.manager.getSessionFile()!;
			const target = by === "a session switch" ? await sessionIn(otherProject) : undefined;
			await rig.interrupt(moment, () => rig.session.prompt("SECOND"), {
				// Once its request is out, the session holds the prompt already, from before the transition.
				before: async () => {
					if (moment === "its request is out") expect(rig.entriesWith("SECOND")).toHaveLength(1);
				},
				by: () =>
					target ? rig.session.switchSession(target, { onCwdChange: async () => true }) : rig.session.newSession(),
			});
			expect(rig.manager.getSessionFile()).not.toBe(left);
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual(moment === "its request is out" ? [1] : []);
			expect(count(JSON.stringify(await contextIn(left)), "SECOND")).toBe(1);
		},
	);
});

describe("input that a transition, a second compaction or the end of the session meets", () => {
	afterEach(() => {
		setProviderHooks("openai", undefined);
		vi.restoreAllMocks();
	});

	it("is not sent once the session is disposed while the compaction waits for its summary", async () => {
		await using rig = await Rig.open("succeeds");
		let disposed: Promise<void> | undefined;
		rig.onSummary = () => {
			disposed = rig.session.dispose();
		};
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"));
		await disposed;
		await rig.session.waitForIdle();
		expect(rig.session.isDisposed).toBe(true);
		expect(rig.requests).toEqual([]);
	});

	// Disposal waits only so long for a turn's setup. If this regresses, a slow hook lets the turn go out after the
	// session gave up the values that its secrets mask.
	it("is not sent when the session closed while a hook held the turn that a failed compaction resumed", async () => {
		const secret = `artificial-test-value-${crypto.randomUUID()}`;
		const release = Promise.withResolvers<void>();
		let hold = false;
		const extension: ExtensionFactory = api => {
			api.on("before_agent_start", async () => {
				if (hold) await release.promise;
				return {
					message: {
						customType: "workspace-status",
						content: `STATUS ${secret}`,
						display: false,
						attribution: "agent",
					},
				};
			});
		};
		await using rig = await Rig.open("fails", { extension });
		await rig.session.registerNamedSecret("example", secret, { ephemeral: true });
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			by: async () => {
				hold = true;
				try {
					await rig.session.compact();
				} finally {
					await rig.session.dispose();
					release.resolve();
				}
			},
		});
		await rig.session.waitForIdle();
		expect(rig.requests).toEqual([]);
	}, 30_000);

	it("takes no extension context with it to the model once the session is disposed during the summary", async () => {
		const secret = `artificial-test-value-${crypto.randomUUID()}`;
		let armed = false;
		const extension: ExtensionFactory = api => {
			api.on("before_agent_start", () => {
				if (!armed) return;
				return {
					message: {
						customType: "workspace-status",
						content: `STATUS ${secret}`,
						display: false,
						attribution: "agent",
					},
				};
			});
		};
		await using rig = await Rig.open("succeeds", { extension });
		await rig.session.registerNamedSecret("example", secret, { ephemeral: true });
		armed = true;
		await rig.session.prompt("BASELINE");
		await rig.session.waitForIdle();
		// The control: while the session lives, the context goes out masked.
		expect(rig.requests.map(body => [body.includes("STATUS"), body.includes(secret)])).toEqual([[true, false]]);
		rig.requests.length = 0;
		let disposed: Promise<void> | undefined;
		rig.onSummary = () => {
			disposed = rig.session.dispose();
		};
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"));
		await disposed;
		await rig.session.waitForIdle();
		expect(rig.requests).toEqual([]);
	});

	it.each(["/new", "a session switch"] as const)(
		"lets %s leave a session whose first save the disk refuses",
		async by => {
			await using rig = await Rig.open("succeeds", { opening: false });
			using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
			const target = by === "a session switch" ? await sessionIn(otherProject) : undefined;
			const left = rig.manager.getSessionFile();
			const ensureOnDisk = rig.manager.ensureOnDisk.bind(rig.manager);
			const refused = vi.spyOn(rig.manager, "ensureOnDisk").mockImplementation(async () => {
				if (rig.manager.getSessionFile() === left) throw new Error("EROFS: read-only file system");
				return ensureOnDisk();
			});
			const notices: string[] = [];
			rig.session.subscribe(event => {
				if (event.type === "notice") notices.push(event.message);
			});
			await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
				by: () =>
					target ? rig.session.switchSession(target, { onCwdChange: async () => true }) : rig.session.newSession(),
			});
			refused.mockRestore();
			expect(rig.manager.getSessionFile()).not.toBe(left);
			expect(notices.some(notice => notice.includes("EROFS"))).toBe(true);
			await rig.session.prompt("THIRD");
			await rig.session.waitForIdle();
			expect(rig.entriesWith("THIRD")).toHaveLength(1);
			expect(rig.requests.map(body => count(body, "THIRD"))).toEqual([1]);
		},
	);

	it.each([
		{ by: "/new", kind: "steer" },
		{ by: "a session switch", kind: "steer" },
		{ by: "/new", kind: "followUp" },
		{ by: "a session switch", kind: "followUp" },
	] as const)(
		"stays in the session that $by leaves when a $kind is taken for the next request",
		async ({ by, kind }) => {
			await using rig = await Rig.open("succeeds");
			using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
			const target = by === "a session switch" ? await sessionIn(otherProject) : undefined;
			const left = rig.manager.getSessionFile()!;
			const asked = rig.holdCredentialAfterReply();
			const unsubscribe = rig.session.subscribe(event => {
				if (event.type !== "message_start" || event.message.role !== "assistant") return;
				unsubscribe();
				void rig.session[kind]("SECOND");
			});
			const prompting = rig.session.prompt("PREVIOUS");
			const give = await asked;
			// The run took it for its next request, which waits for its credential.
			expect(rig.session.agent.peekUndeliveredQueuedMessages().map(message => JSON.stringify(message))).toEqual([
				expect.stringContaining("SECOND"),
			]);
			const leaving = target
				? rig.session.switchSession(target, { onCwdChange: async () => true })
				: rig.session.newSession();
			await nextTurn();
			give();
			await prompting;
			await leaving;
			await rig.session.waitForIdle();
			expect(count(JSON.stringify(await contextIn(left)), "SECOND")).toBe(1);
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([0]);
		},
	);

	it.each(["steer", "followUp"] as const)(
		"is answered at once when a switch that took a %s for the next request is undone",
		async kind => {
			await using rig = await Rig.open("succeeds");
			using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
			const target = await sessionIn(otherProject);
			const asked = rig.holdCredentialAfterReply();
			const unsubscribe = rig.session.subscribe(event => {
				if (event.type !== "message_start" || event.message.role !== "assistant") return;
				unsubscribe();
				void rig.session[kind]("SECOND");
			});
			const prompting = rig.session.prompt("PREVIOUS");
			const give = await asked;
			expect(rig.session.agent.peekUndeliveredQueuedMessages().map(message => JSON.stringify(message))).toEqual([
				expect.stringContaining("SECOND"),
			]);
			// The person refuses to move to the other project: the switch is undone after the session stored the input.
			const leaving = rig.session.switchSession(target, { onCwdChange: async () => false });
			await nextTurn();
			give();
			await prompting;
			expect(await leaving).toBe(false);
			await rig.session.waitForIdle();
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			// Its own turn answers it, with no prompt after it.
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([0, 1]);
		},
	);

	it("is answered at once when a switch that took a steer is undone after the session moved to a sibling file", async () => {
		await using rig = await Rig.open("succeeds");
		using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
		const target = await sessionIn(otherProject);
		const left = rig.manager.getSessionFile()!;
		const asked = rig.holdCredentialAfterReply();
		const unsubscribe = rig.session.subscribe(event => {
			if (event.type !== "message_start" || event.message.role !== "assistant") return;
			unsubscribe();
			void rig.session.steer("SECOND");
		});
		const prompting = rig.session.prompt("PREVIOUS");
		const give = await asked;
		await rig.manager.flush();
		// Another writer replaces the file: the session goes on in a sibling file from its next write.
		fs.writeFileSync(left, fs.readFileSync(target, "utf8"));
		const leaving = rig.session.switchSession(target, { onCwdChange: async () => false });
		await nextTurn();
		give();
		await prompting;
		expect(await leaving).toBe(false);
		await rig.session.waitForIdle();
		// The control: the session is no longer in the file it took the steer in.
		expect(rig.manager.getSessionFile()).not.toBe(left);
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([0, 1]);
	});

	it("is answered at once when the steer that was to resume it is taken back during the compaction", async () => {
		await using rig = await Rig.open("succeeds");
		const { session } = rig;
		const { compaction } = await rig.interrupt("its credential is awaited", () => session.prompt("SECOND"), {
			by: () =>
				session.withQueueDrainPaused(async () => {
					await session.steer("EXTRA");
					await session.compact();
					expect(session.removeQueuedMessage("EXTRA", "steering")).toBe(true);
				}),
		});
		expect(compaction).toBe("done");
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "EXTRA")])).toEqual([[1, 0]]);
		// No resume is left planned: a later compaction starts no turn for it.
		await session.compact().catch(() => undefined);
		await session.waitForIdle();
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "EXTRA")])).toEqual([[1, 0]]);
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
	});

	it("is answered when a dequeue hook takes back the only steer that was to resume it while the drain is paused", async () => {
		await using rig = await Rig.open("succeeds");
		const { session } = rig;
		let withdrawn = false;
		await session.withQueueDrainPaused(async () => {
			await rig.interrupt("its credential is awaited", () => session.prompt("SECOND"), {
				by: async () => {
					await session.steer("EXTRA");
					await session.compact();
					// Taken back after the queue check, as the agent dequeues it: the drain starts no turn.
					const removeHook = session.agent.addBeforeQueuedMessageDequeueHook(() => {
						removeHook();
						withdrawn = session.removeQueuedMessage("EXTRA", "steering");
					});
				},
			});
		});
		await session.waitForIdle();
		expect(withdrawn).toBe(true);
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "EXTRA")])).toEqual([[1, 0]]);
		await session.compact().catch(() => undefined);
		await session.waitForIdle();
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "EXTRA")])).toEqual([[1, 0]]);
	});

	it("is not answered when an explicit abort comes while a switch that took it waits for its cwd decision", async () => {
		await using rig = await Rig.open("succeeds");
		using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
		const { session } = rig;
		const target = await sessionIn(otherProject);
		const asked = rig.holdCredentialAfterReply();
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "message_start" || event.message.role !== "assistant") return;
			unsubscribe();
			void session.steer("SECOND");
		});
		const prompting = session.prompt("FIRST");
		const give = await asked;
		const requested = Promise.withResolvers<void>();
		const decision = Promise.withResolvers<boolean>();
		const leaving = session.switchSession(target, {
			onCwdChange: () => {
				requested.resolve();
				return decision.promise;
			},
		});
		await nextTurn();
		give();
		await prompting;
		await requested.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		decision.resolve(false);
		expect(await leaving).toBe(false);
		await session.waitForIdle();
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([0]);
	});

	it("stays in the session a switch leaves, unanswered, when the switch's cwd hook reloads the target", async () => {
		await using rig = await Rig.open("succeeds");
		using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
		const { session } = rig;
		const source = session.sessionFile!;
		const target = await sessionIn(otherProject);
		const asked = rig.holdCredentialAfterReply();
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "message_start" || event.message.role !== "assistant") return;
			unsubscribe();
			void session.steer("SECOND");
		});
		const prompting = session.prompt("FIRST");
		const give = await asked;
		const leaving = session.switchSession(target, {
			onCwdChange: async () => {
				await session.reload();
				return true;
			},
		});
		await nextTurn();
		give();
		await prompting;
		expect(await leaving).toBe(true);
		await session.waitForIdle();
		expect(session.sessionFile).toBe(target);
		expect(count(await Bun.file(source).text(), "SECOND")).toBe(1);
		expect(count(await Bun.file(target).text(), "SECOND")).toBe(0);
		// No turn in the target answers what the session it left holds.
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([0]);
	});

	it("keeps the session /new leaves when the session is disposed during its first save", async () => {
		await using rig = await Rig.open("succeeds", { opening: false });
		const { manager, session } = rig;
		const id = manager.getSessionId();
		const file = manager.getSessionFile()!;
		const ensureOnDisk = manager.ensureOnDisk.bind(manager);
		vi.spyOn(manager, "ensureOnDisk").mockImplementation(async () => {
			if (manager.getSessionId() === id) session.beginDispose();
			return ensureOnDisk();
		});
		const { compaction } = await rig.interrupt("its credential is awaited", () => session.prompt("SECOND"), {
			by: () => session.newSession(),
		});
		expect(compaction).toBe("Error");
		expect(manager.getSessionId()).toBe(id);
		expect(count(await Bun.file(file).text(), "SECOND")).toBe(1);
		expect(rig.requests).toEqual([]);
	});

	it.each([false, true])(
		"is stored once and not queued again when a switch's write of a taken steer cannot tell if it landed (repair refused: %p)",
		async repairRefused => {
			await using rig = await Rig.open("succeeds");
			using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
			const { session, manager } = rig;
			const target = await sessionIn(otherProject);
			const left = manager.getSessionFile()!;
			const storage = manager.getStorage() as FileSessionStorage;
			const publish = storage.writeTextAtomic.bind(storage);
			let landed = 0;
			let repairs = 0;
			vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (file, body, options) => {
				if (file === left && landed === 0 && body.includes("SECOND")) {
					// The batch lands, and its acknowledgement is lost.
					await publish(file, body, options);
					landed++;
					throw new Error("lost acknowledgement after a visible publish");
				}
				if (file === left && landed > 0) {
					repairs++;
					if (repairRefused) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
				}
				await publish(file, body, options);
			});
			const asked = rig.holdCredentialAfterReply();
			const unsubscribe = session.subscribe(event => {
				if (event.type !== "message_start" || event.message.role !== "assistant") return;
				unsubscribe();
				void session.steer("SECOND");
			});
			const prompting = session.prompt("FIRST");
			const give = await asked;
			const switching = session.switchSession(target, { onCwdChange: async () => false }).then(
				value => String(value),
				(error: Error) => error.name,
			);
			await nextTurn();
			give();
			await prompting;
			const switched = await switching;
			await session.waitForIdle();
			vi.restoreAllMocks();
			expect({ landed, repaired: repairs > 0 }).toEqual({ landed: 1, repaired: true });
			const queued = session.getQueuedMessages().steering;
			const stored = count(await Bun.file(left).text(), "SECOND");
			if (!repairRefused) {
				// The repair took the batch back out, and the steer went back to the session that was not left: its own
				// turn answers it once the window closes, so it is sent and stored once.
				expect({ switched, queued, stored }).toEqual({ switched: "Error", queued: [], stored: 1 });
				expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([0, 1]);
				expect(rig.entriesWith("SECOND")).toHaveLength(1);
				return;
			}
			// The file holds it, and so does the transcript, which the store's repair writes whole.
			expect({ switched, queued, stored }).toEqual({
				switched: "SessionPersistenceIndeterminateError",
				queued: [],
				stored: 1,
			});
			await manager.recoverPersistenceFromCurrentState();
			expect(count(await Bun.file(left).text(), "SECOND")).toBe(1);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
		},
	);

	it.each(["/new", "a session switch"] as const)(
		"keeps a taken follow-up in the session that %s leaves while the disk refuses its write and the repair",
		async by => {
			// oxlint-disable-next-line prefer-const -- read by the full-disk predicate before assignment
			let watched: string | undefined;
			const disk = installFullDisk(file => file === watched, false);
			disk.dirs = false;
			await using rig = await Rig.open("succeeds");
			using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
			const target = await sessionIn(otherProject);
			const { session, manager } = rig;
			const left = manager.getSessionFile()!;
			watched = left;
			const asked = rig.holdCredentialAfterReply();
			const unsubscribe = session.subscribe(event => {
				if (event.type !== "message_start" || event.message.role !== "assistant") return;
				unsubscribe();
				void session.followUp("SECOND");
			});
			const prompting = session.prompt("PREVIOUS");
			const give = await asked;
			await manager.flush();
			disk.full = true;
			const leave = () =>
				(by === "/new"
					? session.newSession()
					: session.switchSession(target, { onCwdChange: async () => true })
				).then(
					() => "left",
					(error: Error) => error.name,
				);
			const leaving = leave();
			await nextTurn();
			give();
			await prompting;
			expect(await leaving).toBe("SessionPersistenceIndeterminateError");
			// The transcript holds the follow-up, and no queue does: while the disk refuses, the session is not left.
			expect(await leave()).toBe("SessionPersistenceIndeterminateError");
			expect(session.sessionFile).toBe(left);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			disk.full = false;
			expect(await leave()).toBe("left");
			expect(count(JSON.stringify(await contextIn(left)), "SECOND")).toBe(1);
		},
	);

	it.each(["fails", "succeeds"] as const)(
		"is answered once when a second compaction comes before the first one's resume (the second %s)",
		async outcome => {
			await using rig = await Rig.open(outcome);
			let between = "";
			await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
				by: async () => {
					await rig.session.compact().catch(() => undefined);
					between = `session=${rig.session.isStreaming} agent=${rig.session.agent.state.isStreaming}`;
					await rig.session.compact().catch(() => undefined);
				},
			});
			// The second compaction came while the first one's resume was only scheduled.
			expect(between).toBe("session=true agent=false");
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
		},
	);

	it("stays verbatim through a second compaction as the first one's resume starts", async () => {
		// More input than the kept budget holds rides with the prompt, ahead of the first compaction.
		const extension: ExtensionFactory = api => {
			api.on("before_agent_start", event => {
				if (event.prompt !== "SECOND") return;
				return { message: { customType: "note", content: `BESIDE ${FILLER}`, display: true } };
			});
		};
		await using rig = await Rig.open("succeeds", { extension });
		let second: Promise<string> | undefined;
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			before: async () => {
				const unsubscribe = rig.session.subscribe(event => {
					if (event.type !== "agent_start") return;
					unsubscribe();
					second = rig.session.compact().then(
						() => "done",
						(error: Error) => error.name,
					);
				});
			},
		});
		// Kept verbatim, the prompt and what follows it can leave the second compaction nothing to do.
		await second;
		await rig.session.waitForIdle();
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "BESIDE")])).toEqual([[1, 1]]);
	});

	it("keeps the session busy through a second compaction that cuts the first one's resume", async () => {
		await using rig = await Rig.open("succeeds");
		let second: Promise<string> | undefined;
		// The rig waits for the session to idle before it returns.
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			before: async () => {
				const unsubscribe = rig.session.subscribe(event => {
					if (event.type !== "agent_start") return;
					unsubscribe();
					rig.record(`BESIDE ${FILLER}`);
					second = rig.session.compact().then(
						() => "done",
						(error: Error) => error.name,
					);
				});
			},
		});
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "BESIDE")])).toEqual([[1, 1]]);
		expect(await second).toBe("done");
	});

	it("of a mode that prompts by itself stays in the session /new leaves before any turn was answered", async () => {
		await using rig = await Rig.open("succeeds", { opening: false });
		const left = rig.manager.getSessionFile()!;
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND", { synthetic: true }), {
			by: () => rig.session.newSession(),
		});
		expect(fs.existsSync(left)).toBe(true);
		expect(count(JSON.stringify(await contextIn(left)), "SECOND")).toBe(1);
	});

	it("of a mode that prompts by itself is answered after a failed compaction", async () => {
		await using rig = await Rig.open("fails");
		const { compaction } = await rig.interrupt("its credential is awaited", () =>
			rig.session.prompt("SECOND", { synthetic: true }),
		);
		expect(compaction).toBe("ProviderHttpError");
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
	});

	it("is sent once by a provider an extension supplies that tells nothing of its send", async () => {
		await using rig = await Rig.open("fails");
		setProviderHooks("openai", {
			stream: (model, context, options) =>
				streamOpenAICompletions(model as Model<"openai-completions">, context, {
					...options,
					onPayload: undefined,
				}),
		});
		const { compaction } = await rig.interrupt("its request is out", () => rig.session.prompt("SECOND"), {
			before: async () => setProviderHooks("openai", undefined),
		});
		expect(compaction).toBe("ProviderHttpError");
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
	});

	it("is answered after a compaction that cuts GitLab Duo Agent while it sets its workflow up", async () => {
		// The compaction ends without a summary: what counts is whether the prompt went out before it.
		let cancel = false;
		const extension: ExtensionFactory = api => {
			api.on("session_before_compact", () => (cancel ? { cancel: true } : undefined));
		};
		await using rig = await Rig.open("succeeds", { extension });
		rig.session.modelRegistry.authStorage.keys.setRuntime("gitlab-duo-agent", "test-key");
		await rig.session.setModelTemporary(
			buildModel({
				id: "duo",
				name: "duo",
				api: "gitlab-duo-agent",
				provider: "gitlab-duo-agent",
				baseUrl: "http://127.0.0.1:9",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			}),
		);
		const setup = Promise.withResolvers<void>();
		const unavailable = Promise.withResolvers<Response>();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_input, init) => {
				setup.resolve();
				if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
				return await unavailable.promise;
			}),
		);
		let runs = 0;
		const replyStarted = Promise.withResolvers<void>();
		rig.session.subscribe(event => {
			if (event.type === "agent_start") runs++;
			if (event.type === "message_start" && event.message.role === "assistant") replyStarted.resolve();
		});
		cancel = true;
		const prompting = rig.session.prompt("SECOND");
		// The provider starts its reply before it sends anything: it first looks up the workspace.
		await Promise.all([replyStarted.promise, setup.promise]);
		const compaction = rig.session.compact().then(
			() => "done",
			(error: Error) => error.name,
		);
		await nextTurn();
		unavailable.resolve(new Response("unavailable", { status: 400 }));
		await prompting;
		expect(await compaction).toBe("CompactionCancelledError");
		await rig.session.waitForIdle();
		expect(runs).toBe(2);
	});
});

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../../src/session/session-manager.ts");
/** Another process resumes the session file and writes to it first: this one then moves on to a sibling file. */
const OWNER_SCRIPT = `import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};
const manager = await SessionManager.open(process.argv.at(-1), undefined, undefined, { suppressBreadcrumb: true });
manager.appendMessage({ role: "user", content: "theirs", timestamp: Date.now() });
await manager.flush();
process.on("message", async () => {
	await manager.close();
	process.exit(0);
});
process.send("ready");`;

describe("input in a session that another process wrote to first", () => {
	let daemon: IsolatedDaemon;
	beforeAll(async () => {
		daemon = await IsolatedDaemon.running();
	});
	afterAll(() => daemon.dispose());
	const cleanups: Array<() => unknown> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	/** Resumes a session with three answered turns that another live process wrote to first. */
	async function resumeTaken() {
		const dir = TempDir.createSync("@compaction-keeps-prompt-taken-");
		cleanups.push(() => dir.removeSync());
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("openai", "test-key");
		cleanups.push(() => auth.close());
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_input, init) => {
				const body = String(init?.body ?? "");
				if (!body.includes("<conversation>")) requests.push(body);
				const chunk = {
					choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			}),
		);
		let credential:
			| { readonly asked: PromiseWithResolvers<void>; readonly given: PromiseWithResolvers<void> }
			| undefined;
		const start = async (sessionManager: SessionManager) =>
			(
				await createAgentSession({
					cwd: dir.path(),
					agentDir: dir.path(),
					authStorage: auth,
					modelRegistry: new ModelRegistry(auth, dir.join("models.yml")),
					sessionManager,
					settings: Settings.isolated({ "compaction.keepRecentTokens": 100, "compaction.methodOrder": ["soft"] }),
					model: MODEL,
					disableExtensionDiscovery: true,
					extensions: [],
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					skipPythonPreflight: true,
					getApiKey: async () => {
						const held = credential;
						credential = undefined;
						held?.asked.resolve();
						await held?.given.promise;
						return "test-key";
					},
				})
			).session;
		const seed = SessionManager.create(dir.path(), dir.path());
		const first = await start(seed);
		for (const text of ["EARLIER", "more", "again"]) {
			await first.prompt(`${text} ${FILLER}`);
			await first.waitForIdle();
		}
		const file = seed.getSessionFile()!;
		await first.dispose();
		await seed.close();
		requests.length = 0;
		const ready = Promise.withResolvers<void>();
		const owner = Bun.spawn([process.execPath, "-e", OWNER_SCRIPT, file], {
			stderr: "inherit",
			env: process.env,
			ipc: () => ready.resolve(),
		});
		void owner.exited.then(code => ready.reject(new Error(`The other process exited with ${code}`)));
		await ready.promise;
		cleanups.push(async () => {
			owner.send("close");
			await owner.exited;
		});
		const manager = await SessionManager.open(file);
		const moves: string[] = [];
		manager.onPersistenceNotice(notice => {
			if (notice.to) moves.push(notice.to);
		});
		const session = await start(manager);
		cleanups.push(async () => {
			if (!session.isDisposed) await session.dispose();
		});
		const holdCredential = () => (credential = { asked: Promise.withResolvers(), given: Promise.withResolvers() });
		return { session, manager, requests, file, moves, holdCredential };
	}

	const inputsWith = (manager: SessionManager, text: string): number =>
		manager.getBranch().filter(entry => inputText(entry).includes(text)).length;

	it("stores once and answers once a prompt with a notice ahead of it that a compaction cuts", async () => {
		const taken = await resumeTaken();
		const held = taken.holdCredential();
		const prompting = taken.session.prompt("ultrathink SECOND");
		await held.asked.promise;
		const compaction = taken.session.compact().catch(() => undefined);
		await nextTurn();
		held.given.resolve();
		await prompting;
		await compaction;
		await taken.session.waitForIdle();
		expect(taken.moves).toHaveLength(1);
		expect(inputsWith(taken.manager, "SECOND")).toBe(1);
		expect(taken.requests.filter(body => body.includes("SECOND"))).toHaveLength(1);
	});

	it("leaves a prompt with a notice ahead of it that /new cuts in the session it leaves", async () => {
		const taken = await resumeTaken();
		const held = taken.holdCredential();
		const prompting = taken.session.prompt("ultrathink SECOND");
		await held.asked.promise;
		const leaving = taken.session.newSession();
		await nextTurn();
		held.given.resolve();
		await prompting;
		await leaving;
		await taken.session.waitForIdle();
		expect(taken.moves).toHaveLength(1);
		const left = await SessionManager.open(taken.moves[0], undefined, undefined, { suppressBreadcrumb: true });
		try {
			expect(inputsWith(left, "SECOND")).toBe(1);
		} finally {
			await left.close();
		}
	});

	it("stores both of two agents' messages that a prompt takes along", async () => {
		const taken = await resumeTaken();
		for (const id of ["one", "two"]) {
			await taken.session.deliverIrcMessage({ id, from: "Peer", to: "Main", body: `BODY-${id}`, ts: Date.now() });
		}
		await taken.session.prompt("SECOND");
		await taken.session.waitForIdle();
		expect(taken.moves).toHaveLength(1);
		expect(inputsWith(taken.manager, "SECOND")).toBe(1);
		expect(
			taken.manager
				.getBranch()
				.flatMap(entry =>
					entry.type === "custom_message" && entry.customType === "irc:incoming"
						? [JSON.stringify(entry.content).match(/BODY-\w+/)?.[0]]
						: [],
				),
		).toEqual(["BODY-one", "BODY-two"]);
	});
});
