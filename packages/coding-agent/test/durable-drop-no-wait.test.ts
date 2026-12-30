/**
 * Three recovery paths drop a failed assistant turn from the session and then went on only once the store had
 * rewritten the whole journal (`SessionManager.discardEntryDurably` awaited `rewriteEntries()`): the empty-stop
 * retry and the empty-stop cap (turn-recovery `#dropAssistantTurnDurably`) and the length-stop cap
 * (session-maintenance). A store that holds that rewrite held the turn with it.
 *
 * The drop now writes its marker through the manager's synchronous write path and goes on without the rewrite,
 * which runs on the disk queue behind it. Only when the store refused the marker's own first write does the path
 * wait for the rewrite, as it always did, so a refusal ends the path where it ended before.
 *
 * Rows drive a real `AgentSession` with a mock model against a memory store that can hold the rewrite carrying a
 * marker (or every queued disk task, through an outside flush), refuse the marker's first write once or from then
 * on, or fail the rewrite. Every row counts the model requests the run made and reads its end state; rows that
 * need no new API run unchanged on v19.9.0 (b07ddb6) and on the receipt port.
 */
import { afterAll, afterEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	SessionLockError,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const MARKER_KIND = '"kind":"discarded-entry-branch"';
const MARKER_ID = /"discardedEntryId":"([^"]+)"/g;
const DISCARDED_TURN_USAGE = "discarded-turn";

/**
 * How long a row waits for a path to go on while the store holds it. The wait ends as soon as the path goes on, so
 * only a path that waits for the held store pays it: a loaded machine slows a correct path without failing it.
 */
const PROGRESS_DEADLINE_MS = 10_000;
// A row that waits out PROGRESS_DEADLINE_MS (a path that waits for the held store) needs more than bun's 5 s.
setDefaultTimeout(60_000);

const activeSessions: AgentSession[] = [];
const sharedDir = TempDir.createSync("pi-durable-drop-no-wait-");
const sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));

afterAll(() => {
	sharedAuthStorage.close();
	sharedDir.removeSync();
});

afterEach(async () => {
	for (const session of activeSessions.splice(0)) await session.dispose().catch(() => undefined);
	vi.restoreAllMocks();
});

/** A write the store refuses, as a full local disk refuses it. */
function noSpace(): Error {
	return Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
}

/** The receipt a write carries on a tree that has journal write receipts; undefined on one that has none. */
function receiptOf(options: unknown): { refused(error: unknown): void } | undefined {
	return (options as { receipt?: { refused(error: unknown): void } } | undefined)?.receipt;
}

