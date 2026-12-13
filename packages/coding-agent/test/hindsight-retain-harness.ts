/**
 * The harness of the Hindsight retain tests: a fake bank that stores each retain under its
 * document id and can hold or lose a call, one omp process's Hindsight state over a session
 * manager, the test clock, the session helpers, the session store mask a test turns on, and
 * readers of the session's retain markers and pending records. A test file calls {@link cleanUp}
 * after each test. The harness loads on a tree whose client and settings lack the append mode's
 * options, so a test there fails on an assertion, never on a load error.
 */
import { expect, setSystemTime, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	BankProfileResponse,
	CreateBankOptions,
	RecallOptions,
	RecallResponse,
	RecallResult,
	RetainOptions,
	RetainResponse,
	UpdateMode,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi, HindsightError } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { type HindsightConfig, loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import bankConfigFixture from "./fixtures/hindsight-1.2.0/bank_config.json";
import bankConfigNoTextFixture from "./fixtures/hindsight-1.2.0/bank_config_no_text.json";
import bankConfigUnknownFixture from "./fixtures/hindsight-1.2.0/bank_config_unknown.json";
import bankCreateAlphaFixture from "./fixtures/hindsight-1.2.0/bank_create_alpha.json";
import operationDoneFixture from "./fixtures/hindsight-1.2.0/operation_done.json";
import operationNotFoundFixture from "./fixtures/hindsight-1.2.0/operation_not_found.json";
import operationPendingFixture from "./fixtures/hindsight-1.2.0/operation_pending.json";
import recallSourceFactsFixture from "./fixtures/hindsight-1.2.0/recall_source_facts.json";
import recallSourceFactsTruncatedFixture from "./fixtures/hindsight-1.2.0/recall_source_facts_truncated.json";
import retainAppendNoText400Fixture from "./fixtures/hindsight-1.2.0/retain_append_no_text_400.json";
import retainAsyncAnswerFixture from "./fixtures/hindsight-1.2.0/retain_async_answer.json";
import retainConflictOtherBankFixture from "./fixtures/hindsight-1.2.0/retain_conflict_other_bank.json";
import retainReplaySameFixture from "./fixtures/hindsight-1.2.0/retain_replay_same.json";

/** `hindsight.recallCooldownMs`, spread so that a config type without the field still accepts it. */
const RECALL_COOLDOWN = { recallCooldownMs: 60_000 };

export const makeConfig = (overrides: Partial<HindsightConfig> = {}): HindsightConfig => ({
	hindsightApiUrl: "http://localhost:8888",
	hindsightApiToken: null,
	bankId: null,
	bankIdPrefix: "",
	scoping: "global",
	globalScope: false,
	bankMission: "",
	retainMission: null,
	autoRecall: false,
	autoRetain: true,
	retainMode: "last-turn",
	retainEveryNTurns: 1,
	retainOverlapTurns: 0,
	retainContext: "omp",
	recallBudget: "mid",
	recallMaxTokens: 1024,
	recallTypes: [],
	recallContextTurns: 1,
	recallMaxQueryChars: 800,
	recallPromptPreamble: "preamble",
	debug: false,
	requestTimeoutMs: 30_000,
	reflectTimeoutMs: 30_000,
	recallTimeoutMs: 30_000,
	retainTimeoutMs: 30_000,
	mentalModelsEnabled: false,
	mentalModelAutoSeed: false,
	mentalModelMaxRenderChars: 16_000,
	...RECALL_COOLDOWN,
	...overrides,
});

/** Isolated settings configured for append mode; a setting or a value the registry does not accept is left out, so the config takes its default. */
export function appendSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const requested: Record<string, unknown> = {
		"memory.backend": "hindsight",
		"hindsight.apiUrl": "http://localhost:8888",
		"hindsight.scoping": "global",
		"hindsight.autoRecall": false,
		"hindsight.autoRetain": true,
		"hindsight.retainMode": "append",
		"hindsight.retainEveryNTurns": 1,
		"hindsight.retainOverlapTurns": 0,
		"hindsight.retainContext": "omp",
		"hindsight.recallBudget": "mid",
		"hindsight.recallMaxTokens": 1024,
		"hindsight.recallTypes": [],
		"hindsight.recallContextTurns": 1,
		"hindsight.recallMaxQueryChars": 800,
		"hindsight.mentalModelsEnabled": false,
		"hindsight.mentalModelAutoSeed": false,
		...overrides,
	};
	// Settings.isolated throws on a key or a value the registry does not accept: leave it out, so
	// loadHindsightConfig falls back to its default (e.g. full-session) and a test on a tree whose
	// registry lacks the setting fails on an assertion, not on its setup.
	const accepted: Record<string, unknown> = {};
	for (const [id, value] of Object.entries(requested)) {
		const setting = lookupSetting(id);
		if (!setting || !setting.accepts(value)) continue;
		accepted[id] = value;
	}
	return Settings.isolated(accepted);
}

/** Resolved Hindsight config loaded through {@link loadHindsightConfig} and {@link Settings.isolated}. */
export function appendConfig(overrides: Readonly<Record<string, unknown>> = {}): HindsightConfig {
	return loadHindsightConfig(appendSettings(overrides));
}

/** The custom entry a retain appends after the bank answers. */
export const RETAIN_MARKER = "hindsight_retain";
/** The custom entry a retain appends before it sends: the window it is about to send. */
export const RETAIN_PENDING = "hindsight_retain_pending";
/** The custom entry an append-mode retain appends after the bank answers. */
export const APPEND_MARKER = "hindsight_append";
/** The custom entry an append-mode retain appends before it sends: the claim for one write. */
export const APPEND_PENDING = "hindsight_append_pending";

/** Matches a UUID string (any version/variant). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Matches an append-mode document id: `<header id>-a-<32 hex>`. */
export const APPEND_DOC_ID_RE = /^(.+)-a-([0-9a-f]{32})$/;
/** The instant each test of a block with the controlled clock starts at. */
export const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
/** Whether the harness moves the clock on before a call that can start a retain; off in a test that sets the clock itself. */
let clockTicks = true;

