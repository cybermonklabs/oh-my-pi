/**
 * Sessions for the tests of a resume that reads a session from its newest compaction on
 * (`SessionManager.open` → `#loadTranscriptTail`): generated through `SessionManager` on file storage, as the
 * design report's generator made them (about 3.9 KB per line, a compaction every 8 MB, the last one 300 KB before
 * the end, each keeping the entries of the last 100 KB), or with one entry of each kind a resume reads, branches,
 * several compactions, a cleared to-do and two credential pins. Ids and the clock are fixed while a fixture is
 * {@link deterministic}, so two runs of the same steps write the same entries.
 */
import { setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { withoutResumeRecord } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { CompactionEntry, FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SESSION_TAIL_FIRST_WINDOW_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { registerSessionReducer, type SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
} from "../helpers/anthropic-gateway";

/** Which way the next open of a session went, and what it gave. */
export type OpenPath = "partial" | "full";

/** The way the transcript loads counted since `before` went: the one load since must have taken one way. */
export function pathSince(before: { partial: number; full: number }): OpenPath | "none" | "several" {
	const partial = SessionManager.transcriptLoads.partial - before.partial;
	const full = SessionManager.transcriptLoads.full - before.full;
	if (partial + full > 1) return "several";
	return partial === 1 ? "partial" : full === 1 ? "full" : "none";
}

/** An `AgentSession` over the session at `file`, opened from `storage`, and the requests a mock provider receives. */
export interface OpenedSession {
	session: AgentSession;
	manager: SessionManager;
	path: OpenPath | "none" | "several";
	requests: MessagesRequest[];
	close(): Promise<void>;
}

/**
 * The gateway's models: claude-opus-5-5, which the replies of the generated sessions name, and claude-sonnet-4-6,
 * which their default model change selects.
 */
const GATEWAY_MODELS_YML = `${gatewayModelsYml()}      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}\n`;

/**
 * Open the session at `file` as a resume does (`SessionManager.open`, then `createAgentSession`, which restores the
 * model the session selects and runs the readers a session runs at open) from `storage`: file storage takes the
 * partial read where it can, {@link FullReadStorage} the full one. Every model request goes to a mock provider and
 * is kept.
 */
export async function openAgentSession(
	file: string,
	dir: string,
	storage: SessionStorage,
	options: Partial<CreateAgentSessionOptions> = {},
	reply: (turn: number) => Response = answer,
): Promise<OpenedSession> {
	await Bun.write(`${dir}/models.yml`, GATEWAY_MODELS_YML);
	const fetch = mockGatewayFetch(reply);
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, `${dir}/models.yml`);
	const before = { ...SessionManager.transcriptLoads };
	const manager =
		options.sessionManager ?? (await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true }));
	const path = options.sessionManager ? (manager.isHistoryLoaded() ? "full" : "partial") : pathSince(before);
	let session: AgentSession;
	try {
		({ session } = await createAgentSession({
			...gatewaySessionOptions({ path: () => dir }),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			toolNames: [],
			contextFiles: [],
			skills: [],
			preloadedExtensionPaths: RESUME_EXTENSIONS.map(file => ({ path: file, scope: "explicit" })),
			...options,
			// An explicitly undefined option still means the manager opened above, not a new SDK session.
			sessionManager: manager,
		}));
	} catch (error) {
		await manager.close();
		authStorage.close();
		fetch.restore();
		throw error;
	}
	return {
		session,
		manager,
		path,
		requests: fetch.requests,
		close: async () => {
			await session.dispose();
			authStorage.close();
			fetch.restore();
		},
	};
}

/** The fixed clock: 2026-11-01T00:00:00Z. */
export const FIXED_NOW = Date.UTC(2026, 10, 1);
const KiB = 1024;
const MiB = 1024 * KiB;

/** Actual installed modules are optional inputs, not replaced with neutral fixture extensions. */
export const RESUME_EXTENSIONS = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "").split(path.delimiter).filter(Boolean);