/** Whether `signal` settles before `deadlineMs`: true as soon as it does, false at the deadline. */
async function settlesBefore(signal: Promise<unknown>, deadlineMs: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<boolean>(resolve => {
		timer = setTimeout(() => resolve(false), deadlineMs);
	});
	try {
		return await Promise.race([
			signal.then(
				() => true,
				() => true,
			),
			deadline,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * A memory store that acts on the drop whose marker is the `target`th the session writes (markers counted by their
 * `discardedEntryId`, in the order a write first carries them):
 * - `refuse: "once"` refuses the first write that carries that marker, then takes every write;
 * - `refuse: "always"` refuses that write and every write after it until {@link heal};
 * - `rewrite: "hold"` holds the first whole-journal rewrite (`writeTextAtomic`) that carries it until
 *   {@link release}; `rewrite: "fail"` refuses that rewrite;
 * - `flush: "hold"` holds the next writer flush or storage drain an outside `flush()` runs, once armed;
 * - `writerFault` fails the first write that carries that marker for who writes, not for the store: a write
 *   conflict or a held publish lock (the store marks the receipt refused with it, where there is one);
 * - `foreignAtTarget` has another writer append an entry to the journal just before the first write that carries
 *   that marker, so that write meets a size conflict (the manager's conflict recovery adopts the entry).
 */
class ControlledStore extends MemorySessionStorage {
	target = 1;
	refuse: "once" | "always" | undefined;
	rewrite: "hold" | "fail" | undefined;
	flush: "hold" | undefined;
	flushArmed = false;
	/** Every `discardedEntryId` in the order a write first carried it. */
	readonly markers: string[] = [];
	/** What each refused write was: "append", "rewrite-sync" or "rewrite-atomic". */
	readonly refusals: string[] = [];
	/** Every write that carried the target marker, in order, with whether the store held it at the time. */
	readonly targetWrites: { kind: string; whileHeld: boolean }[] = [];
	/** Refuse every write while set (a full disk); {@link liftAtTarget} lifts it at the target marker's first write. */
	refuseAll = false;
	liftAtTarget = false;
	/** Refuse this many writes from now on, whatever they carry. */
	refuseNext = 0;
	writerFault: "conflict" | "lock" | undefined;
	foreignAtTarget = false;
	/** The writer faults thrown, and "foreign-append" when another writer's entry was put in the journal. */
	readonly faults: string[] = [];
	#refusing = false;
	#rewriteActed = false;
	#inAtomic = false;
	heldAt: number | undefined;
	releasedAt: number | undefined;
	readonly engaged = Promise.withResolvers<void>();
	readonly #released = Promise.withResolvers<void>();
	onEngage: (() => void) | undefined;

	get isHeld(): boolean {
		return this.heldAt !== undefined && this.releasedAt === undefined;
	}

	get targetId(): string | undefined {
		return this.markers[this.target - 1];
	}

	release(): void {
		if (this.releasedAt !== undefined) return;
		this.releasedAt = performance.now();
		this.#released.resolve();
	}

	heal(): void {
		this.refuse = undefined;
		this.#refusing = false;
		this.refuseAll = false;
		this.refuseNext = 0;
	}

	async #holdHere(): Promise<void> {
		this.heldAt = performance.now();
		this.onEngage?.();
		this.engaged.resolve();
		await this.#released.promise;
	}

	/** Note the markers `payload` carries; returns whether it is the first write to carry the target marker. */
	#firstTargetWrite(payload: string): boolean {
		if (!payload.includes(MARKER_KIND)) return false;
		let first = false;
		for (const match of payload.matchAll(MARKER_ID)) {
			const id = match[1]!;
			if (this.markers.includes(id)) continue;
			this.markers.push(id);
			if (this.markers.length === this.target) first = true;
		}
		return first;
	}

	#carriesTarget(payload: string): boolean {
		const id = this.targetId;
		return id !== undefined && payload.includes(`"discardedEntryId":"${id}"`);
	}

	/**
	 * Refuse the write of `payload` to `p` when the store is set to, and throw the refusal; returns whether it is
	 * the first write that carries the target marker.
	 */
	#maybeRefuse(kind: string, p: string, payload: string, options: unknown): boolean {
		const first = this.#firstTargetWrite(payload);
		if (first && this.writerFault !== undefined) {
			const fault =
				this.writerFault === "conflict"
					? new SessionWriteConflictError(p, 0, 1)
					: new SessionLockError(p, "held by another process");
			this.writerFault = undefined;
			this.faults.push(`${kind}:${fault.name}`);
			receiptOf(options)?.refused(fault);
			throw fault;
		}
		if (this.#carriesTarget(payload)) this.targetWrites.push({ kind, whileHeld: this.isHeld });
		if (first && this.liftAtTarget) {
			this.refuseAll = false;
			this.liftAtTarget = false;
		}
		let refuse = this.refuseAll || this.#refusing;
		if (first && this.refuse !== undefined) {
			refuse = true;
			if (this.refuse === "always") this.#refusing = true;
		}
		if (!refuse && this.refuseNext > 0) {
			this.refuseNext--;
			refuse = true;
		}
		if (!refuse) return first;
		this.refusals.push(kind);
		const error = noSpace();
		receiptOf(options)?.refused(error);
		throw error;
	}

	override writeTextSync(p: string, content: string, options?: SessionStorageWriteOptions): void {
		const first = this.#maybeRefuse(this.#inAtomic ? "rewrite-atomic" : "rewrite-sync", p, content, options);
		if (first && this.foreignAtTarget) {
			this.foreignAtTarget = false;
			this.faults.push("foreign-append");
			const foreign = { type: "custom", customType: "foreign-writer", id: "f0re1gn0", parentId: null };
			super.appendSync(p, `${JSON.stringify({ ...foreign, timestamp: new Date().toISOString() })}\n`);
		}
		super.writeTextSync(p, content, options);
	}

	override async writeTextAtomic(p: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (this.rewrite !== undefined && !this.#rewriteActed && this.#carriesTarget(content)) {
			this.#rewriteActed = true;
			if (this.rewrite === "hold") await this.#holdHere();
			else {
				this.targetWrites.push({ kind: "rewrite-atomic", whileHeld: false });
				this.refusals.push("rewrite-atomic");
				const error = noSpace();
				receiptOf(options)?.refused(error);
				throw error;
			}
		}
		// The memory store's atomic write runs its synchronous one, which refuses as above.
		this.#inAtomic = true;
		try {
			return await super.writeTextAtomic(p, content, options);
		} finally {
			this.#inAtomic = false;
		}
	}

	override async drain(p?: string): Promise<void> {
		if (this.flush === "hold" && this.flushArmed && this.heldAt === undefined) await this.#holdHere();
		return (super.drain as (path?: string) => Promise<void>).call(this, p);
	}

	override openWriter(
		p: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(p, options);
		const appendSync = writer.appendSync!.bind(writer);
		const flush = writer.flush.bind(writer);
		// The refusal is reported by the throw, as a writer whose descriptor is gone reports it.
		writer.appendSync = (line: string, appendOptions?: unknown) => {
			this.#maybeRefuse("append", p, line, appendOptions);
			(appendSync as (line: string, options?: unknown) => void)(line, appendOptions);
		};
		writer.append = async (line: string, appendOptions?: unknown) => {
			writer.appendSync!(line, appendOptions as never);
		};
		writer.flush = async () => {
			if (this.flush === "hold" && this.flushArmed && this.heldAt === undefined) await this.#holdHere();
			return flush();
		};
		return writer;
	}
}

const reply = (text: string): MockResponse => ({ content: [text] });
const emptyStop = (): MockResponse => ({ content: [], stopReason: "stop", usage: { output: 0, cacheRead: 100 } });
const reasoningLengthStop = (): MockResponse => ({
	content: [{ type: "thinking", thinking: "planning", thinkingSignature: "reasoning_content" }],
	stopReason: "length",
});

type Path = "empty-retry" | "empty-cap" | "length-cap";

interface PathSetup {
	responses: MockResponse[];
	settings: Record<string, unknown>;
	lengthRecovery: boolean;
	/** The drop (1-based, in marker order) whose durability the path waited for: the store acts on it. */
	target: number;
	/** The reply (1-based) that the probed drop removes: its start arms the outside flush or the store's refusals. */
	targetReply: number;
}

function pathSetup(kind: Path): PathSetup {
	switch (kind) {
		case "empty-retry":
			// One empty stop (turn-recovery 1529), then the retry's reply.
			return {
				responses: [emptyStop(), reply("finished after retry")],
				settings: {},
				lengthRecovery: false,
				target: 1,
				targetReply: 1,
			};
		case "empty-cap":
			// Four empty stops: three retries (1529), then the cap (1522), whose drop the store acts on.
			return {
				responses: [emptyStop(), emptyStop(), emptyStop(), emptyStop(), reply("must not be requested")],
				settings: {},
				lengthRecovery: false,
				target: 4,
				targetReply: 4,
			};
		case "length-cap":
			// Four reasoning-only length stops: three retries drop the turn without a marker, the cap
			// (session-maintenance 4842) drops it with the session's only marker.
			return {
				responses: [
					reasoningLengthStop(),
					reasoningLengthStop(),
					reasoningLengthStop(),
					reasoningLengthStop(),
					reply("must not be requested"),
				],
				settings: { "compaction.enabled": true, "retry.fallbackChains": { judge: [] } },
				lengthRecovery: true,
				target: 1,
				targetReply: 4,
			};
	}
}

type Hold = "none" | "rewrite" | "queued-flush";

interface RunOptions {
	path: Path;
	hold?: Hold;
	refuse?: "once" | "always";
	/** Refuse the rewrite that carries the marker (it lands its marker first). */
	failRewrite?: boolean;
	/** A persistence-error observer that writes one entry when it hears the marker's refusal (the store takes it). */
	healingObserver?: boolean;
	/**
	 * A failure latched before the marker: from the start of the target reply the store refuses every write, the
	 * dropped turn's own included; "lands" takes the marker's first write and every write after it, "refused" keeps
	 * refusing until the row ends.
	 */
	olderLatch?: "lands" | "refused";
	/** An append observer that hears the marker land and writes one entry the store refuses. */
	observerRefusedAfterMarker?: boolean;
	/** The marker's first write fails for who writes; nothing recovers it (see {@link ControlledStore}). */
	writerFault?: "conflict" | "lock";
	/** Another writer's entry lands in the journal just before the marker's first write (see ControlledStore). */
	foreignAtMarker?: boolean;
}

interface RunResult {
	store: ControlledStore;
	sessionManager: SessionManager;
	sessionDir: string;
	/** Requests after the seed turn. */
	requests: number;
	engaged: boolean;
	progressWhileHeld: boolean;
	journalWhileHeld: string[];
	promptOutcome: string;
	events: string[];
	notices: string[];
	warnings: { message: string; fields: Record<string, unknown> }[];
	errors: string[];
	persistenceErrors: string[];
	observerWrites: number;
}

/** The ids and kinds of the journal's records, title slot and header left out: `kind:id`. */
function journalRecords(storage: ControlledStore, file: string | undefined): string[] {
	if (!file || !storage.existsSync(file)) return [];
	return storage
		.readTextSync(file)
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as Record<string, unknown>)
		.filter(record => record.type !== "title" && record.type !== "session")
		.map(record => {
			const id = String(record.id);
			if (record.type === "message") {
				const message = record.message as { role: string; stopReason?: string };
				return `message:${message.role}/${message.stopReason ?? ""}:${id}`;
			}
			if (record.type === "model_usage") return `model_usage:${String(record.purpose)}:${id}`;
			if (record.type === "branch_summary") {
				const details = record.details as { kind?: string; discardedEntryId?: string } | undefined;
				return details?.kind === "discarded-entry-branch"
					? `marker:${details.discardedEntryId}:${id}`
					: `branch_summary:${id}`;
			}
			return `${String(record.type)}:${id}`;
		});
}

async function runPath(options: RunOptions): Promise<RunResult> {
	const hold = options.hold ?? "none";
	const setup = pathSetup(options.path);
	const warnings: { message: string; fields: Record<string, unknown> }[] = [];
	const errors: string[] = [];
	const warn = logger.warn.bind(logger);
	vi.spyOn(logger, "warn").mockImplementation(((message: string, fields?: Record<string, unknown>) => {
		warnings.push({ message, fields: { ...fields } });
		return warn(message, fields);
	}) as typeof logger.warn);
	const error = logger.error.bind(logger);
	vi.spyOn(logger, "error").mockImplementation(((message: string, fields?: Record<string, unknown>) => {
		errors.push(message);
		return error(message, fields);
	}) as typeof logger.error);
	const store = new ControlledStore();
	store.target = setup.target;
	store.refuse = options.refuse;
	if (hold === "rewrite") store.rewrite = "hold";
	if (options.failRewrite) store.rewrite = "fail";
	if (hold === "queued-flush") store.flush = "hold";
	store.writerFault = options.writerFault;
	store.foreignAtTarget = options.foreignAtMarker ?? false;
	// Every row seeds one ordinary turn first, so the session's file is current and its writer open, as in a live
	// session (the queued-flush hold needs both; a session whose only assistant turn is the dropped one writes
	// nothing more until it has another).
	const mock = createMockModel({ responses: [reply("seeded"), ...setup.responses] });
	sharedAuthStorage.keys.setRuntime(mock.provider, "test-key");
	if (setup.lengthRecovery) {
		const getAvailable = sharedModelRegistry.getAvailable.bind(sharedModelRegistry);
		vi.spyOn(sharedModelRegistry, "getAvailable").mockImplementation(k => (k === "all" ? [mock] : getAvailable(k)));
	}
	const modelSelector = `${mock.provider}/${mock.id}`;
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		modelRoles: { default: modelSelector, judge: modelSelector },
		...setup.settings,
	});
	let requests = 0;
	let requestBase = 0;
	/** Called at each model request, once the run's progress check is set. */
	const requestWatch: { onRequest?: () => void } = {};
	const sessionDir = path.join(sharedDir.path(), "sessions");
	const sessionManager = SessionManager.create(sharedDir.path(), sessionDir, store);
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: (model, context, streamOptions) => {
				requests++;
				requestWatch.onRequest?.();
				return mock.stream(model, context, streamOptions);
			},
		}),
		sessionManager,
		settings,
		modelRegistry: sharedModelRegistry,
		toolRegistry: new Map(),
	});
	activeSessions.push(session);
	const persistenceErrors: string[] = [];
	let observerWrites = 0;
	sessionManager.onPersistenceError(failure => {
		persistenceErrors.push(failure.message);
		// A later write that sends the marker again: the store takes it, so it clears the manager's latch.
		if (options.healingObserver && store.refusals.length === 1 && observerWrites === 0) {
			observerWrites++;
			sessionManager.appendCustomEntry("durable-drop-observer-write", { after: "refusal" });
		}
	});
	await session.prompt("seed");
	await session.waitForIdle();
	requestBase = requests;
	if (options.observerRefusedAfterMarker) {
		sessionManager.onEntryAppended = entry => {
			const details = entry.type === "branch_summary" ? (entry.details as { kind?: string } | undefined) : undefined;
			if (details?.kind !== "discarded-entry-branch" || observerWrites > 0) return;
			observerWrites++;
			// The observer's own write, after the marker landed: the store refuses it.
			store.refuseNext = 1;
			sessionManager.appendCustomEntry("durable-drop-observer-write", { after: "marker" });
		};
	}

	const events: string[] = [];
	const notices: string[] = [];
	let agentEnded = false;
	let repliesStarted = 0;
	const progress = Promise.withResolvers<void>();
	const progressed = (): boolean => (options.path === "empty-retry" ? requests - requestBase >= 2 : agentEnded);
	requestWatch.onRequest = () => {
		if (progressed()) progress.resolve();
	};
	session.subscribe((event: AgentSessionEvent) => {
		let detail = "";
		if (event.type === "notice") {
			detail = `(${event.level}: ${event.message.slice(0, 60)})`;
			notices.push(`${event.level}: ${event.message}`);
		}
		if (event.type === "auto_retry_end") detail = `(success=${event.success})`;
		events.push(`${event.type}${detail}`);
		if (event.type === "agent_end") agentEnded = true;
		if (event.type === "message_start" && "message" in event && event.message.role === "assistant") {
			repliesStarted++;
			if (repliesStarted === setup.targetReply) {
				if (hold === "queued-flush") {
					store.flushArmed = true;
					void sessionManager.flush().catch(() => undefined);
				}
				if (options.olderLatch) {
					store.refuseAll = true;
					store.liftAtTarget = options.olderLatch === "lands";
				}
			}
		}
		if (progressed()) progress.resolve();
	});

	const promptSettled = session.prompt("go").then(
		() => "resolved",
		(failure: unknown) => `rejected: ${failure instanceof Error ? failure.message : String(failure)}`,
	);

	let engaged = false;
	let progressWhileHeld = false;
	let journalWhileHeld: string[] = [];
	if (hold !== "none") {
		engaged = (await settlesBefore(Promise.race([store.engaged.promise, promptSettled]), 30_000)) && store.isHeld;
		if (engaged) {
			// Wait for the progress signal until the deadline: a path that goes on sends it at once and ends the
			// wait; a path that waits for the held store never sends it, so only that case pays the deadline (the
			// deadline proves the wait, no fake clock can).
			await settlesBefore(progress.promise, PROGRESS_DEADLINE_MS);
			progressWhileHeld = store.isHeld && progressed();
			journalWhileHeld = journalRecords(store, sessionManager.getSessionFile());
			store.release();
		}
	}
	const promptOutcome = (await settlesBefore(promptSettled, 30_000))
		? await promptSettled
		: "still pending after 30 s";
	await settlesBefore(session.waitForIdle(), 30_000);
	// The store takes writes again; let a rewrite that runs behind the turn settle.
	store.heal();
	await sessionManager.flush().catch(() => undefined);
	return {
		store,
		sessionManager,
		sessionDir,
		requests: requests - requestBase,
		engaged,
		progressWhileHeld,
		journalWhileHeld,
		promptOutcome,
		events,
		notices,
		warnings,
		errors,
		persistenceErrors,
		observerWrites,
	};
}

