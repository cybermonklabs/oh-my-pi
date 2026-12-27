/**
 * `pi.sendMessageConfirmed` receipts, withheld-until-durable isolation, and pending-row recovery on real file storage.
 * Only the store's sync and read-back and the model's replies are scripted, so a case can inspect the session while a
 * row is not durable yet, fails, or recovers.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type CompactionPreparation, getMessageFromEntry } from "@oh-my-pi/pi-agent-core/compaction";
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
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	type DurableEntry,
	SessionDurabilityUnsupportedError,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { elapse, flush, until, wait } from "../helpers/fake-clock";

const CUSTOM_TYPE = "confirmed-probe";
const CARD = { customType: CUSTOM_TYPE, content: "delivered input", display: true, details: { id: "42" } };
/** Disposing a session drains its post-prompt tasks for up to 5 s and its jobs and tabs for up to 3 s each. */
const TEARDOWN_TIMEOUT_MS = 30_000;

type Delivery = Omit<ConfirmedMessageOptions, "binding">;

/** File storage whose sync waits while it is stalled, or fails while `failure` is set, and whose read-back can be held. */
class ScriptedSyncStorage extends FileSessionStorage {
	failure: Error | undefined;
	#stall: PromiseWithResolvers<void> | undefined;
	#entered = 0;
	#wanted: { count: number; reached: PromiseWithResolvers<void> } | undefined;
	#readHold: { words: string; entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;

	stall(): void {
		this.#stall = Promise.withResolvers<void>();
	}

	resume(): void {
		this.failure = undefined;
		this.#stall?.resolve();
		this.#stall = undefined;
		this.#readHold?.release.resolve();
	}

	/** Resolves once `count` more syncs have begun. */
	syncsBegun(count: number): Promise<void> {
		const reached = Promise.withResolvers<void>();
		this.#wanted = { count: this.#entered + count, reached };
		return reached.promise;
	}

	/** Hold each read-back of a row that says `words` until `release` settles; its rejection fails the read. */
	holdReadBack(words: string): { entered: Promise<void>; release: PromiseWithResolvers<void> } {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		this.#readHold = { words, entered, release };
		return { entered: entered.promise, release };
	}

	override async readBytesRange(fpath: string, start: number, bytes: number): Promise<Uint8Array> {
		const read = await super.readBytesRange(fpath, start, bytes);
		const hold = this.#readHold;
		if (hold && Buffer.from(read).includes(hold.words)) {
			hold.entered.resolve();
			await hold.release.promise;
		}
		return read;
	}

	override async syncDurable(fpath: string): Promise<void> {
		this.#entered++;
		if (this.#wanted && this.#entered >= this.#wanted.count) this.#wanted.reached.resolve();
		await this.#stall?.promise;
		if (this.failure) throw this.failure;
		await super.syncDurable(fpath);
	}
}

/** A model that answers each request once the case lets it. */
class HeldModel {
	readonly #turns: { arrived: PromiseWithResolvers<void>; reply: PromiseWithResolvers<void> }[] = [];
	#started = 0;
	#released = false;
	/** What the transcript held as each request arrived. */
	readonly transcripts: string[] = [];
	readonly mock = createMockModel({
		handler: async () => {
			const turn = this.#turn(this.#started++);
			this.transcripts.push(this.readTranscript());
			turn.arrived.resolve();
			if (!this.#released) await turn.reply.promise;
			return { content: ["done"] };
		},
	});

	constructor(readonly readTranscript: () => string) {}

	#turn(index: number): { arrived: PromiseWithResolvers<void>; reply: PromiseWithResolvers<void> } {
		while (this.#turns.length <= index) {
			this.#turns.push({ arrived: Promise.withResolvers<void>(), reply: Promise.withResolvers<void>() });
		}
		return this.#turns[index]!;
	}