export function startClock(): void {
	clockTicks = true;
	setSystemTime(new Date(T0));
}

export function stopClock(): void {
	clockTicks = true;
	setSystemTime();
}

/** The test sets the clock itself: the harness no longer moves it on, until the next {@link startClock} or {@link stopClock}. */
export function stopTicking(): void {
	clockTicks = false;
}

/**
 * One second on, before each call that can start a retain, so each send reads its own
 * millisecond: a document id built from the clock alone would otherwise repeat in a test.
 */
function tick(): void {
	if (clockTicks) setSystemTime(new Date(Date.now() + 1000));
}

/** One entity attached to a retain item. */
export interface BankEntity {
	text: string;
	type: string;
}

/** Retain options with the append mode's fields, typed here so the harness loads on a tree whose `RetainOptions` lacks them. */
type ExtendedRetainOptions = RetainOptions & {
	operationId?: string;
	entities?: BankEntity[];
};

/** Recall options with `include`, typed here so the harness loads on a tree whose `RecallOptions` lacks it. */
type ExtendedRecallOptions = RecallOptions & {
	include?: {
		source_facts?: { max_tokens?: number };
		[key: string]: unknown;
	};
};

/** One `retain` call as the bank received it. */
export interface BankRequest {
	seq: number;
	bankId: string;
	documentId?: string;
	transcript: string;
	content: string;
	context?: string;
	timestamp?: Date | string;
	updateMode?: UpdateMode;
	operationId?: string;
	async?: boolean;
	tags?: string[];
	metadata?: Record<string, string>;
	entities?: BankEntity[];
}

/** One `recall` call as the bank received it. */
export interface BankRecallRequest {
	seq: number;
	bankId: string;
	query: string;
	types?: string[];
	maxTokens?: number;
	budget?: string;
	tags?: string[];
	tagsMatch?: string;
	include?: {
		source_facts?: { max_tokens?: number };
		[key: string]: unknown;
	};
}

/** State of a tracked async operation in {@link FakeBank}. */
export type BankOperationState = "pending" | "processing" | "completed" | "failed" | "cancelled";

/** One logged `getOperation` call. */
export interface BankOperationRead {
	seq: number;
	bankId: string;
	operationId: string;
	status: BankOperationState | "not_found";
}

/** One logged `getBankConfig` call. */
export interface BankConfigRead {
	seq: number;
	bankId: string;
	status: number;
	storeDocumentText?: boolean;
}

/** One logged `createBank` call. */
export interface BankCreateCall {
	seq: number;
	bankId: string;
}

/** Source fact returned inside `RecallResponse.source_facts`. */
export interface FakeSourceFact {
	id: string;
	text: string;
	type?: string | null;
	mentioned_at?: string | null;
	document_id?: string | null;
	metadata?: Record<string, unknown> | null;
	[key: string]: unknown;
}

/** Recall answer configured on {@link FakeBank.recallResponse}. */
export interface FakeRecallAnswer {
	results: (RecallResult & {
		metadata?: Record<string, unknown> | null;
		source_fact_ids?: string[] | null;
	})[];
	source_facts?: Record<string, FakeSourceFact> | null;
	source_facts_truncated?: boolean;
}

/** What the bank does with a held call before it waits: keep the document, or lose it. */
export type HoldMode = "store-and-hold" | "drop-and-hold";

/** What the bank does with one coming retain call. */
export type NextMode = HoldMode | "answer" | "fail-later" | "pending-retry" | `status:${number}`;

/**
 * A retain call that {@link FakeBank.next} names: held until it is released (a test that models
 * a stop never releases it), or refused at once.
 */
export interface HeldCall {
	/** Resolves when the call arrives. */
	readonly received: Promise<void>;
	/** The call, once it arrived. */
	readonly request: BankRequest | undefined;
	/** Answers this call alone. */
	release(): void;
}

export class HeldRetain implements HeldCall {
	request: BankRequest | undefined;
	readonly #arrival = Promise.withResolvers<void>();
	readonly #gate = Promise.withResolvers<void>();

	/** `status`: the HTTP status the bank refuses this call with, at once; undefined for a held call. */
	constructor(
		readonly mode: NextMode,
		readonly stores: boolean,
		readonly holds: boolean,
		readonly status?: number,
	) {}

	get received(): Promise<void> {
		return this.#arrival.promise;
	}

	release(): void {
		this.#gate.resolve();
	}

	/** The call arrived: records it and resolves {@link received}. */
	arrive(request: BankRequest): void {
		this.request = request;
		this.#arrival.resolve();
	}

	/** The call arrived: resolves {@link received}, then waits for {@link release}. */
	hold(request: BankRequest): Promise<void> {
		this.arrive(request);
		return this.#gate.promise;
	}
}

interface TrackedOperation {
	id: string;
	bankId: string;
	status: BankOperationState;
	request: BankRequest;
	applied: boolean;
}

/**
 * The bank: logs each retain call on arrival, stores its transcript under its document id (a
 * second store under one id replaces the first unless `update_mode: append` adds to it, as
 * Hindsight 1.2.0 does), tracks async operations (replay, 409 conflict, fail-later, pending-retry),
 * serves bank config and recall source facts from the captured Hindsight 1.2.0 fixtures, and can
 * fail, hold or refuse calls as {@link next} says.
 */