/** What a run reports of the plugins' rows where `OMP_TEST_RESUME_EXTENSIONS` names no plugin. */
export const PLUGIN_ROWS_SKIPPED =
	"OMP_TEST_RESUME_EXTENSIONS names no plugin: the rows of pi-envoy's and pi-legion's reducers are not checked";

/** Bind the same actual module declarations before building records that the SDK will admit later. */
export async function declareResumeExtensions(dir: string): Promise<void> {
	if (RESUME_EXTENSIONS.length === 0) return;
	const loaded = await loadExtensions(RESUME_EXTENSIONS, dir);
	if (loaded.errors.length > 0)
		throw new Error(`Resume fixture extension load failed: ${JSON.stringify(loaded.errors)}`);
}

/**
 * Fix the clock at {@link FIXED_NOW} and make `crypto.randomUUID` count from `from`, so entry ids are the same in
 * every run started after this call. A run on a session written under it starts past the session's ids
 * ({@link REOPEN_IDS}), or every id it tries is taken. Returns the undo.
 */
export function deterministic(from = 0): () => void {
	setSystemTime(new Date(FIXED_NOW));
	let next = from;
	const spy = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
		next++;
		return `00000000-0000-4000-8000-${next.toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
	});
	return () => {
		spy.mockRestore();
		setSystemTime();
	};
}

/** Where the ids of a run on a session generated under {@link deterministic} start: past every id it holds. */
export const REOPEN_IDS = 0x100000;

/** File storage that cannot read from an offset, so a resume of it reads every session whole, as memory storage. */
export class FullReadStorage extends FileSessionStorage {}
Object.defineProperty(FullReadStorage.prototype, "readChunks", { value: undefined });

/**
 * The session stored as `stored` with each compaction's resume record left out of its line. Opened whole, it has no
 * record a reducer can start from (`reducerResumeBase` passes over a compaction without a `resume`), so every reducer
 * read folds every entry from `init()`, and no bound applies: a full open, the reference a resume's answers must equal.
 * A whole open of the stored bytes themselves is not one: it starts each reducer from the newest record's bounded
 * state, so it gives what that record gives, a defect the record carries included. A line that is not a JSON object
 * stays as it is, since a full open skips it as malformed.
 */
export function withoutResumeRecords(stored: Uint8Array | string): string {
	const text = typeof stored === "string" ? stored : new TextDecoder().decode(stored);
	return text
		.split("\n")
		.map(line => {
			if (!line.startsWith("{") || !line.includes('"resume":')) return line;
			let entry: FileEntry;
			try {
				entry = JSON.parse(line) as FileEntry;
			} catch {
				return line;
			}
			if (entry.type !== "compaction") return line;
			const plain = withoutResumeRecord(entry);
			return plain === entry ? line : JSON.stringify(plain);
		})
		.join("\n");
}

/**
 * A full open of the session stored as `stored`, at `file` on memory storage, which claims no session id
 * ({@link withoutResumeRecords}): every entry read whole, no record admitted, no bound applied.
 */
export async function openFullReference(
	file: string,
	dir: string,
	stored: Uint8Array | string,
): Promise<SessionManager> {
	const storage = new MemorySessionStorage();
	await storage.writeText(file, withoutResumeRecords(stored));
	return SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
}

/** Usage whose cost is a binary fraction, so sums in any grouping are exact. */
export function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: input + 3,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

export function assistant(text: string, provider: string, model = "claude-opus-5-5"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: provider === "openai" ? "openai-responses" : "anthropic-messages",
		provider,
		model,
		usage: usage(10, 0.25),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

export function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

export function toolResult(toolName: string, details: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${toolName}-${Date.now()}`,
		toolName,
		content: [{ type: "text", text: `${toolName} done` }],
		isError: false,
		details,
		timestamp: Date.now(),
	};
}

/** Text of about `bytes` bytes, distinct per `n`. */
function filler(n: number, bytes: number): string {
	const word = `w${n} `;
	return word.repeat(Math.ceil(bytes / word.length)).slice(0, bytes);
}