	/** Resolves once the request with this index is at the provider. */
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
	storage: ScriptedSyncStorage;
	model: HeldModel;
	pi: ExtensionAPI;
	send: (message: typeof CARD, options: ConfirmedMessageOptions) => MessageReceipt;
	errors: unknown[];
}

describe("AgentSession confirmed messages", () => {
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
			extension?: ExtensionFactory;
			sideRequest?: (messages: unknown) => void;
			/** Start with a store whose syncs hang. */
			stalled?: boolean;
			drainSends?: boolean;
			keepRecentTokens?: number;
		} = {},
	): Promise<Omit<Harness, "send"> & { send: Harness["send"] | undefined }> {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected bundled Anthropic model");
		const storage = new ScriptedSyncStorage();
		if (options.unsupportedStorage) Object.assign(storage, { syncDurable: undefined });
		if (options.stalled) storage.stall();
		const manager = options.inMemory
			? SessionManager.inMemory(dir.path())
			: SessionManager.create(dir.path(), dir.join("sessions"), storage);
		const model = new HeldModel(() => {
			const file = manager.getSessionFile();
			return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
		});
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
		const side = createMockModel({ handler: { content: ["aside answer"] } });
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
					...(options.keepRecentTokens !== undefined && {
						"compaction.keepRecentTokens": options.keepRecentTokens,
					}),
				}),
				modelRegistry: registry,
				extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), manager, registry),
				sideStreamFn: async (requestModel, context, streamOptions) => {
					await streamOptions?.beforeDispatch?.();
					options.sideRequest?.(context.messages);
					return side.stream(requestModel, context, streamOptions);
				},
			}),
			started => started.dispose(),
		);
		cleanup.defer(() => {
			model.releaseAll();
			storage.resume();
		});
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: (_action, error) => errors.push(error),
			reportRuntimeError: error => errors.push(error),
			drainSends: options.drainSends ?? false,
		});
		const pi = loaded;
		if (!pi) throw new Error("Expected loaded extension API");
		return { session, manager, storage, model, pi, send: pi.sendMessageConfirmed, errors };
	}

	async function start(options: Parameters<typeof startSession>[0] = {}): Promise<Harness> {
		const started = await startSession(options);
		if (!started.send) throw new Error("Expected the host to wire sendMessageConfirmed");
		return { ...started, send: started.send };
	}

	function isProbe(record: FileEntry): boolean {
		return record.type === "custom_message" && record.customType === CUSTOM_TYPE;
	}

	/** The probe rows the transcript file holds. */
	function storedProbes(manager: SessionManager): FileEntry[] {
		return parseSessionContent(fs.readFileSync(manager.getSessionFile()!, "utf8")).entries.filter(isProbe);
	}

	/** The words of the probes the model reads, in its order. */
	function deliveredProbes(session: AgentSession): unknown[] {
		return session.messages.flatMap(message =>
			message.role === "custom" && message.customType === CUSTOM_TYPE ? [message.content] : [],
		);
	}

	/** Let another writer take the transcript, so the session's next write moves it to a sibling. */
	async function moveToSibling(manager: SessionManager): Promise<void> {
		const file = manager.getSessionFile()!;
		await Bun.write(
			file,
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: "0197f3a0-0000-7000-8000-00000000000e",
				timestamp: new Date().toISOString(),
				cwd: dir.path(),
			})}\n`,
		);
		manager.appendCustomEntry("bookkeeping");
		expect(manager.getSessionFile()).not.toBe(file);
	}

	/** A session that can lose its journal to another writer while a turn is prepared. */
	async function startWithContestedPreparation(extension?: ExtensionFactory) {
		let loseJournal: (() => Promise<void>) | undefined;
		const started = await start({
			extension: async pi => {
				pi.on("before_agent_start", async () => {
					const lose = loseJournal;
					loseJournal = undefined;
					await lose?.();
				});
				await extension?.(pi);
			},
		});
		/** Resolves once the next preparation has moved the session to a sibling. */
		const contestNextPreparation = (): Promise<void> => {
			const moved = Promise.withResolvers<void>();
			loseJournal = () => moveToSibling(started.manager).then(moved.resolve, moved.reject);
			return moved.promise;
		};
		return { ...started, contestNextPreparation };
	}

	const idle: { name: string; delivery: Delivery }[] = [
		{ name: "a card that starts no turn", delivery: {} },
		{ name: "a silent next-turn message", delivery: { deliverAs: "nextTurn" } },
	];
	for (const { name, delivery } of idle) {
		it(`stores ${name} without asking the model`, async () => {
			const { session, manager, model, send } = await start();
			const receipt = send(CARD, { binding: manager.getJournalBinding(), ...delivery });
			await receipt.admitted;
			const entry = await receipt.durable;
			expect(storedProbes(manager)).toMatchObject([
				{ id: entry.entryId, content: CARD.content, details: CARD.details },
			]);
			expect(JSON.stringify(session.messages)).toContain(CARD.content);
			expect(model.mock.calls).toHaveLength(0);
		});
	}

	const starting: { name: string; delivery: Delivery }[] = [
		{ name: "a triggering message", delivery: { triggerTurn: true } },
		{ name: "an idle aside", delivery: { deliverAs: "aside" } },
		{ name: "a triggering next-turn message", delivery: { deliverAs: "nextTurn", triggerTurn: true } },
	];
	for (const { name, delivery } of starting) {
		it(`confirms ${name} while its turn still runs, with one row`, async () => {
			const { session, manager, model, send, errors } = await start();
			const receipt = send(CARD, { binding: manager.getJournalBinding(), ...delivery });
			const entry = await receipt.durable;
			await model.arrived(0);
			expect(session.isStreaming).toBe(true);
			expect(JSON.stringify(model.mock.calls[0]!.context.messages)).toContain(CARD.content);
			expect(model.transcripts[0]).toContain(entry.entryId);
			model.reply(0);
			await session.waitForIdle();
			expect(storedProbes(manager)).toMatchObject([{ id: entry.entryId }]);
			expect(errors).toEqual([]);
		});
	}

	const queued: { name: string; delivery: Delivery }[] = [
		// With `triggerTurn`, so a send that lands just after the run's last poll still gets its turn.
		{ name: "steer", delivery: { deliverAs: "steer", triggerTurn: true } },
		{ name: "follow-up", delivery: { deliverAs: "followUp", triggerTurn: true } },
		{ name: "aside", delivery: { deliverAs: "aside" } },
		{ name: "triggering next-turn message", delivery: { deliverAs: "nextTurn", triggerTurn: true } },
	];
	for (const { name, delivery } of queued) {
		it(`confirms a ${name} queued behind a running turn before queueing it, independent of turn completion`, async () => {
			const { session, manager, storage, model, send } = await start();
			const prompt = session.prompt("first question");
			await model.arrived(0);
			storage.stall();
			const syncing = storage.syncsBegun(1);
			const receipt = send(CARD, { binding: manager.getJournalBinding(), ...delivery });
			await receipt.admitted;
			await syncing;
			expect(Bun.peek.status(receipt.durable)).toBe("pending");
			expect(JSON.stringify(session.messages)).not.toContain(CARD.content);
			expect(JSON.stringify(session.buildDisplaySessionContext().messages)).not.toContain(CARD.content);

			storage.resume();
			// Confirmed while turn 0 is still running, without waiting for turn 0 to finish.
			const entry = await receipt.durable;
			expect(session.isStreaming).toBe(true);

			model.reply(0);
			await model.arrived(1);
			expect(JSON.stringify(model.mock.calls[1]!.context.messages)).toContain(CARD.content);
			expect(model.transcripts[1]).toContain(entry.entryId);
			model.reply(1);
			await prompt;
			await session.waitForIdle();
			expect(storedProbes(manager)).toMatchObject([{ id: entry.entryId }]);
		});
	}

	it("gives each message of a burst its own row and receipt", async () => {
		const { session, manager, model, send } = await start();
		const prompt = session.prompt("first question");
		await model.arrived(0);
		const binding = manager.getJournalBinding();
		const receipts = ["one", "two", "three"].map(id =>
			send({ ...CARD, details: { id } }, { binding, deliverAs: "aside" }),
		);
		await Promise.all(receipts.map(receipt => receipt.admitted));
		const entries = await Promise.all(receipts.map(receipt => receipt.durable));
		model.reply(0);
		model.releaseAll();
		await prompt;
		await session.waitForIdle();
		expect(storedProbes(manager)).toMatchObject([
			{ id: entries[0]!.entryId, details: { id: "one" } },
			{ id: entries[1]!.entryId, details: { id: "two" } },
			{ id: entries[2]!.entryId, details: { id: "three" } },
		]);
	});

	it("delivers confirmed messages in the order of their rows when an earlier one is read back late", async () => {
		const { session, manager, storage, send } = await start();
		const binding = manager.getJournalBinding();
		const readBack = storage.holdReadBack("first card");
		const first = send({ ...CARD, content: "first card" }, { binding });
		await readBack.entered;
		const second = send({ ...CARD, content: "second card" }, { binding });
		await second.durable;
		await session.waitForAdmittedSubmissions();
		expect(deliveredProbes(session)).toEqual([]);

		readBack.release.resolve();
		await first.durable;
		await session.waitForAdmittedSubmissions();
		expect(deliveredProbes(session)).toEqual(["first card", "second card"]);
	});

	it("delivers a confirmed message once the confirmation of an earlier row has failed", async () => {
		const { session, manager, storage, send } = await start();
		const binding = manager.getJournalBinding();
		const readBack = storage.holdReadBack("first card");
		const first = send({ ...CARD, content: "first card" }, { binding });
		await readBack.entered;
		const second = send({ ...CARD, content: "second card" }, { binding });
		await second.durable;
		await session.waitForAdmittedSubmissions();
		expect(deliveredProbes(session)).toEqual([]);

		readBack.release.reject(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
		await expect(first.durable).rejects.toThrow("EIO");
		await session.waitForAdmittedSubmissions();
		expect(deliveredProbes(session)).toEqual(["second card"]);
	});

	it("lets a session_start handler await the row of the turn it starts", async () => {
		let entry: DurableEntry | undefined;
		const { session, manager, model, errors } = await start({
			extension: pi => {
				pi.on("session_start", async (_event, ctx) => {
					const binding = ctx.sessionManager.getJournalBinding();
					const receipt = pi.sendMessageConfirmed?.(CARD, { binding, triggerTurn: true });
					await receipt?.admitted;
					entry = await receipt?.durable;
				});
			},
		});
		if (!entry) throw new Error("Expected the handler to finish with a stored row");
		await model.arrived(0);
		const context = JSON.stringify(model.mock.calls[0]!.context.messages);
		expect(context.split(CARD.content)).toHaveLength(2);
		model.reply(0);
		await session.waitForIdle();
		expect(storedProbes(manager)).toMatchObject([{ id: entry.entryId }]);
		expect(errors).toEqual([]);
	});

	const drops: { name: string; drop: (session: AgentSession) => unknown }[] = [
		{ name: "a new session replaces the journal", drop: session => session.newSession() },
		{ name: "the session is disposed", drop: session => session.dispose() },
	];
	for (const { name, drop } of drops) {
		it(`rejects a pending confirmed message when ${name}`, async () => {
			const { session, manager, storage, model, send } = await start();
			storage.stall();
			const syncing = storage.syncsBegun(1);
			const receipt = send({ ...CARD, display: false }, { binding: manager.getJournalBinding(), triggerTurn: true });
			await receipt.admitted;
			await syncing;
			// The hung store holds up neither the switch nor the dispose.
			await drop(session);
			storage.resume();
			await expect(receipt.durable).rejects.toThrow();
			expect(model.mock.calls).toHaveLength(0);
		});
	}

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

	it("recovers a failed confirmed card once the original reference is reconfirmed, with one insertion", async () => {
		const { session, manager, storage, model, send } = await start();
		const binding = manager.getJournalBinding();
		storage.failure = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
		const receipt = send(CARD, { binding, triggerTurn: true });
		await receipt.admitted;
		await expect(receipt.durable).rejects.toThrow("EIO");

		// Held out of every model-visible view while unconfirmed; ordinary prompts still go out without it.
		expect(JSON.stringify(session.messages)).not.toContain(CARD.content);
		expect(JSON.stringify(session.buildDisplaySessionContext().messages)).not.toContain(CARD.content);
		const rows = manager.getEntries().filter(isProbe);
		expect(rows).toHaveLength(1);
		expect(getMessageFromEntry(rows[0]!)).toBeUndefined();

		const ordinary = session.prompt("ordinary question while card failed");
		await model.arrived(0);
		expect(JSON.stringify(model.mock.calls[0]!.context.messages)).toContain("ordinary question while card failed");
		expect(JSON.stringify(model.mock.calls[0]!.context.messages)).not.toContain(CARD.content);
		model.reply(0);
		await ordinary;

		// Store recovers: reconfirming the original reference releases the single context insertion with no resend.
		storage.failure = undefined;
		const reference = manager.getEntryReference(binding, rows[0]!.id);
		const confirmed = await manager.confirmEntry(reference);
		expect(confirmed.entryId).toBe(rows[0]!.id);
		await model.arrived(1);
		const delivered = JSON.stringify(model.mock.calls[1]!.context.messages);
		expect(delivered.split(CARD.content)).toHaveLength(2);
		model.reply(1);
		await session.waitForIdle();

		// A later confirmation of the same row does not insert it again.
		await manager.confirmEntry(manager.getEntryReference(binding, rows[0]!.id));
		await session.waitForIdle();
		expect(model.mock.calls).toHaveLength(2);
		expect(storedProbes(manager)).toMatchObject([{ id: rows[0]!.id }]);
		expect(JSON.stringify(session.messages).split(CARD.content)).toHaveLength(2);
	});

	it("never inserts a failed confirmed card into a replacement session or conflict-recovery sibling", async () => {
		const { session, manager, storage, model, send } = await start();
		const binding = manager.getJournalBinding();
		await manager.appendEntryConfirmed(binding, "seed");
		const file = manager.getSessionFile()!;
		storage.failure = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
		const receipt = send(CARD, { binding, triggerTurn: true });
		await receipt.admitted;
		await expect(receipt.durable).rejects.toThrow("EIO");
		const row = manager.getEntries().find(isProbe);
		if (!row) throw new Error("Expected withheld probe row");
		const staleReference = manager.getEntryReference(binding, row.id);

		// Conflict recovery moves off `file`: the unconfirmed card must not move into the sibling.
		storage.failure = undefined;
		const foreign = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "0197f3a0-0000-7000-8000-00000000000f",
			timestamp: new Date().toISOString(),
			cwd: dir.path(),
		})}\n`;
		await Bun.write(file, foreign);
		await expect(manager.confirmEntry(staleReference)).rejects.toThrow("no longer written here");
		await manager.flush();
		expect(manager.getEntries().filter(isProbe)).toEqual([]);
		expect(storedProbes(manager)).toEqual([]);
		expect(JSON.stringify(session.messages)).not.toContain(CARD.content);
		expect(model.mock.calls).toHaveLength(0);

		// Switching to a new session also rejects stale references and inserts nothing.
		const nextBinding = manager.getJournalBinding();
		storage.failure = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
		const second = send(CARD, { binding: nextBinding, triggerTurn: true });
		await second.admitted;
		await expect(second.durable).rejects.toThrow("EIO");
		const secondRow = manager.getEntries().find(isProbe);
		if (!secondRow) throw new Error("Expected second withheld probe row");
		const secondRef = manager.getEntryReference(nextBinding, secondRow.id);
		storage.failure = undefined;
		await session.newSession();
		await expect(manager.confirmEntry(secondRef)).rejects.toThrow("no longer written here");
		expect(manager.getEntries().filter(isProbe)).toEqual([]);
		expect(JSON.stringify(session.messages)).not.toContain(CARD.content);
		expect(model.mock.calls).toHaveLength(0);
	});

	it("withdraws a stored message still queued when a conflict moves the session to a sibling", async () => {
		const { session, manager, model, send } = await start();
		const binding = manager.getJournalBinding();
		const prompt = session.prompt("first question");
		await model.arrived(0);
		const queued = Promise.withResolvers<void>();
		session.agent.onQueueChange(() => {
			if (session.agent.peekSteeringQueue().length > 0) queued.resolve();
		});
		await send(CARD, { binding, deliverAs: "steer", triggerTurn: true }).durable;
		await queued.promise;

		await moveToSibling(manager);
		expect(session.agent.peekSteeringQueue()).toEqual([]);

		model.reply(0);
		await prompt;
		await session.waitForIdle();
		expect(model.mock.calls).toHaveLength(1);
		expect(JSON.stringify(session.messages)).not.toContain(CARD.content);
		expect(storedProbes(manager)).toEqual([]);
	});

	for (const deliverAs of ["steer", "followUp"] as const) {
		it(`withdraws a confirmed ${deliverAs} after dequeue when recovery changes the journal`, async () => {
			const { session, manager, model, send } = await start();
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const removeHook = session.agent.addBeforeModelCallHook(async (_signal, context) => {
				if (!JSON.stringify(context.messages).includes(CARD.content)) return;
				reached.resolve();
				await release.promise;
			});
			cleanup.defer(() => {
				release.resolve();
				removeHook();
			});
			const prompt = session.prompt("first question");
			await model.arrived(0);
			await send(CARD, { binding: manager.getJournalBinding(), deliverAs, triggerTurn: true }).durable;
			await until(
				() =>
					[...session.agent.peekSteeringQueue(), ...session.agent.peekFollowUpQueue()].some(
						message => message.role === "custom" && message.customType === CUSTOM_TYPE,
					),
				"the confirmed message to enter its queue",
			);
			model.reply(0);
			await reached.promise;
			expect(session.agent.peekUndeliveredQueuedMessages()).toContainEqual(
				expect.objectContaining({ customType: CUSTOM_TYPE }),
			);

			await moveToSibling(manager);
			expect(session.agent.peekUndeliveredQueuedMessages()).not.toContainEqual(
				expect.objectContaining({ customType: CUSTOM_TYPE }),
			);
			release.resolve();
			model.releaseAll();
			await prompt;
			await session.waitForIdle();
			await session.prompt("question in the sibling");
			expect(JSON.stringify(model.mock.calls.slice(1).map(call => call.context.messages))).not.toContain(
				CARD.content,
			);
			expect(deliveredProbes(session)).toEqual([]);
			expect(storedProbes(manager)).toEqual([]);
		});
	}

	it("does not restore a confirmed follow-up parked by a wake after recovery changes the journal", async () => {
		const { session, manager, model, send } = await start();
		const prompt = session.prompt("first question");
		await model.arrived(0);
		await send(CARD, { binding: manager.getJournalBinding(), deliverAs: "followUp" }).durable;
		await until(
			() =>
				session.agent
					.peekFollowUpQueue()
					.some(message => message.role === "custom" && message.customType === CUSTOM_TYPE),
			"the confirmed follow-up to enter its queue",
		);
		expect(session.agent.peekFollowUpQueue()).toContainEqual(expect.objectContaining({ customType: CUSTOM_TYPE }));
		model.reply(0);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await prompt;
		await session.waitForIdle();
		expect(session.agent.peekFollowUpQueue()).toContainEqual(expect.objectContaining({ customType: CUSTOM_TYPE }));

		const waking = session.deliverIrcMessage({
			id: "wake-with-parked-follow-up",
			from: "peer",
			to: "me",
			body: "status question",
			ts: Date.now(),
		} as IrcMessage);
		await model.arrived(1);
		expect(session.agent.peekFollowUpQueue()).toEqual([]);
		await moveToSibling(manager);
		model.releaseAll();
		await waking;
		await session.waitForIdle();
		expect(session.agent.peekFollowUpQueue()).toEqual([]);
		await session.prompt("question in the sibling");
		expect(JSON.stringify(model.mock.calls.slice(1).map(call => call.context.messages))).not.toContain(CARD.content);
		expect(deliveredProbes(session)).toEqual([]);
		expect(storedProbes(manager)).toEqual([]);
	});

	const prepared: { name: string; delivery: Delivery }[] = [
		{ name: "a triggering message", delivery: { triggerTurn: true } },
		{ name: "an idle aside", delivery: { deliverAs: "aside" } },
	];
	for (const { name, delivery } of prepared) {
		it(`drops ${name} when a conflict moves the session to a sibling while its turn is prepared`, async () => {
			const { session, manager, model, send, contestNextPreparation } = await startWithContestedPreparation();
			model.releaseAll();
			const moved = contestNextPreparation();
			await send(CARD, { binding: manager.getJournalBinding(), ...delivery }).durable;
			await moved;
			await session.waitForIdle();
			await manager.flush();
			expect(model.mock.calls).toHaveLength(0);
			expect(deliveredProbes(session)).toEqual([]);
			expect(storedProbes(manager)).toEqual([]);
		});
	}

	it("drops a next-turn message when a conflict moves the session to a sibling while its turn is prepared", async () => {
		const { session, manager, model, send, contestNextPreparation } = await startWithContestedPreparation();
		const prompt = session.prompt("first question");
		await model.arrived(0);
		// A queued next-turn message has its turn prepared at once, while the first run still goes on.
		const moved = contestNextPreparation();
		await send(CARD, {
			binding: manager.getJournalBinding(),
			deliverAs: "nextTurn",
			triggerTurn: true,
		}).durable;
		await moved;
		model.releaseAll();
		await prompt;
		await session.waitForIdle();
		await manager.flush();
		expect(model.mock.calls).toHaveLength(1);
		expect(deliveredProbes(session)).toEqual([]);
		expect(storedProbes(manager)).toEqual([]);
	});

	it("drops a next-turn message when a conflict moves the session to a sibling while its prepared turn waits for a run", async () => {
		const { session, manager, model, send } = await start();
		const prompt = session.prompt("first question");
		await model.arrived(0);
		const waiting = Promise.withResolvers<void>();
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		const idleWaits = spyOn(session.agent, "waitForIdle").mockImplementation(() => {
			waiting.resolve();
			return waitForIdle();
		});
		await send(CARD, {
			binding: manager.getJournalBinding(),
			deliverAs: "nextTurn",
			triggerTurn: true,
		}).durable;
		await waiting.promise;
		idleWaits.mockRestore();
		await moveToSibling(manager);
		model.releaseAll();
		await prompt;
		await session.waitForIdle();
		await manager.flush();
		expect(model.mock.calls).toHaveLength(1);
		expect(deliveredProbes(session)).toEqual([]);
		expect(storedProbes(manager)).toEqual([]);
	});

	it("drops an aside when a conflict moves the session to a sibling while its wake turn is prepared", async () => {
		let atStop: (() => Promise<void>) | undefined;
		const { session, manager, model, send, contestNextPreparation } = await startWithContestedPreparation(pi => {
			pi.on("session_stop", async () => {
				const act = atStop;
				atStop = undefined;
				await act?.();
			});
		});
		model.releaseAll();
		const moved = Promise.withResolvers<void>();
		// The run has polled for asides for the last time, so this one waits for a turn of its own.
		atStop = async () => {
			const receipt = send(CARD, {
				binding: manager.getJournalBinding(),
				deliverAs: "aside",
				triggerTurn: true,
			});
			await receipt.durable;
			await setImmediate();
			contestNextPreparation().then(moved.resolve, moved.reject);
		};
		await session.prompt("first question");
		await moved.promise;
		await session.waitForIdle();
		await manager.flush();
		expect(model.mock.calls).toHaveLength(1);
		expect(deliveredProbes(session)).toEqual([]);
		expect(storedProbes(manager)).toEqual([]);
	});

	it("starts and answers while the store hangs on a message a session_start handler sent", async () => {
		let receipt: MessageReceipt | undefined;
		const { session, model } = await start({
			stalled: true,
			drainSends: true,
			extension: pi => {
				pi.on("session_start", (_event, ctx) => {
					receipt = pi.sendMessageConfirmed?.(CARD, {
						binding: ctx.sessionManager.getJournalBinding(),
						triggerTurn: true,
					});
				});
			},
		});
		if (!receipt) throw new Error("Expected the handler to send");
		await receipt.admitted;
		const prompt = session.prompt("ordinary question");
		await model.arrived(0);
		expect(JSON.stringify(model.mock.calls[0]!.context.messages)).not.toContain(CARD.content);
		expect(Bun.peek.status(receipt.durable)).toBe("pending");
		model.reply(0);
		await prompt;
	});

	it("keeps a pending confirmed message out of main and side requests without holding them", async () => {
		const sideContexts: unknown[] = [];
		const { session, manager, storage, model, send } = await start({
			sideRequest: messages => sideContexts.push(messages),
		});

		storage.stall();
		const syncing = storage.syncsBegun(1);
		const receipt = send(CARD, { binding: manager.getJournalBinding(), triggerTurn: true });
		await receipt.admitted;
		await syncing;

		const ordinary = session.prompt("ordinary question");
		await model.arrived(0);
		expect(JSON.stringify(model.mock.calls[0]!.context.messages)).not.toContain(CARD.content);
		model.reply(0);
		await ordinary;

		const sideAnswer = await session.runEphemeralTurn({ promptText: "a question on the side" });
		expect(sideAnswer.replyText).toBe("aside answer");
		expect(sideContexts).toHaveLength(1);
		expect(JSON.stringify(sideContexts[0])).not.toContain(CARD.content);
		// Advisors, titles and judges read these messages, so none of them holds the words either.
		expect(JSON.stringify(session.messages)).not.toContain(CARD.content);

		// Releasing the store confirms the row and delivers the confirmed message once.
		storage.resume();
		const entry = await receipt.durable;
		await model.arrived(1);
		expect(JSON.stringify(model.mock.calls[1]!.context.messages)).toContain(CARD.content);
		expect(model.transcripts[1]).toContain(entry.entryId);
		model.reply(1);
		await session.waitForIdle();
		expect(storedProbes(manager)).toMatchObject([{ id: entry.entryId }]);
	});

	it("lets a later confirmed row pass a hung read-back and recovers the oldest row only on retry", async () => {
		const { session, manager, storage, send } = await start();
		vi.useFakeTimers();
		try {
			const binding = manager.getJournalBinding();
			const readBack = storage.holdReadBack("hung first card");
			const first = send({ ...CARD, content: "hung first card" }, { binding });
			await wait(readBack.entered);
			const second = send({ ...CARD, content: "later card" }, { binding });
			await wait(second.durable);
			await wait(session.waitForAdmittedSubmissions());
			expect(deliveredProbes(session)).toEqual([]);

			await elapse(60_000);
			expect(Bun.peek.status(first.durable)).toBe("rejected");
			await expect(first.durable).rejects.toThrow();
			await wait(session.waitForAdmittedSubmissions());
			expect(deliveredProbes(session)).toEqual(["later card"]);

			readBack.release.resolve();
			await flush();
			await wait(session.waitForAdmittedSubmissions());
			expect(deliveredProbes(session)).toEqual(["later card"]);

			const firstRow = manager
				.getEntries()
				.find(
					entry =>
						entry.type === "custom_message" &&
						entry.customType === CUSTOM_TYPE &&
						entry.content === "hung first card",
				);
			if (!firstRow) throw new Error("Expected the oldest stored row");
			const reference = manager.getEntryReference(binding, firstRow.id);
			await wait(manager.confirmEntry(reference));
			await wait(session.waitForAdmittedSubmissions());
			await wait(manager.confirmEntry(reference));
			await wait(session.waitForAdmittedSubmissions());
			expect(deliveredProbes(session)).toEqual(["later card", "hung first card"]);
			expect(storedProbes(manager)).toHaveLength(2);
		} finally {
			storage.resume();
			vi.useRealTimers();
		}
	});

	it("copies a withheld follow-up beyond a running turn's compaction cut and replays it once after restart", async () => {
		const { session, manager, model, send } = await start();
		const prompt = session.prompt("first question");
		await model.arrived(0);
		const durable = await send(CARD, {
			binding: manager.getJournalBinding(),
			deliverAs: "followUp",
			triggerTurn: true,
		}).durable;
		await until(
			() =>
				session.agent
					.peekFollowUpQueue()
					.some(message => message.role === "custom" && message.customType === CUSTOM_TYPE),
			"the confirmed follow-up to enter its queue",
		);
		const retainedRow = Promise.withResolvers<string>();
		const onEntryAppended = manager.onEntryAppended;
		manager.onEntryAppended = entry => {
			onEntryAppended?.(entry);
			if (entry.type === "custom_message" && entry.customType === "ongoing-work") retainedRow.resolve(entry.id);
		};
		cleanup.defer(() => {
			manager.onEntryAppended = onEntryAppended;
		});
		await session.sendCustomMessage(
			{ customType: "ongoing-work", content: "more work in the current turn", display: false },
			{ deliverAs: "steer" },
		);
		model.reply(0);
		await model.arrived(1);
		expect(JSON.stringify(model.mock.calls[1]!.context.messages)).not.toContain(CARD.content);
		const retainedId = await retainedRow.promise;

		const compactionId = manager.appendCompaction("earlier work", undefined, retainedId, 100);
		const rows = manager.getEntries();
		const copies = rows.filter(entry => isProbe(entry) && entry.copyOf === durable.entryId);
		expect(copies).toHaveLength(1);
		expect(rows.indexOf(copies[0]!)).toBeGreaterThan(rows.findIndex(entry => entry.id === compactionId));
		expect(getMessageFromEntry(copies[0]!)).toBeUndefined();
		const rebuilt = manager.buildSessionContext().messages;
		expect(JSON.stringify(rebuilt)).not.toContain(CARD.content);
		session.agent.replaceMessages(rebuilt);

		model.reply(1);
		await model.arrived(2);
		expect(JSON.stringify(model.mock.calls[2]!.context.messages).split(CARD.content)).toHaveLength(2);
		model.reply(2);
		await prompt;
		await session.waitForIdle();
		expect(JSON.stringify(manager.buildSessionContext().messages).split(CARD.content)).toHaveLength(2);
		await manager.flush();

		const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, new FileSessionStorage());
		try {
			const replay = JSON.stringify(resumed.buildSessionContext().messages);
			expect(replay).toContain("earlier work");
			expect(replay.split(CARD.content)).toHaveLength(2);
		} finally {
			await resumed.close();
		}
	});

	it("keeps cutting past a failed confirmed row and recovers its newest copy once", async () => {
		let requestedCut: string | undefined;
		const { session, manager, storage, model, send } = await start({
			keepRecentTokens: 1,
			extension: pi => {
				pi.on("session_before_compact", ({ preparation }) => {
					requestedCut = preparation.recentEntryIds?.at(-1);
					if (!requestedCut) throw new Error("Expected the newest retained row");
					return {
						compaction: {
							summary: "earlier work",
							firstKeptEntryId: requestedCut,
							tokensBefore: preparation.tokensBefore,
						},
					};
				});
			},
		});
		model.releaseAll();
		await session.prompt("first question");
		const binding = manager.getJournalBinding();
		storage.failure = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
		const receipt = send(CARD, { binding });
		await receipt.admitted;
		await expect(receipt.durable).rejects.toThrow("EIO");
		const original = manager.getEntries().find(isProbe);
		if (!original) throw new Error("Expected the failed row");
		const reference = manager.getEntryReference(binding, original.id);
		storage.failure = undefined;

		for (const question of ["second question", "third question"]) {
			await session.prompt(question);
			await session.compact();
			const entries = manager.getEntries();
			const compaction = entries.findLast(entry => entry.type === "compaction");
			if (compaction?.type !== "compaction") throw new Error("Expected a recorded compaction");
			if (!requestedCut) throw new Error("Expected the extension's requested cut");
			expect(compaction.firstKeptEntryId).toBe(requestedCut);
			const newest = entries.findLast(isProbe);
			expect(newest).toMatchObject({ copyOf: original.id });
			expect(entries.indexOf(newest!)).toBeGreaterThan(entries.indexOf(compaction));
			expect(getMessageFromEntry(newest!)).toBeUndefined();
			expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain(CARD.content);
		}

		await manager.confirmEntry(reference);
		await session.waitForAdmittedSubmissions();
		expect(deliveredProbes(session)).toEqual([CARD.content]);
		expect(JSON.stringify(manager.buildSessionContext().messages).split(CARD.content)).toHaveLength(2);
		await manager.confirmEntry(reference);
		await session.waitForAdmittedSubmissions();
		expect(deliveredProbes(session)).toEqual([CARD.content]);
	});

	const cuts: { name: string; firstKept: (preparation: CompactionPreparation) => string }[] = [
		{ name: "a compaction", firstKept: preparation => preparation.firstKeptEntryId },
		{
			name: "an extension's later cut",
			firstKept: preparation => preparation.recentEntryIds?.at(-1) ?? preparation.firstKeptEntryId,
		},
	];
	for (const { name, firstKept } of cuts) {
		it(`keeps a card that ${name} finds withheld in the context a resume reads`, async () => {
			const { session, manager, storage, model, send } = await start({
				keepRecentTokens: 1,
				extension: pi => {
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "earlier work",
							firstKeptEntryId: firstKept(preparation),
							tokensBefore: preparation.tokensBefore,
						},
					}));
				},
			});
			model.releaseAll();
			await session.prompt("first question");
			storage.stall();
			const receipt = send(CARD, { binding: manager.getJournalBinding() });
			await receipt.admitted;
			await session.prompt("second question");
			await session.compact();
			storage.resume();
			await receipt.durable;
			await session.waitForAdmittedSubmissions();
			await manager.flush();

			const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, new FileSessionStorage());
			try {
				const context = JSON.stringify(resumed.buildSessionContext().messages);
				expect(context).toContain("earlier work");
				expect(context).not.toContain("first question");
				expect(context.split(CARD.content)).toHaveLength(2);
			} finally {
				await resumed.close();
			}
		});
	}
});