export class FakeBank extends HindsightApi {
	/** Each answered retain, after its gate. */
	retains: { transcript: string; options?: RetainOptions }[] = [];
	/** Each retain call, logged on arrival: before its gate and before its outcome. */
	readonly requests: BankRequest[] = [];
	/** Each `recall` call, logged on arrival. */
	readonly recallRequests: BankRecallRequest[] = [];
	/** Each `getOperation` call, logged on arrival. */
	readonly operationReads: BankOperationRead[] = [];
	/** Each `getBankConfig` call, logged on arrival. */
	readonly bankConfigReads: BankConfigRead[] = [];
	/** Each `createBank` call, logged on arrival. */
	readonly bankCreates: BankCreateCall[] = [];
	/** The last transcript stored under each document id, in the order the ids were first stored. */
	readonly documents = new Map<string, string>();
	/** The metadata of the last store under each document id. */
	readonly documentMetadata = new Map<string, Record<string, string> | undefined>();
	/** The entities of the last store under each document id. */
	readonly documentEntities = new Map<string, BankEntity[] | undefined>();
	/** Default resolved `config.store_document_text` for banks without a per-bank override. */
	storeDocumentText = true;
	/** Configured answer for {@link recall}. */
	recallResponse: FakeRecallAnswer | undefined;
	/** Awaited at the start of each retain call. */
	onRequest: ((request: BankRequest) => void | Promise<void>) | undefined;
	/** When set, any retain call for which this returns an HTTP status throws {@link HindsightError} with it. */
	refuseStatus: ((request: BankRequest) => number | undefined) | undefined;
	failing = false;
	blocking = false;
	inFlight = 0;
	maxInFlight = 0;
	#gates: PromiseWithResolvers<void>[] = [];
	readonly #holds: HeldRetain[] = [];
	#nextHold = 0;
	#seq = 0;
	readonly #createdBanks = new Set<string>();
	readonly #storeDocumentTextByBank = new Map<string, boolean>();
	readonly #operations = new Map<string, TrackedOperation>();

	constructor() {
		super({ baseUrl: "http://localhost" });
		// Set `getOperation` and `getBankConfig` on the instance, so `FakeBank` type-checks under
		// `noImplicitOverride` whether or not its `HindsightApi` declares them.
		Reflect.set(this, "getOperation", (bankId: string, operationId: string) =>
			this.#getOperation(bankId, operationId),
		);
		Reflect.set(this, "getBankConfig", (bankId: string) => this.#getBankConfig(bankId));
	}

	override async createBank(bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		this.bankCreates.push({ seq: ++this.#seq, bankId });
		this.#createdBanks.add(bankId);
		return { ...bankCreateAlphaFixture.response, bank_id: bankId, name: bankId };
	}

	override async retain(bankId: string, transcript: string, options?: RetainOptions): Promise<RetainResponse> {
		const ext = options as ExtendedRetainOptions | undefined;
		const request: BankRequest = {
			seq: ++this.#seq,
			bankId,
			documentId: options?.documentId,
			transcript,
			content: transcript,
			context: options?.context,
			timestamp: options?.timestamp,
			updateMode: options?.updateMode,
			operationId: ext?.operationId,
			async: options?.async,
			tags: options?.tags,
			metadata: options?.metadata,
			entities: ext?.entities,
		};
		this.requests.push(request);
		await this.onRequest?.(request);
		if (this.failing) throw new Error("bank unavailable");
		const hold = this.#holds.at(this.#nextHold);
		if (hold) this.#nextHold++;
		if (hold?.status !== undefined) {
			hold.arrive(request);
			if (hold.status === 409) {
				const detail = retainConflictOtherBankFixture.response.detail.replace(
					"11111111-1111-4111-8111-111111111111",
					request.operationId ?? "unknown",
				);
				throw new HindsightError(detail, retainConflictOtherBankFixture.status);
			}
			throw new HindsightError(`retain failed: HTTP ${hold.status}`, hold.status);
		}
		const refusedStatus = this.refuseStatus?.(request);
		if (refusedStatus !== undefined) {
			hold?.arrive(request);
			throw new HindsightError(`retain failed: HTTP ${refusedStatus}`, refusedStatus);
		}
		// Hindsight 1.2.0 validates `update_mode: append` against `store_document_text` before any replay lookup.
		if (request.updateMode === "append" && !this.getStoreDocumentText(bankId)) {
			hold?.arrive(request);
			throw new HindsightError(retainAppendNoText400Fixture.response.detail, retainAppendNoText400Fixture.status);
		}
		// Async operation replay / cross-bank 409 check (sync requests ignore `operation_id`).
		if (request.async === true && request.operationId !== undefined) {
			const existing = this.#operations.get(request.operationId);
			if (existing) {
				if (existing.bankId !== bankId) {
					hold?.arrive(request);
					const detail = retainConflictOtherBankFixture.response.detail.replace(
						"11111111-1111-4111-8111-111111111111",
						request.operationId,
					);
					throw new HindsightError(detail, retainConflictOtherBankFixture.status);
				}
				this.inFlight++;
				this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
				try {
					if (hold?.holds) {
						await hold.hold(request);
					} else {
						hold?.arrive(request);
						if (this.blocking && hold?.mode !== "answer") {
							const gate = Promise.withResolvers<void>();
							this.#gates.push(gate);
							await gate.promise;
						}
					}
					this.retains.push({ transcript, options });
					return {
						...retainReplaySameFixture.response,
						bank_id: bankId,
						items_count: 1,
						async: true,
						operation_id: request.operationId,
					};
				} finally {
					this.inFlight--;
				}
			}
		}
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			const trackOp = (status: BankOperationState, applied: boolean) => {
				if (request.async === true && request.operationId !== undefined) {
					this.#operations.set(request.operationId, {
						id: request.operationId,
						bankId,
						status,
						request,
						applied,
					});
				}
			};
			if (hold?.mode === "fail-later" || hold?.mode === "pending-retry") {
				trackOp("pending", false);
				if (hold.holds) {
					await hold.hold(request);
				} else {
					hold.arrive(request);
				}
			} else if (hold?.holds) {
				if (hold.stores) {
					this.#keep(request);
					trackOp("completed", true);
				}
				await hold.hold(request);
			} else {
				hold?.arrive(request);
				if (this.blocking && hold?.mode !== "answer") {
					const gate = Promise.withResolvers<void>();
					this.#gates.push(gate);
					await gate.promise;
				}
				this.#keep(request);
				trackOp("completed", true);
			}
			this.retains.push({ transcript, options });
			if (request.async === true && request.operationId !== undefined) {
				return {
					...retainAsyncAnswerFixture.response,
					bank_id: bankId,
					items_count: 1,
					async: true,
					operation_id: request.operationId,
				};
			}
			return {};
		} finally {
			this.inFlight--;
		}
	}