/**
 * What the run ended with: the requests it made, how its prompt settled, the terminal signals it emitted, and
 * whether a failure escaped the turn's handler (the drop that threw).
 */
function endState(result: RunResult): Record<string, unknown> {
	return {
		requests: result.requests,
		promptOutcome: result.promptOutcome,
		agentEnd: result.events.includes("agent_end"),
		autoRetryEnd: result.events.filter(event => event.startsWith("auto_retry_end")),
		lengthGaveUp: result.notices.some(notice => notice.includes("Length-stop recovery gave up")),
		errors: [...new Set(result.errors.filter(message => message !== "Session persistence error."))].sort(),
	};
}

/**
 * The journal holds the dropped turn (its billed usage, which the drop re-journals as `model_usage`, and the
 * turn itself while the rewrite that removes it has not run), then its marker, then the entries after it, and a
 * reload's branch goes past the dropped turn to the live leaf.
 */
async function expectJournalOrder(result: RunResult): Promise<void> {
	const file = result.sessionManager.getSessionFile();
	const records = journalRecords(result.store, file);
	const droppedId = result.store.targetId!;
	expect(droppedId).toBeDefined();
	const markerAt = records.findIndex(record => record.startsWith(`marker:${droppedId}:`));
	expect(markerAt).toBeGreaterThanOrEqual(0);
	const usageAt = records.findIndex(record => record.startsWith(`model_usage:${DISCARDED_TURN_USAGE}:`));
	expect(usageAt).toBeGreaterThanOrEqual(0);
	expect(usageAt).toBeLessThan(markerAt);
	const turnAt = records.findIndex(record => record.endsWith(`:${droppedId}`) && record.startsWith("message:"));
	if (turnAt >= 0) expect(turnAt).toBeLessThan(markerAt);
	const markerId = records[markerAt]!.split(":").at(-1)!;
	// Every entry recorded after the marker follows it in the journal.
	const live = result.sessionManager.getEntries().map(entry => entry.id);
	const after = live.slice(live.indexOf(markerId) + 1);
	const ids = records.map(record => record.split(":").at(-1)!);
	for (const id of after) expect(ids.indexOf(id)).toBeGreaterThan(markerAt);
	const reloaded = await SessionManager.open(file!, result.sessionDir, result.store);
	const branch = reloaded.getBranch().map(entry => entry.id);
	expect(branch).not.toContain(droppedId);
	expect(branch).toContain(markerId);
	expect(branch.at(-1)).toBe(result.sessionManager.getLeafId()!);
}