/** A provider-native compaction an Anthropic model cannot replay (`canReplayRemoteCompaction`). */
export const OPENAI_NATIVE_COMPACTION = {
	openaiRemoteCompaction: {
		provider: "openai",
		replacementHistory: [{ type: "message", role: "user", content: [{ type: "input_text", text: "replayed" }] }],
		compactionItem: { type: "compaction", encrypted_content: "opaque" },
	},
};

/** A native Anthropic compaction that summarized every message: it keeps none (`firstKeptEntryId: ""`). */
export const ANTHROPIC_NATIVE_KEPT_NONE = {
	anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true },
};

/** A fixture extension's fold of its card numbers, separate from core history. */
export const FOLDED_CARD_TYPE = "test.resume-tail.folded-card";
export const foldedCardsReducer: SessionReducer<number[], number[]> = {
	id: "fixture.resume-tail.cards",
	version: 1,
	scope: "path",
	retains: "the card numbers written by this fixture",
	init: () => [],
	step(state, entry) {
		if (entry.type !== "custom_message" || entry.customType !== FOLDED_CARD_TYPE) return;
		const n = (entry.details as { n?: number } | undefined)?.n;
		if (typeof n === "number") state.push(n);
	},
	read: state => [...state],
	validate: (state): state is number[] => Array.isArray(state) && state.every(n => typeof n === "number"),
};

/** Declare the fixture's reducer before building or consuming its records. */
export function registerFoldedCards(): void {
	registerCarryRule(FOLDED_CARD_TYPE, "none");
	registerSessionReducer(foldedCardsReducer);
}

/** What {@link generateSession} wrote. */
export interface GeneratedSession {
	file: string;
	/** The compactions on the leaf's path, oldest first. */
	compactions: string[];
	/** The first entry the newest compaction keeps. */
	cut: string;
}

/**
 * A session of about `bytes` bytes at a new file under `dir`, written through `SessionManager` on file storage:
 * request and reply messages of about 3.9 KB each, a compaction every `every` bytes (8 MiB) and the last one
 * `lastBefore` bytes (300 KB) before the end, each keeping the entries of the last 100 KB. With `lastBefore`
 * undefined, no compaction comes after the first `every` bytes; with `every` undefined, there is none. With `manager`,
 * the session goes on from what that manager holds. `attach` gets the manager before it writes; what it returns runs
 * before each compaction.
 */