	override async recall(bankId: string, query: string, options?: RecallOptions): Promise<RecallResponse> {
		const ext = options as ExtendedRecallOptions | undefined;
		const request: BankRecallRequest = {
			seq: ++this.#seq,
			bankId,
			query,
			types: options?.types,
			maxTokens: options?.maxTokens,
			budget: options?.budget,
			tags: options?.tags,
			tagsMatch: options?.tagsMatch,
			include: ext?.include,
		};
		this.recallRequests.push(request);
		if (!this.recallResponse) {
			return {
				...recallSourceFactsFixture.response,
				results: [],
				source_facts: null,
				source_facts_truncated: false,
			};
		}
		const wantsSourceFacts = Boolean(ext?.include && "source_facts" in ext.include && ext.include.source_facts);
		if (!wantsSourceFacts) {
			return {
				...recallSourceFactsFixture.response,
				results: this.recallResponse.results,
				source_facts: null,
				source_facts_truncated: false,
			};
		}
		const maxTokens = ext?.include?.source_facts?.max_tokens ?? 4096;
		let sourceFacts = this.recallResponse.source_facts ?? null;
		let truncated = this.recallResponse.source_facts_truncated ?? false;
		if (!truncated && maxTokens !== -1 && sourceFacts) {
			const kept: Record<string, FakeSourceFact> = {};
			let usedTokens = 0;
			for (const [id, fact] of Object.entries(sourceFacts)) {
				const tokens = Math.max(1, Math.ceil((fact.text?.length ?? 0) / 4));
				if (usedTokens + tokens > maxTokens) {
					truncated = true;
					continue;
				}
				usedTokens += tokens;
				kept[id] = fact;
			}
			sourceFacts = Object.keys(kept).length > 0 ? kept : null;
		}
		const base = truncated ? recallSourceFactsTruncatedFixture.response : recallSourceFactsFixture.response;
		return {
			...base,
			results: this.recallResponse.results,
			source_facts: sourceFacts,
			source_facts_truncated: truncated,
		};
	}

	/**
	 * The coming retain calls, one for each `next`, are held or refused as `mode` says; each later
	 * call is answered. `status:<code>` throws the client's {@link HindsightError} with that
	 * `statusCode`, as the client does for that HTTP answer, and stores nothing. Pass `{ hold: true }`
	 * with `fail-later` or `pending-retry` to hold the answer after storing the pending operation.
	 */
	next(mode: NextMode, options?: { hold?: boolean }): HeldCall {
		const status = mode.startsWith("status:") ? Number(mode.slice("status:".length)) : undefined;
		const holds = mode === "store-and-hold" || mode === "drop-and-hold" || options?.hold === true;
		const hold = new HeldRetain(mode, mode === "store-and-hold", holds, status);
		this.#holds.push(hold);
		return hold;
	}

	/** Marks a stored operation `failed` without applying its text to the document. */
	failOperation(operationId: string): void {
		const op = this.#operations.get(operationId);
		if (!op) throw new Error(`FakeBank has no operation ${operationId}`);
		op.status = "failed";
	}

	/** Runs a `pending-retry` operation now, applying its item to the document after any later writes, and marks it `completed`. */
	runOperation(operationId: string): void {
		const op = this.#operations.get(operationId);
		if (!op) throw new Error(`FakeBank has no operation ${operationId}`);
		if (!op.applied) {
			this.#keep(op.request);
			op.applied = true;
		}
		op.status = "completed";
	}

	/** Whether the bank has recorded an async operation with `operationId`. */
	hasOperation(operationId: string): boolean {
		return this.#operations.has(operationId);
	}

	/** Sets per-bank `store_document_text`. */
	setBankStoreDocumentText(bankId: string, value: boolean): void {
		this.#storeDocumentTextByBank.set(bankId, value);
	}

	getStoreDocumentText(bankId: string): boolean {
		return this.#storeDocumentTextByBank.get(bankId) ?? this.storeDocumentText;
	}

