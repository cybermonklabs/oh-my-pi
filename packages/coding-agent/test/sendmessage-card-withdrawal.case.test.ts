/**
 * Case for the release check: an extension takes back a waiting `pi.sendMessage` card by its `tag`
 * (`ctx.withdrawQueued`), and the withdrawn card starts no turn and never reaches the model.
 *
 * Everything goes through the extension API that a bridge uses: `pi.sendMessage`, `ctx.withdrawQueued`,
 * `ctx.withdrawsQueuedCards` and `ctx.abort`, on a session wired the way print, RPC and subagent
 * sessions wire it (`initializeExtensions`). The same file runs on both trees; only imports may differ.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const TAG = "card-to-withdraw";
const TARGET = "TARGET card text 7f3c";
const OTHER = "OTHER card text 2b9e";
const CARD_TYPE = "bridge-card";
/** `tag` is the field under test; the cast keeps one file valid where the payload type has no `tag`. */
const TAGGED_CARD = { customType: CARD_TYPE, content: TARGET, display: true, tag: TAG } as never;

type Delivery = "steer" | "followUp" | "aside" | "nextTurn";
const QUEUE: Record<Delivery, string> = {
	steer: "steering",
	followUp: "followUp",
	aside: "aside",
	nextTurn: "nextTurn",
};

interface Harness {
	api: ExtensionAPI;
	context: () => ExtensionContext;
	session: AgentSession;
	manager: SessionManager;
	mock: MockModel;
	started: AgentMessage[];
	streamStarted: Promise<void>;
	release: () => void;
}

function text(message: AgentMessage): string {
	if (!("content" in message)) return "";
	const { content } = message;
	if (typeof content === "string") return content;
	return content.map(part => (part.type === "text" ? part.text : "")).join("");
}

function cardRows(manager: SessionManager): { text: string; tag: string | undefined }[] {
	return manager.getEntries().flatMap(entry => {
		if (entry.type !== "custom_message" || entry.customType !== CARD_TYPE) return [];
		const { content } = entry;
		const body =
			typeof content === "string" ? content : content.map(part => (part.type === "text" ? part.text : "")).join("");
		return [{ text: body, tag: entry.tag }];
	});
}

/** How many model requests carried `needle` anywhere in their context. */
function requestsWith(mock: MockModel, needle: string): number {
	return mock.calls.filter(call => JSON.stringify(call.context.messages).includes(needle)).length;
}

/** Waits out the turns that the session starts by itself too. */
async function settle(session: AgentSession): Promise<void> {
	for (let round = 0; round < 50; round++) {
		await session.waitForIdle();
		await setImmediate();
		if (!session.isStreaming) {
			await setImmediate();
			if (!session.isStreaming) return;
		}
	}
	throw new Error("the session did not settle");
}

