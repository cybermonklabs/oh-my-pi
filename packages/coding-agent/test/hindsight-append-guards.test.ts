/**
 * `hindsight.retainMode: append`: the cases that keep a write from being sent again and a message
 * from being lost, ported from the append-mode tests of the earlier release line. Each case drives
 * a real session manager and a real Hindsight session state against a fake bank that applies
 * append and replace writes to documents, collapses a replayed operation id into its operation,
 * keeps operations whose status a case sets, and refuses a write with a given HTTP status.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type BankProfileResponse,
	type CreateBankOptions,
	HindsightApi,
	type HindsightBankConfig,
	HindsightError,
	type OperationStatusResponse,
	type RetainOptions,
	type RetainResponse,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { endpointUrlWithoutCredentials } from "@oh-my-pi/pi-coding-agent/utils/endpoint-url";
import { TempDir } from "@oh-my-pi/pi-utils";

const API_URL = "http://localhost:8888";
const BANK = "bank";

/**
 * What the bank does with one coming retain call. `answer` applies it; `pending` keeps its
 * operation pending without applying it; `store-and-hold` applies it and never answers;
 * `drop-and-hold` neither applies nor answers; `pending-hold` keeps it pending and never answers;
 * `status:<n>` refuses it with that HTTP status.
 */
type Mode = "answer" | "pending" | "pending-hold" | "store-and-hold" | "drop-and-hold" | `status:${number}`;

/** One retain call, logged on arrival. */
interface Sent {
	seq: number;
	transcript: string;
	options: RetainOptions;
}

interface Operation {
	status: string;
	request: Sent;
	applied: boolean;
}

/** A bank that answers append-mode writes as Hindsight does. */
class GuardBank extends HindsightApi {
	readonly requests: Sent[] = [];
	readonly reads: { seq: number; operationId: string; status: string }[] = [];
	/** Each document's text: a replace sets it, an append adds to it. */
	readonly documents = new Map<string, string>();
	readonly operations = new Map<string, Operation>();
	storeDocumentText = true;
	readonly #plan: Mode[] = [];
	#seq = 0;

	constructor() {
		super({ baseUrl: API_URL });
	}

	/** The coming retain calls, one for each mode; each later call is answered. */
	next(...modes: Mode[]): void {
		this.#plan.push(...modes);
	}

	override async createBank(bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return { bank_id: bankId };
	}

	override async getBankConfig(bankId: string): Promise<HindsightBankConfig> {
		return { bank_id: bankId, config: { store_document_text: this.storeDocumentText }, overrides: {} };
	}