	async #getOperation(bankId: string, operationId: string): Promise<Record<string, unknown>> {
		const op = this.#operations.get(operationId);
		if (!op || op.bankId !== bankId) {
			this.operationReads.push({ seq: ++this.#seq, bankId, operationId, status: "not_found" });
			return { ...operationNotFoundFixture.response, operation_id: operationId, id: operationId };
		}
		this.operationReads.push({ seq: ++this.#seq, bankId, operationId, status: op.status });
		if (op.status === "completed") {
			return { ...operationDoneFixture.response, operation_id: operationId, id: operationId, status: "completed" };
		}
		if (op.status === "pending" || op.status === "processing") {
			return { ...operationPendingFixture.response, operation_id: operationId, id: operationId, status: op.status };
		}
		return {
			...operationDoneFixture.response,
			operation_id: operationId,
			id: operationId,
			status: op.status,
			completed_at: null,
			error_message: op.status === "failed" ? "retain failed" : null,
		};
	}

	async #getBankConfig(bankId: string): Promise<Record<string, unknown>> {
		if (!this.#createdBanks.has(bankId)) {
			this.bankConfigReads.push({ seq: ++this.#seq, bankId, status: bankConfigUnknownFixture.status });
			const detail = bankConfigUnknownFixture.response.detail.replace("delta-unknown", bankId);
			throw new HindsightError(detail, bankConfigUnknownFixture.status);
		}
		const storeText = this.getStoreDocumentText(bankId);
		this.bankConfigReads.push({ seq: ++this.#seq, bankId, status: 200, storeDocumentText: storeText });
		const base = storeText ? bankConfigFixture.response : bankConfigNoTextFixture.response;
		return {
			...base,
			bank_id: bankId,
			config: { ...base.config, store_document_text: storeText },
			overrides: storeText ? {} : { store_document_text: false },
		};
	}

	/** Resolves when the next held call arrives (at once when every held call has). */
	get received(): Promise<void> {
		const hold = this.#holds.find(candidate => candidate.request === undefined) ?? this.#holds.at(-1);
		if (!hold) throw new Error("no retain is held");
		return hold.received;
	}

	/** Opens every gate: the blocked retains and every held call. */
	release(): void {
		for (const gate of this.#gates.splice(0)) gate.resolve();
		for (const hold of this.#holds) hold.release();
	}

	/** Stores `transcript` under `documentId`, replacing what that id held. */
	store(documentId: string, transcript: string, metadata?: Record<string, string>, entities?: BankEntity[]): void {
		this.documents.set(documentId, transcript);
		this.documentMetadata.set(documentId, metadata);
		this.documentEntities.set(documentId, entities);
	}

	/** The message texts of each retain, in order. */
	sent(): string[][] {
		return this.retains.map(retain => messageTexts(retain.transcript));
	}

	/** The message texts of each stored document, in the order its id was first stored. */
	documentTexts(): string[][] {
		return [...this.documents.values()].map(messageTexts);
	}

	#keep(request: BankRequest): void {
		const documentId = request.documentId ?? `no document id ${this.requests.indexOf(request)}`;
		if (request.updateMode === "append" && this.documents.has(documentId)) {
			const existing = this.documents.get(documentId) ?? "";
			const next = existing ? `${existing}\n${request.transcript}` : request.transcript;
			this.store(documentId, next, request.metadata, request.entities);
			return;
		}
		this.store(documentId, request.transcript, request.metadata, request.entities);
	}
}

/** The `[role: x]` blocks of a retained transcript, in order: each one's role and text, without its timestamp line. */
export function transcriptBlocks(transcript: string): { role: string; text: string }[] {
	const blocks: { role: string; text: string }[] = [];
	for (const match of transcript.matchAll(/\[role: (\w+)\]\n(?:\[timestamp: [^\]\n]*\]\n)?([\s\S]*?)\n\[\1:end\]/g)) {
		blocks.push({ role: match[1], text: match[2] });
	}
	return blocks;
}

/** The message texts a retained transcript holds (`[role: x]`, optional timestamp line, text, `[x:end]`). */
export function messageTexts(transcript: string): string[] {
	return transcriptBlocks(transcript).map(block => block.text);
}

/** An assistant message of `content` from the test model, which stopped for `stopReason`. */
export function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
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
		stopReason,
		timestamp: Date.now(),
	};
}

/** A transcript in the client's format, for a document a test puts in the bank by hand. */
export function transcriptOf(messages: [role: string, text: string][]): string {
	return messages.map(([role, text]) => `[role: ${role}]\n${text}\n[${role}:end]`).join("\n\n");
}

/** The state's `maybeRetainOnAgentEnd()`, the call its `agent_end` listener makes, where the state has one. */
interface AgentEndRetain {
	readonly sessionId: string;
	maybeRetainOnAgentEnd?(): Promise<void>;
}

/** Optional routing and settings overrides for {@link Process}. */
export interface ProcessOptions {
	bankId?: string;
	retainTags?: string[];
	recallTags?: string[];
	settings?: Settings;
}

/** One omp process's Hindsight state over `sessionManager`, with its listener on turn ends. */
export class Process {
	readonly state: HindsightSessionState;
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(
		readonly sessionManager: SessionManager,
		readonly bank: FakeBank,
		config: Partial<HindsightConfig> = {},
		options: ProcessOptions = {},
	) {
		const session = {
			sessionManager,
			settings: options.settings ?? Settings.isolated(),
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				this.#listeners.add(listener);
				return () => this.#listeners.delete(listener);
			},
			emitNotice: () => {},
		} as object as AgentSession;
		this.state = new HindsightSessionState({
			sessionId: sessionManager.getSessionId(),
			client: bank,
			bankId: options.bankId ?? "bank",
			retainTags: options.retainTags,
			recallTags: options.recallTags,
			config: makeConfig(config),
			session,
			banksSet: new Set<string>(),
		});
		// Tool retains are not under test; keep their queue off the bank.
		this.state.retainQueue.flush = async () => {};
		this.state.attachSessionListeners();
	}

	userTurn(text: string): void {
		this.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		this.reply(`reply to ${text}`);
	}

	/** A turn a notification card starts: a custom message, no user message, then the reply. */
	cardTurn(card: string): void {
		this.sessionManager.appendCustomMessageEntry("notification-card", card, true);
		this.reply(`reply to ${card}`);
	}

	reply(text: string): void {
		this.sessionManager.appendMessage(assistantMessage([{ type: "text", text }], "stop"));
	}

	/**
	 * The run's `agent_end`, and the retain it starts run to completion: the state's own
	 * agent-end retain where it has one, so a retain that awaits the session's flush has ended.
	 */
	async endTurn(): Promise<void> {
		tick();
		const state: AgentEndRetain = this.state;
		if (state.maybeRetainOnAgentEnd) {
			await state.maybeRetainOnAgentEnd();
			return;
		}
		this.#emitEnd();
		await settle();
	}

	/** The run's `agent_end` alone: the retain it starts goes on while the caller does not wait. */
	emitEnd(): void {
		tick();
		this.#emitEnd();
	}

	/** Waits for the retain in flight and the one queued behind it. */
	async retainsSettled(): Promise<void> {
		tick();
		const state: AgentEndRetain = this.state;
		if (state.maybeRetainOnAgentEnd) await state.maybeRetainOnAgentEnd();
		else await settle();
	}

	/** `/memory enqueue`. */
	enqueue(): Promise<void> {
		tick();
		return this.state.forceRetainCurrentSession();
	}

	/** What the session does on `/clear`: a new provider session id, reset counters, a reset boundary. */
	clear(providerSessionId: string): void {
		this.state.setSessionId(providerSessionId);
		this.state.resetConversationTracking();
		this.sessionManager.appendResetBoundary();
	}

	/** Ends the process: the session file is written and closed. */
	async exit(): Promise<void> {
		this.state.dispose();
		await this.sessionManager.flush();
		await this.sessionManager.close();
	}

	/** Ends the process as SIGTERM does while a retain is held: the held call is never answered. */
	async stop(): Promise<void> {
		this.state.dispose();
		await this.sessionManager.close();
	}

	#emitEnd(): void {
		for (const listener of this.#listeners) listener({ type: "agent_end", messages: [] });
	}
}

/**
 * Listeners start retains without exposing a promise; each `Bun.sleep(0)` drains every
 * microtask the fake bank chains, and five bound the wait.
 */
export async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Bun.sleep(0);
}

/** How long a test waits for a held call: a client that never makes it fails the test on an assertion. */
export const ARRIVAL_BOUND_MS = 2_000;

/**
 * Waits for `call` to arrive, bounded, so that a call that never comes fails the test on an
 * assertion. The bound is real time: the call comes from the state's own async work, which no
 * fake clock drives, and the test goes on as soon as the call arrives.
 */
export async function arrival(call: HeldCall, what: string): Promise<void> {
	const arrived = await Promise.race([call.received.then(() => true), Bun.sleep(ARRIVAL_BOUND_MS).then(() => false)]);
	expect(arrived ? what : `${what} never arrived`).toBe(what);
}

/** The request `call` held; the test waited for its {@link arrival} first. */
export function heldRequest(call: HeldCall): BankRequest {
	if (!call.request) throw new Error("the held retain never arrived");
	return call.request;
}

const dirs: TempDir[] = [];

/** After each test: restores every spy and timer and removes the test's temporary directories. */
export async function cleanUp(): Promise<void> {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) await dir.remove();
}
/** The id of the newest pending record of either mode (`hindsight_retain_pending` or `hindsight_append_pending`). */
export function newestAnyPendingId(entries: readonly StoredEntry[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (customData(entry, RETAIN_PENDING) !== undefined || customData(entry, APPEND_PENDING) !== undefined) {
			return entry.id;
		}
	}
	return undefined;
}

export function tempDir(): TempDir {
	const dir = TempDir.createSync("@hindsight-retain-position-");
	dirs.push(dir);
	return dir;
}

export function newSession(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.join("sessions"));
}