/** The journal while held holds the dropped turn, when it does, before its marker, and the marker before the rest. */
function expectHeldJournalOrder(result: RunResult): void {
	const droppedId = result.store.targetId!;
	const records = result.journalWhileHeld;
	const markerAt = records.findIndex(record => record.startsWith(`marker:${droppedId}:`));
	expect(markerAt).toBeGreaterThanOrEqual(0);
	const turnAt = records.findIndex(record => record.startsWith("message:") && record.endsWith(`:${droppedId}`));
	if (turnAt >= 0) expect(turnAt).toBeLessThan(markerAt);
}

const PATHS: readonly Path[] = ["empty-retry", "empty-cap", "length-cap"];

/** Progress each path makes once the drop is past: the second request, or the run's end. */
function expectProgressed(kind: Path, result: RunResult): void {
	if (kind === "empty-retry") expect(result.requests).toBe(2);
	else expect(result.events).toContain("agent_end");
	if (kind === "length-cap") expect(result.notices.some(n => n.includes("Length-stop recovery gave up"))).toBe(true);
}

const DROP_FAILED = "The store did not take the drop of a failed turn";
const NO_SPACE = "ENOSPC: no space left on device, write";

describe("a dropped failed turn goes on while the store holds the drop's rewrite", () => {
	for (const kind of PATHS) {
		for (const hold of ["rewrite", "queued-flush"] as const) {
			it(`${kind}: goes on while the store holds (${hold}), then the journal keeps turn < marker < next`, async () => {
				const result = await runPath({ path: kind, hold });
				expect(result.engaged).toBe(true);
				expect(result.progressWhileHeld).toBe(true);
				expectHeldJournalOrder(result);
				expectProgressed(kind, result);
				await expectJournalOrder(result);
			});
		}
	}
});