export async function generateSession(
	dir: string,
	bytes: number,
	options: {
		every?: number;
		lastBefore?: number;
		firstAt?: number;
		manager?: SessionManager;
		attach?: (manager: SessionManager) => () => Promise<void>;
	} = {},
): Promise<GeneratedSession> {
	await declareResumeExtensions(dir);
	const every = options.every;
	const lastBefore = options.lastBefore;
	const manager =
		options.manager ?? SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	const beforeCompaction = options.attach?.(manager);
	manager.appendModelChange("anthropic/claude-opus-5-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const storage = new FileSessionStorage();
	const size = () => storage.statSync(file).size;
	/** Ids of the messages with the size the file had before each. */
	const offsets: { id: string; at: number }[] = [];
	const compactions: string[] = [];
	let cut = "";
	let nextCompaction = options.firstAt ?? every;
	let last = false;
	const compact = () => {
		const at = size();
		const kept = offsets.findLast(entry => entry.at <= at - 100 * KiB) ?? offsets[0]!;
		cut = kept.id;
		compactions.push(manager.appendCompaction(`summary ${compactions.length + 1}`, undefined, kept.id, 1000));
	};
	for (let n = 0; size() < bytes; n++) {
		const at = size();
		const message = n % 2 === 0 ? user(filler(n, 3800)) : assistant(filler(n, 3700), "anthropic");
		offsets.push({ id: manager.appendMessage(message), at });
		if (nextCompaction !== undefined && size() >= nextCompaction) {
			if (beforeCompaction) await beforeCompaction();
			compact();
			nextCompaction = every === undefined ? undefined : nextCompaction + every;
		}
		if (!last && lastBefore !== undefined && size() >= bytes - lastBefore) {
			last = true;
			if (beforeCompaction) await beforeCompaction();
			compact();
			nextCompaction = undefined;
		}
	}
	await manager.close();
	return { file, compactions, cut };
}

/** With these a session's prompt lists the skills of the folders its plugins give at start-up, as a role's does. */
export const PROMPTED_OPTIONS: Partial<CreateAgentSessionOptions> = {
	toolNames: ["read"],
	mergeDiscoveredSkillPaths: true,
};

/** A {@link generateSession} that begins with a turn of a real session, which stores its prompt before every cut. */
export async function generatePromptedSession(
	dir: string,
	bytes: number,
	options: Pick<NonNullable<Parameters<typeof generateSession>[2]>, "every" | "lastBefore" | "attach">,
): Promise<GeneratedSession> {
	const storage = new FileSessionStorage();
	const created = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	created.appendModelChange("anthropic/claude-opus-5-5");
	const opened = await openAgentSession("", dir, storage, { ...PROMPTED_OPTIONS, sessionManager: created });
	try {
		const fail = (error: unknown) => {
			throw error instanceof Error ? error : new Error(JSON.stringify(error));
		};
		await initializeExtensions(opened.session, {
			reportSendError: (_action, error) => fail(error),
			reportRuntimeError: fail,
		});
		await opened.session.prompt("the first request");
	} finally {
		await opened.close();
	}
	const manager = await SessionManager.open(created.getSessionFile()!, dir, storage, { suppressBreadcrumb: true });
	return generateSession(dir, bytes, { ...options, manager });
}

/** Appends one entry of each kind a resume reads at the leaf, with `round` in their values; returns the request id. */
export function appendEveryKind(manager: SessionManager, round: number): string {
	const request = manager.appendMessage(user(`request ${round}`));
	manager.appendMessage(assistant(`answer ${round}`, "anthropic"));
	manager.appendModelUsage(
		{
			purpose: "title",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: usage(5, 0.5),
			stopReason: "stop",
		},
		{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
	);
	manager.appendThinkingLevelChange(round % 2 ? "high" : "low");
	manager.appendServiceTierChange({ openai: round % 2 ? "priority" : "flex" });
	manager.appendTtsrInjection([`rule-${round}`]);
	manager.appendModeChange(round % 2 ? "plan" : "none");
	manager.appendMessage(toolResult("todo", { op: "replace", phases: [{ name: `phase ${round}`, tasks: [] }] }));
	manager.appendMessage(toolResult("checkpoint", { startedAt: new Date(FIXED_NOW).toISOString() }));
	manager.appendCustomEntry("model-candidates", { selector: `candidates ${round}` });
	manager.appendCustomEntry("model_mention", {
		agent: `m${round}`,
		selector: `anthropic/claude-haiku-${round}`,
		name: `haiku ${round}`,
	});
	manager.appendCustomEntry("experimental_context_notes", { version: 1, text: `notes ${round}` });
	manager.appendCustomEntry("test.resume-tail.ext-state", { round });
	manager.appendCustomMessageEntry("test.resume-tail.note", `note ${round}`, true);
	manager.appendLabelChange(request, `label ${round}`);
	return request;
}

/** Appends request and reply messages of about 3.9 KB each until the file holds `bytes` more bytes. */
function pad(manager: SessionManager, file: string, bytes: number): string[] {
	const storage = new FileSessionStorage();
	const until = storage.statSync(file).size + bytes;
	const ids: string[] = [];
	for (let n = 0; storage.statSync(file).size < until; n++) {
		ids.push(manager.appendMessage(n % 2 === 0 ? user(filler(n, 3800)) : assistant(filler(n, 3700), "anthropic")));
	}
	return ids;
}

/** What {@link generateEveryKindSession} wrote. */
export interface EveryKindSession {
	file: string;
	/** A request before the newest compaction's cut, on the leaf's path. */
	olderRequest: string;
	/** The newest compaction. */
	newest: string;
}

/**
 * The newest compaction of a {@link generateEveryKindSession}: one that keeps the last 25 messages; an OpenAI-native
 * one an Anthropic model cannot replay (its context starts at the older compaction); an Anthropic-native one that
 * summarized every message and keeps none, after a turn that ended or inside a turn a stopped process cut off
 * after a tool result; and one that summarized every message through a replay-through entry while two more turns
 * were appended, which its context replays.
 */
export type NewestCompaction = "keeps" | "unreplayable" | "keeps-none-ended" | "keeps-none-cut-off" | "replay-through";

/**
 * A session of about 1.5 MB at a new file under `dir` with every entry kind a resume reads, a side branch, a
 * to-do set and then cleared, credential pins of two providers, and two compactions, the newest of the shape
 * `newest` names near the end. Write it while {@link deterministic}.
 */
export async function generateEveryKindSession(
	dir: string,
	options: { newest?: NewestCompaction } = {},
): Promise<EveryKindSession> {
	await declareResumeExtensions(dir);
	const shape = options.newest ?? "keeps";
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: ["read"] });
	// Only the explicit default selects Sonnet; subsequent replies infer Opus and the ephemeral fallback is ignored.
	// Dropping the model reducer's prefix state must therefore change the first provider request.
	manager.appendModelChange("anthropic/claude-sonnet-4-6");
	manager.appendModelChange("anthropic/claude-opus-5-5", "smol");
	manager.appendModelChange("anthropic/claude-opus-5-5", "fallback");
	manager.appendCredentialPin("openai", "openai-pin");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	await manager.setSessionName("Generated", "user");
	const olderRequest = appendEveryKind(manager, 1);
	const tip = manager.getLeafId()!;
	// A side branch, left.
	manager.branch(olderRequest);
	appendEveryKind(manager, 2);
	manager.branch(tip);
	manager.appendCredentialPin("anthropic", "anthropic-pin");
	manager.appendMessage(assistant("pinned", "anthropic"));
	const padded = pad(manager, file, 1000 * KiB);
	manager.appendCompaction("summary one", undefined, padded.at(-20)!, 1000);
	appendEveryKind(manager, 3);
	// A to-do cleared by the user: a resume restores an empty list.
	manager.appendCustomEntry("user_todo_edit", { phases: [] });
	// The extension reducer retains both card numbers independently of the core history.
	// The first card's later timestamp also exercises a backward timestamp between entries.
	setSystemTime(new Date(FIXED_NOW + 60 * 60_000));
	manager.appendCustomMessageEntry(FOLDED_CARD_TYPE, "card one", true, { n: 1 });
	setSystemTime(new Date(FIXED_NOW));
	manager.appendCustomMessageEntry(FOLDED_CARD_TYPE, "card two", true, { n: 2 });
	const kept = pad(manager, file, 300 * KiB);
	if (shape === "keeps" || shape === "unreplayable") {
		const newest = manager.appendCompaction("summary two", undefined, kept.at(-25)!, 1000, {
			preserveData: shape === "unreplayable" ? OPENAI_NATIVE_COMPACTION : undefined,
		});
		appendEveryKind(manager, 4);
		appendRewoundCheckpoint(manager);
		manager.appendMessage(user("the last request"));
		manager.appendMessage(assistant("the last answer", "anthropic"));
		await manager.close();
		return { file, olderRequest, newest };
	}
	appendEveryKind(manager, 4);
	appendRewoundCheckpoint(manager);
	manager.appendMessage(user("the last request"));
	let newest: string;
	if (shape === "replay-through") {
		const through = manager.appendMessage(assistant("the answer the native summary covers", "anthropic"));
		manager.appendMessage(user("a request appended while the compaction ran"));
		manager.appendMessage(assistant("an answer the native summary does not cover", "anthropic"));
		newest = manager.appendCompaction("native summary", undefined, "", 1000, {
			providerReplayThroughEntryId: through,
			preserveData: ANTHROPIC_NATIVE_KEPT_NONE,
		});
	} else {
		if (shape === "keeps-none-cut-off") {
			manager.appendMessage({
				...assistant("", "anthropic"),
				content: [{ type: "toolCall", id: "call-make", name: "bash", arguments: { command: "make" } }],
				stopReason: "toolUse",
			});
			manager.appendMessage({ ...toolResult("bash", undefined), toolCallId: "call-make" });
		} else {
			manager.appendMessage(assistant("the last answer", "anthropic"));
		}
		// An auto-compaction that summarized every message, then the pod stopped the process.
		newest = manager.appendCompaction("native summary", undefined, "", 1000, {
			preserveData: ANTHROPIC_NATIVE_KEPT_NONE,
		});
		manager.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(FIXED_NOW).toISOString(),
		});
	}
	await manager.close();
	return { file, olderRequest, newest };
}