	override async getOperation(_bankId: string, operationId: string): Promise<OperationStatusResponse | null> {
		const status = this.operations.get(operationId)?.status ?? "not_found";
		this.reads.push({ seq: ++this.#seq, operationId, status });
		return { operation_id: operationId, status } as OperationStatusResponse;
	}

	override async retain(_bankId: string, transcript: string, options: RetainOptions = {}): Promise<RetainResponse> {
		const request: Sent = { seq: ++this.#seq, transcript, options };
		this.requests.push(request);
		const mode = this.#plan.shift() ?? "answer";
		if (mode.startsWith("status:")) {
			const status = Number(mode.slice("status:".length));
			throw new HindsightError(`retain failed: HTTP ${status}`, status);
		}
		// Hindsight checks an append against `store_document_text` before it looks for a replay.
		if (options.updateMode === "append" && !this.storeDocumentText) {
			throw new HindsightError("update_mode append needs store_document_text", 400);
		}
		const operationId = options.operationId;
		// A known operation id is a replay: the bank answers the original operation and applies nothing.
		if (operationId && !this.operations.has(operationId) && mode !== "drop-and-hold") {
			const applied = mode === "answer" || mode === "store-and-hold";
			this.operations.set(operationId, { status: applied ? "completed" : "pending", request, applied });
			if (applied) this.#apply(request);
		}
		if (mode === "store-and-hold" || mode === "drop-and-hold" || mode === "pending-hold") {
			await new Promise<never>(() => {});
		}
		return { operation_id: operationId };
	}

	/** Runs a pending operation now: applies its write and marks it completed. */
	runOperation(operationId: string): void {
		const operation = this.#operation(operationId);
		if (!operation.applied) this.#apply(operation.request);
		operation.applied = true;
		operation.status = "completed";
	}

	/** Ends an operation without applying its write; `not_found` forgets it. */
	loseOperation(operationId: string, status: "failed" | "cancelled" | "not_found"): void {
		if (status === "not_found") this.operations.delete(operationId);
		else this.#operation(operationId).status = status;
	}

	#operation(operationId: string): Operation {
		const operation = this.operations.get(operationId);
		if (!operation) throw new Error(`the bank has no operation ${operationId}`);
		return operation;
	}

	#apply({ transcript, options }: Sent): void {
		const documentId = options.documentId ?? "";
		const existing = this.documents.get(documentId);
		const append = options.updateMode === "append" && existing !== undefined;
		this.documents.set(documentId, append ? `${existing}\n\n${transcript}` : transcript);
	}
}

/** Settings as a settings file gives them: each one the registry does not accept is left out. */
function hindsightSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const requested: Record<string, unknown> = {
		"memory.backend": "hindsight",
		"hindsight.apiUrl": API_URL,
		"hindsight.scoping": "global",
		"hindsight.autoRecall": false,
		"hindsight.autoRetain": true,
		"hindsight.retainMode": "append",
		"hindsight.retainEveryNTurns": 1,
		"hindsight.retainOverlapTurns": 0,
		"hindsight.mentalModelsEnabled": false,
		...overrides,
	};
	const accepted: Record<string, unknown> = {};
	for (const [id, value] of Object.entries(requested)) {
		if (lookupSetting(id)?.accepts(value)) accepted[id] = value;
	}
	return Settings.isolated(accepted);
}

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** A user turn `text` and its reply `reply to <text>`; the entry ids of both. */
function say(sessionManager: SessionManager, text: string): { user: string; reply: string } {
	const user = sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	const reply = sessionManager.appendMessage(assistantMessage(`reply to ${text}`));
	return { user, reply };
}

const live = new Set<Omp>();

/** One omp process's Hindsight state over one session manager, with the session's turn-end listener. */
class Omp {
	readonly state: HindsightSessionState;
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(
		readonly sessionManager: SessionManager,
		dir: TempDir,
		overrides: Readonly<Record<string, unknown>> = {},
	) {
		const settings = hindsightSettings(overrides);
		const session = {
			sessionManager,
			settings,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				this.#listeners.add(listener);
				return () => this.#listeners.delete(listener);
			},
			emitNotice: () => {},
		} as object as AgentSession;
		this.state = new HindsightSessionState({
			sessionId: sessionManager.getSessionId(),
			client: bank,
			bankId: BANK,
			config: loadHindsightConfig(settings),
			session,
			banksSet: new Set<string>(),
			agentDir: dir.join("agent"),
		});
		this.state.attachSessionListeners();
		live.add(this);
	}

	get file(): string {
		const file = this.sessionManager.getSessionFile();
		if (!file) throw new Error("the session has no file");
		return file;
	}

	get headerId(): string {
		const id = this.sessionManager.getHeader()?.id;
		if (!id) throw new Error("the session has no header id");
		return id;
	}

	say(text: string): void {
		say(this.sessionManager, text);
	}

	/** The run's `agent_end`: it starts the turn's retain, which goes on while the caller does not wait. */
	emitEnd(): void {
		for (const listener of this.#listeners) listener({ type: "agent_end", messages: [] });
	}

	/**
	 * Waits for the retain in flight: a session-end retain whose signal is already aborted is queued
	 * behind it, and it sends and writes nothing.
	 */
	async settled(): Promise<void> {
		await this.state.retainRemainingTurns(AbortSignal.abort());
	}

	/** A user turn, its reply and the turn's end; resolves once its retain settles. */
	async turn(text: string): Promise<void> {
		this.say(text);
		this.emitEnd();
		await this.settled();
	}

	/** A session switch as the agent session makes it: the state takes the new id and starts a new transcript. */
	async switchTo(file: string): Promise<void> {
		await this.sessionManager.flush();
		await this.sessionManager.setSessionFile(file);
		this.state.setSessionId(this.sessionManager.getSessionId());
		this.state.resetConversationTracking();
	}

	async exit(): Promise<void> {
		live.delete(this);
		this.state.dispose();
		await this.sessionManager.flush();
		await this.sessionManager.close();
	}

	/** Ends the process as a stop does while a write is held: the held call is never answered. */
	async stop(): Promise<void> {
		live.delete(this);
		this.state.dispose();
		await this.sessionManager.close();
	}
}