export async function reopen(dir: TempDir, sessionFile: string): Promise<SessionManager> {
	return SessionManager.open(sessionFile, dir.join("sessions"));
}

export function sessionFileOf(sessionManager: SessionManager): string {
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("session was not persisted");
	return file;
}

/** The store masking of a row, as a session with `secrets.maskSessionStore` on has it. */
export interface MaskedStore {
	/** Makes the masker of the row's writes a new one that holds `values` alone, as environment values. */
	hold(values: Record<string, string>): void;
	/** Masks the writes of `sessionManager`. */
	bind(sessionManager: SessionManager): void;
	/** `text` as the mask that {@link hold} built last masks it. */
	mask(text: string): string;
}

/**
 * Each masked write of the row takes its mask from the process masker, which a spy makes the
 * masker that {@link MaskedStore.hold} built last, as `sessionMaskedBy` in
 * `test/secrets/session-store-mask.test.ts` sets it up. `agentDir`, the row's directory and the
 * sessions' working directory, holds no secrets.yml, so the mask holds only the values the row gives.
 */
export function maskedStore(agentDir: string): MaskedStore {
	let masker: storeMask.SessionStoreMasker | undefined;
	const current = (): storeMask.SessionStoreMasker => {
		if (!masker) throw new Error("the row holds no mask yet");
		return masker;
	};
	vi.spyOn(storeMask, "processSessionStoreMasker").mockImplementation(current);
	return {
		hold(values) {
			masker = new storeMask.SessionStoreMasker({ env: () => values, agentDir });
		},
		bind(sessionManager) {
			sessionManager.setStoreMasking({ enabled: () => true, agentDir });
		},
		mask(text) {
			return current().snapshot(agentDir).maskText(text);
		},
	};
}

/** The messages of the user turn `question <n>`: the question and its reply. */
export function turn(n: string): string[] {
	return [`question ${n}`, `reply to question ${n}`];
}

/** Each of `messages` is in exactly one of the bank's documents, and the bank holds no other message. */
export function expectEachOnce(bank: FakeBank, messages: string[]): void {
	expect(bank.documentTexts().flat().sort()).toEqual([...messages].sort());
}

/** UTF-16 code units of `text`, the form in which a pending record keeps an id or a scope. */
export function codesOf(text: string): number[] {
	const codes: number[] = [];
	for (let index = 0; index < text.length; index++) codes.push(text.charCodeAt(index));
	return codes;
}

/**
 * A pending record's `data`, as the session file holds it. Its window's text is parts that a
 * resend joins (`transcriptParts`), so that no part reaches the session file's limit on one
 * stored string.
 */
export interface PendingRecord {
	version: number;
	scopeCodes: number[];
	firstEntryCodes: number[];
	lastEntryCodes: number[];
	transcriptParts: string[];
	documentTime: number;
	sourceTime: number;
	sessionIdCodes: number[];
}

function isCodes(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(code => typeof code === "number");
}

function isTexts(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(text => typeof text === "string");
}

export function isPendingRecord(data: unknown): data is PendingRecord {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		typeof data.version === "number" &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"firstEntryCodes" in data &&
		isCodes(data.firstEntryCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		"transcriptParts" in data &&
		isTexts(data.transcriptParts) &&
		"documentTime" in data &&
		typeof data.documentTime === "number" &&
		"sourceTime" in data &&
		typeof data.sourceTime === "number" &&
		"sessionIdCodes" in data &&
		isCodes(data.sessionIdCodes)
	);
}