describe("a later failure of the drop's rewrite is logged and latched and does not stop the path", () => {
	for (const kind of PATHS) {
		it(`${kind}: the rewrite fails after the marker landed`, async () => {
			const result = await runPath({ path: kind, failRewrite: true });
			expect(result.store.refusals).toEqual(["rewrite-atomic"]);
			expectProgressed(kind, result);
			const warning = result.warnings.find(w => w.message === DROP_FAILED);
			expect(warning?.fields).toEqual({ sessionId: result.sessionManager.getSessionId(), error: NO_SPACE });
			// Latched: the manager reported it to its persistence observers.
			expect(result.persistenceErrors).toContain(NO_SPACE);
		});
	}
});

describe("case (b): a marker whose first write the store refuses gets the wait the drop always had", () => {
	for (const kind of PATHS) {
		it(`${kind}: refused once, healed by a later write: waits for the held rewrite, then goes on`, async () => {
			const result = await runPath({ path: kind, refuse: "once", healingObserver: true, hold: "rewrite" });
			expect(result.store.refusals).toEqual(["append"]);
			expect(result.observerWrites).toBe(1);
			expect(result.engaged).toBe(true);
			expect(result.progressWhileHeld).toBe(false);
			expectProgressed(kind, result);
		});
	}
});

describe("a fault in who writes at the marker", () => {
	for (const kind of PATHS) {
		for (const [fault, name] of [
			["conflict", "SessionWriteConflictError"],
			["lock", "SessionLockError"],
		] as const) {
			it(`${kind}: a ${name} the session latches at the marker, with no recovery, ends the path where the drop always ended it`, async () => {
				const result = await runPath({ path: kind, writerFault: fault });
				expect(result.store.faults).toEqual([`append:${name}`]);
				expect(result.persistenceErrors).toHaveLength(1);
				expect(endState(result)).toEqual(expectedEnd(kind, ENDS[kind], true));
			});
		}
		it(`${kind}: a write conflict a recovery takes over goes on while the store holds the rewrite`, async () => {
			const result = await runPath({ path: kind, olderLatch: "lands", foreignAtMarker: true, hold: "rewrite" });
			expect(result.store.faults).toEqual(["foreign-append"]);
			// The marker's first write met the conflict; the recovery adopted the other writer's entry and wrote again.
			expect(result.store.targetWrites.slice(0, 2).map(write => write.kind)).toEqual([
				"rewrite-sync",
				"rewrite-sync",
			]);
			expect(result.sessionManager.getEntries().some(entry => entry.id === "f0re1gn0")).toBe(true);
			expect(result.engaged).toBe(true);
			expect(result.progressWhileHeld).toBe(true);
			expectProgressed(kind, result);
		});
	}
});