let dir: TempDir;
let bank: GuardBank;

function start(overrides: Readonly<Record<string, unknown>> = {}): Omp {
	return new Omp(SessionManager.create(dir.path(), dir.join("sessions")), dir, overrides);
}

async function resume(file: string, overrides: Readonly<Record<string, unknown>> = {}): Promise<Omp> {
	return new Omp(await SessionManager.open(file, dir.join("sessions")), dir, overrides);
}

/** The messages of the user turn `question <n>`: the question and its reply. */
function turn(n: string): string[] {
	return [`question ${n}`, `reply to question ${n}`];
}

/** The message texts of a transcript: `[role: x]`, an optional timestamp line, the text, `[x:end]`. */
function messageTexts(transcript: string | undefined): string[] {
	const texts: string[] = [];
	for (const match of (transcript ?? "").matchAll(
		/\[role: (\w+)\]\n(?:\[timestamp: [^\]\n]*\]\n)?([\s\S]*?)\n\[\1:end\]/g,
	)) {
		texts.push(match[2]);
	}
	return texts;
}

/** A transcript in the client's format of alternating user and assistant messages. */
function transcriptOf(messages: readonly string[]): string {
	return messages
		.map((text, index) => {
			const role = index % 2 === 0 ? "user" : "assistant";
			return `[role: ${role}]\n${text}\n[${role}:end]`;
		})
		.join("\n\n");
}

/** Each of `messages` is in exactly one document of the bank, and the bank holds no other message. */
function expectEachOnce(messages: readonly string[]): void {
	expect([...bank.documents.values()].flatMap(messageTexts).sort()).toEqual([...messages].sort());
}

/** Waits until `check` holds, in real time; a wait that runs out fails on an assertion. */
async function waitFor(what: string, check: () => boolean, ms = 3_000): Promise<void> {
	const deadline = performance.now() + ms;
	while (!check() && performance.now() < deadline) await Bun.sleep(5);
	expect(check() ? what : `${what}: never happened`).toBe(what);
}

function operationOf(request: Sent | undefined): string {
	const id = request?.options.operationId;
	if (!id) throw new Error("the request has no operation id");
	return id;
}

/** The read of `operationId` that answered `status`. */
function readOf(operationId: string, status: string): { seq: number } | undefined {
	return bank.reads.find(read => read.operationId === operationId && read.status === status);
}

beforeEach(() => {
	dir = TempDir.createSync("@hindsight-append-guards-");
	bank = new GuardBank();
});

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const omp of live) await omp.exit();
	dir.removeSync();
});

describe("1. a write cut off or failed is sent again after a resume", () => {
	it.each(["store-and-hold", "drop-and-hold", "status:503"] as const)(
		"%s: the resume sends the claim again with its operation id, document and text before the next window",
		async mode => {
			const first = start();
			await first.turn("question one");
			bank.next(mode);
			first.say("question two");
			first.emitEnd();
			await waitFor("the write of question two", () => bank.requests.length === 2);
			const cut = bank.requests[1];
			expect(cut.options.updateMode).toBe("append");
			const file = first.file;
			if (mode === "status:503") {
				await first.settled();
				await first.exit();
			} else {
				await first.stop();
			}
			expect(bank.requests).toHaveLength(2);

			const second = await resume(file);
			await second.turn("question three");
			await second.exit();

			expect(bank.requests).toHaveLength(4);
			const [resend, next] = bank.requests.slice(2);
			expect(resend.options.operationId).toBe(operationOf(cut));
			expect(resend.options.documentId).toBe(cut.options.documentId);
			expect(resend.options.updateMode).toBe("append");
			expect(resend.transcript).toBe(cut.transcript);
			expect(next.options.documentId).toBe(cut.options.documentId);
			expect(next.options.updateMode).toBe("append");
			expect(operationOf(next)).not.toBe(operationOf(cut));
			expect(messageTexts(next.transcript)).toEqual(turn("three"));
			expect(bank.documents.size).toBe(1);
			expect(messageTexts(bank.documents.get(cut.options.documentId ?? ""))).toEqual([
				...turn("one"),
				...turn("two"),
				...turn("three"),
			]);
		},
	);
});