describe("pi.sendMessage card withdrawal (release case)", () => {
	let session: AgentSession | undefined;
	let auth: AuthStorage | undefined;
	let directory: TempDir | undefined;
	let releaseFirst: (() => void) | undefined;

	afterEach(async () => {
		releaseFirst?.();
		try {
			await session?.dispose();
		} finally {
			auth?.close();
			await directory?.remove();
			session = undefined;
			auth = undefined;
			directory = undefined;
			releaseFirst = undefined;
		}
	});

	/** The first model call stays open until `release()` or an abort; later calls answer at once. */
	async function start(): Promise<Harness> {
		const temp = (directory = TempDir.createSync("@pi-card-withdrawal-case-"));
		const storage = (auth = await AuthStorage.create(":memory:"));
		storage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(storage, temp.join("models.yml"));
		const manager = SessionManager.inMemory(temp.path());
		const runtime = new ExtensionRuntime();
		const started: AgentMessage[] = [];
		let api: ExtensionAPI | undefined;
		let context: ExtensionContext | undefined;
		const extension = await loadExtensionFromFactory(
			pi => {
				api = pi;
				pi.on("message_start", (event, ctx) => {
					started.push(event.message);
					context ??= ctx;
				});
			},
			temp.path(),
			new EventBus(),
			runtime,
			"bridge",
		);
		if (!api) throw new Error("extension factory did not run");

		const streamStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		releaseFirst = () => release.resolve();
		const first: MockHandler = async (_context, options) => {
			streamStarted.resolve();
			const aborted = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await Promise.race([release.promise, aborted.promise]);
			if (options?.signal?.aborted) return { content: ["working"], delayMs: 60_000 };
			return { content: ["first reply"] };
		};
		const mock = createMockModel({ responses: [first], handler: { content: ["done"] } });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				systemPrompt: ["Test"],
				tools: [],
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const runner = new ExtensionRunner([extension], runtime, temp.path(), manager, modelRegistry);
		const created = (session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			extensionRunner: runner,
		}));
		agent.setSteeringMode("all");
		agent.setFollowUpMode("all");
		await initializeExtensions(created, {
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(error.error);
			},
		});
		return {
			api,
			context: () => {
				if (!context) throw new Error("no extension context was seen");
				return context;
			},
			session: created,
			manager,
			mock,
			started,
			streamStarted: withTimeout(streamStarted.promise, 10_000, "the first model call did not start"),
			release: () => release.resolve(),
		};
	}

	it("ctx.withdrawsQueuedCards is true where ctx.withdrawQueued exists", async () => {
		const { session, context, release } = await start();
		release();
		await session.prompt("first task");
		await settle(session);
		const ctx = context();
		expect({ withdrawsInput: typeof ctx.withdrawQueued, withdrawsCards: ctx.withdrawsQueuedCards }).toEqual({
			withdrawsInput: "function",
			withdrawsCards: true,
		});
	});

	const rows = (["steer", "followUp", "aside", "nextTurn"] as const).flatMap(deliverAs =>
		([false, true] as const).map(stop => ({ deliverAs, stop })),
	);

	it.each(rows)(
		"a tagged $deliverAs card that waits for a turn is taken back and never reaches the model (Stop: $stop)",
		async ({ deliverAs, stop }) => {
			const { api, context, session, manager, mock, started, streamStarted, release } = await start();
			const running = session.prompt("first task");
			try {
				await streamStarted;
				await api.sendMessage(TAGGED_CARD, { deliverAs, triggerTurn: true });
				await api.sendMessage({ customType: CARD_TYPE, content: OTHER, display: true }, { deliverAs, triggerTurn: true });
				const ctx = context();
				const result = ctx.withdrawQueued?.([TAG], stop ? { forInterrupt: true } : undefined);
				if (stop) ctx.abort();
				else release();
				await running;
				await settle(session);
				await session.prompt("one more prompt");
				await settle(session);

				expect({
					withdrawn: result?.withdrawn.map(entry => ({
						tag: entry.tag,
						queue: entry.queue,
						text: entry.message ? text(entry.message) : undefined,
					})),
					taken: result?.taken,
					requestsWithTarget: requestsWith(mock, TARGET),
					startedTarget: started.filter(message => text(message) === TARGET).length,
					transcript: cardRows(manager),
					otherInLastRequest: JSON.stringify(mock.calls.at(-1)?.context.messages ?? []).split(OTHER).length - 1,
				}).toEqual({
					withdrawn: [{ tag: TAG, queue: QUEUE[deliverAs], text: TARGET }],
					taken: [],
					requestsWithTarget: 0,
					startedTarget: 0,
					transcript: [{ text: OTHER, tag: undefined }],
					otherInLastRequest: 1,
				});
			} finally {
				release();
				if (session.isStreaming) await session.abort();
				await running.catch(() => {});
			}
		},
	);

	it.each(["aside", "nextTurn"] as const)(
		"after a Stop, a withdrawn %s card that waited alone for a turn starts no turn",
		async deliverAs => {
			const { api, context, session, manager, mock, streamStarted, release } = await start();
			const running = session.prompt("first task");
			try {
				await streamStarted;
				await api.sendMessage(TAGGED_CARD, { deliverAs, triggerTurn: true });
				const ctx = context();
				const result = ctx.withdrawQueued?.([TAG], { forInterrupt: true });
				ctx.abort();
				await running;
				await settle(session);

				expect({
					withdrawn: result?.withdrawn.map(entry => entry.tag),
					modelCalls: mock.calls.length,
					requestsWithTarget: requestsWith(mock, TARGET),
					transcript: cardRows(manager),
				}).toEqual({ withdrawn: [TAG], modelCalls: 1, requestsWithTarget: 0, transcript: [] });
			} finally {
				release();
				if (session.isStreaming) await session.abort();
				await running.catch(() => {});
			}
		},
	);
});