describe("the outcome is the marker's own first write", () => {
	for (const kind of PATHS) {
		it(`${kind}: an observer's later refused write does not make a landed marker a refusal`, async () => {
			const result = await runPath({ path: kind, observerRefusedAfterMarker: true });
			expect(result.observerWrites).toBe(1);
			expect(result.store.refusals).toEqual(["append"]);
			// The rewrite fails on the observer's latched failure, behind the turn.
			expect(result.warnings.find(w => w.message === DROP_FAILED)?.fields.error).toBe(NO_SPACE);
			expectProgressed(kind, result);
		});
		it(`${kind}: an older latched failure does not hide a marker that lands`, async () => {
			const result = await runPath({ path: kind, olderLatch: "lands", hold: "rewrite" });
			// The dropped turn's write (and the usage entry's) were refused before the marker's landed.
			expect(result.store.refusals.length).toBeGreaterThanOrEqual(1);
			expect(result.store.targetWrites[0]?.kind).toBe("rewrite-sync");
			expect(result.engaged).toBe(true);
			expect(result.progressWhileHeld).toBe(true);
			expectProgressed(kind, result);
		});
	}
});

/**
 * The end state of each path under each store case, the same on v19.9.0 (b07ddb6), on the receipt port and with
 * this change: how many requests the run made, that its prompt resolved and the run ended, the cap's failed retry
 * end, the length cap's give-up notice, and whether the drop threw out of the turn's handler ("agent_end
 * maintenance failed": where a refusal ends the path).
 */