describe("2. a retain held behind the document's open operation", () => {
	it.each(["in the same process", "after a restart"] as const)(
		"%s: sends nothing while the operation is pending, then sends the window once by itself",
		async when => {
			let omp = start();
			await omp.turn("question one");
			bank.next("pending");
			await omp.turn("question two");
			const open = operationOf(bank.requests[1]);
			expect(bank.operations.get(open)?.status).toBe("pending");
			if (when === "after a restart") {
				const file = omp.file;
				await omp.exit();
				omp = await resume(file);
			}

			vi.useFakeTimers();
			await omp.turn("question three");
			expect(bank.requests).toHaveLength(2);
			expect(readOf(open, "pending")).toBeDefined();

			bank.runOperation(open);
			// The held retain's own retry, with no further turn: its first delay is 2 s.
			vi.advanceTimersByTime(2_000);
			vi.useRealTimers();
			await waitFor("the held retain's retry", () => bank.requests.length === 3);
			await omp.settled();
			await omp.exit();

			const retry = bank.requests[2];
			expect(bank.requests).toHaveLength(3);
			expect(retry.options.updateMode).toBe("append");
			expect(retry.options.documentId).toBe(bank.requests[0].options.documentId);
			expect(messageTexts(retry.transcript)).toEqual(turn("three"));
			expect(readOf(open, "completed")?.seq).toBeLessThan(retry.seq);
			expect(messageTexts(bank.documents.get(retry.options.documentId ?? ""))).toEqual([
				...turn("one"),
				...turn("two"),
				...turn("three"),
			]);
		},
	);
});

