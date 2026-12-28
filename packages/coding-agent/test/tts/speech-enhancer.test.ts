import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionSend } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { type SessionRequestTicket, StaleRequestError } from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import {
	BlockAccumulator,
	SpeechEnhancer,
	type SpeechRequestHost,
	type SpeechSendRequest,
} from "@oh-my-pi/pi-coding-agent/tts/speech-enhancer";
import { Vocalizer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";

const authStorages: AuthStorage[] = [];
const modelConfigDirs: string[] = [];

async function createRegistry(settings: Settings, models: Model[]): Promise<ModelRegistry> {
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	for (const model of models) {
		authStorage.keys.setRuntime(model.provider, model.provider === "local" ? "local-inference" : "test-key");
	}
	const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-speech-enhancer-"));
	modelConfigDirs.push(configDir);
	const registry = new ModelRegistry(authStorage, path.join(configDir, "models.yml"), { settings });
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	return registry;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	for (const configDir of modelConfigDirs.splice(0)) fs.rmSync(configDir, { recursive: true, force: true });
});

function textReply(text: string): AssistantMessage {
	return { stopReason: "stop", content: text ? [{ type: "text", text }] : [] } as unknown as AssistantMessage;
}

interface SentRewrite {
	ticket: SessionRequestTicket;
	model: Model;
	block: string;
	options: SimpleStreamOptions;
}

/**
 * One session's request builder as the speech enhancer reaches it: each `requestSend` issues a fresh ticket, and the
 * request's `completeImpl` records what it sends with that ticket, then answers with `reply`. `reply`'s `refuse` sets
 * the stale refusal the request reports, as the session's sender does when it refuses the ticket at the send.
 */
function fakeSpeechHost(
	name: string,
	reply: (refuse: (error: StaleRequestError) => void) => Promise<AssistantMessage>,
) {
	const sent: SentRewrite[] = [];
	const requestSend = vi.fn((requestPath: "speech-enhance"): SessionSend => {
		const ticket: SessionRequestTicket = {
			path: requestPath,
			staleMarks: 0,
			generation: 0,
			leafId: name,
			branchVersion: 0,
		};
		let refusal: StaleRequestError | undefined;
		const completeImpl = async (model: Model, context: Context, options: SimpleStreamOptions) => {
			sent.push({ ticket, model, block: String(context.messages[0]?.content), options });
			return reply(error => {
				refusal = error;
			});
		};
		return {
			path: requestPath,
			messages: [],
			ticket,
			completeImpl,
			refusal: () => refusal,
		} as unknown as SessionSend;
	});
	const host: SpeechRequestHost = { requestSend };
	return { host, requestSend, sent };
}

async function tinyEnhancer(sessionId: string): Promise<SpeechEnhancer> {
	const model = getBundledModel("anthropic", "claude-haiku-4-5");
	if (!model) throw new Error("Expected bundled Claude Haiku 4.5 model");
	const settings = Settings.isolated({ modelRoles: { tiny: `${model.provider}/${model.id}` } });
	const registry = await createRegistry(settings, [model]);
	return new SpeechEnhancer({ settings, registry, sessionId });
}