function expectedEnd(kind: Path, requests: number, dropThrew: boolean): Record<string, unknown> {
	return {
		requests,
		promptOutcome: "resolved",
		agentEnd: true,
		autoRetryEnd: kind === "empty-cap" ? ["auto_retry_end(success=false)"] : [],
		lengthGaveUp: kind === "length-cap" && !dropThrew,
		errors: dropThrew ? ["agent_end maintenance failed"] : [],
	};
}

/** The second request is the empty-stop retry's; the caps make four and end. */
const GOES_ON: Record<Path, number> = { "empty-retry": 2, "empty-cap": 4, "length-cap": 4 };
/** Where the drop throws, the retry sends no second request; the caps had made their four already. */
const ENDS: Record<Path, number> = { "empty-retry": 1, "empty-cap": 4, "length-cap": 4 };

describe("request count and end state per path and store case, the same on every tree", () => {
	const cases = [
		["lands", {}, false],
		["refused once", { refuse: "once" }, true],
		["refused once, healed by a later write", { refuse: "once", healingObserver: true }, false],
		["refused always", { refuse: "always" }, true],
		["older latch, marker refused", { olderLatch: "refused" }, true],
		["write conflict at the marker, no recovery", { writerFault: "conflict" }, true],
		["held lock at the marker, no recovery", { writerFault: "lock" }, true],
		["write conflict at the marker, a recovery takes it over", { olderLatch: "lands", foreignAtMarker: true }, false],
	] as const;
	for (const kind of PATHS) {
		for (const [label, extra, dropThrew] of cases) {
			it(`${kind}: ${label}`, async () => {
				const result = await runPath({ path: kind, ...extra });
				expect(endState(result)).toEqual(expectedEnd(kind, dropThrew ? ENDS[kind] : GOES_ON[kind], dropThrew));
			});
		}
	}
});

describe("request count and end state when the rewrite fails after the marker landed (changed on purpose)", () => {
	// v19.9.0 and the receipt port awaited the rewrite, so its failure threw out of the drop and ended the path
	// there (one request on the empty-stop retry; no give-up notice on the length cap). The drop no longer waits.
	for (const kind of PATHS) {
		it(`${kind}: rewrite fails later`, async () => {
			const result = await runPath({ path: kind, failRewrite: true });
			expect(endState(result)).toEqual(expectedEnd(kind, GOES_ON[kind], false));
		});
	}
});
