/**
 * API-surface tests for `pi.sendMessageConfirmed`: unsupported/in-memory stores, stale journal bindings,
 * `session_start` handler receipts, and burst receipts. Full 13-row request-durability-barrier coverage lives in
 * `agent-session-confirmed-barrier.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	AgentSession,
	type ConfirmedMessageOptions,
	type MessageReceipt,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionDurabilityUnsupportedError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createFakeRedis } from "../helpers/fake-redis";

const CUSTOM_TYPE = "confirmed-probe";
const CARD = { customType: CUSTOM_TYPE, content: "delivered input", display: true, details: { id: "42" } };
/** Disposing a session drains its post-prompt tasks for up to 5 s and its jobs and tabs for up to 3 s each. */
const TEARDOWN_TIMEOUT_MS = 30_000;

/** A model that answers each request once the case lets it. */
class HeldModel {
	readonly #turns: { arrived: PromiseWithResolvers<void>; reply: PromiseWithResolvers<void> }[] = [];
	#started = 0;
	#released = false;
	readonly mock = createMockModel({
		handler: async () => {
			const turn = this.#turn(this.#started++);
			turn.arrived.resolve();
			if (!this.#released) await turn.reply.promise;
			return { content: ["done"] };
		},
	});

	#turn(index: number): { arrived: PromiseWithResolvers<void>; reply: PromiseWithResolvers<void> } {
		while (this.#turns.length <= index) {
			this.#turns.push({ arrived: Promise.withResolvers<void>(), reply: Promise.withResolvers<void>() });
		}
		return this.#turns[index]!;
	}

	arrived(index: number): Promise<void> {
		return this.#turn(index).arrived.promise;
	}

	reply(index: number): void {
		this.#turn(index).reply.resolve();
	}