describe("SpeechEnhancer rewriting", () => {
	it("uses a reasoning-safe rewrite budget when the catalog disables reasoning", async () => {
		const baseModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!baseModel) throw new Error("Expected bundled Claude Sonnet 4.5 model");
		const model = { ...baseModel, reasoning: false };
		const settings = Settings.isolated({ modelRoles: { tiny: `${model.provider}/${model.id}` } });
		const registry = await createRegistry(settings, [model]);
		const speaker = fakeSpeechHost("main", async () => textReply("Spoken text"));

		const rewritten = await new SpeechEnhancer({ settings, registry, sessionId: "session-1" }).rewrite(
			"**Spoken text**",
			speaker.host,
		);

		expect(rewritten).toBe("Spoken text");
		expect(speaker.requestSend).toHaveBeenCalledWith("speech-enhance");
		expect(speaker.sent[0]?.options).toMatchObject({ disableReasoning: true, maxTokens: 1536 });
	});

	it("selects an available local-inference tiny model", async () => {
		const localModel = getBundledModel("local", "lfm2.5-230m");
		if (!localModel) throw new Error("Expected bundled local tiny model");
		const paidModel = getBundledModel("anthropic", "claude-haiku-4-5");
		if (!paidModel) throw new Error("Expected bundled Claude Haiku 4.5 model");
		const settings = Settings.isolated({ modelRoles: { tiny: `${localModel.provider}/${localModel.id}` } });
		const registry = await createRegistry(settings, [localModel, paidModel]);
		const speaker = fakeSpeechHost("main", async () => textReply("Local spoken text"));

		const rewritten = await new SpeechEnhancer({ settings, registry, sessionId: "session-local" }).rewrite(
			"**Local spoken text**",
			speaker.host,
		);

		expect(rewritten).toBe("Local spoken text");
		expect(speaker.sent[0]?.model).toBe(localModel);
	});

	it("drops the rewrite when the session refuses the send as stale, with no second attempt", async () => {
		const enhancer = await tinyEnhancer("session-stale");
		const refusal = new StaleRequestError(
			"Cannot send until the committed session context can be rebuilt: a /tree move failed to install",
			"speech-enhance",
		);
		// The sender refused the ticket at the send, and the transport answered with a transient failure: without the
		// refusal check the retry loop would send the block again.
		const speaker = fakeSpeechHost("main", async refuse => {
			refuse(refusal);
			return {
				stopReason: "error",
				errorMessage: "503 Service Unavailable",
				errorStatus: 503,
				content: [],
			} as unknown as AssistantMessage;
		});

		const rewritten = await enhancer.rewrite("A block of the reply.", speaker.host);

		expect(rewritten).toBeNull();
		expect(speaker.requestSend).toHaveBeenCalledTimes(1);
		expect(speaker.sent).toHaveLength(1);
	});

	it("drops the rewrite when the send rejects with the stale refusal, with no second attempt", async () => {
		const enhancer = await tinyEnhancer("session-stale-reject");
		const refusal = new StaleRequestError("Cannot send: a checkpoint rewind committed", "speech-enhance");
		const speaker = fakeSpeechHost("main", async refuse => {
			refuse(refusal);
			throw refusal;
		});

		expect(await enhancer.rewrite("A block of the reply.", speaker.host)).toBeNull();
		expect(speaker.sent).toHaveLength(1);
	});

	it("releases the request once, after its last attempt", async () => {
		const enhancer = await tinyEnhancer("session-release");
		const events: string[] = [];
		const requestSend = vi.fn((_path: "speech-enhance"): SpeechSendRequest => ({
			// A transient failure first: the request stays open for the retry, and is released after it.
			completeImpl: async () => {
				events.push("send");
				if (events.length > 1) return textReply("Spoken text");
				return {
					stopReason: "error",
					errorMessage: "503 Service Unavailable",
					errorStatus: 503,
					content: [],
				} as unknown as AssistantMessage;
			},
			refusal: () => undefined,
			release: () => {
				events.push("release");
			},
		}));

		expect(await enhancer.rewrite("**Spoken text**", { requestSend })).toBe("Spoken text");
		expect(requestSend).toHaveBeenCalledTimes(1);
		expect(events).toEqual(["send", "send", "release"]);
	});

	it("falls back with nothing sent when the session cannot build the request", async () => {
		const enhancer = await tinyEnhancer("session-unbuildable");
		const requestSend = vi.fn((_path: "speech-enhance"): SessionSend => {
			throw new StaleRequestError(
				"Cannot send until the committed session context can be rebuilt: rebuild failed",
				"speech-enhance",
			);
		});

		expect(await enhancer.rewrite("A block of the reply.", { requestSend })).toBeNull();
		expect(requestSend).toHaveBeenCalledTimes(1);
	});

	it("sends nothing for a block no session spoke", async () => {
		const enhancer = await tinyEnhancer("session-none");
		expect(await enhancer.rewrite("An ask tool question.", undefined)).toBeNull();
	});
});

describe("Vocalizer speaking sessions", () => {
	it("sends each block's rewrite with the ticket of the session that spoke its first delta", async () => {
		const model = getBundledModel("anthropic", "claude-haiku-4-5");
		if (!model) throw new Error("Expected bundled Claude Haiku 4.5 model");
		const settings = Settings.isolated({
			modelRoles: { tiny: `${model.provider}/${model.id}` },
			"speech.enabled": true,
			"speech.enhanced": true,
		});
		const registry = await createRegistry(settings, [model]);
		const allSent = Promise.withResolvers<void>();
		let sends = 0;
		// An empty rewrite: the model judged the block unspeakable, so no synthesis session opens.
		const reply = async () => {
			if (++sends === 3) allSent.resolve();
			return textReply("");
		};
		const main = fakeSpeechHost("main", reply);
		const subagent = fakeSpeechHost("subagent", reply);
		const speech = new Vocalizer(() => {
			throw new Error("no block is speakable, so no player opens");
		});
		speech.setModelSource({ settings, registry });
		speech.setEnhancer(new SpeechEnhancer({ settings, registry, sessionId: "session-main" }));

		speech.pushDelta("The main session starts a block", main.host);
		// The view focuses a subagent before the block ends: the block stays the main session's.
		speech.pushDelta(" and ends it.\n\n", subagent.host);
		speech.pushDelta("The subagent's block.\n\n", subagent.host);
		// Back on the main session: its block does not coalesce with the subagent's held one.
		speech.pushDelta("Back on the main session.", main.host);
		speech.flush();
		await allSent.promise;

		expect(main.sent.map(send => send.block)).toEqual([
			"The main session starts a block and ends it.",
			"Back on the main session.",
		]);
		expect(main.sent.map(send => send.ticket.leafId)).toEqual(["main", "main"]);
		expect(subagent.sent.map(send => send.block)).toEqual(["The subagent's block."]);
		expect(subagent.sent.map(send => send.ticket.leafId)).toEqual(["subagent"]);
	});
});