describe("3. the session-end retain behind an open operation", () => {
	/** Three turns at a cadence of three, whose write stays pending, then a fourth turn below the cadence. */
	async function belowCadence(): Promise<{ omp: Omp; open: string }> {
		const omp = start({ "hindsight.retainEveryNTurns": 3 });
		await omp.turn("question one");
		await omp.turn("question two");
		bank.next("pending");
		await omp.turn("question three");
		expect(bank.requests).toHaveLength(1);
		await omp.turn("question four");
		expect(bank.requests).toHaveLength(1);
		return { omp, open: operationOf(bank.requests[0]) };
	}

	// The poll runs on the real clock: 250 ms is the interval under test, and two polls take half a second.
	it("polls every 250 ms until the operation is final, then sends the remaining turns once", async () => {
		const { omp, open } = await belowCadence();
		let settled = false;
		const remaining = omp.state.retainRemainingTurns().then(() => {
			settled = true;
		});
		try {
			await waitFor(
				"two reads of the pending operation",
				() => bank.reads.filter(read => read.operationId === open && read.status === "pending").length >= 2,
			);
			expect(settled).toBe(false);
			expect(bank.requests).toHaveLength(1);
		} finally {
			bank.runOperation(open);
			await remaining;
		}
		await omp.exit();

		expect(bank.requests).toHaveLength(2);
		const [first, last] = bank.requests;
		expect(last.options.updateMode).toBe("append");
		expect(last.options.documentId).toBe(first.options.documentId);
		expect(messageTexts(last.transcript)).toEqual(turn("four"));
		expect(readOf(open, "completed")?.seq).toBeLessThan(last.seq);
		expect(omp.state.lastRetainedTurn).toBe(4);
		expectEachOnce([...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")]);
	});

	it("a shutdown signal stops the poll with nothing sent, and the next process sends those turns once", async () => {
		const { omp, open } = await belowCadence();
		const cancel = new AbortController();
		let settled = false;
		const remaining = omp.state.retainRemainingTurns(cancel.signal).then(() => {
			settled = true;
		});
		try {
			await waitFor("a read of the pending operation", () => readOf(open, "pending") !== undefined);
			cancel.abort();
			await waitFor("the cancelled session-end retain settles", () => settled, 2_000);
			expect(bank.requests).toHaveLength(1);
		} finally {
			cancel.abort();
			bank.runOperation(open);
			await remaining;
		}
		const file = omp.file;
		await omp.exit();
		expect(bank.requests).toHaveLength(1);

		const next = await resume(file, { "hindsight.retainEveryNTurns": 3 });
		await next.turn("question five");
		await next.exit();

		expect(bank.requests).toHaveLength(2);
		const [, resumed] = bank.requests;
		expect(resumed.options.updateMode).toBe("append");
		expect(messageTexts(resumed.transcript)).toEqual([...turn("four"), ...turn("five")]);
		expectEachOnce([...turn("one"), ...turn("two"), ...turn("three"), ...turn("four"), ...turn("five")]);
	});
});

describe("4. a lost operation makes the next write a replace", () => {
	it.each(["failed", "cancelled", "not_found"] as const)(
		"%s: the next write replaces the document with its whole text, once",
		async status => {
			const omp = start();
			await omp.turn("question one");
			bank.next("pending");
			await omp.turn("question two");
			const lost = operationOf(bank.requests[1]);
			bank.loseOperation(lost, status);
			await omp.turn("question three");
			await omp.turn("question four");
			await omp.exit();

			expect(bank.requests).toHaveLength(4);
			const [first, , repair, after] = bank.requests;
			expect(repair.options.updateMode).toBe("replace");
			expect(repair.options.documentId).toBe(first.options.documentId);
			expect(operationOf(repair)).not.toBe(lost);
			expect(messageTexts(repair.transcript)).toEqual([...turn("one"), ...turn("two"), ...turn("three")]);
			expect(readOf(lost, status)?.seq).toBeLessThan(repair.seq);
			expect(after.options.updateMode).toBe("append");
			expect(messageTexts(after.transcript)).toEqual(turn("four"));
			expect(messageTexts(bank.documents.get(first.options.documentId ?? ""))).toEqual([
				...turn("one"),
				...turn("two"),
				...turn("three"),
				...turn("four"),
			]);
		},
	);

	it("a resent write whose operation failed is read after the resend, and a replace comes before the next window", async () => {
		const first = start();
		await first.turn("question one");
		bank.next("pending-hold");
		first.say("question two");
		first.emitEnd();
		await waitFor("the write of question two", () => bank.requests.length === 2);
		const failed = operationOf(bank.requests[1]);
		const file = first.file;
		await first.stop();
		bank.loseOperation(failed, "failed");

		const second = await resume(file);
		await second.turn("question three");
		await second.exit();

		expect(bank.requests).toHaveLength(4);
		const [resend, repair] = bank.requests.slice(2);
		expect(resend.options.operationId).toBe(failed);
		expect(resend.options.updateMode).toBe("append");
		expect(repair.options.updateMode).toBe("replace");
		expect(operationOf(repair)).not.toBe(failed);
		expect(messageTexts(repair.transcript)).toEqual([...turn("one"), ...turn("two"), ...turn("three")]);
		const failedRead = readOf(failed, "failed");
		expect(failedRead?.seq).toBeGreaterThan(resend.seq);
		expect(failedRead?.seq).toBeLessThan(repair.seq);
		expectEachOnce([...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("two repairs with the same text after two failures get different operation ids, and the second reaches the document", async () => {
		const first = start();
		await first.turn("question one");
		bank.next("pending");
		await first.turn("question two");
		bank.loseOperation(operationOf(bank.requests[1]), "failed");
		bank.next("pending-hold");
		void first.state.forceRetainCurrentSession();
		await waitFor("the first repair", () => bank.requests.length === 3);
		const repairOne = bank.requests[2];
		expect(repairOne.options.updateMode).toBe("replace");
		const file = first.file;
		await first.stop();
		bank.loseOperation(operationOf(repairOne), "failed");

		// The resume takes no new turn: its retain finds the first repair unfinished.
		const second = await resume(file);
		second.emitEnd();
		await second.settled();
		await second.exit();

		expect(bank.requests).toHaveLength(5);
		const [resend, repairTwo] = bank.requests.slice(3);
		expect(resend.options.operationId).toBe(operationOf(repairOne));
		expect(repairTwo.options.updateMode).toBe("replace");
		expect(repairTwo.transcript).toBe(repairOne.transcript);
		expect(operationOf(repairTwo)).not.toBe(operationOf(repairOne));
		expectEachOnce([...turn("one"), ...turn("two")]);
	});
});

describe("5. a write the bank refuses", () => {
	it("409: the next write replaces the document whole under a new operation id; the window is not appended twice", async () => {
		const omp = start();
		await omp.turn("question one");
		bank.next("status:409");
		await omp.turn("question two");
		await omp.turn("question three");
		await omp.exit();

		expect(bank.requests).toHaveLength(4);
		const [first, conflict, repair, next] = bank.requests;
		expect(conflict.options.updateMode).toBe("append");
		expect(repair.options.updateMode).toBe("replace");
		expect(repair.options.documentId).toBe(first.options.documentId);
		expect(operationOf(repair)).not.toBe(operationOf(conflict));
		expect(messageTexts(repair.transcript)).toEqual([...turn("one"), ...turn("two")]);
		expect(next.options.updateMode).toBe("append");
		expect(messageTexts(next.transcript)).toEqual(turn("three"));
		const appendsOfTwo = bank.requests.filter(
			request => request.options.updateMode === "append" && request.transcript.includes("question two"),
		);
		expect(appendsOfTwo).toEqual([conflict]);
		expectEachOnce([...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("400 on an append once the bank keeps no document text: the document is sent whole, then each later write too", async () => {
		const omp = start();
		await omp.turn("question one");
		bank.storeDocumentText = false;
		await omp.turn("question two");
		await omp.turn("question three");
		await omp.exit();

		expect(bank.requests).toHaveLength(4);
		const [, refused, repair, next] = bank.requests;
		expect(refused.options.updateMode).toBe("append");
		expect(repair.options.updateMode).toBe("replace");
		expect(messageTexts(repair.transcript)).toEqual([...turn("one"), ...turn("two")]);
		expect(next.options.updateMode).toBe("replace");
		expect(messageTexts(next.transcript)).toEqual([...turn("one"), ...turn("two"), ...turn("three")]);
		expectEachOnce([...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("400 on a resent append once the bank keeps no text: the replace waits until that append's own operation is final", async () => {
		const first = start();
		await first.turn("question one");
		bank.next("pending-hold");
		first.say("question two");
		first.emitEnd();
		await waitFor("the write of question two", () => bank.requests.length === 2);
		const open = operationOf(bank.requests[1]);
		const file = first.file;
		await first.stop();
		bank.storeDocumentText = false;

		const second = await resume(file);
		vi.useFakeTimers();
		await second.turn("question three");
		const [resend, ...whilePending] = bank.requests.slice(2);
		expect(resend.options.operationId).toBe(open);
		expect(resend.options.updateMode).toBe("append");
		// A replace now would be followed by the pending append, which would add question two again.
		expect(whilePending).toEqual([]);
		expect(readOf(open, "pending")).toBeDefined();

		bank.runOperation(open);
		vi.advanceTimersByTime(2_000);
		vi.useRealTimers();
		await waitFor("the replace once the append is final", () => bank.requests.length === 4);
		await second.settled();
		await second.exit();

		const replace = bank.requests[3];
		expect(bank.requests).toHaveLength(4);
		expect(replace.options.updateMode).toBe("replace");
		expect(readOf(open, "completed")?.seq).toBeLessThan(replace.seq);
		expect(messageTexts(replace.transcript)).toEqual([...turn("one"), ...turn("two"), ...turn("three")]);
		expectEachOnce([...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it.each([400, 413, 422])(
		"%d otherwise: the window is passed over, and no later write, a /memory enqueue replace included, sends it",
		async status => {
			const omp = start();
			await omp.turn("question one");
			bank.next(`status:${status}`);
			await omp.turn("question refused");
			expect(bank.requests).toHaveLength(2);
			await omp.turn("question three");
			await omp.state.forceRetainCurrentSession();
			await omp.turn("question four");
			await omp.exit();

			const later = bank.requests.slice(2);
			expect(later.map(request => request.options.updateMode)).toEqual(["append", "replace", "append"]);
			for (const request of later) expect(request.transcript).not.toContain("question refused");
			expect(messageTexts(later[1].transcript)).toEqual([...turn("one"), ...turn("three")]);
			expectEachOnce([...turn("one"), ...turn("three"), ...turn("four")]);
		},
	);
});

describe("6. a session switch and back", () => {
	it("writes one document per session and sends no message twice", async () => {
		const everyTwo = { "hindsight.retainEveryNTurns": 2 };
		const other = start(everyTwo);
		await other.turn("question other one");
		await other.turn("question other two");
		const otherFile = other.file;
		const otherHeader = other.headerId;
		await other.exit();

		const omp = start(everyTwo);
		const mainHeader = omp.headerId;
		await omp.turn("question one");
		await omp.turn("question two");
		const mainFile = omp.file;
		await omp.switchTo(otherFile);
		expect(omp.headerId).toBe(otherHeader);
		await omp.turn("question other three");
		await omp.switchTo(mainFile);
		expect(omp.headerId).toBe(mainHeader);
		await omp.turn("question three");
		await omp.exit();

		expect(bank.requests).toHaveLength(4);
		const documentIds = [...bank.documents.keys()];
		expect(documentIds).toHaveLength(2);
		const mainDoc = documentIds.find(id => id.startsWith(`${mainHeader}-a-`));
		const otherDoc = documentIds.find(id => id.startsWith(`${otherHeader}-a-`));
		expect(bank.requests.map(request => request.options.documentId)).toEqual([otherDoc, mainDoc, otherDoc, mainDoc]);
		expect(messageTexts(bank.documents.get(mainDoc ?? ""))).toEqual([
			...turn("one"),
			...turn("two"),
			...turn("three"),
		]);
		expect(messageTexts(bank.documents.get(otherDoc ?? ""))).toEqual([
			...turn("other one"),
			...turn("other two"),
			...turn("other three"),
		]);
	});

	it("a switch during a write's flush sends nothing from the file it left, and that file's next retain sends the window once", async () => {
		const other = start();
		await other.turn("question other");
		const otherFile = other.file;
		await other.exit();

		const omp = start();
		await omp.turn("question one");
		const mainFile = omp.file;
		const flush = omp.sessionManager.flush.bind(omp.sessionManager);
		vi.spyOn(omp.sessionManager, "flush").mockImplementationOnce(async () => {
			await flush();
			await omp.sessionManager.setSessionFile(otherFile);
		});
		await omp.turn("question two");
		expect(omp.sessionManager.getSessionFile()).toBe(otherFile);
		expect(bank.requests).toHaveLength(2);
		await omp.exit();

		const again = await resume(mainFile);
		again.emitEnd();
		await again.settled();
		await again.exit();

		expect(bank.requests).toHaveLength(3);
		const [, mainFirst, resend] = bank.requests;
		expect(resend.options.documentId).toBe(mainFirst.options.documentId);
		expect(messageTexts(resend.transcript)).toEqual(turn("two"));
		expectEachOnce(["question other", "reply to question other", ...turn("one"), ...turn("two")]);
	});
});

describe("7. a session file the earlier release line wrote", () => {
	/** The scope the earlier line's records name: server, bank and retain tags. */
	const SCOPE = JSON.stringify(["hindsight", endpointUrlWithoutCredentials(API_URL), BANK, []]);

	function codes(text: string): number[] {
		return Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));
	}

	/** The earlier line's append document id: the header id and the first 32 hex digits of the scope's SHA-256. */
	function oldDocumentId(headerId: string): string {
		return `${headerId}-a-${new Bun.CryptoHasher("sha256").update(SCOPE).digest("hex").slice(0, 32)}`;
	}

	/** A `hindsight_append_pending` claim in the earlier line's version-1 form, without `firstEntryCodes` as older records are. */
	function oldClaim(headerId: string, operationId: string, lastEntryId: string, replace: boolean, text: string) {
		return {
			version: 1,
			scopeCodes: codes(SCOPE),
			lastEntryCodes: codes(lastEntryId),
			documentCodes: codes(oldDocumentId(headerId)),
			operationCodes: codes(operationId),
			replace,
			parts: [text],
			sourceTime: Date.now(),
			sessionIdCodes: codes(headerId),
			metadata: {},
			entities: [],
		};
	}

	/** A session file that `build` fills, written and closed as the earlier line's process left it. */
	async function oldFile(build: (sessionManager: SessionManager, headerId: string) => void): Promise<string> {
		const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
		const headerId = sessionManager.getHeader()?.id;
		if (!headerId) throw new Error("the session has no header id");
		build(sessionManager, headerId);
		await sessionManager.flush();
		const file = sessionManager.getSessionFile();
		await sessionManager.close();
		if (!file) throw new Error("the session has no file");
		return file;
	}

	it("its append claims and marker: the unfinished claim is sent again as claimed, then only the new turn", async () => {
		const done = crypto.randomUUID();
		const unfinished = crypto.randomUUID();
		let documentId = "";
		const file = await oldFile((sessionManager, headerId) => {
			documentId = oldDocumentId(headerId);
			const one = say(sessionManager, "question one");
			const textOne = transcriptOf(turn("one"));
			sessionManager.appendCustomEntry(
				"hindsight_append_pending",
				oldClaim(headerId, done, one.reply, true, textOne),
			);
			sessionManager.appendCustomEntry("hindsight_append", {
				version: 1,
				scopeCodes: codes(SCOPE),
				lastEntryCodes: codes(one.reply),
				documentCodes: codes(documentId),
				lastOperationCodes: codes(done),
				openOperationCodes: [],
				replaceNext: false,
				refused: false,
			});
			// The bank holds the earlier process's first write; its second never arrived.
			bank.documents.set(documentId, textOne);
			const two = say(sessionManager, "question two");
			sessionManager.appendCustomEntry(
				"hindsight_append_pending",
				oldClaim(headerId, unfinished, two.reply, false, transcriptOf(turn("two"))),
			);
		});

		const omp = await resume(file);
		await omp.turn("question three");
		await omp.exit();

		expect(bank.requests).toHaveLength(2);
		const [resend, next] = bank.requests;
		expect(resend.options.documentId).toBe(documentId);
		expect(resend.options.operationId).toBe(unfinished);
		expect(resend.options.updateMode).toBe("append");
		expect(resend.transcript).toBe(transcriptOf(turn("two")));
		expect(next.options.documentId).toBe(documentId);
		expect(next.options.updateMode).toBe("append");
		expect(messageTexts(next.transcript)).toEqual(turn("three"));
		expect(messageTexts(bank.documents.get(documentId))).toEqual([...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it.each(["scope and entry id", "code units beside strings a store rewrote"] as const)(
		"its last-turn marker (%s): the first append write holds only the new turn",
		async form => {
			const file = await oldFile(sessionManager => {
				say(sessionManager, "question one");
				const two = say(sessionManager, "question two");
				sessionManager.appendCustomEntry(
					"hindsight_retain",
					form === "scope and entry id"
						? { version: 1, scope: SCOPE, lastEntryId: two.reply }
						: {
								version: 1,
								scope: "#MASKED#",
								lastEntryId: "#MASKED#",
								scopeCodes: codes(SCOPE),
								lastEntryCodes: codes(two.reply),
							},
				);
			});

			// At a cadence of two, a session with no position would send turns two and three.
			const omp = await resume(file, { "hindsight.retainEveryNTurns": 2 });
			await omp.turn("question three");
			await omp.exit();

			expect(bank.requests).toHaveLength(1);
			const [write] = bank.requests;
			expect(write.options.documentId).toBe(oldDocumentId(omp.headerId));
			expect(write.options.updateMode).toBe("replace");
			expect(messageTexts(write.transcript)).toEqual(turn("three"));
			expectEachOnce(turn("three"));
		},
	);
});