/**
 * The newest checkpoint, rewound: a resume restores the completed rewind (a checkpoint left pending has the mock
 * provider's turns end in a rewind reminder forever).
 */
export function appendRewoundCheckpoint(manager: SessionManager): void {
	manager.appendCustomMessageEntry("rewind-report", "rewound\nReport:\ndone", false, {
		startedAt: new Date(FIXED_NOW).toISOString(),
		rewoundAt: new Date(FIXED_NOW + 60_000).toISOString(),
		report: "done",
	});
}

/** The session file's records from its header on (its title slot aside), each with the byte offset its line starts at. */
export async function recordsWithOffsets(file: string): Promise<{ entry: FileEntry; offset: number; line: string }[]> {
	const text = await Bun.file(file).text();
	const records: { entry: FileEntry; offset: number; line: string }[] = [];
	let offset = 0;
	for (const line of text.split("\n")) {
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		if (line.startsWith("{")) {
			const entry = JSON.parse(line) as FileEntry;
			if (records.length > 0 || entry.type === "session") records.push({ entry, offset, line });
		}
		offset += lineBytes;
	}
	return records;
}

export type OlderLineDamage = "inserted junk" | "overwritten record";

/** Damage an older line outside the head and suffix windows, without changing the compaction's record. */
export async function damageOlderLines(file: string, damage: OlderLineDamage): Promise<Uint8Array<ArrayBuffer>> {
	const records = await recordsWithOffsets(file);
	const bytes = await Bun.file(file).bytes();
	// The side branch's last label has no children. Removing it changes the tree but no main-branch parent.
	const target =
		damage === "overwritten record"
			? records.find(record => record.entry.type === "label" && record.entry.label === "label 2")
			: records.find(record => record.offset > 16 * KiB && record.offset < MiB / 2);
	if (!target || target.offset <= 4096 || target.offset >= bytes.length - SESSION_TAIL_FIRST_WINDOW_BYTES - 1) {
		throw new Error("The damaged line must lie outside the partial open's head and suffix windows");
	}
	let damaged: Uint8Array<ArrayBuffer>;
	if (damage === "inserted junk") {
		const junk = new TextEncoder().encode("not-json\n");
		damaged = new Uint8Array(bytes.length + junk.length);
		damaged.set(bytes.subarray(0, target.offset));
		damaged.set(junk, target.offset);
		damaged.set(bytes.subarray(target.offset), target.offset + junk.length);
	} else {
		damaged = bytes;
		damaged.fill(0x78, target.offset, target.offset + Buffer.byteLength(target.line, "utf8"));
	}
	await Bun.write(file, damaged);
	return damaged;
}

/** Rewrite the line of the compaction `id` in `file` with `change` applied to its entry. */
export async function rewriteCompaction(
	file: string,
	id: string,
	change: (compaction: CompactionEntry) => void,
): Promise<void> {
	const text = await Bun.file(file).text();
	const lines = text.split("\n").map(line => {
		if (!line.includes(`"id":"${id}"`)) return line;
		const entry = JSON.parse(line) as CompactionEntry;
		if (entry.type !== "compaction" || entry.id !== id) return line;
		change(entry);
		return JSON.stringify(entry);
	});
	await Bun.write(file, lines.join("\n"));
}

/** The entries of a session as their ids, parents and types: what an open adopts, without the bodies. */
export function shapeOf(entries: readonly SessionEntry[]): string[] {
	return entries.map(entry => `${entry.type}:${entry.id}<${entry.parentId}`);
}

export { KiB, MiB };