/** The document id a pending record's numbers and code units give. */
export function documentIdOf(record: PendingRecord): string {
	return `${String.fromCharCode(...record.sessionIdCodes)}-r-${record.documentTime}`;
}

/** The `data` of `entry` when it is a custom entry of `customType`; undefined otherwise. */
export function customData(entry: unknown, customType: string): unknown {
	if (typeof entry !== "object" || entry === null) return undefined;
	if (!("type" in entry) || entry.type !== "custom") return undefined;
	if (!("customType" in entry) || entry.customType !== customType) return undefined;
	return "data" in entry ? entry.data : undefined;
}

/** The pending records among `entries`, in file order. */
export function pendingRecords(entries: readonly unknown[]): PendingRecord[] {
	return entries.flatMap(entry => {
		const data = customData(entry, RETAIN_PENDING);
		return isPendingRecord(data) ? [data] : [];
	});
}

/** The `documentTime` of a marker's or a record's `data`, if it has one. */
export function documentTimeOf(data: unknown): number | undefined {
	return typeof data === "object" && data !== null && "documentTime" in data && typeof data.documentTime === "number"
		? data.documentTime
		: undefined;
}

/** The number of markers the session holds. */
export function markersIn(sessionManager: SessionManager): number {
	return sessionManager.getEntries().filter(entry => customData(entry, RETAIN_MARKER) !== undefined).length;
}

/** The scope string of the newest marker the state wrote. */
export function markerScope(sessionManager: SessionManager): string {
	for (const entry of sessionManager.getEntries().reverse()) {
		const data = customData(entry, RETAIN_MARKER);
		if (typeof data === "object" && data !== null && "scope" in data && typeof data.scope === "string") {
			return data.scope;
		}
	}
	throw new Error("the session holds no marker");
}

/** The scope a state of {@link Process} with `config` retains to, built as the state's `#retainScope()` builds it. */
export function retainScope(config: Partial<HindsightConfig> = {}): string {
	return JSON.stringify(["hindsight", makeConfig(config).hindsightApiUrl, "bank", []]);
}

/** The number that ends a document id: `<session>-r-<n>` or `<session>-<n>`. */
export function documentNumber(documentId: string | undefined): number | undefined {
	const match = documentId === undefined ? null : /-(\d+)$/.exec(documentId);
	return match ? Number(match[1]) : undefined;
}

/** Whether `documentId` has the shape of a new window's id: `<session>-r-<number>`. */
export function isWindowId(sessionId: string, documentId: string | undefined): boolean {
	const prefix = `${sessionId}-r-`;
	return documentId !== undefined && documentId.startsWith(prefix) && /^\d+$/.test(documentId.slice(prefix.length));
}

/** Id of the message entry whose text is `text`. */
export function entryIdOf(sessionManager: SessionManager, text: string): string {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user" && message.content === text) return entry.id;
		if (message.role === "assistant" && message.content.some(block => block.type === "text" && block.text === text)) {
			return entry.id;
		}
	}
	throw new Error(`no message entry holds "${text}"`);
}

/** Changes the text of the reply `from` to `to` in place, under the same entry id, as a pass that rewrites entries does. */
export function rewriteReply(sessionManager: SessionManager, from: string, to: string): void {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const block of entry.message.content) {
			if (block.type === "text" && block.text === from) block.text = to;
		}
	}
}

/** The text of `file`, or "" when nothing wrote it yet. */
export async function textOf(file: string): Promise<string> {
	try {
		return await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) return "";
		throw err;
	}
}

/** The entries of a session file's text: one JSON value on each line. */
export function jsonLines(text: string): unknown[] {
	return text
		.split("\n")
		.filter(line => line.trim() !== "")
		.map((line): unknown => JSON.parse(line));
}

/** `question`'s turn, its retain held as `mode` says, then a stop: the bank received the call and never answers. */
export async function holdAndStop(
	omp: Process,
	question: string,
	mode: NextMode = "store-and-hold",
	options?: { hold?: boolean },
): Promise<{ request: BankRequest; file: string }> {
	const held = omp.bank.next(mode, options);
	omp.userTurn(question);
	omp.emitEnd();
	await arrival(held, `the retain of ${question}`);
	const file = sessionFileOf(omp.sessionManager);
	await omp.stop();
	return { request: heldRequest(held), file };
}

/** A failed assistant turn stored on `omp`'s branch: an empty reply that stopped at the length limit. Its entry id. */
export function failedTurn(omp: Process): string {
	omp.sessionManager.appendMessage(assistantMessage([{ type: "text", text: "" }], "length"));
	const entryId = omp.sessionManager.getLeafId();
	if (!entryId) throw new Error("the failed turn made no entry");
	return entryId;
}

/**
 * A recovery's durable drop of the stored turn `entryId`, which is not the branch's last entry: the
 * branch moves back past it and takes a copy of each row it held after it (`discardEntryDurably`).
 */
export async function dropTurn(omp: Process, entryId: string): Promise<void> {
	const branch = omp.sessionManager.getBranch();
	const at = branch.findIndex(entry => entry.id === entryId);
	if (at === -1) throw new Error(`the branch holds no entry ${entryId}`);
	await omp.sessionManager.discardEntryDurably(entryId, branch.slice(at + 1));
}

/** Another session in `dir`, with one answered turn, written and closed. Its own bank keeps it out of the test's. */
export async function otherSession(dir: TempDir, config: Partial<HindsightConfig> = {}): Promise<string> {
	const other = new Process(newSession(dir), new FakeBank(), config);
	other.userTurn("other question");
	await other.endTurn();
	const file = sessionFileOf(other.sessionManager);
	await other.exit();
	return file;
}