	releaseAll(): void {
		this.#released = true;
		for (const turn of this.#turns) turn.reply.resolve();
	}
}

interface Harness {
	session: AgentSession;
	manager: SessionManager;
	model: HeldModel;
	pi: ExtensionAPI;
	send: (message: typeof CARD, options: ConfirmedMessageOptions) => MessageReceipt;
	errors: unknown[];
}

describe("AgentSession confirmed messages API surface", () => {
	let cleanup: AsyncDisposableStack;
	let dir: TempDir;
	let auth: AuthStorage;

	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		dir = cleanup.adopt(TempDir.createSync("@omp-confirmed-messages-"), temp => temp.removeSync());
		auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
		auth.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(() => cleanup.disposeAsync(), TEARDOWN_TIMEOUT_MS);

	async function startSession(
		options: {
			inMemory?: boolean;
			unsupportedStorage?: boolean;
			redis?: boolean;
			extension?: ExtensionFactory;
		} = {},
	): Promise<Omit<Harness, "send"> & { send: Harness["send"] | undefined }> {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected bundled Anthropic model");
		const storage = options.redis
			? await RedisSessionStorage.create({ client: createFakeRedis() })
			: new FileSessionStorage();
		if (options.unsupportedStorage) Object.assign(storage, { syncDurable: undefined });
		const manager = options.inMemory
			? SessionManager.inMemory(dir.path())
			: SessionManager.create(dir.path(), dir.join("sessions"), storage);
		const model = new HeldModel();
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const runtime = new ExtensionRuntime();
		let loaded: ExtensionAPI | undefined;
		const extension = await loadExtensionFromFactory(
			async pi => {
				loaded = pi;
				await options.extension?.(pi);
			},
			dir.path(),
			new EventBus(),
			runtime,
			"confirmed-message-probe",
		);
		const session = cleanup.adopt(
			new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					convertToLlm,
					initialState: { model: bundled, systemPrompt: ["Test"], tools: [] },
					streamFn: model.mock.stream,
				}),
				sessionManager: manager,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"todo.enabled": false,
				}),
				modelRegistry: registry,
				extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), manager, registry),
			}),
			started => started.dispose(),
		);
		cleanup.defer(() => {
			model.releaseAll();
		});
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: (_action, error) => errors.push(error),
			reportRuntimeError: error => errors.push(error),
			drainSends: false,
		});
		const pi = loaded;
		if (!pi) throw new Error("Expected loaded extension API");
		return { session, manager, model, pi, send: pi.sendMessageConfirmed, errors };
	}

	async function start(options: Parameters<typeof startSession>[0] = {}): Promise<Harness> {
		const started = await startSession(options);
		if (!started.send) throw new Error("Expected the host to wire sendMessageConfirmed");
		return { ...started, send: started.send };
	}

	function isProbe(record: FileEntry): boolean {
		return record.type === "custom_message" && record.customType === CUSTOM_TYPE;
	}

	function storedProbes(manager: SessionManager): FileEntry[] {
		return parseSessionContent(fs.readFileSync(manager.getSessionFile()!, "utf8")).entries.filter(isProbe);
	}

	it("gives each message of a burst its own row and receipt once taken", async () => {
		const { session, manager, model, send } = await start();
		const prompt = session.prompt("first question");
		await model.arrived(0);
		const binding = manager.getJournalBinding();
		const receipts = ["one", "two", "three"].map(id =>
			send({ ...CARD, details: { id } }, { binding, deliverAs: "aside" }),
		);
		await Promise.all(receipts.map(receipt => receipt.admitted));
		model.reply(0);
		model.releaseAll();
		const entries = await Promise.all(receipts.map(receipt => receipt.durable));
		await prompt;
		await session.waitForIdle();
		expect(storedProbes(manager)).toMatchObject([
			{ id: entries[0]!.entryId, details: { id: "one" } },
			{ id: entries[1]!.entryId, details: { id: "two" } },
			{ id: entries[2]!.entryId, details: { id: "three" } },
		]);
	});

	it("lets a session_start handler await admission, and stores the row of the turn it starts after startup", async () => {
		let receipt: MessageReceipt | undefined;
		let durableInHandler: string | undefined;
		const { session, manager, model, errors } = await start({
			extension: pi => {
				pi.on("session_start", async (_event, ctx) => {
					const binding = ctx.sessionManager.getJournalBinding();
					receipt = pi.sendMessageConfirmed?.(CARD, { binding, triggerTurn: true });
					await receipt?.admitted;
					durableInHandler = receipt && Bun.peek.status(receipt.durable);
				});
			},
		});
		expect(durableInHandler).toBe("pending");
		if (!receipt) throw new Error("Expected the handler to send");
		const entry = await receipt.durable;
		await model.arrived(0);
		const context = JSON.stringify(model.mock.calls[0]!.context.messages);
		expect(context.split(CARD.content)).toHaveLength(2);
		model.reply(0);
		await session.waitForIdle();
		expect(storedProbes(manager)).toMatchObject([{ id: entry.entryId }]);
		expect(errors).toEqual([]);
	});

	it("takes nothing for a journal the session has left", async () => {
		const { session, manager, model, pi, send } = await start();
		const binding = manager.getJournalBinding();
		await session.newSession();
		const receipt = send(CARD, { binding, triggerTurn: true });
		await expect(receipt.admitted).rejects.toThrow("no longer written here");
		await expect(receipt.durable).rejects.toThrow("no longer written here");
		await expect(pi.appendEntryConfirmed?.(binding, "late")).rejects.toThrow("no longer written here");
		const late = manager
			.getEntries()
			.filter(entry => isProbe(entry) || (entry.type === "custom" && entry.customType === "late"));
		expect(late).toEqual([]);
		expect(model.mock.calls).toHaveLength(0);
	});

	for (const kind of [
		{ name: "an in-memory session", opts: { inMemory: true } },
		{ name: "a storage module that cannot confirm", opts: { unsupportedStorage: true } },
		// Its server answers a write before it has persisted it.
		{ name: "Redis", opts: { redis: true } },
	]) {
		it(`leaves confirmed actions undefined and answers prompts normally on ${kind.name}`, async () => {
			const { session, manager, model, pi } = await startSession(kind.opts);
			expect(pi.sendMessageConfirmed).toBeUndefined();
			expect(pi.appendEntryConfirmed).toBeUndefined();
			const receipt = session.sendCustomMessageConfirmed(CARD, { binding: manager.getJournalBinding() });
			await expect(receipt.admitted).rejects.toBeInstanceOf(SessionDurabilityUnsupportedError);
			await expect(receipt.durable).rejects.toBeInstanceOf(SessionDurabilityUnsupportedError);
			expect(manager.getEntries().filter(isProbe)).toEqual([]);
			model.releaseAll();
			await session.prompt("hello");
			expect(model.mock.calls).toHaveLength(1);
			expect(session.agent.state.error).toBeUndefined();
		});
	}
});