/** Push each delta in order; returns blocks completed by pushes plus the flush tail. */
function feed(...deltas: string[]): { blocks: string[]; tail: string | null } {
	const acc = new BlockAccumulator();
	const blocks = deltas.flatMap(delta => acc.push(delta));
	return { blocks, tail: acc.flush() };
}

describe("BlockAccumulator paragraph splitting", () => {
	it("emits blank-line-delimited paragraphs in order", () => {
		const acc = new BlockAccumulator();
		expect(acc.push("First paragraph.\n\nSecond paragraph.\n\n")).toEqual(["First paragraph.", "Second paragraph."]);
	});

	it("keeps single-newline lines (a multi-line list) in one block", () => {
		const { blocks, tail } = feed("- item one\n- item two\n- item three\n");
		expect(blocks).toEqual([]);
		expect(tail).toBe("- item one\n- item two\n- item three");
	});
});

describe("BlockAccumulator fence atomicity", () => {
	it("a ``` fence with an internal blank line stays one whole block between prose blocks", () => {
		const { blocks } = feed("Intro text.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nOutro text.\n\n");
		expect(blocks).toEqual(["Intro text.", "```ts\nconst a = 1;\n\nconst b = 2;\n```", "Outro text."]);
	});

	it("~~~ fences hold a block together like ``` fences", () => {
		const { blocks } = feed("~~~\nfirst line\n\nsecond line\n~~~\n\nAfter the fence.\n\n");
		expect(blocks).toEqual(["~~~\nfirst line\n\nsecond line\n~~~", "After the fence."]);
	});

	it("a ``` line inside an open ~~~ fence does not close it", () => {
		const { blocks } = feed("~~~\n```\nstill code\n\nstill code too\n~~~\n\nAfter the fence.\n\n");
		expect(blocks).toEqual(["~~~\n```\nstill code\n\nstill code too\n~~~", "After the fence."]);
	});
});

describe("BlockAccumulator delta splitting", () => {
	it("one-character deltas yield the same blocks and flush tail as a single push", () => {
		const input = "Intro text.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nOutro text.\nTrailing partial";
		expect(feed(...input.split(""))).toEqual(feed(input));
	});
});

describe("BlockAccumulator flushPartial", () => {
	it("returns null mid-fence and preserves fence state for the eventual close", () => {
		const acc = new BlockAccumulator();
		expect(acc.push("```ts\nconst x = 1;\nconst y")).toEqual([]);
		expect(acc.flushPartial()).toBeNull();
		expect(acc.push(" = 2;\n```\n\n")).toEqual(["```ts\nconst x = 1;\nconst y = 2;\n```"]);
	});

	it("drains a pending partial line outside a fence, and later pushes continue cleanly", () => {
		const acc = new BlockAccumulator();
		expect(acc.push("Stalled sentence with no newline")).toEqual([]);
		expect(acc.flushPartial()).toBe("Stalled sentence with no newline");
		expect(acc.push("Fresh paragraph after the stall.\n\n")).toEqual(["Fresh paragraph after the stall."]);
		expect(acc.flush()).toBeNull();
	});
});

describe("BlockAccumulator flush", () => {
	it("drops an unterminated fence from its opening line but keeps preceding prose in the same block", () => {
		const acc = new BlockAccumulator();
		expect(acc.push("Prose before the code:\n```ts\nconst broken = ")).toEqual([]);
		expect(acc.flush()).toBe("Prose before the code:");
	});

	it("returns null with no pending content, both fresh and after a drain", () => {
		const acc = new BlockAccumulator();
		expect(acc.flush()).toBeNull();
		acc.push("Some text\n");
		acc.flush();
		expect(acc.flush()).toBeNull();
	});
});