/** The next flush of `sessionManager` flushes, then switches it to `otherFile`: a session switch during that flush. */
export function switchDuringNextFlush(sessionManager: SessionManager, otherFile: string): void {
	const flush = sessionManager.flush.bind(sessionManager);
	vi.spyOn(sessionManager, "flush").mockImplementationOnce(async () => {
		await flush();
		await sessionManager.setSessionFile(otherFile);
	});
}

/** A session switch to `file`: flush, switch, and the state takes the session's id and resets its counters. */
export async function switchTo(omp: Process, file: string): Promise<void> {
	await omp.sessionManager.flush();
	await omp.sessionManager.setSessionFile(file);
	omp.state.setSessionId(omp.sessionManager.getSessionId());
	omp.state.resetConversationTracking();
}

/** The requests made while `sessionManager` points at `otherFile`. */
export function requestsWhileOn(bank: FakeBank, sessionManager: SessionManager, otherFile: string): BankRequest[] {
	const requests: BankRequest[] = [];
	bank.onRequest = request => {
		if (sessionManager.getSessionFile() === otherFile) requests.push(request);
	};
	return requests;
}

/** A session entry as a test reads it back: its id and its type. */
export interface StoredEntry {
	readonly id: string;
	readonly type: string;
}

/** The entries after the entry `id`, in file order. */
export function entriesAfter(entries: readonly StoredEntry[], id: string): StoredEntry[] {
	const index = entries.findIndex(entry => entry.id === id);
	if (index === -1) throw new Error(`the session holds no entry ${id}`);
	return entries.slice(index + 1);
}

/** The ids of the pending records among `entries`, whatever their data's shape. */
export function pendingEntryIds(entries: readonly StoredEntry[]): string[] {
	return entries.filter(entry => customData(entry, RETAIN_PENDING) !== undefined).map(entry => entry.id);
}

/** The scope a marker's `data` names, read as the client reads it: its code units where it has them, else its string. */
function scopeOf(data: object): string | undefined {
	if ("scopeCodes" in data && isCodes(data.scopeCodes)) return String.fromCharCode(...data.scopeCodes);
	return "scope" in data && typeof data.scope === "string" ? data.scope : undefined;
}

/** The entry a marker's `data` names, read as the client reads it: its code units where it has them, else its string. */
function namedEntryOf(data: object): string | undefined {
	if ("lastEntryCodes" in data && isCodes(data.lastEntryCodes)) return String.fromCharCode(...data.lastEntryCodes);
	return "lastEntryId" in data && typeof data.lastEntryId === "string" ? data.lastEntryId : undefined;
}

/** A marker by its scope and the entry it names, a pending record by its scope and its window's bounds, any other entry by its type. */
export type RetainView =
	| { marker: string | undefined; names: string | undefined }
	| { pending: string; first: string; last: string }
	| { entry: string };

/** What each of `entries` says about the retain position, its code units decoded. */
export function retainViews(entries: readonly StoredEntry[]): RetainView[] {
	return entries.map((entry): RetainView => {
		const marker = customData(entry, RETAIN_MARKER);
		if (typeof marker === "object" && marker !== null)
			return { marker: scopeOf(marker), names: namedEntryOf(marker) };
		const record = customData(entry, RETAIN_PENDING);
		if (isPendingRecord(record)) {
			return {
				pending: String.fromCharCode(...record.scopeCodes),
				first: String.fromCharCode(...record.firstEntryCodes),
				last: String.fromCharCode(...record.lastEntryCodes),
			};
		}
		return { entry: entry.type };
	});
}

/** How each marker among `entries` names its scope and its last entry, in both forms, as the file holds them. */
export function markerForms(
	entries: readonly StoredEntry[],
): Record<"scope" | "scopeCodes" | "lastEntryId" | "lastEntryCodes", unknown>[] {
	return entries.flatMap(entry => {
		const data = customData(entry, RETAIN_MARKER);
		if (typeof data !== "object" || data === null) return [];
		return [
			{
				scope: "scope" in data ? data.scope : undefined,
				scopeCodes: "scopeCodes" in data ? data.scopeCodes : undefined,
				lastEntryId: "lastEntryId" in data ? data.lastEntryId : undefined,
				lastEntryCodes: "lastEntryCodes" in data ? data.lastEntryCodes : undefined,
			},
		];
	});
}

/** `createBranchedSession(entryId)` on `omp`'s session manager, which makes the copy its current session, then `exit()`: the copy's file. */
export async function branchAt(omp: Process, entryId: string): Promise<string> {
	const copyFile = omp.sessionManager.createBranchedSession(entryId);
	if (!copyFile) throw new Error("the branch made no file");
	await omp.exit();
	return copyFile;
}

/** A process on a copy's file: what the copy held when it opened, and what it sent. */
export interface CopyTurn {
	/** The copy's file. */
	copyFile: string;
	/** The copy's entries when the process opened its file, before its turn. */
	copied: StoredEntry[];
	/** The requests the process made, in order. */
	fromCopy: BankRequest[];
	/** The session id the process sends under. */
	copySessionId: string;
}

/** A process on `copyFile`: `play`, the turn's end, then `exit()`. */
export async function onCopy(
	dir: TempDir,
	bank: FakeBank,
	copyFile: string,
	play: (omp: Process) => void,
	config: Partial<HindsightConfig> = {},
): Promise<CopyTurn> {
	const omp = new Process(await reopen(dir, copyFile), bank, config);
	const copied = omp.sessionManager.getEntries();
	const from = bank.requests.length;
	play(omp);
	await omp.endTurn();
	await omp.exit();
	return { copyFile, copied, fromCopy: bank.requests.slice(from), copySessionId: omp.state.sessionId };
}

/** The text of each message among `entries`, in order: a user message's text, an assistant message's text parts. */
export function messageTextsOf(entries: readonly SessionEntry[]): string[] {
	return entries.flatMap(entry => {
		if (entry.type !== "message") return [];
		const { message } = entry;
		if (message.role === "user") {
			if (typeof message.content === "string") return [message.content];
			return message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
		}
		if (message.role === "assistant")
			return message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
		return [];
	});
}
