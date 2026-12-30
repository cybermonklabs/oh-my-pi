import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import { type } from "@oh-my-pi/omptype";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	CredentialDisabledEvent,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	McpNotificationEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	persistRecall,
	recallBranchEntry,
	recallReducer,
	recallStateReader,
	type RecallState,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { readRpcPromptState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import * as promptBuilder from "@oh-my-pi/pi-coding-agent/system-prompt";
import {
	AppendOnlySystemPrompt,
	SYSTEM_PROMPT_CUSTOM_TYPE,
	systemPromptDigest,
} from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager, type SessionReducerBranchSnapshot } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	readStoredText,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	DEFERRED_PROMPT_RECALL_PAST_BOUND,
	promptRecordsReducer,
	readStoredPrompt,
	SessionTools,
} from "@oh-my-pi/pi-coding-agent/session/session-tools";
import {
	decodeReducerState,
	encodeReducerState,
	fullReadSessionReducer,
	pastReducerBound,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { storedPromptDigestOf } from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { isRecord, logger, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { ContextUsage } from "@oh-my-pi/pi-tui/status-line/types";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	installMemoryTranscript,
	MEMORY_STORES,
	memoryWindowStore,
	type MemoryWindowStore,
	type ReadCounts,
} from "../helpers/memory-window-store";
import { RELOAD_CALLS, reloadOverlay } from "../helpers/agent-session-setup";
import { answer, type MessagesRequest, textOf, withoutCacheControl } from "../helpers/anthropic-gateway";
import { COLLECT_DEADLINE_MS, collected, liveAfterGc } from "../helpers/gc";
import { readFromRecord } from "./reducer-readers";
import {
	assistant,
	deterministic,
	FullReadStorage,
	type OpenedSession,
	openAgentSession,
	openFullReference,
	REOPEN_IDS,
	rewriteCompaction,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { countSuffixReads, readFromCutInThisCase } from "../helpers/read-from-cut";

// Most cases here open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, and
// measure what that open reads, restores and sends against a full open's: each of them turns the cut open on for itself
// (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does, every open whole.

const ROLE = "You review the parser changes of this repository.";
const BODY = "x".repeat(4096);
const requireAllStores = process.env.OMP_TEST_MEMORY_REQUIRE_ALL_STORES === "1";
const cachedAnswer = (turn: number) => answer(turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" });
/**
 * The replies of a later process on a seeded session, numbered from `base`. The clock is fixed, so a reply whose id
 * and text repeat a stored one is that stored message to the persistence check (`sessionMessagePersistenceKey`), which
 * stores it no second time: each process that writes to the same file numbers its replies from its own base.
 */
const answerFrom = (base: number) => (turn: number) => cachedAnswer(base + turn);

/**
 * A digest as long as the stored one and different in every character. A stored digest is unpadded hex
 * (`systemPromptDigest`), 1-16 characters, so a fixed replacement outgrows a short one and the damaged line no
 * longer fits the original physical line.
 */
function otherDigest(data: unknown): string {
	const digest = isRecord(data) && typeof data.digest === "string" ? data.digest : "";
	return digest.replace(/./g, char => (char === "0" ? "1" : "0"));
}

/** Deliberately damaged responses of an exact-range reader; the fallback sees the real stored transcript. */
const DAMAGED_PROMPT_RANGES: Record<string, (entry: SessionEntry) => void> = {
	"another entry id": entry => {
		entry.id = "bad-id00";
	},
	"another stored digest": entry => {
		if (entry.type === "custom") entry.data = { ...(entry.data as object), digest: otherDigest(entry.data) };
	},
	"actual blocks disagree with the digest": entry => {
		if (entry.type === "custom") entry.data = { ...(entry.data as object), blocks: ["unchecked blocks"] };
	},
	"malformed prompt shape": entry => {
		if (entry.type === "custom") entry.data = { ...(entry.data as object), blocks: "not blocks" };
	},
};

function options(dir: TempDir, context: string): Partial<CreateAgentSessionOptions> {
	return {
		appendSystemPrompt: ROLE,
		contextFiles: [{ path: dir.join("AGENTS.md"), content: context }],
		toolNames: ["read"],
		settings: Settings.isolated({
			"providers.cacheRetention": "long",
			"compaction.enabled": false,
			"retry.enabled": false,
		}),
	};
}

/** A valid stored prompt, with no strong reference to its blocks escaping this frame. */
function appendStoredPrompt(manager: SessionManager, label: string) {
	const blocks = [`${label} ${BODY}`];
	const digest = systemPromptDigest(blocks);
	const id = manager.appendCustomEntry("system-prompt", {
		digest,
		blocks,
		toolNames: [],
		xdevNames: [],
		skills: [],
		operatorDigest: "another-build",
	});
	return { id, digest, blocks: new WeakRef(blocks) };
}

/** Records an append-only prompt, keeping only a weak reference to the stored entry's own blocks. */
function appendOnlyStoredPrompt(prompt: AppendOnlySystemPrompt, manager: SessionManager, model: Model) {
	const blocks = [`append-only prompt ${BODY}`];
	prompt.record(model, blocks, blocks);
	const entry = manager
		.getBranchFromCut()
		.findLast(item => item.type === "custom" && item.customType === SYSTEM_PROMPT_CUSTOM_TYPE);
	if (!entry || entry.type !== "custom" || !isRecord(entry.data) || !Array.isArray(entry.data.blocks)) {
		throw new Error("Expected the recorded append-only prompt blocks");
	}
	return { id: entry.id, blocks: new WeakRef(entry.data.blocks) };
}

/** Read the resume record's prompt through the live reducer cache, keeping only a weak reference to its blocks. */
async function weakResumedBlocks(manager: SessionManager, digest: string): Promise<WeakRef<object>> {
	const stored = await readStoredPrompt(manager, digest);
	if (!stored) throw new Error("Expected the resume record to serve the stored prompt");
	return new WeakRef(stored.blocks);
}

/**
 * A real provider-recorded prompt with its sole record before a compaction's cut. The file exceeds the partial-open
 * threshold. With `trim`, three later prompts make the original an older stored digest; a reply after the cut
 * returns to it without recording its blocks twice.
 */
async function seedPrompt(
	dir: TempDir,
	trim: boolean,
	inputs: Partial<CreateAgentSessionOptions> = {},
	startup?: StartupPromptHooks,
	recalls?: (manager: SessionManager, lastBlock: string) => void,
) {
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendModelChange("anthropic/claude-opus-5-5");
	const opened = await openAgentSession(
		"",
		dir.path(),
		new FileSessionStorage(),
		{ ...options(dir, "Build with make."), ...inputs, sessionManager: manager },
		cachedAnswer,
	);
	const hookManager = startup ? opened.session.extensionRunner?.createContext().sessionManager : undefined;
	try {
		if (startup) {
			if (!hookManager) throw new Error("Expected the declared startup extension");
			startupPromptHooks.set(hookManager, startup);
		}
		if (inputs.extensions)
			await initializeExtensions(opened.session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(JSON.stringify(error));
				},
			});
		await opened.session.prompt("first");
		await opened.session.prompt("second");
		const digest = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
		if (!digest) throw new Error("Expected the provider-recorded prompt digest");
		const source = manager.getBranchView().find(entry => storedPromptDigestOf(entry) === digest);
		if (!source) throw new Error("Expected the prompt's source record");
		if (recalls) {
			const lastBlock = manager.readReducer(promptRecordsReducer, digest).storedPrompt?.blocks.at(-1);
			if (lastBlock === undefined) throw new Error("Expected the stored prompt's last block");
			recalls(manager, lastBlock);
		}
		if (trim) {
			for (let index = 0; index < 3; index++) {
				const newer = appendStoredPrompt(manager, `newer-${index}`);
				manager.appendCustomEntry("system-prompt-digest", newer.digest);
			}
		}
		// As in the resume-record fixtures: enough stored turns to force a real suffix/record open, not a full read.
		for (let index = 0; index < 160; index++) {
			manager.appendMessage(user(`old question ${index} ${BODY}`));
			manager.appendMessage(assistant(`old answer ${index} ${BODY}`, "anthropic"));
		}
		const keep = manager.appendMessage(user("keep this request"));
		const compaction = manager.appendCompaction("summary of the earlier turns", undefined, keep, 1000);
		opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
		await opened.session.prompt("after the compaction");
		await manager.flush();
		expect(isColdEntry(source)).toBe(true);
		expect(manager.getBranchView().filter(entry => storedPromptDigestOf(entry) === digest)).toHaveLength(1);
		expect(readFromRecord(manager, compaction, promptRecordsReducer, { record: digest }).storedPromptRecord?.id).toBe(
			source.id,
		);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		return {
			file,
			digest,
			compaction,
			sourceId: source.id,
			system: withoutCacheControl(opened.requests.at(-1)?.system),
		};
	} finally {
		if (hookManager) startupPromptHooks.delete(hookManager);
		await opened.close();
	}
}

/** The gateway's model that binds no thinking to the prompt: the session stores and restores no prompt for it. */
const UNBOUND_MODEL = "claude-sonnet-4-6";
/** The gateway's model that binds its thinking to the prompt: the session stores and restores a prompt for it. */
const BOUND_MODEL = "claude-opus-5-5";
/** What the record can locate without reading a stored body, for old and recent prompts alike. */
type PromptAnswer = "range" | "none";

function promptAnswer(manager: SessionManager, compaction: string, digest: string): PromptAnswer {
	return readFromRecord(manager, compaction, promptRecordsReducer, { record: digest }).storedPromptRecord
		? "range"
		: "none";
}

/** The prompts a session {@link seedPrompts} writes records before a compaction's cut. */
interface PromptsShape {
	/** The model the session's replies are under. */
	model: string;
	/** How many prompts of another build the session stores before its reply's own prompt. */
	before: number;
	/** How many it stores after it, each recorded as the newest prompt. */
	after: number;
	/** Whether a reply after the cut is sent with the reply's own prompt again. */
	replyAfterCut: boolean;
	/** The model the session selects last, with no reply under it. */
	lastModel?: string;
}

/**
 * A session of `shape` whose reply was sent with a prompt of its own build: under {@link BOUND_MODEL} that prompt is
 * stored, under {@link UNBOUND_MODEL} only its digest is recorded. The file exceeds the partial-open threshold. Written
 * while {@link deterministic}; gives the reply's own digest, the newest digest the session records, and what the
 * compaction's record answers for them and for the first prompt of another build.
 */
async function seedPrompts(
	dir: TempDir,
	shape: PromptsShape,
	inputs: Partial<CreateAgentSessionOptions> = {},
	startup?: StartupPromptHooks,
) {
	const undo = deterministic();
	try {
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		manager.appendModelChange(`anthropic/${shape.model}`);
		const others: string[] = [];
		const storeOther = () => {
			const stored = appendStoredPrompt(manager, `other-${others.length}`);
			manager.appendCustomEntry("system-prompt-digest", stored.digest);
			others.push(stored.digest);
		};
		for (let index = 0; index < shape.before; index++) storeOther();
		const opened = await openAgentSession(
			"",
			dir.path(),
			new FileSessionStorage(),
			{ ...options(dir, "Build with make."), ...inputs, sessionManager: manager },
			cachedAnswer,
		);
		const hookManager = startup ? opened.session.extensionRunner?.createContext().sessionManager : undefined;
		try {
			if (startup) {
				if (!hookManager) throw new Error("Expected the declared startup extension");
				startupPromptHooks.set(hookManager, startup);
			}
			if (inputs.extensions) {
				await initializeExtensions(opened.session, {
					reportSendError: (_action, error) => {
						throw error;
					},
					reportRuntimeError: error => {
						throw new Error(JSON.stringify(error));
					},
				});
			}
			await opened.session.prompt("first");
			const own = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
			if (!own || others.includes(own)) throw new Error("Expected the digest of the reply's own prompt");
			for (let index = 0; index < shape.after; index++) storeOther();
			for (let index = 0; index < 160; index++) {
				manager.appendMessage(user(`old question ${index} ${BODY}`));
				manager.appendMessage(assistant(`old answer ${index} ${BODY}`, "anthropic", shape.model));
			}
			const keep = manager.appendMessage(user("keep this request"));
			const compaction = manager.appendCompaction("summary of the earlier turns", undefined, keep, 1000);
			opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
			if (shape.replyAfterCut) await opened.session.prompt("after the compaction");
			if (shape.lastModel) manager.appendModelChange(`anthropic/${shape.lastModel}`);
			await manager.flush();
			const recorded = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
			if (!recorded) throw new Error("Expected a recorded prompt digest");
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return {
				file,
				own,
				recorded,
				answers: {
					own: promptAnswer(manager, compaction, own),
					recorded: promptAnswer(manager, compaction, recorded),
					other: promptAnswer(manager, compaction, others[0]!),
				},
			};
		} finally {
			if (hookManager) startupPromptHooks.delete(hookManager);
			await opened.close();
		}
	} finally {
		undo();
	}
}

/**
 * Runs `run` on the session `bytes` hold, written to `file` and opened from `storage` as a resume opens it (file
 * storage from its newest compaction on, {@link FullReadStorage} whole), on the clock it was written on, with the
 * fixture's prompt inputs and `inputs`. A SQL `store` reinstalls the bytes in its target before every run. The whole
 * open reads the bytes without their resume records ({@link withoutResumeRecords}), so no reader starts from a record.
 */
async function reopen(
	dir: TempDir,
	file: string,
	bytes: Uint8Array,
	storage: SessionStorage,
	run: (opened: OpenedSession) => Promise<void>,
	inputs: Partial<CreateAgentSessionOptions> = {},
	store?: MemoryWindowStore,
): Promise<void> {
	if (store) await installMemoryTranscript(store, bytes);
	else await Bun.write(file, storage instanceof FullReadStorage ? withoutResumeRecords(bytes) : bytes);
	const reset = deterministic(REOPEN_IDS);
	try {
		const opened = await openAgentSession(
			file,
			dir.path(),
			storage,
			{ ...options(dir, "Build with make."), ...inputs },
			answerFrom(2000),
		);
		try {
			await run(opened);
		} finally {
			await opened.close();
		}
	} finally {
		reset();
	}
}

/** Whether the newest message the branch holds from the newest compaction's cut on is a reply: one just stored. */
function endsWithReply(manager: SessionManager): boolean {
	const entry = manager.getBranchFromCut().findLast(candidate => candidate.type === "message");
	return entry?.type === "message" && entry.message.role === "assistant";
}

/** What a session file stores of its prompts, read by a full open of the file ({@link storedOutcome}). */
interface StoredOutcome {
	/** The newest prompt digest the branch records. */
	recorded: string | undefined;
	/** The digest of the prompt the branch stores for `recorded`. */
	stored: string | undefined;
	/** How many stored prompt records the branch holds. */
	storedPrompts: number;
}

async function storedOutcome(dir: TempDir, file: string, storage?: SessionStorage): Promise<StoredOutcome> {
	const transcript = storage ? (await readStoredText(storage, file)).text : await Bun.file(file).bytes();
	const manager = await openFullReference(file, dir.path(), transcript);
	try {
		const branch = manager.getBranchView();
		const recorded = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
		const stored = recorded ? manager.readReducer(promptRecordsReducer, recorded).storedPrompt : undefined;
		return {
			recorded,
			stored: stored?.digest,
			storedPrompts: branch.filter(entry => storedPromptDigestOf(entry) !== undefined).length,
		};
	} finally {
		await manager.close();
	}
}

/**
 * The newest reply's prompt and an older stored prompt. An unstored newest digest must answer "none", while every
 * stored digest remains range-addressable regardless of how many newer prompts the branch stores.
 */
const NEWEST_PROMPTS = [
	{
		name: "newest prompt unstored after three stored ones, under a model that binds no prompt",
		shape: { model: UNBOUND_MODEL, before: 3, after: 0, replyAfterCut: true },
		recorded: "none",
		other: "range",
	},
	{
		name: "newest prompt stored after three stored ones, under a model that binds its prompt",
		shape: { model: BOUND_MODEL, before: 3, after: 0, replyAfterCut: true },
		recorded: "range",
		other: "range",
	},
	{
		name: "newest prompt unstored after one stored one, under a model that binds no prompt",
		shape: { model: UNBOUND_MODEL, before: 1, after: 0, replyAfterCut: true },
		recorded: "none",
		other: "range",
	},
] as const;

afterEach(() => {
	vi.restoreAllMocks();
	setSystemTime();
});

describe("stored prompts after a resume-record partial open", () => {
	it("releases decoded record blocks and blocks whose loaded source later goes cold, without reading cold records to find a digest", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-prompt-cold-");
		const fixture = await seedPrompt(dir, false);
		const before = SessionManager.transcriptLoads.partial;
		const manager = await SessionManager.open(fixture.file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		expect(SessionManager.transcriptLoads.partial).toBe(before + 1);
		expect(manager.isHistoryLoaded()).toBe(false);
		try {
			const blocks = await weakResumedBlocks(manager, fixture.digest);
			expect(await collected(blocks, COLLECT_DEADLINE_MS)).toBe(true);
			// The live reducer cache remains reachable across collection and still answers from the record.
			expect((await readStoredPrompt(manager, fixture.digest))?.digest).toBe(fixture.digest);
		} catch (error) {
			await manager.close();
			throw error;
		}
		const opened = await openAgentSession(
			fixture.file,
			dir.path(),
			new FileSessionStorage(),
			{ ...options(dir, "Build with make."), sessionManager: manager },
			cachedAnswer,
		);
		try {
			expect(opened.path).toBe("partial");
			expect(manager.isHistoryLoaded()).toBe(false);
			const stored = appendStoredPrompt(manager, "loaded after the cut");
			manager.readReducer(promptRecordsReducer, undefined);
			await manager.flush();
			const keep = manager.appendMessage(user("keep the newest request"));
			manager.appendCompaction("summary after the partial open", undefined, keep, 1000);
			opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
			await manager.flush();
			expect(isColdEntry(manager.getEntry(stored.id)!)).toBe(true);
			expect(await collected(stored.blocks, COLLECT_DEADLINE_MS)).toBe(true);
			const reads = manager.coldStoreStats().materializations;
			expect(manager.readReducer(promptRecordsReducer, { record: stored.digest }).storedPromptRecord?.id).toBe(
				stored.id,
			);
			expect(manager.coldStoreStats().materializations).toBe(reads);
			expect(manager.isHistoryLoaded()).toBe(false);
		} finally {
			await opened.close();
		}
	}, 60_000);

	it("restores the sole pre-cut prompt lazily by range without loading history, and sends its original bytes", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-prompt-fence-");
		const fixture = await seedPrompt(dir, true);
		const before = SessionManager.transcriptLoads.partial;
		const manager = await SessionManager.open(fixture.file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		expect(SessionManager.transcriptLoads.partial).toBe(before + 1);
		expect(manager.isHistoryLoaded()).toBe(false);
		const loadHistory = vi.spyOn(manager, "loadHistory");
		expect(() => manager.readReducer(promptRecordsReducer, fixture.digest)).toThrow(SessionHistoryNotLoadedError);
		const opened = await openAgentSession(
			fixture.file,
			dir.path(),
			new FileSessionStorage(),
			{ ...options(dir, "Build with ninja."), sessionManager: manager },
			cachedAnswer,
		);
		try {
			expect(opened.path).toBe("partial");
			expect(manager.isHistoryLoaded()).toBe(false);
			expect(loadHistory).not.toHaveBeenCalled();
			await opened.session.prompt("resume after the fence");
			expect(withoutCacheControl(opened.requests[0]?.system)).toBe(fixture.system);
			expect(manager.isHistoryLoaded()).toBe(false);
			expect((await storedOutcome(dir, fixture.file)).storedPrompts).toBe(4);
		} finally {
			await opened.close();
		}
	}, 60_000);

	for (const [damage, damaged] of Object.entries(DAMAGED_PROMPT_RANGES)) {
		it(`uses one recorded integrity fallback for ${damage}, and sends a real full open's prompt`, async () => {
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-resume-prompt-damaged-");
			const fixture = await seedPrompt(dir, false);
			const storage = new FileSessionStorage();
			const opened = await openAgentSession(
				fixture.file,
				dir.path(),
				storage,
				options(dir, "Build with ninja."),
				cachedAnswer,
			);
			const original = storage.readBytesRange.bind(storage);
			const ranges = vi.spyOn(storage, "readBytesRange").mockImplementation(async (file, start, bytes) => {
				const raw = await original(file, start, bytes);
				const entry = JSON.parse(new TextDecoder().decode(raw)) as SessionEntry;
				damaged(entry);
				const body = JSON.stringify(entry);
				const length = Buffer.byteLength(body);
				if (length >= bytes) throw new Error("Damage must fit in the original physical line");
				return new TextEncoder().encode(`${body}${" ".repeat(bytes - length - 1)}\n`);
			});
			const warn = vi.spyOn(logger, "warn");
			const fallbacks = Object.values(SessionManager.historyFallbacks).reduce((sum, count) => sum + count, 0);
			try {
				await opened.session.prompt("resume after the refused range");
				expect(withoutCacheControl(opened.requests[0]?.system)).toBe(fixture.system);
				expect(opened.manager.isHistoryLoaded()).toBe(false);
				expect(ranges).toHaveBeenCalledTimes(1);
				expect(Object.values(SessionManager.historyFallbacks).reduce((sum, count) => sum + count, 0)).toBe(
					fallbacks + 1,
				);
				expect(
					warn.mock.calls.some(
						([message]) => message === "Session stored prompt first request window disagrees with transcript",
					),
				).toBe(true);
				await opened.session.applyPendingPrompt("later boundary");
				expect(ranges).toHaveBeenCalledTimes(1);
			} finally {
				await opened.close();
			}
		}, 60_000);
	}
});

describe("prompt records after a resume-record partial open", () => {
	for (const { name, shape, recorded, other } of NEWEST_PROMPTS) {
		it(`${name}: the partial open reads no history, and its first request equals a full open's`, async () => {
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-resume-prompt-preload-");
			const seed = await seedPrompts(dir, shape);
			expect(seed.answers.recorded).toBe(recorded);
			expect(seed.answers.other).toBe(other);
			const bytes = await Bun.file(seed.file).bytes();
			const answers: { system: string; messages: string }[] = [];
			for (const [storage, path] of [
				[new FileSessionStorage(), "partial"],
				[new FullReadStorage(), "full"],
			] as const) {
				await reopen(dir, seed.file, bytes, storage, async opened => {
					expect(opened.path).toBe(path);
					expect(opened.session.model?.id).toBe(shape.model);
					expect(opened.manager.isHistoryLoaded()).toBe(path === "full");
					await opened.session.prompt("resume");
					expect(endsWithReply(opened.manager)).toBe(true);
					expect(opened.manager.isHistoryLoaded()).toBe(path === "full");
					const [first] = opened.requests;
					if (!first) throw new Error("Expected the resumed session's first request");
					answers.push({
						system: withoutCacheControl(first.system),
						messages: withoutCacheControl(first.messages),
					});
				});
			}
			const [partial, full] = answers;
			expect(partial?.system).toBe(full?.system);
			expect(partial?.messages).toBe(full?.messages);
		}, 120_000);
	}

	it("an older stored prompt resumed under a non-restoring model adds no startup read, and the first request equals a full open's", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-prompt-skip-");
		const seed = await seedPrompts(dir, {
			model: BOUND_MODEL,
			before: 0,
			after: 3,
			replyAfterCut: true,
			lastModel: UNBOUND_MODEL,
		});
		expect(seed.recorded).toBe(seed.own);
		expect(seed.answers.recorded).toBe("range");
		const bytes = await Bun.file(seed.file).bytes();
		const answers: { system: string; messages: string }[] = [];
		for (const [storage, path] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			await reopen(dir, seed.file, bytes, storage, async opened => {
				expect(opened.path).toBe(path);
				expect(opened.session.model?.id).toBe(UNBOUND_MODEL);
				expect(opened.manager.isHistoryLoaded()).toBe(path === "full");
				await opened.session.prompt("resume");
				expect(endsWithReply(opened.manager)).toBe(true);
				const [first] = opened.requests;
				if (!first) throw new Error("Expected the resumed session's first request");
				answers.push({ system: withoutCacheControl(first.system), messages: withoutCacheControl(first.messages) });
			});
		}
		const [partial, full] = answers;
		expect(partial?.system).toBe(full?.system);
		expect(partial?.messages).toBe(full?.messages);
	}, 120_000);

	it("a switch from a partial open under a model that binds no prompt to one that binds it reads no history, and sends and stores the prompt a full open's switch does", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-prompt-switch-");
		const seed = await seedPrompts(dir, NEWEST_PROMPTS[0].shape);
		expect(seed.answers.recorded).toBe("none");
		expect(seed.answers.other).toBe("range");
		const bytes = await Bun.file(seed.file).bytes();
		const systems: string[] = [];
		const outcomes: StoredOutcome[] = [];
		for (const [storage, path] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			await reopen(dir, seed.file, bytes, storage, async opened => {
				const { manager, session } = opened;
				expect(opened.path).toBe(path);
				expect(session.model?.id).toBe(UNBOUND_MODEL);
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				const bound = session.modelRegistry.find("anthropic", BOUND_MODEL);
				if (!bound) throw new Error(`Expected ${BOUND_MODEL}`);
				const loadHistory = vi.spyOn(manager, "loadHistory");
				const loads = SessionManager.transcriptLoads.history;
				// The rebuild's commit and the first reply ask whether the branch stores the new prompt: the record of
				// every stored prompt answers, so neither reads an entry before the cut.
				await session.setModel(bound);
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				await session.prompt("after the switch");
				expect(endsWithReply(manager)).toBe(true);
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				if (path === "partial") {
					expect(loadHistory).not.toHaveBeenCalled();
					expect(SessionManager.transcriptLoads.history).toBe(loads);
				}
				const [first] = opened.requests;
				if (!first) throw new Error("Expected the first request after the switch");
				expect(first.model).toBe(BOUND_MODEL);
				systems.push(withoutCacheControl(first.system));
			});
			const outcome = await storedOutcome(dir, seed.file);
			expect(outcome.stored).toBe(outcome.recorded);
			outcomes.push(outcome);
		}
		const [partial, full] = systems;
		expect(partial).toBe(full);
		expect(outcomes[0]).toEqual(outcomes[1]!);
	}, 120_000);

	it("a tool-set change after a partial open under a model that binds no prompt commits its rebuilt prompt without reading the history, and the next request equals a full open's", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-prompt-tools-");
		const seed = await seedPrompts(dir, NEWEST_PROMPTS[0].shape);
		expect(seed.answers.other).toBe("range");
		const bytes = await Bun.file(seed.file).bytes();
		const systems: string[] = [];
		for (const [storage, path] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			await reopen(dir, seed.file, bytes, storage, async opened => {
				const { manager, session } = opened;
				expect(opened.path).toBe(path);
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				const loadHistory = vi.spyOn(manager, "loadHistory");
				// The tool-set apply's commit asks what the branch stores for its rebuilt bytes, which it stores none of.
				await session.setActiveToolsByName([]);
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				if (path === "partial") expect(loadHistory).not.toHaveBeenCalled();
				await session.prompt("after the tool change");
				expect(endsWithReply(manager)).toBe(true);
				const [first] = opened.requests;
				if (!first) throw new Error("Expected the first request after the tool change");
				systems.push(withoutCacheControl(first.system));
			});
		}
		const [partial, full] = systems;
		expect(partial).toBe(full);
	}, 120_000);

	it("changed operator inputs send and store the new prompt without loading history, as after a full open", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-prompt-changed-");
		const seed = await seedPrompts(dir, NEWEST_PROMPTS[1].shape);
		expect(seed.answers.recorded).toBe("range");
		expect(seed.answers.other).toBe("range");
		const bytes = await Bun.file(seed.file).bytes();
		const answers: { system: string; messages: string }[] = [];
		const outcomes: StoredOutcome[] = [];
		for (const [storage, path] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			await reopen(
				dir,
				seed.file,
				bytes,
				storage,
				async opened => {
					const { manager, session } = opened;
					expect(opened.path).toBe(path);
					expect(session.model?.id).toBe(BOUND_MODEL);
					expect(manager.isHistoryLoaded()).toBe(path === "full");
					const loadHistory = vi.spyOn(manager, "loadHistory");
					const loads = SessionManager.transcriptLoads.history;
					await session.prompt("resume");
					// The reply stores its prompt when the branch stores none of its digest, which the record answers.
					expect(endsWithReply(manager)).toBe(true);
					expect(manager.isHistoryLoaded()).toBe(path === "full");
					if (path === "partial") {
						expect(loadHistory).not.toHaveBeenCalled();
						expect(SessionManager.transcriptLoads.history).toBe(loads);
					}
					const [first] = opened.requests;
					if (!first) throw new Error("Expected the resumed session's first request");
					answers.push({
						system: withoutCacheControl(first.system),
						messages: withoutCacheControl(first.messages),
					});
				},
				// Other operator inputs: the stored prompt is not sent again, and this process's own build goes out.
				{ customSystemPrompt: "You keep the build of this repository working." },
			);
			const outcome = await storedOutcome(dir, seed.file);
			expect(outcome.recorded).not.toBe(seed.recorded);
			expect(outcome.stored).toBe(outcome.recorded);
			outcomes.push(outcome);
		}
		const [partial, full] = answers;
		expect(partial?.system).toBe(full?.system);
		expect(partial?.messages).toBe(full?.messages);
		expect(outcomes[0]).toEqual(outcomes[1]!);
	}, 120_000);

	it("returns to an older pre-cut prompt by range, stores no redundant prompt and matches a full open", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-prompt-dropped-");
		const seed = await seedPrompts(dir, { model: BOUND_MODEL, before: 0, after: 3, replyAfterCut: false });
		expect(seed.answers.own).toBe("range");
		expect(seed.answers.recorded).toBe("range");
		const bytes = await Bun.file(seed.file).bytes();
		const systems: string[][] = [];
		const outcomes: StoredOutcome[] = [];
		for (const [storage, path] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			await reopen(dir, seed.file, bytes, storage, async opened => {
				const { manager, session } = opened;
				expect(opened.path).toBe(path);
				expect(session.model?.id).toBe(BOUND_MODEL);
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				const loadHistory = vi.spyOn(manager, "loadHistory");
				const loads = SessionManager.transcriptLoads.history;
				await session.prompt("resume");
				// Digest membership needs no body read and prevents a redundant prompt append.
				expect(endsWithReply(manager)).toBe(true);
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				if (path === "partial") expect(loadHistory).not.toHaveBeenCalled();
				// The commit resolves the stored listing from its exact range, not a whole-history preload.
				await session.refreshBaseSystemPrompt();
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				if (path === "partial") {
					expect(loadHistory).not.toHaveBeenCalled();
					expect(SessionManager.transcriptLoads.history).toBe(loads);
				}
				await session.prompt("after the rebuild");
				expect(endsWithReply(manager)).toBe(true);
				systems.push(opened.requests.map(request => withoutCacheControl(request.system)));
			});
			const outcome = await storedOutcome(dir, seed.file);
			expect(outcome.recorded).toBe(seed.own);
			expect(outcome.stored).toBe(seed.own);
			outcomes.push(outcome);
		}
		const [partial, full] = systems;
		expect(partial).toHaveLength(2);
		expect(partial).toEqual(full!);
		expect(outcomes[0]).toEqual(outcomes[1]!);
	}, 120_000);
});

for (const backend of MEMORY_STORES.filter(store => store.kind !== "redis" && store.kind !== "mysql")) {
	for (const loaded of [false, true]) {
		it.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
			`${backend.kind} (loaded=${loaded}): a warmed append-only prompt scan's blocks leave memory once a compaction makes its record cold, with nothing reading the scan`,
			async () => {
				// With history loaded this is the session every production open gives: only the unloaded arm reads the cut.
				using _cut = loaded ? undefined : readFromCutInThisCase();
				using dir = TempDir.createSync("@omp-append-only-prompt-cold-");
				const fixture = await seedPrompt(dir, false);
				const store = await memoryWindowStore(backend.kind, backend.url);
				try {
					await installMemoryTranscript(store, await Bun.file(fixture.file).bytes());
					const manager = await SessionManager.open(store.target, undefined, store.storage, {
						suppressBreadcrumb: true,
					});
					try {
						if (loaded) await manager.loadHistory();
						expect(manager.isHistoryLoaded()).toBe(loaded);
						const model = getBundledModel("anthropic", "claude-sonnet-4-5");
						if (!model) throw new Error("Expected the bundled anthropic/claude-sonnet-4-5");
						const prompt = new AppendOnlySystemPrompt(manager);
						const stored = appendOnlyStoredPrompt(prompt, manager, model);
						const branch = loaded ? manager.getBranchView() : undefined;
						const reads = manager.coldStoreStats().materializations;
						// After leaving the append-only model, prunes read only the epoch and prompt membership.
						expect(prompt.epoch).toBe(fixture.compaction);
						expect(prompt.keepsPrompt()).toBe(true);
						expect(manager.isHistoryLoaded()).toBe(loaded);
						expect(manager.coldStoreStats().materializations).toBe(reads);
						// The last request on the append-only model warms the scan with the record.
						expect(prompt.leading(model)).toEqual([`append-only prompt ${BODY}`]);
						manager.appendMessage(assistant("answer before the compaction", "anthropic"));
						const keep = manager.appendMessage(user("keep the newest request"));
						const compaction = manager.appendCompaction("summary after switching models", undefined, keep, 1000);
						manager.appendMessage(assistant("answer after the compaction", "anthropic"));
						// Rebuilding the context applies the new cut and makes the earlier prompt record cold.
						manager.buildSessionContext();
						await manager.flush();
						if (branch !== undefined) expect(manager.getBranchView()).toBe(branch);
						expect(isColdEntry(manager.getEntry(stored.id)!)).toBe(true);
						// Nothing reads the scan before collection: the cold entry alone lets go.
						expect(await collected(stored.blocks, COLLECT_DEADLINE_MS)).toBe(true);
						// Read only now, the scan owner stayed live until collection settled.
						expect(prompt.epoch).toBe(compaction);
						expect(prompt.keepsPrompt()).toBe(false);
						expect(manager.isHistoryLoaded()).toBe(loaded);
						expect(manager.coldStoreStats().materializations).toBe(reads);
						expect(prompt.leading(model)).toBeUndefined();
					} finally {
						await manager.close();
					}
				} finally {
					await store.close();
				}
			},
			60_000,
		);

		it.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
			`${backend.kind} (loaded=${loaded}): a warmed append-only prompt scan's blocks leave memory once a tree move makes its record cold, with nothing reading the scan`,
			async () => {
				// With history loaded this is the session every production open gives: only the unloaded arm reads the cut.
				using _cut = loaded ? undefined : readFromCutInThisCase();
				using dir = TempDir.createSync("@omp-append-only-prompt-moved-");
				const fixture = await seedPrompt(dir, false);
				const store = await memoryWindowStore(backend.kind, backend.url);
				try {
					await installMemoryTranscript(store, await Bun.file(fixture.file).bytes());
					const manager = await SessionManager.open(store.target, undefined, store.storage, {
						suppressBreadcrumb: true,
					});
					try {
						if (loaded) await manager.loadHistory();
						expect(manager.isHistoryLoaded()).toBe(loaded);
						const model = getBundledModel("anthropic", "claude-sonnet-4-5");
						if (!model) throw new Error("Expected the bundled anthropic/claude-sonnet-4-5");
						const prompt = new AppendOnlySystemPrompt(manager);
						const fork = manager.getLeafId();
						if (!fork) throw new Error("Expected the resumed session's leaf");
						const stored = appendOnlyStoredPrompt(prompt, manager, model);
						// A request on the append-only model warms the scan with the record.
						expect(prompt.leading(model)).toEqual([`append-only prompt ${BODY}`]);
						const reads = manager.coldStoreStats().materializations;
						// Back to the entry before the record, then a new message: the record is off the branch.
						manager.branch(fork);
						manager.appendMessage(user("ask again on another branch"));
						// The context build for the new leaf makes every entry off its branch cold.
						manager.buildSessionContext();
						await manager.flush();
						expect(isColdEntry(manager.getEntry(stored.id)!)).toBe(true);
						// Nothing reads the scan before collection: the cold entry alone lets go of the blocks.
						expect(await collected(stored.blocks, COLLECT_DEADLINE_MS)).toBe(true);
						// Read only now, the scan owner stayed live until collection settled; the new branch holds no record.
						expect(prompt.leading(model)).toBeUndefined();
						expect(manager.isHistoryLoaded()).toBe(loaded);
						expect(manager.coldStoreStats().materializations).toBe(reads);
					} finally {
						await manager.close();
					}
				} finally {
					await store.close();
				}
			},
			60_000,
		);
	}

	it.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind} (loaded=true): a warmed append-only prompt scan's blocks leave memory once a branch into a new session leaves its record behind, with nothing reading the scan`,
		async () => {
			using dir = TempDir.createSync("@omp-append-only-prompt-branched-");
			const fixture = await seedPrompt(dir, false);
			const store = await memoryWindowStore(backend.kind, backend.url);
			try {
				await installMemoryTranscript(store, await Bun.file(fixture.file).bytes());
				const manager = await SessionManager.open(store.target, undefined, store.storage, {
					suppressBreadcrumb: true,
				});
				try {
					// A branch into a new session copies the path from its root: the history is read first.
					await manager.loadHistory();
					const model = getBundledModel("anthropic", "claude-sonnet-4-5");
					if (!model) throw new Error("Expected the bundled anthropic/claude-sonnet-4-5");
					const prompt = new AppendOnlySystemPrompt(manager);
					const fork = manager.getLeafId();
					if (!fork) throw new Error("Expected the resumed session's leaf");
					const stored = appendOnlyStoredPrompt(prompt, manager, model);
					// A request on the append-only model warms the scan with the record.
					expect(prompt.leading(model)).toEqual([`append-only prompt ${BODY}`]);
					// As a session does, write the entries before the branch copies them.
					await manager.flush();
					// The new session holds the path to the entry before the record: its entry set leaves the record out.
					manager.createBranchedSession(fork);
					expect(manager.getEntries().map(entry => entry.id)).not.toContain(stored.id);
					// Nothing reads the scan before collection: the replaced entry set alone lets go of the blocks.
					expect(await collected(stored.blocks, COLLECT_DEADLINE_MS)).toBe(true);
					// Read only now, the scan owner stayed live until collection settled; the new session holds no record.
					expect(prompt.leading(model)).toBeUndefined();
				} finally {
					await manager.close();
				}
			} finally {
				await store.close();
			}
		},
		60_000,
	);
}

it("a warm append-only prompt scan serves its record's stored blocks and finds a changed section, then the next epoch's record in place of the earlier one", async () => {
	using dir = TempDir.createSync("@omp-append-only-prompt-epochs-");
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled anthropic/claude-sonnet-4-5");
		const prompt = new AppendOnlySystemPrompt(manager);
		const built = ["# Rules\nRun the parser tests.\n\n# Review\nCheck output text."];
		const changed = ["# Rules\nRun the renderer tests.\n\n# Review\nCheck output text."];
		// A payload hook edited the items the accepted request sent: the record keeps them and the build before the hook.
		const sent = [`${built[0]}\n\nHook edit.`];
		prompt.record(model, [...sent], [...built]);
		const record = manager
			.getBranch()
			.findLast(entry => entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE);
		if (record?.type !== "custom" || !isRecord(record.data)) throw new Error("Expected the append-only record");
		expect(record.data.blocks).toEqual(sent);
		// The scan serves the record's own stored array, read from its entry.
		expect(record.data.blocks).toBe(prompt.leading(model));
		// Changes compare with the build before the hook: the hook's edit is no change, a changed section is one.
		expect(prompt.change(model, built, [])).toBeUndefined();
		expect(prompt.change(model, changed, [])?.details?.changes).toEqual([
			{ kind: "heading", name: "Rules", ordinal: 1, change: "changed", text: "# Rules\nRun the renderer tests." },
		]);
		manager.appendMessage(assistant("first answer", "anthropic"));
		const keep = manager.appendMessage(user("keep the newest request"));
		const compaction = manager.appendCompaction("summary of the first epoch", undefined, keep, 1000);
		// The first request of the new epoch sends the current build and records it.
		prompt.record(model, [...changed], [...changed]);
		expect(prompt.epoch).toBe(compaction);
		expect(prompt.leading(model)).toEqual(changed);
		// Later changes compare with the new epoch's record, not with the earlier epoch's build.
		expect(prompt.change(model, changed, [])).toBeUndefined();
		expect(prompt.change(model, built, [])?.details?.changes).toEqual([
			{ kind: "heading", name: "Rules", ordinal: 1, change: "changed", text: "# Rules\nRun the parser tests." },
		]);
	} finally {
		await manager.close();
	}
});

for (const backend of MEMORY_STORES.filter(({ kind }) => kind === "sqlite" || kind === "postgres")) {
	it.skipIf(backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind}: releases decoded record blocks and blocks whose loaded source later goes cold, without reading cold records to find a digest`,
		async () => {
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-resume-prompt-cold-");
			const fixture = await seedPrompt(dir, false);
			const store = await memoryWindowStore(backend.kind, backend.url);
			try {
				await installMemoryTranscript(store, await Bun.file(fixture.file).bytes());
				const before = SessionManager.transcriptLoads.partial;
				const manager = await SessionManager.open(store.target, undefined, store.storage, {
					suppressBreadcrumb: true,
				});
				try {
					expect(SessionManager.transcriptLoads.partial).toBe(before + 1);
					expect(manager.isHistoryLoaded()).toBe(false);
					const blocks = await weakResumedBlocks(manager, fixture.digest);
					expect(await collected(blocks, COLLECT_DEADLINE_MS)).toBe(true);
					// The live reducer cache remains reachable across collection and still answers from the record.
					expect((await readStoredPrompt(manager, fixture.digest))?.digest).toBe(fixture.digest);
				} catch (error) {
					await manager.close();
					throw error;
				}
				const opened = await openAgentSession(
					store.target,
					dir.path(),
					store.storage,
					{ ...options(dir, "Build with make."), sessionManager: manager },
					cachedAnswer,
				);
				try {
					expect(opened.path).toBe("partial");
					expect(manager.isHistoryLoaded()).toBe(false);
					const stored = appendStoredPrompt(manager, "loaded after the cut");
					manager.readReducer(promptRecordsReducer, undefined);
					await manager.flush();
					const keep = manager.appendMessage(user("keep the newest request"));
					manager.appendCompaction("summary after the partial open", undefined, keep, 1000);
					opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
					await manager.flush();
					expect(isColdEntry(manager.getEntry(stored.id)!)).toBe(true);
					expect(await collected(stored.blocks, COLLECT_DEADLINE_MS)).toBe(true);
					const reads = manager.coldStoreStats().materializations;
					expect(manager.readReducer(promptRecordsReducer, { record: stored.digest }).storedPromptRecord?.id).toBe(
						stored.id,
					);
					expect(manager.coldStoreStats().materializations).toBe(reads);
					expect(manager.isHistoryLoaded()).toBe(false);
				} finally {
					await opened.close();
				}
			} finally {
				await store.close();
			}
		},
		60_000,
	);

	for (const [damage, damaged] of Object.entries(DAMAGED_PROMPT_RANGES)) {
		it.skipIf(backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
			`${backend.kind}: uses one recorded integrity fallback for ${damage}, and sends a real full open's prompt`,
			async () => {
				using _cut = readFromCutInThisCase();
				using dir = TempDir.createSync("@omp-resume-prompt-damaged-");
				const fixture = await seedPrompt(dir, false);
				const store = await memoryWindowStore(backend.kind, backend.url);
				try {
					await installMemoryTranscript(store, await Bun.file(fixture.file).bytes());
					const storage = store.storage;
					const opened = await openAgentSession(
						store.target,
						dir.path(),
						storage,
						options(dir, "Build with ninja."),
						cachedAnswer,
					);
					const original = storage.readBytesRange!.bind(storage);
					const ranges = vi.spyOn(storage, "readBytesRange").mockImplementation(async (file, start, bytes) => {
						const raw = await original(file, start, bytes);
						const entry = JSON.parse(new TextDecoder().decode(raw)) as SessionEntry;
						damaged(entry);
						const body = JSON.stringify(entry);
						const length = Buffer.byteLength(body);
						if (length >= bytes) throw new Error("Damage must fit in the original physical line");
						return new TextEncoder().encode(`${body}${" ".repeat(bytes - length - 1)}\n`);
					});
					const warn = vi.spyOn(logger, "warn");
					const fallbacks = Object.values(SessionManager.historyFallbacks).reduce((sum, count) => sum + count, 0);
					try {
						await opened.session.prompt("resume after the refused range");
						expect(withoutCacheControl(opened.requests[0]?.system)).toBe(fixture.system);
						expect(opened.manager.isHistoryLoaded()).toBe(false);
						expect(ranges).toHaveBeenCalledTimes(1);
						expect(Object.values(SessionManager.historyFallbacks).reduce((sum, count) => sum + count, 0)).toBe(
							fallbacks + 1,
						);
						expect(
							warn.mock.calls.some(
								([message]) =>
									message === "Session stored prompt first request window disagrees with transcript",
							),
						).toBe(true);
						await opened.session.applyPendingPrompt("later boundary");
						expect(ranges).toHaveBeenCalledTimes(1);
					} finally {
						await opened.close();
					}
				} finally {
					await store.close();
				}
			},
			60_000,
		);
	}

	it.skipIf(backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind}: returns to an older pre-cut prompt by range, stores no redundant prompt and matches a full open`,
		async () => {
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-resume-prompt-dropped-");
			const seed = await seedPrompts(dir, { model: BOUND_MODEL, before: 0, after: 3, replyAfterCut: false });
			expect(seed.answers.own).toBe("range");
			expect(seed.answers.recorded).toBe("range");
			const bytes = await Bun.file(seed.file).bytes();
			const store = await memoryWindowStore(backend.kind, backend.url);
			try {
				const systems: string[][] = [];
				const outcomes: StoredOutcome[] = [];
				for (const [storage, path] of [
					[store.storage, "partial"],
					[new FullReadStorage(), "full"],
				] as const) {
					const file = path === "partial" ? store.target : seed.file;
					await reopen(
						dir,
						file,
						bytes,
						storage,
						async opened => {
							const { manager, session } = opened;
							expect(opened.path).toBe(path);
							expect(session.model?.id).toBe(BOUND_MODEL);
							expect(manager.isHistoryLoaded()).toBe(path === "full");
							const loadHistory = vi.spyOn(manager, "loadHistory");
							const loads = SessionManager.transcriptLoads.history;
							await session.prompt("resume");
							// Digest membership needs no body read and prevents a redundant prompt append.
							expect(endsWithReply(manager)).toBe(true);
							expect(manager.isHistoryLoaded()).toBe(path === "full");
							if (path === "partial") expect(loadHistory).not.toHaveBeenCalled();
							// The commit resolves the stored listing from its exact range, not a whole-history preload.
							await session.refreshBaseSystemPrompt();
							expect(manager.isHistoryLoaded()).toBe(path === "full");
							if (path === "partial") {
								expect(loadHistory).not.toHaveBeenCalled();
								expect(SessionManager.transcriptLoads.history).toBe(loads);
							}
							await session.prompt("after the rebuild");
							expect(endsWithReply(manager)).toBe(true);
							systems.push(opened.requests.map(request => withoutCacheControl(request.system)));
						},
						{},
						path === "partial" ? store : undefined,
					);
					const outcome = await storedOutcome(dir, file, path === "partial" ? store.storage : undefined);
					expect(outcome.recorded).toBe(seed.own);
					expect(outcome.stored).toBe(seed.own);
					outcomes.push(outcome);
				}
				const [partial, full] = systems;
				expect(partial).toHaveLength(2);
				expect(partial).toEqual(full!);
				expect(outcomes[0]).toEqual(outcomes[1]!);
			} finally {
				await store.close();
			}
		},
		120_000,
	);
}

/** A `--config` overlay with the fixture's settings and `personality` as given. */
function personalityConfig(personality: string): string {
	return `providers:\n  cacheRetention: long\ncompaction:\n  enabled: false\nretry:\n  enabled: false\npersonality: ${personality}\n`;
}

/** Settings loaded from `overlay`, as a process started with it as `--config` loads them. */
function overlaySettings(dir: TempDir, overlay: string): Promise<Settings> {
	return Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.path(), configFiles: [overlay] });
}

/** A settings notice's line for the `personality` change the session {@link seedHeldChange} writes holds. */
const PERSONALITY_CHANGE = '`personality`: `"default"` → `"friendly"`';

/** How many times `request`'s messages tell the `personality` change. */
function personalityNotices(request: MessagesRequest): number {
	return textOf(request.messages).split(PERSONALITY_CHANGE).length - 1;
}

/**
 * The first process of {@link seedHeldChange}: stores its prompt, built under `personality: default`, before a
 * compaction's cut, and replies with it after the cut. Gives the file and the stored prompt its last request carried.
 */
async function writeStoredPrompt(
	dir: TempDir,
	manager: SessionManager,
	settings: Settings,
	inputs: Partial<CreateAgentSessionOptions>,
) {
	const opened = await openAgentSession(
		"",
		dir.path(),
		new FileSessionStorage(),
		{ ...options(dir, "Build with make."), ...inputs, settings, sessionManager: manager },
		cachedAnswer,
	);
	try {
		await opened.session.prompt("first");
		for (let index = 0; index < 160; index++) {
			manager.appendMessage(user(`old question ${index} ${BODY}`));
			manager.appendMessage(assistant(`old answer ${index} ${BODY}`, "anthropic", BOUND_MODEL));
		}
		const keep = manager.appendMessage(user("keep this request"));
		manager.appendCompaction("summary of the earlier turns", undefined, keep, 1000);
		opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
		await opened.session.prompt("after the compaction");
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		return { file, system: withoutCacheControl(opened.requests.at(-1)?.system) };
	} finally {
		await opened.close();
	}
}

/**
 * A session under {@link BOUND_MODEL} over the partial-open threshold whose newest reply was sent with a stored prompt
 * that withholds a told settings change. The first process stores the prompt ({@link writeStoredPrompt}). The second
 * builds the same prompt, holds a configuration sync of `personality` to `friendly` on it, and tells the change in a
 * settings notice before its reply, after which it records the hold and the setting it holds, after the cut. The
 * overlay stays at `friendly`. Written while {@link deterministic}; gives the file, the overlay and the stored prompt.
 */
async function seedHeldChange(dir: TempDir, inputs: Partial<CreateAgentSessionOptions> = {}) {
	const undo = deterministic();
	try {
		const overlay = dir.join("overlay.yml");
		await Bun.write(overlay, personalityConfig("default"));
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		manager.appendModelChange(`anthropic/${BOUND_MODEL}`);
		const { file, system } = await writeStoredPrompt(dir, manager, await overlaySettings(dir, overlay), inputs);
		const settings = await overlaySettings(dir, overlay);
		const second = await openAgentSession(
			file,
			dir.path(),
			new FileSessionStorage(),
			{ ...options(dir, "Build with make."), ...inputs, settings },
			answerFrom(1000),
		);
		try {
			await reloadOverlay(
				{ session: second.session, settings, overlay },
				personalityConfig("friendly"),
				RELOAD_CALLS,
			);
			await second.session.prompt("second");
			const [request] = second.requests;
			if (!request) throw new Error("Expected the second process's request");
			// Preconditions: the second process holds the change on the stored prompt and tells it once.
			expect(withoutCacheControl(request.system)).toBe(system);
			expect(personalityNotices(request)).toBe(1);
		} finally {
			await second.close();
		}
		return { file, overlay, system };
	} finally {
		undo();
	}
}

describe("the holds a kept prompt's change goes on from after a resume-record partial open", () => {
	it("a third process keeps the stored prompt the second held a told change on, reads no history, tells the change no second time, and sends a full open's request", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-prompt-continued-");
		const seed = await seedHeldChange(dir);
		const bytes = await Bun.file(seed.file).bytes();
		const answers: { system: string; messages: string }[] = [];
		for (const [storage, path] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			// Each process loads its own settings, from the overlay the second process left at `friendly`.
			const settings = await overlaySettings(dir, seed.overlay);
			await reopen(
				dir,
				seed.file,
				bytes,
				storage,
				async opened => {
					expect(opened.path).toBe(path);
					expect(opened.session.model?.id).toBe(BOUND_MODEL);
					expect(opened.manager.isHistoryLoaded()).toBe(path === "full");
					await opened.session.prompt("third");
					expect(opened.manager.isHistoryLoaded()).toBe(path === "full");
					const [first] = opened.requests;
					if (!first) throw new Error("Expected the third process's request");
					// The stored prompt is kept, and its change goes on from the second process's hold
					// (`SessionTools.#continuedHolds`), whose notice stays told: no notice names it again.
					expect(withoutCacheControl(first.system)).toBe(seed.system);
					expect(personalityNotices(first)).toBe(1);
					answers.push({
						system: withoutCacheControl(first.system),
						messages: withoutCacheControl(first.messages),
					});
				},
				{ settings },
			);
		}
		const [partial, full] = answers;
		expect(partial).toEqual(full!);
	}, 120_000);
});

/** Declared hooks stand in for late tool activation and startup resources_discover skill discovery. */
const rangeStartupExtension: ExtensionFactory = pi => {
	pi.registerSessionReducer({
		id: "test.prompt-range-startup",
		version: 1,
		scope: "path",
		retains: "the number of entries seen by the startup fixture",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } =>
			typeof state === "object" && state !== null && "count" in state && typeof state.count === "number",
	});
	pi.on("session_start", async () => {
		pi.registerTool({
			name: "range_status",
			label: "Range status",
			description: "Reports the current fixture phase.",
			parameters: type({}),
			defaultInactive: true,
			async execute() {
				return { content: [{ type: "text", text: "phase recorded" }] };
			},
		});
		await pi.setActiveTools([...pi.getActiveTools(), "range_status"]);
	});
	pi.on("session_start", (_event, ctx) => startupPromptHooks.get(ctx.sessionManager)?.observe?.(ctx));
	pi.on("resources_discover", (_event, ctx) => ({ skillPaths: [`${ctx.cwd}/range-skills`] }));
};

for (const backend of MEMORY_STORES.filter(store => store.kind !== "redis")) {
	describe.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind} stored-prompt ranges`,
		() => {
			for (const firstBoundary of ["first request", "state response"] as const) {
				it(`c-resume-reads stored prompt: hooks read one exact line before ${firstBoundary}, then reuse it`, async () => {
					using _cut = readFromCutInThisCase();
					using dir = TempDir.createSync("@omp-prompt-range-phases-");
					await Bun.write(
						dir.join("range-skills/check/SKILL.md"),
						"---\nname: range-check\ndescription: Inspect the current parser state.\n---\nInspect parser state.\n",
					);
					const startupPrompts: string[][] = [];
					const startup: StartupPromptHooks = {
						observe: ctx => {
							startupPrompts.push(ctx.getSystemPrompt());
						},
					};
					const inputs = { extensions: [rangeStartupExtension], mergeDiscoveredSkillPaths: true };
					const fixture = await seedPrompt(dir, false, inputs, startup);
					const original = await Bun.file(fixture.file).bytes();
					startupPrompts.length = 0;
					const store = await memoryWindowStore(backend.kind, backend.url);
					try {
						await installMemoryTranscript(store, original);
						const phases: Array<{ phase: string } & ReadCounts> = [];
						const capture = (phase: string) => phases.push({ phase, ...store.counter.stop() });
						store.counter.start();
						const manager = await SessionManager.open(store.target, dir.path(), store.storage, {
							suppressBreadcrumb: true,
						});
						capture("open");
						const chunks = vi.spyOn(store.storage, "readChunks");
						const whole = vi.spyOn(store.storage, "readText");
						const ranges = vi.spyOn(store.storage, "readBytesRange");
						const render = vi.spyOn(promptBuilder, "buildSystemPrompt");
						store.counter.start();
						const opened = await openAgentSession(
							store.target,
							dir.path(),
							store.storage,
							{
								...options(dir, "Build with ninja."),
								...inputs,
								sessionManager: manager,
							},
							answerFrom(4000),
						);
						capture("SDK");
						const hookManager = opened.session.extensionRunner?.createContext().sessionManager;
						try {
							if (!hookManager) throw new Error("Expected the declared startup extension");
							startupPromptHooks.set(hookManager, startup);
							expect(ranges).not.toHaveBeenCalled();
							expect(chunks).not.toHaveBeenCalled();
							expect(whole).not.toHaveBeenCalled();
							// Measure the range query, excluding PostgreSQL transaction-control result metadata.
							store.counter.start(true);
							const rendersBeforeHooks = render.mock.calls.length;
							await initializeExtensions(opened.session, {
								reportSendError: (_action, error) => {
									throw error;
								},
								reportRuntimeError: error => {
									throw new Error(JSON.stringify(error));
								},
							});
							await opened.session.runToolRegistryMutation(() =>
								opened.session.setActiveToolPresentation(["read", "range_status"], []),
							);
							capture("hooks");
							expect(render.mock.calls.length).toBeGreaterThan(rendersBeforeHooks);
							expect(ranges).toHaveBeenCalledTimes(1);
							expect(startupPrompts).toHaveLength(1);
							expect(withoutCacheControl(startupPrompts[0]!.map(text => ({ type: "text", text })))).toBe(
								fixture.system,
							);
							expect(chunks).not.toHaveBeenCalled();
							expect(whole).not.toHaveBeenCalled();
							const line = manager.readReducer(promptRecordsReducer, { record: fixture.digest })
								.storedPromptRecord?.line;
							if (!line) throw new Error("Expected the prompt's physical range");
							expect(phases.find(phase => phase.phase === "hooks")!.bytes).toBe(line.bytes);
							expect(phases.find(phase => phase.phase === "hooks")!.calls).toBe(1);
							expect(phases.find(phase => phase.phase === "SDK")!.bytes).toBe(0);
							const hooks = opened.session.extensionRunner;
							if (!hooks) throw new Error("Expected the declared startup extension");
							const beforeAgent = vi.spyOn(hooks, "emitBeforeAgentStart");
							store.counter.start(true);
							if (firstBoundary === "state response") {
								const state = await readRpcPromptState(opened.session);
								expect(withoutCacheControl(state.systemPrompt.map(text => ({ type: "text", text })))).toBe(
									fixture.system,
								);
								expect(state.dumpTools.map(tool => tool.name)).toContain("range_status");
								capture("state response");
								store.counter.start(true);
							}
							await opened.session.prompt("one measured stored-prompt turn");
							capture("first request");
							expect(ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([line]);
							const measured = phases.filter(
								phase => phase.phase === "first request" || phase.phase === "state response",
							);
							expect(measured.reduce((sum, phase) => sum + phase.bytes, 0)).toBe(0);
							expect(beforeAgent.mock.calls[0]?.[2]).toEqual(opened.session.baseSystemPrompt);
							expect(withoutCacheControl(opened.requests[0]?.system)).toBe(fixture.system);
							expect(manager.isHistoryLoaded()).toBe(false);
							expect(chunks).not.toHaveBeenCalled();
							expect(whole).not.toHaveBeenCalled();
							await opened.session.applyPendingPrompt("stored prompt later response");
							expect(ranges).toHaveBeenCalledTimes(1);
							const actual = withoutCacheControl(opened.requests[0]?.system);
							render.mockRestore();
							startupPromptHooks.delete(hookManager);
							await opened.close();
							const fullManager = await openFullReference(fixture.file, dir.path(), original);
							const full = await openAgentSession(
								"",
								dir.path(),
								store.storage,
								{ ...options(dir, "Build with ninja."), ...inputs, sessionManager: fullManager },
								answerFrom(5000),
							);
							const fullHookManager = full.session.extensionRunner?.createContext().sessionManager;
							try {
								if (!fullHookManager) throw new Error("Expected the declared startup extension");
								startupPromptHooks.set(fullHookManager, startup);
								await initializeExtensions(full.session, {
									reportSendError: (_action, error) => {
										throw error;
									},
									reportRuntimeError: error => {
										throw new Error(JSON.stringify(error));
									},
								});
								await full.session.setActiveToolPresentation(["read", "range_status"], []);
								await full.session.prompt("one measured stored-prompt turn");
								expect(actual).toBe(withoutCacheControl(full.requests[0]?.system));
							} finally {
								if (fullHookManager) startupPromptHooks.delete(fullHookManager);
								await full.close();
							}
						} catch (error) {
							if (hookManager) startupPromptHooks.delete(hookManager);
							render.mockRestore();
							await opened.close();
							throw error;
						}
						console.log(`stored-prompt read phases ${backend.kind}: ${JSON.stringify(phases)}`);
					} finally {
						await store.close();
					}
				}, 240_000);
			}
		},
	);
}

it("rejects legacy copied-body prompt state and opens the real complete transcript", async () => {
	// The subject is the read from the cut refusing a record at open: it reads its windows back from the end, meets
	// the legacy copied body in the record there and reads the real complete transcript (INFRA-9191 review).
	using _cut = readFromCutInThisCase();
	using suffix = countSuffixReads();
	using dir = TempDir.createSync("@omp-prompt-range-old-state-");
	const fixture = await seedPrompt(dir, false);
	await rewriteCompaction(fixture.file, fixture.compaction, compaction => {
		const snapshot = compaction.resume!.reducers;
		const state = decodeReducerState(snapshot, promptRecordsReducer.id) as { stored: Array<Record<string, unknown>> };
		state.stored[0]!.prompt = encodeReducerState({ blocks: ["legacy copied blocks"] });
		snapshot.states[promptRecordsReducer.id] = encodeReducerState(state);
	});
	const storage = new FileSessionStorage();
	const ranges = vi.spyOn(storage, "readBytesRange");
	const before = suffix.count;
	const opened = await openAgentSession(
		fixture.file,
		dir.path(),
		storage,
		options(dir, "Build with ninja."),
		cachedAnswer,
	);
	try {
		// The open read its windows back from the end before refusing the record and reading the session whole.
		expect(suffix.count - before).toBeGreaterThan(0);
		expect(opened.manager.isHistoryLoaded()).toBe(true);
		await opened.session.prompt("resume from the incompatible state");
		expect(withoutCacheControl(opened.requests[0]?.system)).toBe(fixture.system);
		expect(ranges).not.toHaveBeenCalled();
	} finally {
		await opened.close();
	}
}, 60_000);

/** Two real rendered prompts; B's stored listing deliberately differs from today's render metadata. */
async function seedPromptPair(dir: TempDir, extensions?: ExtensionFactory[]) {
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendModelChange(`anthropic/${BOUND_MODEL}`);
	const opened = await openAgentSession(
		"",
		dir.path(),
		new FileSessionStorage(),
		{
			...options(dir, "Build with make."),
			extensions,
			toolNames: ["read", "write", "bash"],
			sessionManager: manager,
		},
		cachedAnswer,
	);
	try {
		await opened.session.setActiveToolPresentation(["read", "write"], [], true);
		await opened.session.prompt("store initial prompt B");
		const bDigest = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest!;
		const b = manager.readReducer(promptRecordsReducer, bDigest).storedPrompt;
		if (!b) throw new Error("Expected the first rendered prompt");
		const bId = manager.appendCustomEntry("system-prompt", {
			...b,
			toolNames: ["stored-only-tool"],
			xdevNames: ["stored-only-device"],
			skills: [{ name: "stored-only-skill", description: "The skill this recorded prompt listed." }],
		});
		await opened.session.setActiveToolPresentation([], [], true);
		await opened.session.prompt("store initial prompt A");
		const aDigest = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest!;
		expect(aDigest).not.toBe(bDigest);
		for (let index = 0; index < 160; index++) {
			manager.appendMessage(user(`old question ${index} ${BODY}`));
			manager.appendMessage(assistant(`old answer ${index} ${BODY}`, "anthropic"));
		}
		const keep = manager.appendMessage(user("keep the current A request"));
		manager.appendCompaction("summary with both prompt ranges", undefined, keep, 1000);
		opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
		await opened.session.prompt("after both prompts moved before the cut");
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		return { file, bytes: await Bun.file(file).bytes(), aDigest, bDigest, bId };
	} finally {
		await opened.close();
	}
}

for (const backend of MEMORY_STORES.filter(store => store.kind !== "redis")) {
	it.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind}: initial A then post-apply B uses B's recorded roster, devices and skills and reads B's exact range once`,
		async () => {
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-prompt-range-distinct-");
			const undo = deterministic();
			const fixture = await seedPromptPair(dir);
			const store = await memoryWindowStore(backend.kind, backend.url);
			try {
				await installMemoryTranscript(store, fixture.bytes);
				const opened = await openAgentSession(
					store.target,
					dir.path(),
					store.storage,
					{
						...options(dir, "Build with make."),
						toolNames: ["read", "write", "bash"],
					},
					answerFrom(7000),
				);
				const range = vi.spyOn(store.storage, "readBytesRange");
				const chunks = vi.spyOn(store.storage, "readChunks");
				const whole = vi.spyOn(store.storage, "readText");
				let actual: { system: string; tools: string; messages: string };
				try {
					const aLine = opened.manager.readReducer(promptRecordsReducer, { record: fixture.aDigest })
						.storedPromptRecord?.line;
					const bLine = opened.manager.readReducer(promptRecordsReducer, { record: fixture.bDigest })
						.storedPromptRecord?.line;
					if (!aLine || !bLine) throw new Error("Expected both physical prompt ranges");
					await readRpcPromptState(opened.session);
					expect(range.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([aLine]);
					store.counter.start(true);
					await opened.session.setActiveToolPresentation(["read", "write"], [], true);
					const read = store.counter.stop();
					expect(range.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([aLine, bLine]);
					expect(read.bytes).toBe(bLine.bytes);
					expect(read.perCallBytes).toEqual([bLine.bytes]);
					await opened.session.setActiveToolPresentation(["read", "write"], [], true);
					await opened.session.applyPendingPrompt("stored prompt later A boundary");
					expect(range).toHaveBeenCalledTimes(2);
					expect(chunks).not.toHaveBeenCalled();
					expect(whole).not.toHaveBeenCalled();
					await opened.session.prompt("send B with its recorded listing");
					expect(textOf(opened.requests[0]!.messages)).toContain("stored-only-tool");
					expect(textOf(opened.requests[0]!.messages)).toContain("stored-only-skill");
					expect(textOf(opened.requests[0]!.messages)).toContain("stored-only-device");
					expect(
						opened.manager.getBranchFromCut().filter(entry => storedPromptDigestOf(entry) === fixture.bDigest),
					).toHaveLength(0);
					expect(opened.manager.isHistoryLoaded()).toBe(false);
					actual = {
						system: withoutCacheControl(opened.requests[0]?.system),
						tools: withoutCacheControl(opened.requests[0]?.tools),
						messages: withoutCacheControl(opened.requests[0]?.messages),
					};
				} finally {
					await opened.close();
				}
				const manager = await openFullReference(fixture.file, dir.path(), fixture.bytes);
				const full = await openAgentSession(
					"",
					dir.path(),
					store.storage,
					{
						...options(dir, "Build with make."),
						toolNames: ["read", "write", "bash"],
						sessionManager: manager,
					},
					answerFrom(8000),
				);
				try {
					await full.session.applyPendingPrompt("full reference state");
					await full.session.setActiveToolPresentation(["read", "write"], [], true);
					await full.session.setActiveToolPresentation(["read", "write"], [], true);
					await full.session.prompt("send B with its recorded listing");
					expect(actual).toEqual({
						system: withoutCacheControl(full.requests[0]?.system),
						tools: withoutCacheControl(full.requests[0]?.tools),
						messages: withoutCacheControl(full.requests[0]?.messages),
					});
				} finally {
					await full.close();
				}
			} finally {
				await store.close();
				undo();
			}
		},
		240_000,
	);
}

it("uses the open-time hold decision when a state response first applies the prompt six minutes later", async () => {
	using _cut = readFromCutInThisCase();
	using dir = TempDir.createSync("@omp-prompt-range-open-clock-");
	const fixture = await seedHeldChange(dir);
	const undo = deterministic(REOPEN_IDS);
	const storage = new FileSessionStorage();
	const ranges = vi.spyOn(storage, "readBytesRange");
	let opened: OpenedSession | undefined;
	try {
		opened = await openAgentSession(
			fixture.file,
			dir.path(),
			storage,
			{
				...options(dir, "Build with make."),
				settings: await overlaySettings(dir, fixture.overlay),
			},
			answerFrom(9000),
		);
		expect(ranges).not.toHaveBeenCalled();
		setSystemTime(new Date(Date.now() + 6 * 60_000));
		await opened.session.applyPendingPrompt("stored prompt RPC get_state");
		expect(withoutCacheControl(opened.session.systemPrompt.map(text => ({ type: "text", text })))).toBe(
			fixture.system,
		);
		expect(ranges).toHaveBeenCalledTimes(1);
	} finally {
		try {
			await opened?.close();
		} finally {
			ranges.mockRestore();
			undo();
		}
	}
}, 120_000);

it("applies after beginDispose and persists the same parked prompt and live build as a real full open", async () => {
	using _cut = readFromCutInThisCase();
	using dir = TempDir.createSync("@omp-prompt-range-dispose-");
	const fixture = await seedPrompt(dir, false);
	const writer = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	await writer.loadHistory();
	writer.appendSessionInit({
		systemPrompt: ["the prior parked prompt"],
		task: "resume the parser review",
		tools: ["read"],
	});
	await writer.flush();
	await writer.close();
	const bytes = await Bun.file(fixture.file).bytes();
	const results: unknown[] = [];
	for (const full of [false, true]) {
		const manager = full
			? await openFullReference(fixture.file, dir.path(), bytes)
			: await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
		const opened = await openAgentSession(
			fixture.file,
			dir.path(),
			manager.getStorage(),
			{
				...options(dir, "Build with ninja."),
				sessionManager: manager,
			},
			answerFrom(10000),
		);
		const parked = vi.spyOn(manager, "appendSessionInit");
		const range = vi.spyOn(manager.getStorage(), "readBytesRange");
		await opened.session.refreshBaseSystemPrompt();
		expect(range).not.toHaveBeenCalled();
		opened.session.beginDispose();
		await opened.close();
		expect(parked).toHaveBeenCalledTimes(1);
		const saved = parked.mock.calls[0]![0];
		expect(JSON.stringify(saved.systemPrompt)).toContain("Build with ninja.");
		results.push({
			systemPrompt: saved.systemPrompt,
			heldChangeBase: saved.heldChangeBase,
			livePromptBuild: saved.livePromptBuild,
		});
		if (!full) expect(range).toHaveBeenCalledTimes(1);
	}
	expect(results[0]).toEqual(results[1]);
}, 120_000);

it("awaits and labels a settings-change body read, then sends a full open's prompt after the setting is set back", async () => {
	using _cut = readFromCutInThisCase();
	using dir = TempDir.createSync("@omp-prompt-range-settings-");
	const fixture = await seedHeldChange(dir);
	const bytes = await Bun.file(fixture.file).bytes();
	const requests: Array<{ system: string; messages: string }> = [];
	for (const [storage, path] of [
		[new FileSessionStorage(), "partial"],
		[new FullReadStorage(), "full"],
	] as const) {
		await Bun.write(fixture.overlay, personalityConfig("friendly"));
		const settings = await overlaySettings(dir, fixture.overlay);
		await reopen(
			dir,
			fixture.file,
			bytes,
			storage,
			async opened => {
				const ranges = vi.spyOn(opened.manager.getStorage(), "readBytesRange");
				const windows = vi.spyOn(opened.manager, "readReducerWindow");
				await reloadOverlay(
					{ session: opened.session, settings, overlay: fixture.overlay },
					personalityConfig("default"),
					RELOAD_CALLS,
				);
				if (path === "partial") {
					expect(ranges).toHaveBeenCalledTimes(1);
					expect(
						windows.mock.calls.filter(([reducer]) => reducer.id === promptRecordsReducer.id).map(call => call[5]),
					).toEqual([expect.stringContaining("settings-change")]);
				}
				await readRpcPromptState(opened.session);
				await opened.session.prompt("after setting the held value back");
				requests.push({
					system: withoutCacheControl(opened.requests[0]?.system),
					messages: withoutCacheControl(opened.requests[0]?.messages),
				});
				expect(opened.manager.isHistoryLoaded()).toBe(path === "full");
			},
			{
				settings,
				contextFiles: [{ path: dir.join("AGENTS.md"), content: "Build with ninja." }],
			},
		);
	}
	expect(requests[0]).toEqual(requests[1]);
}, 240_000);

interface StartupPromptFixture {
	file: string;
	bytes: Uint8Array;
	digests: string[];
	inputs(): Promise<Partial<CreateAgentSessionOptions>>;
	rebuild?: boolean;
	startupResources?: boolean;
}

interface StartupPromptObservation {
	prompt: string[];
	usage: ContextUsage | undefined;
}

interface StartupPromptHooks {
	resources?: boolean;
	observe?: (ctx: ExtensionContext) => void | Promise<void>;
	buffered?: { observe(event: BufferedStartupEvent, ctx: ExtensionContext): void; started(): void };
}

/** createContext preserves the runner's manager facade, which every hook context also receives. */
const startupPromptHooks = new WeakMap<ExtensionContext["sessionManager"], StartupPromptHooks>();

/** One stable factory owns the reader; each manager's association selects its hooks and observations. */
function declareStartupPromptReader(pi: ExtensionAPI): void {
	pi.registerSessionReducer({
		id: "test.startup-prompt-reader",
		version: 1,
		scope: "path",
		retains: "the number of entries seen by the startup prompt reader",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } =>
			typeof state === "object" && state !== null && "count" in state && typeof state.count === "number",
	});
	pi.on("session_start", async (_event, ctx) => {
		const startup = startupPromptHooks.get(ctx.sessionManager);
		if (startup?.resources) {
			ctx.getSystemPrompt();
			ctx.getContextUsage();
		}
		await startup?.observe?.(ctx);
		startup?.buffered?.started();
	});
	pi.on("resources_discover", (_event, ctx) =>
		startupPromptHooks.get(ctx.sessionManager)?.resources ? { skillPaths: [] } : undefined,
	);
	pi.on("credential_disabled", async (event, ctx) => {
		// The observer calls both getters synchronously, before this handler's first await.
		await startupPromptHooks.get(ctx.sessionManager)?.buffered?.observe(event, ctx);
	});
	pi.on("mcp_notification", async (event, ctx) => {
		await startupPromptHooks.get(ctx.sessionManager)?.buffered?.observe(event, ctx);
	});
}

it("file: a stored-prompt I/O failure prevents startup hooks, then retry delivers the restored prompt once", async () => {
	using _cut = readFromCutInThisCase();
	using dir = TempDir.createSync("@omp-startup-prompt-retry-");
	const reset = deterministic();
	let opened: OpenedSession | undefined;
	let hookManager: ExtensionContext["sessionManager"] | undefined;
	try {
		const startupPrompts: string[][] = [];
		const startup: StartupPromptHooks = {
			observe: ctx => {
				startupPrompts.push([...ctx.getSystemPrompt()]);
			},
		};
		const fixture = await seedPrompt(dir, false, { extensions: [declareStartupPromptReader] }, startup);
		startupPrompts.length = 0;
		const storage = new FileSessionStorage();
		opened = await openAgentSession(
			fixture.file,
			dir.path(),
			storage,
			{ ...options(dir, "Build with ninja."), extensions: [declareStartupPromptReader] },
			answerFrom(16000),
		);
		const { manager, session } = opened;
		expect(opened.path).toBe("partial");
		expect(manager.isHistoryLoaded()).toBe(false);
		expect(systemPromptDigest(session.baseSystemPrompt)).not.toBe(fixture.digest);
		const line = manager.readReducer(promptRecordsReducer, { record: fixture.digest }).storedPromptRecord?.line;
		if (!line) throw new Error("Expected the stored prompt's physical range");
		const runner = session.extensionRunner;
		if (!runner) throw new Error("Expected the declared startup hook");
		hookManager = runner.createContext().sessionManager;
		startupPromptHooks.set(hookManager, startup);
		const ranges = vi.spyOn(storage, "readBytesRange");
		const errors: unknown[] = [];
		await manager.flush();
		// Preserve SDK writes too; only this fixture's real stored source becomes unavailable.
		const source = await Bun.file(fixture.file).bytes();
		try {
			await Bun.write(fixture.file, "");
			await expect(
				initializeExtensions(session, {
					reportSendError: (_action, error) => errors.push(error),
					reportRuntimeError: error => errors.push(error),
				}),
			).rejects.toBeInstanceOf(SessionHistoryNotLoadedError);
			expect(startupPrompts).toEqual([]);
			expect(errors).toEqual([]);
			expect(ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([line]);
			expect(manager.isHistoryLoaded()).toBe(false);
		} finally {
			await Bun.write(fixture.file, source);
		}
		await runner.emit({ type: "session_start" });
		expect(startupPrompts).toHaveLength(1);
		expect(withoutCacheControl(startupPrompts[0]!.map(text => ({ type: "text", text })))).toBe(fixture.system);
		expect(errors).toEqual([]);
		const state = await readRpcPromptState(session);
		expect(withoutCacheControl(state.systemPrompt.map(text => ({ type: "text", text })))).toBe(fixture.system);
		await session.applyPendingPrompt("stored prompt later boundary");
		expect(startupPrompts).toHaveLength(1);
		expect(ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([line, line]);
		expect(manager.isHistoryLoaded()).toBe(false);
	} finally {
		if (hookManager) startupPromptHooks.delete(hookManager);
		try {
			await opened?.close();
		} finally {
			reset();
		}
	}
}, 120_000);

type BufferedStartupEvent = CredentialDisabledEvent | McpNotificationEvent;

/** Public pre-initialize ingress, real buffered delivery, then the same first request on each reopen. */
async function bufferedStartupPromptAnswers(
	dir: TempDir,
	file: string,
	bytes: Uint8Array,
	digest: string,
	events: readonly BufferedStartupEvent[],
	full: boolean,
) {
	const storage = new FileSessionStorage();
	const ranges = vi.spyOn(storage, "readBytesRange");
	const reset = deterministic(REOPEN_IDS);
	let opened: OpenedSession | undefined;
	let hookManager: ExtensionContext["sessionManager"] | undefined;
	try {
		if (!full) await Bun.write(file, bytes);
		const manager = full
			? await openFullReference(file, dir.path(), bytes)
			: await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		const chunks = vi.spyOn(storage, "readChunks");
		const whole = vi.spyOn(storage, "readText");
		const loads = vi.spyOn(manager, "loadHistory");
		const fallbacks = { ...SessionManager.historyFallbacks };
		const observations: StartupPromptObservation[] = [];
		const deliveries: Array<BufferedStartupEvent | { type: "session_start" }> = [];
		try {
			opened = await openAgentSession(
				file,
				dir.path(),
				full ? manager.getStorage() : storage,
				{
					...options(dir, "Build with ninja and check each changed parser branch.\n".repeat(2048)),
					extensions: [declareStartupPromptReader],
					sessionManager: manager,
				},
				answerFrom(18000),
			);
			const { session } = opened;
			const runner = session.extensionRunner;
			if (!runner) throw new Error("Expected the buffered startup reader");
			hookManager = runner.createContext().sessionManager;
			startupPromptHooks.set(hookManager, {
				buffered: {
					observe: (event, ctx) => {
						observations.push({ prompt: [...ctx.getSystemPrompt()], usage: ctx.getContextUsage() });
						deliveries.push(event);
					},
					started: () => {
						deliveries.push({ type: "session_start" });
					},
				},
			});
			// Populate the partial open's usage cache before the stored prompt can replace its much larger build.
			const initial = { prompt: [...session.systemPrompt], usage: session.getContextUsage() };
			const line = full
				? undefined
				: manager.readReducer(promptRecordsReducer, { record: digest }).storedPromptRecord?.line;
			if (!full && !line) throw new Error("Expected the stored prompt's physical range");
			for (const event of events) {
				if (event.type === "credential_disabled") {
					const { type: _type, ...payload } = event;
					await runner.emitCredentialDisabled(payload);
				} else {
					const { type: _type, ...payload } = event;
					await runner.emitMcpNotification(payload);
				}
			}
			const beforeInitialize = { deliveries: [...deliveries], ranges: ranges.mock.calls.length };
			const errors: unknown[] = [];
			await initializeExtensions(session, {
				reportSendError: (_action, error) => errors.push(error),
				reportRuntimeError: error => errors.push(error),
			});
			const startupRanges = ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes }));
			await session.prompt("send the buffered startup reader's prompt");
			await session.applyPendingPrompt("stored prompt later boundary");
			return {
				observations,
				deliveries,
				initial,
				line,
				beforeInitialize,
				startupRanges,
				rangeCalls: ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes })),
				chunkCalls: chunks.mock.calls.length,
				wholeCalls: whole.mock.calls.length,
				loadCalls: loads.mock.calls.length,
				fallbacks,
				finalFallbacks: { ...SessionManager.historyFallbacks },
				loaded: manager.isHistoryLoaded(),
				errors,
				requests: opened.requests.map(request => ({
					system: withoutCacheControl(request.system),
					tools: withoutCacheControl(request.tools),
					messages: withoutCacheControl(request.messages),
				})),
			};
		} finally {
			if (hookManager) startupPromptHooks.delete(hookManager);
			try {
				if (opened) await opened.close();
				else await manager.close();
			} finally {
				chunks.mockRestore();
				whole.mockRestore();
				loads.mockRestore();
			}
		}
	} finally {
		ranges.mockRestore();
		reset();
	}
}

for (const eventType of ["credential_disabled", "mcp_notification"] as const) {
	it(`file: buffered ${eventType} sees a full open's restored prompt and populated usage before its first await, in order with one exact range`, async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-buffered-startup-prompt-");
		const reset = deterministic();
		let fixture: { file: string; digest: string };
		try {
			fixture = await seedPrompt(dir, false, { extensions: [declareStartupPromptReader] });
		} finally {
			reset();
		}
		const bytes = await Bun.file(fixture.file).bytes();
		const events: BufferedStartupEvent[] =
			eventType === "credential_disabled"
				? [
						{
							type: eventType,
							provider: "anthropic",
							disabledCause: "first invalid_grant",
							credentialId: 41,
							email: "first@example.test",
							accountId: "first-account",
							orgId: "parser-team",
							orgName: "Parser team",
						},
						{ type: eventType, provider: "anthropic", disabledCause: "second invalid_grant", credentialId: 42 },
					]
				: [
						{
							type: eventType,
							server: "Parser server",
							method: "notifications/tools/list_changed",
							params: { sequence: 1, tools: ["parse"] },
						},
						{
							type: eventType,
							server: "Parser server",
							method: "parser/progress",
							params: { sequence: 2, progress: { completed: true } },
						},
					];
		const reference = await bufferedStartupPromptAnswers(dir, fixture.file, bytes, fixture.digest, events, true);
		const actual = await bufferedStartupPromptAnswers(dir, fixture.file, bytes, fixture.digest, events, false);
		// Compare prompt and usage independently before asserting, so one failure reports both; prompts print as digests.
		const mismatches: Array<{ reader: string; actual: unknown; expected: unknown }> = [];
		const actualPrompts = actual.observations.map(observation => observation.prompt);
		const referencePrompts = reference.observations.map(observation => observation.prompt);
		if (!Bun.deepEquals(actualPrompts, referencePrompts)) {
			mismatches.push({
				reader: "prompt",
				actual: actualPrompts.map(systemPromptDigest),
				expected: referencePrompts.map(systemPromptDigest),
			});
		}
		const actualUsage = actual.observations.map(observation => observation.usage);
		const referenceUsage = reference.observations.map(observation => observation.usage);
		if (!Bun.deepEquals(actualUsage, referenceUsage)) {
			mismatches.push({ reader: "usage", actual: actualUsage, expected: referenceUsage });
		}
		expect(mismatches).toEqual([]);
		expect(actual.observations).toHaveLength(2);
		expect(reference.observations).toHaveLength(2);
		for (const observation of [...actual.observations, ...reference.observations]) {
			expect(observation.usage).toBeDefined();
			expect(observation.usage!.tokens).toBeGreaterThan(0);
			expect(observation.usage!.contextWindow).toBeGreaterThan(0);
			expect(systemPromptDigest(observation.prompt)).toBe(fixture.digest);
		}
		expect(actual.initial.usage).toBeDefined();
		expect(actual.initial.usage!.tokens).not.toBe(reference.observations[0]!.usage!.tokens);
		expect(systemPromptDigest(actual.initial.prompt)).not.toBe(fixture.digest);
		expect(actual.beforeInitialize).toEqual({ deliveries: [], ranges: 0 });
		expect(reference.beforeInitialize.deliveries).toEqual([]);
		expect(actual.deliveries).toEqual([...events, { type: "session_start" }]);
		expect(reference.deliveries).toEqual(actual.deliveries);
		if (!actual.line) throw new Error("Expected the stored prompt's physical range");
		expect(actual.startupRanges).toEqual([actual.line]);
		expect(actual.rangeCalls).toEqual([actual.line]);
		expect(actual.chunkCalls).toBe(0);
		expect(actual.wholeCalls).toBe(0);
		expect(actual.loaded).toBe(false);
		expect(reference.loaded).toBe(true);
		for (const result of [actual, reference]) {
			expect(result.errors).toEqual([]);
			expect(result.loadCalls).toBe(0);
			expect(result.finalFallbacks).toEqual(result.fallbacks);
			expect(result.requests).toHaveLength(1);
		}
		expect(actual.requests[0]).toEqual(reference.requests[0]);
	}, 120_000);
}

/** Run identical startup hooks and a first request against a real full open or a range-capable partial open. */
async function startupPromptAnswers(
	dir: TempDir,
	store: MemoryWindowStore,
	fixture: StartupPromptFixture,
	full: boolean,
) {
	const reset = deterministic(REOPEN_IDS);
	let opened: OpenedSession | undefined;
	let hookManager: ExtensionContext["sessionManager"] | undefined;
	const ranges = vi.spyOn(store.storage, "readBytesRange");
	const phases: Record<string, ReadCounts> = {};
	const phaseRanges: Record<string, number> = {};
	let previousRanges = 0;
	const capture = (phase: string) => {
		phases[phase] = store.counter.stop();
		phaseRanges[phase] = ranges.mock.calls.length - previousRanges;
		previousRanges = ranges.mock.calls.length;
	};
	const hooks: StartupPromptObservation[] = [];
	const observe = (ctx: ExtensionContext) => {
		hooks.push({ prompt: [...ctx.getSystemPrompt()], usage: ctx.getContextUsage() });
	};
	const startup: StartupPromptHooks = {
		resources: fixture.startupResources,
		observe: async ctx => {
			observe(ctx);
			if (fixture.rebuild) {
				await opened!.session.setActiveToolPresentation(["read", "write"], [], true);
				observe(ctx);
			}
		},
	};
	try {
		if (!full) await installMemoryTranscript(store, fixture.bytes);
		const inputs = await fixture.inputs();
		const fallbacks = { ...SessionManager.historyFallbacks };
		store.counter.start(true);
		const manager = full
			? await openFullReference(fixture.file, dir.path(), fixture.bytes)
			: await SessionManager.open(store.target, dir.path(), store.storage, { suppressBreadcrumb: true });
		capture("open");
		const chunks = vi.spyOn(store.storage, "readChunks");
		const whole = vi.spyOn(store.storage, "readText");
		const windows = vi.spyOn(manager, "readReducerWindow");
		try {
			store.counter.start(true);
			opened = await openAgentSession(
				full ? fixture.file : store.target,
				dir.path(),
				full ? manager.getStorage() : store.storage,
				{
					...options(dir, "Build with make."),
					...inputs,
					extensions: [declareStartupPromptReader],
					sessionManager: manager,
				},
				answerFrom(12000),
			);
			hookManager = opened.session.extensionRunner?.createContext().sessionManager;
			if (!hookManager) throw new Error("Expected the declared startup extension");
			startupPromptHooks.set(hookManager, startup);
			// A startup consumer can cache tool-schema token counts before the stored surface is installed.
			opened.session.getContextUsage();
			capture("SDK");
			const initialDigest = systemPromptDigest(opened.session.baseSystemPrompt);
			const lines = full
				? []
				: fixture.digests.map(digest => {
						const line = manager.readReducer(promptRecordsReducer, { record: digest }).storedPromptRecord?.line;
						if (!line) throw new Error("Expected the stored prompt's physical range");
						return line;
					});
			const declines = SessionTools.storedPromptRestoreDeclines["operator-inputs-changed"] ?? 0;
			const errors: unknown[] = [];
			store.counter.start(true);
			await initializeExtensions(opened.session, {
				reportSendError: (_action, error) => errors.push(error),
				reportRuntimeError: error => errors.push(error),
			});
			capture("hooks");
			expect(errors).toEqual([]);
			const declined = (SessionTools.storedPromptRestoreDeclines["operator-inputs-changed"] ?? 0) - declines;
			store.counter.start(true);
			await readRpcPromptState(opened.session);
			capture("get_state");
			store.counter.start(true);
			await opened.session.prompt("send the startup hook's selected prompt");
			capture("first request");
			await opened.session.applyPendingPrompt("stored prompt later boundary");
			expect(manager.isHistoryLoaded()).toBe(full);
			expect(chunks).not.toHaveBeenCalled();
			expect(whole).not.toHaveBeenCalled();
			expect(SessionManager.historyFallbacks).toEqual(fallbacks);
			expect(opened.requests).toHaveLength(1);
			return {
				hooks,
				lines,
				phases,
				phaseRanges,
				declined,
				initialDigest,
				rangeCalls: ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes })),
				labels: windows.mock.calls
					.filter(([reducer]) => reducer.id === promptRecordsReducer.id)
					.map(call => call[5]),
				request: {
					system: withoutCacheControl(opened.requests[0]!.system),
					tools: withoutCacheControl(opened.requests[0]!.tools),
					messages: withoutCacheControl(opened.requests[0]!.messages),
				},
			};
		} finally {
			if (!opened) await manager.close();
			chunks.mockRestore();
			whole.mockRestore();
			windows.mockRestore();
		}
	} finally {
		if (hookManager) startupPromptHooks.delete(hookManager);
		store.counter.stop();
		try {
			await opened?.close();
		} finally {
			ranges.mockRestore();
			reset();
		}
	}
}

const STARTUP_PROMPT_CASES = [
	{
		kind: "changed-context",
		name: "session_start sees the restored changed-context prompt and context usage, and sends a full open's first request",
	},
	{
		kind: "operator-frame",
		name: "session_start counts a declined operator-frame restore and sees this process's full-open prompt",
	},
	{
		kind: "held-settings",
		name: "session_start restores equal-digest live-cache held settings and sends a full open's request",
	},
	{
		kind: "hook-rebuild",
		name: "session_start sees restored A then immediately committed B with B's recorded listing in the first request",
	},
	{
		kind: "same-inputs",
		name: "same-input session_start and resources_discover read no stored prompt, just like a no-prompt session",
	},
] as const;

for (const backend of MEMORY_STORES.filter(({ kind }) => kind === "file" || kind === "sqlite" || kind === "postgres")) {
	for (const scenario of STARTUP_PROMPT_CASES) {
		it.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
			`${backend.kind}: ${scenario.name}`,
			async () => {
				using _cut = readFromCutInThisCase();
				using dir = TempDir.createSync("@omp-startup-prompt-");
				let fixture: StartupPromptFixture;
				if (scenario.kind === "held-settings") {
					const seed = await seedHeldChange(dir, { extensions: [declareStartupPromptReader] });
					await Bun.write(seed.overlay, personalityConfig("default"));
					const full = await openFullReference(seed.file, dir.path(), await Bun.file(seed.file).bytes());
					const digest = full.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
					await full.close();
					if (!digest) throw new Error("Expected the held prompt's digest");
					fixture = {
						file: seed.file,
						bytes: await Bun.file(seed.file).bytes(),
						digests: [digest],
						inputs: async () => ({ settings: await overlaySettings(dir, seed.overlay) }),
					};
				} else {
					const reset = deterministic();
					try {
						if (scenario.kind === "hook-rebuild") {
							const seed = await seedPromptPair(dir, [declareStartupPromptReader]);
							fixture = {
								file: seed.file,
								bytes: seed.bytes,
								digests: [seed.aDigest, seed.bDigest],
								inputs: async () => ({ toolNames: ["read", "write", "bash"] }),
								rebuild: true,
							};
						} else {
							const startupResources = scenario.kind === "same-inputs";
							const seed = await seedPrompt(
								dir,
								false,
								startupResources
									? { extensions: [declareStartupPromptReader], mergeDiscoveredSkillPaths: true }
									: { extensions: [declareStartupPromptReader] },
								{ resources: startupResources },
							);
							fixture = {
								file: seed.file,
								bytes: await Bun.file(seed.file).bytes(),
								digests: [seed.digest],
								startupResources,
								inputs: async () =>
									scenario.kind === "changed-context"
										? { contextFiles: [{ path: dir.join("AGENTS.md"), content: "Build with ninja." }] }
										: scenario.kind === "operator-frame"
											? { customSystemPrompt: "You keep the build of this repository working." }
											: { mergeDiscoveredSkillPaths: true },
							};
						}
					} finally {
						reset();
					}
				}
				const store = await memoryWindowStore(backend.kind, backend.url);
				try {
					const reference = await startupPromptAnswers(dir, store, fixture, true);
					const actual = await startupPromptAnswers(dir, store, fixture, false);
					expect(actual.hooks).toHaveLength(fixture.rebuild ? 2 : 1);
					expect(actual.hooks[0]!.prompt).toEqual(reference.hooks[0]!.prompt);
					if (scenario.kind === "changed-context") {
						expect(reference.hooks[0]!.usage).toBeDefined();
						expect(actual.hooks[0]!.usage).toBeDefined();
					}
					expect(actual.hooks[0]!.usage).toEqual(reference.hooks[0]!.usage);
					if (fixture.rebuild) {
						expect(systemPromptDigest(actual.hooks[0]!.prompt)).toBe(fixture.digests[0]);
						expect(actual.hooks[1]!.prompt).toEqual(reference.hooks[1]!.prompt);
						expect(systemPromptDigest(actual.hooks[1]!.prompt)).toBe(fixture.digests[1]);
						expect(actual.request.messages).toContain("stored-only-tool");
						expect(actual.request.messages).toContain("stored-only-skill");
						expect(actual.request.messages).toContain("stored-only-device");
					}
					expect(actual.request).toEqual(reference.request);
					expect(actual.phaseRanges.open).toBe(0);
					expect(actual.phaseRanges.SDK).toBe(0);
					expect(actual.phaseRanges.get_state).toBe(0);
					expect(actual.phaseRanges["first request"]).toBe(0);
					expect(actual.phases.SDK!.bytes).toBe(0);
					expect(actual.phases.get_state!.bytes).toBe(0);
					expect(actual.phases["first request"]!.bytes).toBe(0);
					const expectedLines = scenario.kind === "same-inputs" ? [] : actual.lines;
					expect(actual.rangeCalls).toEqual(expectedLines);
					expect(actual.phaseRanges.hooks).toBe(expectedLines.length);
					expect(actual.phases.hooks!.bytes).toBe(expectedLines.reduce((sum, line) => sum + line.bytes, 0));
					expect(actual.phases.hooks!.perCallBytes).toEqual(expectedLines.map(line => line.bytes));
					if (expectedLines.length > 0) expect(actual.labels[0]).toBe("stored prompt session_start");
					expect(actual.declined).toBe(scenario.kind === "operator-frame" ? 1 : 0);
					if (scenario.kind === "same-inputs" || scenario.kind === "held-settings") {
						expect(actual.initialDigest).toBe(fixture.digests[0]);
					}
					if (scenario.kind === "same-inputs") {
						const seed = await seedPrompts(
							dir,
							{ model: UNBOUND_MODEL, before: 0, after: 0, replyAfterCut: true },
							{ extensions: [declareStartupPromptReader], mergeDiscoveredSkillPaths: true },
							{ resources: true },
						);
						const noPrompt = await startupPromptAnswers(
							dir,
							store,
							{
								file: seed.file,
								bytes: await Bun.file(seed.file).bytes(),
								digests: [],
								inputs: fixture.inputs,
								startupResources: true,
							},
							false,
						);
						expect(noPrompt.rangeCalls).toEqual([]);
						for (const phase of ["open", "SDK", "hooks"]) {
							expect(actual.phaseRanges[phase]).toBe(noPrompt.phaseRanges[phase]);
							expect(actual.phases[phase]!.bytes).toBe(noPrompt.phases[phase]!.bytes);
							expect(actual.phases[phase]!.calls).toBe(noPrompt.phases[phase]!.calls);
						}
					}
				} finally {
					await store.close();
				}
			},
			240_000,
		);
	}

	it.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind}: concurrent get_state calls without startup hooks share one pending stored-prompt range read`,
		async () => {
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-prompt-state-dedup-");
			const seed = await seedPrompt(dir, false);
			const store = await memoryWindowStore(backend.kind, backend.url);
			try {
				await installMemoryTranscript(store, await Bun.file(seed.file).bytes());
				const opened = await openAgentSession(
					store.target,
					dir.path(),
					store.storage,
					options(dir, "Build with ninja."),
					answerFrom(14000),
				);
				const read = store.storage.readBytesRange!.bind(store.storage);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const ranges = vi.spyOn(store.storage, "readBytesRange").mockImplementation(async (file, start, bytes) => {
					entered.resolve();
					await release.promise;
					return read(file, start, bytes);
				});
				try {
					const first = readRpcPromptState(opened.session);
					await entered.promise;
					const second = readRpcPromptState(opened.session);
					release.resolve();
					for (const state of await Promise.all([first, second])) {
						expect(withoutCacheControl(state.systemPrompt.map(text => ({ type: "text", text })))).toBe(
							seed.system,
						);
					}
					const line = opened.manager.readReducer(promptRecordsReducer, { record: seed.digest }).storedPromptRecord
						?.line;
					if (!line) throw new Error("Expected the stored prompt's physical range");
					expect(ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([line]);
					expect(opened.manager.isHistoryLoaded()).toBe(false);
				} finally {
					release.resolve();
					await opened.close();
					ranges.mockRestore();
				}
			} finally {
				await store.close();
			}
		},
		120_000,
	);
}

type RecallPromptPlacement = "trimmed" | "unrecorded" | "kept";

interface RecallPromptFixture {
	file: string;
	bytes: Uint8Array;
	digest: string;
	system: string;
	lastBlock: string;
}

const RESTORE_RECALL_SCOPE = "test.prompt-restore.recall";

/** Two followed recalls force real bound trimming; the stored last block may be old, absent or still kept. */
async function seedRecallPrompt(dir: TempDir, placement: RecallPromptPlacement): Promise<RecallPromptFixture> {
	let lastBlock = "";
	const recalls = (manager: SessionManager, text: string) => {
		lastBlock = text;
		const texts = {
			trimmed: [text, "the newer recall replaces the stored prompt's recall"],
			unrecorded: ["an older recall unrelated to the prompt", "a newer recall unrelated to the prompt"],
			kept: ["an older recall unrelated to the prompt", text],
		};
		for (const recall of texts[placement]) {
			persistRecall(manager, RESTORE_RECALL_SCOPE, { text: recall, memories: [] });
			manager.appendMessage(user("a turn followed this recall"));
			manager.appendMessage(assistant("the recall's turn completed", "anthropic"));
		}
	};
	const fixture = await seedPrompt(dir, false, { extensions: [declareStartupPromptReader] }, undefined, recalls);
	return { ...fixture, lastBlock, bytes: await Bun.file(fixture.file).bytes() };
}

/** Fixed-reason counter deltas contain no prompt bodies and distinguish planned reads from unrelated fallbacks. */
function countsSince(before: Readonly<Record<string, number>>, after: Readonly<Record<string, number>>) {
	return Object.fromEntries(
		Object.entries(after)
			.filter(([reason, count]) => count !== (before[reason] ?? 0))
			.map(([reason, count]) => [reason, count - (before[reason] ?? 0)]),
	);
}

/**
 * A real full open fixes restoration at construction. A partial open must make the same decision before its startup
 * hooks and first request, even if recalls arrive after construction or a benign append lands inside its prefix read.
 */
async function recallRestoreAnswers(
	dir: TempDir,
	store: MemoryWindowStore,
	fixture: RecallPromptFixture,
	full: boolean,
	change: "none" | "append" | "read-failure" = "none",
) {
	const reset = deterministic(REOPEN_IDS);
	let opened: OpenedSession | undefined;
	let hookManager: ExtensionContext["sessionManager"] | undefined;
	const hooks: StartupPromptObservation[] = [];
	const fallbacks = { ...SessionManager.historyFallbacks };
	const declines = { ...SessionTools.storedPromptRestoreDeclines };
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const prefixRefs: WeakRef<SessionEntry>[] = [];
	const prefixIds: string[] = [];
	try {
		if (!full) await installMemoryTranscript(store, fixture.bytes);
		const manager = full
			? await openFullReference(fixture.file, dir.path(), fixture.bytes)
			: await SessionManager.open(store.target, dir.path(), store.storage, { suppressBreadcrumb: true });
		expect(manager.isHistoryLoaded()).toBe(full);
		const storage = manager.getStorage();
		const chunks = store.storage.readChunks!.bind(store.storage);
		const ranges = vi.spyOn(store.storage, "readBytesRange");
		const whole = vi.spyOn(storage, "readText");
		const loads = vi.spyOn(manager, "loadHistory");
		const info = vi.spyOn(logger, "info");
		const warn = vi.spyOn(logger, "warn");
		const reads = vi.spyOn(store.storage, "readChunks").mockImplementation((file: string, ...rest: unknown[]) => {
			return (async function* () {
				if (!full && change === "read-failure") throw new Error("recall prefix is unavailable");
				let paused = false;
				for await (const chunk of Reflect.apply(chunks, store.storage, [file, ...rest])) {
					yield chunk;
					if (!full && change === "append" && !paused) {
						paused = true;
						entered.resolve();
						await release.promise;
					}
				}
			})();
		});
		const step = recallStateReader.step;
		const fold = vi.spyOn(recallStateReader, "step").mockImplementation((state, entry, context) => {
			if (prefixRefs.length < 8) {
				prefixRefs.push(new WeakRef(entry));
				prefixIds.push(entry.id);
			}
			step(state, entry, context);
		});
		try {
			const materializations = manager.coldStoreStats().materializations;
			opened = await openAgentSession(
				full ? fixture.file : store.target,
				dir.path(),
				storage,
				{
					...options(dir, "Build with ninja."),
					extensions: [declareStartupPromptReader],
					sessionManager: manager,
				},
				answerFrom(22000),
			);
			expect(opened.path).toBe(full ? "full" : "partial");
			expect(ranges).not.toHaveBeenCalled();
			expect(reads).not.toHaveBeenCalled();
			expect(whole).not.toHaveBeenCalled();
			if (!full) expect(manager.coldStoreStats().materializations).toBe(materializations);
			// Only fallback folding, not the SDK's bounded fold, contributes to the lifetime probe below.
			prefixRefs.length = 0;
			prefixIds.length = 0;
			hookManager = opened.session.extensionRunner?.createContext().sessionManager;
			if (!hookManager) throw new Error("Expected the declared startup reader");
			startupPromptHooks.set(hookManager, {
				observe: ctx => {
					hooks.push({ prompt: [...ctx.getSystemPrompt()], usage: ctx.getContextUsage() });
				},
			});
			if (change === "append") {
				persistRecall(manager, RESTORE_RECALL_SCOPE, { text: fixture.lastBlock, memories: [] });
			}
			if (full && change === "append") {
				manager.appendCustomEntry("test.benign-startup-append", { arrived: true });
			}
			const errors: unknown[] = [];
			const startup = initializeExtensions(opened.session, {
				reportSendError: (_action, error) => errors.push(error),
				reportRuntimeError: error => errors.push(error),
			});
			if (!full && change === "append") {
				// A rejection or missing fallback cannot strand this test on the read barrier.
				const arrival = await Promise.race([entered.promise.then(() => "reading"), startup.then(() => "settled")]);
				expect(arrival).toBe("reading");
				manager.appendCustomEntry("test.benign-startup-append", { arrived: true });
				release.resolve();
			}
			await startup;
			const startupReads = reads.mock.calls.length;
			const startupRanges = ranges.mock.calls.length;
			const state = await readRpcPromptState(opened.session);
			await opened.session.prompt("send the recall-checked startup prompt");
			await opened.session.applyPendingPrompt("stored prompt later recall boundary");
			await readRpcPromptState(opened.session);
			expect(reads).toHaveBeenCalledTimes(startupReads);
			expect(ranges).toHaveBeenCalledTimes(startupRanges);
			expect(loads).not.toHaveBeenCalled();
			expect(whole).not.toHaveBeenCalled();
			expect(opened.requests).toHaveLength(1);
			if (!full) {
				expect(manager.getLoadedBranch().filter(entry => prefixIds.includes(entry.id))).toEqual([]);
			}
			// Observer records are not session state: keep what the assertions read, then release them before the GC.
			const planned = info.mock.calls.flatMap(([message, detail]) =>
				message === "Session stored prompt session_start window past the record's bound: planned whole read"
					? [detail]
					: [],
			);
			const warnings = warn.mock.calls.map(([message]) => String(message));
			const disagreements = warnings.filter(message => message.includes("window disagrees with transcript"));
			const unavailable = warnings.filter(
				message => message === "Stored prompt restore recall transcript unavailable",
			);
			const rangeCount = ranges.mock.calls.length;
			const wholeReads = reads.mock.calls.length;
			reads.mockClear();
			info.mockClear();
			warn.mockClear();
			fold.mockClear();
			fold.mockRestore();
			const prefixCount = prefixRefs.length;
			const retainedPrefix = await liveAfterGc(prefixRefs);
			return {
				hooks,
				state: state.systemPrompt,
				request: {
					system: withoutCacheControl(opened.requests[0]!.system),
					tools: withoutCacheControl(opened.requests[0]!.tools),
					messages: withoutCacheControl(opened.requests[0]!.messages),
				},
				fullRequest: withoutCacheControl(opened.requests[0]!),
				errors,
				// Read after the collection, so the partial manager stays live through it.
				loaded: manager.isHistoryLoaded(),
				fallbacks: countsSince(fallbacks, SessionManager.historyFallbacks),
				declines: countsSince(declines, SessionTools.storedPromptRestoreDeclines),
				ranges: rangeCount,
				wholeReads,
				planned,
				disagreements,
				unavailable,
				prefixCount,
				retainedPrefix,
			};
		} finally {
			release.resolve();
			fold.mockClear();
			fold.mockRestore();
			reads.mockRestore();
			ranges.mockRestore();
			whole.mockRestore();
			loads.mockRestore();
			info.mockRestore();
			warn.mockRestore();
			if (!opened) await manager.close();
		}
	} finally {
		if (hookManager) startupPromptHooks.delete(hookManager);
		try {
			await opened?.close();
		} finally {
			reset();
		}
	}
}

for (const backend of MEMORY_STORES.filter(({ kind }) => kind === "file" || kind === "sqlite" || kind === "postgres")) {
	describe.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind} frozen recall prompt restoration`,
		() => {
			for (const scenario of ["trimmed", "append", "kept", "read-failure"] as const) {
				it(`${scenario}: startup hooks and the complete first request match the real open-time full open, without retaining history or re-reading`, async () => {
					using _cut = readFromCutInThisCase();
					using dir = TempDir.createSync("@omp-frozen-recall-prompt-");
					const reset = deterministic();
					let fixture: RecallPromptFixture;
					try {
						const placement = scenario === "append" ? "unrecorded" : scenario === "kept" ? "kept" : "trimmed";
						fixture = await seedRecallPrompt(dir, placement);
					} finally {
						reset();
					}
					const store = await memoryWindowStore(backend.kind, backend.url);
					try {
						const change = scenario === "append" || scenario === "read-failure" ? scenario : "none";
						const reference = await recallRestoreAnswers(dir, store, fixture, true, change);
						const actual = await recallRestoreAnswers(dir, store, fixture, false, change);
						expect(actual.hooks).toHaveLength(1);
						expect(actual.hooks).toEqual(reference.hooks);
						expect(actual.state).toEqual(reference.state);
						expect(actual.request).toEqual(reference.request);
						expect(actual.fullRequest).toEqual(reference.fullRequest);
						expect(actual.errors).toEqual([]);
						expect(reference.errors).toEqual([]);
						expect(actual.loaded).toBe(false);
						expect(reference.loaded).toBe(true);
						expect(actual.disagreements).toEqual([]);
						expect(actual.ranges).toBe(1);
						expect(reference.fallbacks).toEqual({});
						if (scenario === "kept") {
							expect(actual.wholeReads).toBe(0);
							expect(actual.fallbacks).toEqual({});
							expect(actual.planned).toEqual([]);
						} else {
							const reason = pastReducerBound(recallReducer, DEFERRED_PROMPT_RECALL_PAST_BOUND).message;
							expect(actual.wholeReads).toBe(1);
							expect(actual.fallbacks).toEqual({ [reason]: 1 });
							expect(actual.planned).toEqual([expect.objectContaining({ reducer: recallReducer.id, reason })]);
						}
						if (scenario === "trimmed" || scenario === "append") {
							expect(actual.prefixCount).toBe(8);
							expect(actual.retainedPrefix).toBeLessThanOrEqual(1);
						}
						if (scenario === "append") {
							expect(actual.request.system).toBe(fixture.system);
							expect(actual.declines).toEqual({});
						} else {
							expect(actual.request.system).not.toBe(fixture.system);
							expect(actual.declines).toEqual({
								[scenario === "read-failure" ? "recall-unreadable" : "recall-mismatch"]: 1,
							});
						}
						expect(actual.unavailable).toHaveLength(scenario === "read-failure" ? 1 : 0);
					} finally {
						await store.close();
					}
				}, 240_000);
			}
		},
	);
}

/** A real legacy hook forces admission to load history before prompt application. */
const legacyRecallStartupReader: ExtensionFactory = pi => {
	pi.on("session_start", (_event, ctx) => {
		legacyRecallStartupPrompts.get(ctx.sessionManager)?.push([...ctx.getSystemPrompt()]);
	});
};

const legacyRecallStartupPrompts = new WeakMap<ExtensionContext["sessionManager"], string[][]>();

/**
 * The SDK caller edits a now-loaded older recall after construction, either only in memory or by a persisted whole
 * rewrite. The former must still answer from the original prefix; the latter invalidates its stored byte boundary.
 */
async function legacyRecallRestoreAnswers(
	dir: TempDir,
	store: MemoryWindowStore,
	fixture: RecallPromptFixture,
	full: boolean,
	change: "none" | "body-update" | "whole-rewrite",
) {
	const reset = deterministic(REOPEN_IDS);
	let opened: OpenedSession | undefined;
	let hookManager: ExtensionContext["sessionManager"] | undefined;
	const hooks: string[][] = [];
	try {
		if (!full) await installMemoryTranscript(store, fixture.bytes);
		const manager = full
			? await openFullReference(fixture.file, dir.path(), fixture.bytes)
			: await SessionManager.open(store.target, dir.path(), store.storage, { suppressBreadcrumb: true });
		try {
			opened = await openAgentSession(
				full ? fixture.file : store.target,
				dir.path(),
				manager.getStorage(),
				{
					...options(dir, "Build with ninja."),
					extensions: [declareStartupPromptReader, legacyRecallStartupReader],
					sessionManager: manager,
				},
				answerFrom(24000),
			);
			expect(manager.isHistoryLoaded()).toBe(full);
			const initialPrompt = [...opened.session.systemPrompt];
			const reads = vi.spyOn(store.storage, "readChunks");
			const ranges = vi.spyOn(store.storage, "readBytesRange");
			const info = vi.spyOn(logger, "info");
			const warn = vi.spyOn(logger, "warn");
			const load = manager.loadHistory.bind(manager);
			let fallbacks: Readonly<Record<string, number>> = { ...SessionManager.historyFallbacks };
			const historyLoads = SessionManager.transcriptLoads.history;
			let materialized = false;
			const afterHistory = async () => {
				// Set before any await: a nested load the edit or rewrite starts edits nothing a second time.
				materialized = true;
				expect(manager.isHistoryLoaded()).toBe(true);
				const query = { scope: undefined, texts: [fixture.lastBlock] };
				const entries = manager.getEntries();
				const branch = manager.getBranch();
				expect(fullReadSessionReducer(recallReducer, entries, branch, Date.now(), query).recorded).toEqual([false]);
				if (change !== "none") {
					const recall = branch.find(entry => entry.type === "custom" && entry.customType === "memory_recall");
					if (!recall) throw new Error("Expected the pre-cut recall the SDK caller can edit");
					manager.updateEntryBody(recall.id, entry => {
						if (entry.type !== "custom" || !isRecord(entry.data)) throw new Error("Expected recall data");
						entry.data = { ...entry.data, text: fixture.lastBlock };
					});
					expect(fullReadSessionReducer(recallReducer, entries, branch, Date.now(), query).recorded).toEqual([
						true,
					]);
					if (change === "whole-rewrite") await manager.rewriteEntries();
				}
				// Admission and an explicit rewrite are separate from the deferred restore's planned read.
				reads.mockClear();
				ranges.mockClear();
				fallbacks = { ...SessionManager.historyFallbacks };
			};
			const loads = vi.spyOn(manager, "loadHistory").mockImplementation(async reason => {
				await load(reason);
				if (!materialized && manager.isHistoryLoaded()) await afterHistory();
			});
			try {
				if (full) await afterHistory();
				hookManager = opened.session.extensionRunner?.createContext().sessionManager;
				if (!hookManager) throw new Error("Expected the legacy startup hook");
				legacyRecallStartupPrompts.set(hookManager, hooks);
				const errors: unknown[] = [];
				await initializeExtensions(opened.session, {
					reportSendError: (_action, error) => errors.push(error),
					reportRuntimeError: error => errors.push(error),
				});
				expect(materialized).toBe(true);
				const startupReads = reads.mock.calls.length;
				const startupRanges = ranges.mock.calls.length;
				const state = await readRpcPromptState(opened.session);
				await opened.session.prompt("send the legacy-admitted recall prompt");
				await opened.session.applyPendingPrompt("stored prompt later legacy recall boundary");
				await readRpcPromptState(opened.session);
				expect(reads).toHaveBeenCalledTimes(startupReads);
				expect(ranges).toHaveBeenCalledTimes(startupRanges);
				// The transcript-load counter, not the API call count, says how often older history was spliced in.
				expect(SessionManager.transcriptLoads.history - historyLoads).toBe(full ? 0 : 1);
				expect(errors).toEqual([]);
				expect(manager.isHistoryLoaded()).toBe(true);
				expect(hooks).toHaveLength(1);
				expect(opened.requests).toHaveLength(1);
				const planned = info.mock.calls.filter(
					([message]) =>
						message === "Session stored prompt session_start window past the record's bound: planned whole read",
				);
				const unavailable = warn.mock.calls.filter(
					([message]) => message === "Stored prompt restore recall transcript unavailable",
				);
				return {
					hooks,
					state: state.systemPrompt,
					initialPrompt,
					request: {
						system: withoutCacheControl(opened.requests[0]!.system),
						tools: withoutCacheControl(opened.requests[0]!.tools),
						messages: withoutCacheControl(opened.requests[0]!.messages),
					},
					fullRequest: withoutCacheControl(opened.requests[0]!),
					reads: startupReads,
					ranges: startupRanges,
					planned: planned.length,
					unavailable: unavailable.length,
					fallbacks: countsSince(fallbacks, SessionManager.historyFallbacks),
				};
			} finally {
				loads.mockRestore();
				reads.mockRestore();
				ranges.mockRestore();
				info.mockRestore();
				warn.mockRestore();
			}
		} finally {
			if (!opened) await manager.close();
		}
	} finally {
		if (hookManager) legacyRecallStartupPrompts.delete(hookManager);
		try {
			await opened?.close();
		} finally {
			reset();
		}
	}
}

for (const backend of MEMORY_STORES.filter(({ kind }) => kind === "file" || kind === "sqlite" || kind === "postgres")) {
	describe.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind} frozen recall after legacy history materialization`,
		() => {
			for (const change of ["none", "body-update", "whole-rewrite"] as const) {
				it(`${change}: benign materialization and SDK body edits preserve the open-time decision; a rewritten prefix declines once`, async () => {
					using _cut = readFromCutInThisCase();
					using dir = TempDir.createSync("@omp-legacy-frozen-recall-");
					const reset = deterministic();
					let fixture: RecallPromptFixture;
					try {
						fixture = await seedRecallPrompt(dir, "unrecorded");
					} finally {
						reset();
					}
					const store = await memoryWindowStore(backend.kind, backend.url);
					try {
						const reference = await legacyRecallRestoreAnswers(dir, store, fixture, true, change);
						const actual = await legacyRecallRestoreAnswers(dir, store, fixture, false, change);
						expect(reference.request.system).toBe(fixture.system);
						expect(reference.fallbacks).toEqual({});
						expect(reference.unavailable).toBe(0);
						expect(actual.ranges).toBe(0);
						if (change === "whole-rewrite") {
							expect(actual.hooks[0]).toEqual(actual.initialPrompt);
							expect(actual.state).toEqual(actual.initialPrompt);
							expect(actual.request.system).not.toBe(fixture.system);
							expect(actual.reads).toBe(0);
							expect(actual.fallbacks).toEqual({});
							expect(actual.planned).toBe(0);
							expect(actual.unavailable).toBe(1);
						} else {
							expect(actual.hooks).toEqual(reference.hooks);
							expect(actual.state).toEqual(reference.state);
							expect(actual.request).toEqual(reference.request);
							expect(actual.fullRequest).toEqual(reference.fullRequest);
							expect(actual.reads).toBe(1);
							expect(actual.planned).toBe(1);
							expect(actual.unavailable).toBe(0);
							const reason = pastReducerBound(recallReducer, DEFERRED_PROMPT_RECALL_PAST_BOUND).message;
							expect(actual.fallbacks).toEqual({ [reason]: 1 });
						}
					} finally {
						await store.close();
					}
				}, 240_000);
			}
		},
	);
}

/** The mark each unused prompt body starts with: the capture observation counts the strings that carry it. */
const UNUSED_PROMPT_MARK = "unused prompt body of another build";
/** UTF-16 units of each unused prompt body: far more than every entry a frozen capture without one holds. */
const UNUSED_BODY_UNITS = 256 * 1024;

/** The unused prompt bodies a resident tail can hold: another build's stored prompt, or `session_init` fields. */
const UNUSED_PROMPT_KINDS = ["system-prompt", "session_init"] as const;
type UnusedPromptKind = (typeof UNUSED_PROMPT_KINDS)[number];

/** A distinct prompt body no compression shrinks much: hex digits of hashes after the mark and `label`. */
function unusedPromptBody(label: string): string {
	let text = `${UNUSED_PROMPT_MARK}: ${label} `;
	for (let index = 0; text.length < UNUSED_BODY_UNITS; index++) {
		text += Bun.hash(`${label}:${index}`).toString(16).padStart(16, "0");
	}
	return text;
}

/** The newest `session_init`: its prompt, held base and live build are the session's live state, never unused. */
function activeSessionInit() {
	return {
		systemPrompt: ["the active build's prompt"],
		task: "the active build's task",
		tools: ["read"],
		heldChangeBase: { systemPrompt: ["the active build's held base"], settings: [] },
		livePromptBuild: { promptDigest: "active-build-digest", build: ["the active build's live prompt"] },
	};
}

/** The fields of `entry` that {@link activeSessionInit} gives, as the manager holds them; undefined for others. */
function sessionInitState(entry: SessionEntry | undefined) {
	if (!entry || entry.type !== "session_init") return undefined;
	const { systemPrompt, task, tools, heldChangeBase, livePromptBuild } = entry;
	return { systemPrompt, task, tools, heldChangeBase, livePromptBuild };
}

/** What {@link appendUnusedPrompts} recorded: ids, and only weak references to the bodies. */
interface UnusedPrompts {
	/** The entries whose prompt bodies the deferred restore never reads. */
	unused: string[];
	/** The newest `session_init`, appended after the unused one; undefined for a stored prompt record. */
	active: string | undefined;
	/** Each unused body's list, as the manager's own entry holds it. */
	bodies: WeakRef<object>[];
}

/** Records `kind`'s unused prompt bodies at the end of the resident tail, as another build of the session did. */
function appendUnusedPrompts(manager: SessionManager, kind: UnusedPromptKind): UnusedPrompts {
	if (kind === "system-prompt") {
		const blocks = [unusedPromptBody("system-prompt blocks")];
		const id = manager.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, {
			digest: systemPromptDigest(blocks),
			blocks,
			toolNames: [],
			xdevNames: [],
			skills: [],
			operatorDigest: "another-build",
		});
		const entry = manager.getEntry(id);
		if (!entry || entry.type !== "custom" || !isRecord(entry.data) || !Array.isArray(entry.data.blocks)) {
			throw new Error("Expected the other build's stored prompt blocks");
		}
		return { unused: [id], active: undefined, bodies: [new WeakRef(entry.data.blocks)] };
	}
	const unused = manager.appendSessionInit({
		systemPrompt: [unusedPromptBody("session_init systemPrompt")],
		task: unusedPromptBody("session_init task"),
		tools: ["read"],
		heldChangeBase: { systemPrompt: [unusedPromptBody("session_init heldChangeBase")], settings: [] },
		livePromptBuild: {
			promptDigest: "earlier-build-digest",
			build: [unusedPromptBody("session_init livePromptBuild")],
		},
	});
	// A later init: the cold policy keeps only the newest whole, so a cut after both leaves the earlier one cold.
	const active = manager.appendSessionInit(activeSessionInit());
	const entry = manager.getEntry(unused);
	if (
		!entry ||
		entry.type !== "session_init" ||
		!Array.isArray(entry.systemPrompt) ||
		!entry.heldChangeBase ||
		!entry.livePromptBuild
	) {
		throw new Error("Expected the earlier build's session_init prompt fields");
	}
	return {
		unused: [unused],
		active,
		bodies: [
			new WeakRef(entry.systemPrompt),
			new WeakRef(entry.heldChangeBase.systemPrompt),
			new WeakRef(entry.livePromptBuild.build),
		],
	};
}

/** What a frozen recall capture held, as plain values: the observation keeps nothing of the capture itself. */
interface CapturedBodies {
	/** Each target entry in the captured tail: "warm", "cold" or "absent". */
	targets: string[];
	/** UTF-16 units of the strings, and bytes of the binary data, that the captured target entries hold. */
	targetUnits: number;
	/** Strings anywhere in the captured tail that carry an unused body's mark. */
	bodyStrings: number;
}

/**
 * Adds what `value` holds to `held`: the units of each string and the bytes of any binary data, so a body kept as
 * text, as encoded or compressed bytes, or under another field counts. Only data fields are followed: a cold entry's
 * accessors would read its record back from the store, which is not what the capture holds.
 */
function tallyHeld(value: unknown, held: { units: number; marked: number }, seen: Set<object>): void {
	if (typeof value === "string") {
		held.units += value.length;
		if (value.includes(UNUSED_PROMPT_MARK)) held.marked++;
		return;
	}
	if (typeof value !== "object" || value === null || seen.has(value)) return;
	seen.add(value);
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		held.units += value.byteLength;
		return;
	}
	if (value instanceof Blob) {
		held.units += value.size;
		return;
	}
	if (value instanceof Map || value instanceof Set) {
		for (const item of value) tallyHeld(item, held, seen);
		return;
	}
	for (const key of Object.getOwnPropertyNames(value)) {
		const field = Object.getOwnPropertyDescriptor(value, key);
		if (field && "value" in field) tallyHeld(field.value, held, seen);
	}
}

/** {@link CapturedBodies} of `snapshot`, for the entries `ids` name. */
function capturedBodies(snapshot: SessionReducerBranchSnapshot, ids: readonly string[]): CapturedBodies {
	const target = { units: 0, marked: 0 };
	const seen = new Set<object>();
	const targets = ids.map(id => {
		const entry = snapshot.tail.find(candidate => candidate.id === id);
		if (!entry) return "absent";
		tallyHeld(entry, target, seen);
		return isColdEntry(entry) ? "cold" : "warm";
	});
	const tail = { units: 0, marked: 0 };
	tallyHeld(snapshot.tail, tail, new Set());
	return { targets, targetUnits: target.units, bodyStrings: tail.marked };
}

/**
 * A restore of `fixture` whose resident tail holds `kind`'s unused prompt bodies, from a real full open or from a
 * partial one whose restore stays pending. A plain wrapper observes the partial open's capture as plain values and
 * keeps neither the capture nor a body. A direct compaction then leaves the unused entries before its cut, and the
 * context build makes them cold, before startup applies the restore and the first request goes out.
 */
async function unusedPromptRestoreAnswers(
	dir: TempDir,
	store: MemoryWindowStore,
	fixture: Pick<RecallPromptFixture, "file" | "bytes">,
	full: boolean,
	kind: UnusedPromptKind,
) {
	const reset = deterministic(REOPEN_IDS);
	let opened: OpenedSession | undefined;
	const fallbacks = { ...SessionManager.historyFallbacks };
	const declines = { ...SessionTools.storedPromptRestoreDeclines };
	try {
		if (!full) await installMemoryTranscript(store, fixture.bytes);
		const manager = full
			? await openFullReference(fixture.file, dir.path(), fixture.bytes)
			: await SessionManager.open(store.target, dir.path(), store.storage, { suppressBreadcrumb: true });
		const ranges = vi.spyOn(store.storage, "readBytesRange");
		const reads = vi.spyOn(store.storage, "readChunks");
		try {
			const prompts = appendUnusedPrompts(manager, kind);
			const targets = prompts.active === undefined ? prompts.unused : [...prompts.unused, prompts.active];
			const captures: CapturedBodies[] = [];
			const capture = manager.captureReducerBranch.bind(manager);
			// A wrapper, not a spy, forwards the projection: a spy's result log would keep the capture alive.
			manager.captureReducerBranch = project => {
				const snapshot = capture(project);
				captures.push(capturedBodies(snapshot, targets));
				return snapshot;
			};
			opened = await openAgentSession(
				full ? fixture.file : store.target,
				dir.path(),
				manager.getStorage(),
				{ ...options(dir, "Build with ninja."), extensions: [declareStartupPromptReader], sessionManager: manager },
				answerFrom(26000),
			).finally(() => Reflect.deleteProperty(manager, "captureReducerBranch"));
			expect(opened.path).toBe(full ? "full" : "partial");
			// The weak references name the bodies of the manager's own entries, which the capture left in place.
			const heldAtOpen = full ? undefined : await liveAfterGc(prompts.bodies);
			const keep = manager.appendMessage(user("keep the newest request"));
			manager.appendCompaction("summary after the open", undefined, keep, 1000);
			opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
			await manager.flush();
			const cold = prompts.unused.map(id => isColdEntry(manager.getEntry(id)!));
			const released: boolean[] = [];
			if (!full) for (const body of prompts.bodies) released.push(await collected(body, COLLECT_DEADLINE_MS));
			// Still pending: the restore has read no stored prompt, folded no capture and sent nothing.
			const pending = {
				ranges: ranges.mock.calls.length,
				wholeReads: reads.mock.calls.length,
				requests: opened.requests.length,
			};
			const active = sessionInitState(prompts.active === undefined ? undefined : manager.getEntry(prompts.active));
			const errors: unknown[] = [];
			await initializeExtensions(opened.session, {
				reportSendError: (_action, error) => errors.push(error),
				reportRuntimeError: error => errors.push(error),
			});
			const state = await readRpcPromptState(opened.session);
			await opened.session.prompt("send the first request after the unused prompts went cold");
			expect(opened.requests).toHaveLength(1);
			return {
				captures,
				heldAtOpen,
				cold,
				released,
				pending,
				active,
				errors,
				state: state.systemPrompt,
				request: withoutCacheControl(opened.requests[0]!),
				loaded: manager.isHistoryLoaded(),
				ranges: ranges.mock.calls.length,
				wholeReads: reads.mock.calls.length,
				fallbacks: countsSince(fallbacks, SessionManager.historyFallbacks),
				declines: countsSince(declines, SessionTools.storedPromptRestoreDeclines),
			};
		} finally {
			ranges.mockRestore();
			reads.mockRestore();
			if (!opened) await manager.close();
		}
	} finally {
		try {
			await opened?.close();
		} finally {
			reset();
		}
	}
}

for (const backend of MEMORY_STORES.filter(({ kind }) => kind === "file" || kind === "sqlite" || kind === "postgres")) {
	describe.skipIf(backend.kind !== "file" && backend.kind !== "sqlite" && !backend.url && !requireAllStores)(
		`${backend.kind} frozen recall capture without unused prompt bodies`,
		() => {
			for (const kind of UNUSED_PROMPT_KINDS) {
				it(`${kind}: a pending restore keeps no copy of another build's unused prompt body once its entry goes cold, and the first request equals a full open's`, async () => {
					using _cut = readFromCutInThisCase();
					using dir = TempDir.createSync("@omp-frozen-recall-unused-");
					const seeded = deterministic();
					let fixture: Pick<RecallPromptFixture, "file" | "bytes" | "system">;
					try {
						// The session_init row's stored prompt ends with a recall its record trimmed, which the restore
						// can tell only by folding the capture.
						if (kind === "session_init") {
							fixture = await seedRecallPrompt(dir, "trimmed");
						} else {
							const seed = await seedPrompt(dir, false, { extensions: [declareStartupPromptReader] });
							fixture = { ...seed, bytes: await Bun.file(seed.file).bytes() };
						}
					} finally {
						seeded();
					}
					const store = await memoryWindowStore(backend.kind, backend.url);
					try {
						const reference = await unusedPromptRestoreAnswers(dir, store, fixture, true, kind);
						const actual = await unusedPromptRestoreAnswers(dir, store, fixture, false, kind);
						// Only the partial open captures, once, each target warm and without its body in any form.
						expect(reference.captures).toEqual([]);
						expect(actual.captures).toHaveLength(1);
						const [captured] = actual.captures;
						expect(captured?.targets).toEqual(kind === "session_init" ? ["warm", "warm"] : ["warm"]);
						expect(captured?.bodyStrings).toBe(0);
						expect(captured?.targetUnits).toBeLessThan(UNUSED_BODY_UNITS / 64);
						// The sources kept their bodies through the capture, then went cold and released them while the
						// restore was still pending; the newest init's prompt state stays as it was written.
						expect(actual.heldAtOpen).toBe(kind === "session_init" ? 3 : 1);
						expect(actual.cold).toEqual([true]);
						expect(actual.released).toEqual(kind === "session_init" ? [true, true, true] : [true]);
						expect(actual.pending).toEqual({ ranges: 0, wholeReads: 0, requests: 0 });
						expect(actual.active).toEqual(kind === "session_init" ? activeSessionInit() : undefined);
						// The restore decides and sends as the real full open does, without loading history.
						expect(actual.errors).toEqual([]);
						expect(reference.errors).toEqual([]);
						expect(actual.state).toEqual(reference.state);
						expect(actual.request).toEqual(reference.request);
						expect(actual.loaded).toBe(false);
						expect(reference.loaded).toBe(true);
						expect(actual.ranges).toBe(1);
						expect(reference.fallbacks).toEqual({});
						const restored = withoutCacheControl(actual.state.map(text => ({ type: "text", text })));
						if (kind === "session_init") {
							const reason = pastReducerBound(recallReducer, DEFERRED_PROMPT_RECALL_PAST_BOUND).message;
							expect(restored).not.toBe(fixture.system);
							expect(actual.wholeReads).toBe(1);
							expect(actual.fallbacks).toEqual({ [reason]: 1 });
							expect(actual.declines).toEqual({ "recall-mismatch": 1 });
						} else {
							expect(restored).toBe(fixture.system);
							expect(actual.wholeReads).toBe(0);
							expect(actual.fallbacks).toEqual({});
							expect(actual.declines).toEqual({});
						}
					} finally {
						await store.close();
					}
				}, 240_000);
			}

			it("the frozen recall fold over a capture without unused prompt bodies answers as over the whole capture and as a full open, and the live entries keep every body", async () => {
				using _cut = readFromCutInThisCase();
				using dir = TempDir.createSync("@omp-frozen-recall-parity-");
				const seeded = deterministic();
				let fixture: RecallPromptFixture;
				try {
					fixture = await seedRecallPrompt(dir, "trimmed");
				} finally {
					seeded();
				}
				const store = await memoryWindowStore(backend.kind, backend.url);
				try {
					const referenceIds = deterministic(REOPEN_IDS);
					let expected: RecallState;
					try {
						const reference = await openFullReference(fixture.file, dir.path(), fixture.bytes);
						try {
							for (const kind of UNUSED_PROMPT_KINDS) appendUnusedPrompts(reference, kind);
							expected = fullReadSessionReducer(
								recallStateReader,
								reference.getEntries(),
								reference.getBranch(),
								Date.now(),
								{ scope: undefined },
							);
						} finally {
							await reference.close();
						}
					} finally {
						referenceIds();
					}
					await installMemoryTranscript(store, fixture.bytes);
					const partialIds = deterministic(REOPEN_IDS);
					try {
						const manager = await SessionManager.open(store.target, dir.path(), store.storage, {
							suppressBreadcrumb: true,
						});
						try {
							const prompts = UNUSED_PROMPT_KINDS.map(kind => appendUnusedPrompts(manager, kind));
							const targets = prompts.flatMap(({ unused, active }) =>
								active === undefined ? unused : [...unused, active],
							);
							const query = { scope: undefined, texts: [fixture.lastBlock] };
							// The record trimmed the stored prompt's recall: only a fold of the captured branch tells it.
							expect(() => manager.readReducer(recallReducer, query)).toThrow(SessionHistoryNotLoadedError);
							const projected = manager.captureReducerBranch(recallBranchEntry);
							const whole = manager.captureReducerBranch(entry => entry);
							const projectedBodies = capturedBodies(projected, targets);
							expect(projectedBodies.targets).toEqual(["warm", "warm", "warm"]);
							expect(projectedBodies.bodyStrings).toBe(0);
							expect(projectedBodies.targetUnits).toBeLessThan(UNUSED_BODY_UNITS / 64);
							// The same observation finds all five bodies in a capture that keeps them.
							const wholeBodies = capturedBodies(whole, targets);
							expect(wholeBodies.bodyStrings).toBe(5);
							expect(wholeBodies.targetUnits).toBeGreaterThan(5 * UNUSED_BODY_UNITS);
							const refusal = pastReducerBound(recallReducer, DEFERRED_PROMPT_RECALL_PAST_BOUND);
							const now = Date.now();
							const frozen = await manager.readReducerBranchFallback(
								recallStateReader,
								{ scope: undefined },
								projected,
								now,
								refusal,
								"projected frozen recall",
							);
							const wholeFrozen = await manager.readReducerBranchFallback(
								recallStateReader,
								{ scope: undefined },
								whole,
								now,
								refusal,
								"whole frozen recall",
							);
							expect(frozen).toEqual(wholeFrozen);
							expect(frozen).toEqual(expected);
							expect(recallReducer.read(frozen, now, query).recorded).toEqual([true]);
							expect(manager.isHistoryLoaded()).toBe(false);
							// The projection copied: the live entries keep all five bodies, the newest init its prompt state.
							const live = { units: 0, marked: 0 };
							tallyHeld(
								targets.map(id => manager.getEntry(id)),
								live,
								new Set(),
							);
							expect(live.marked).toBe(5);
							expect(sessionInitState(manager.getEntry(prompts[1]!.active!))).toEqual(activeSessionInit());
						} finally {
							await manager.close();
						}
					} finally {
						partialIds();
					}
				} finally {
					await store.close();
				}
			}, 240_000);
		},
	);
}

/**
 * A manual handoff on a session resumed from its newest compaction reads the entries before the cut first. The
 * read below is a real file-backed read, held at its storage call for {@link HELD_READ_MS}: long enough that an
 * interrupt that waits for it cannot pass for one that does not. The rows ask what an interrupt does while the
 * read is held, and what follows once the read settles.
 */
describe("handoff claim abort signal while the history read is held", () => {
	const HELD_READ_MS = 750;
	/** The interrupt bound: Sol measured 0.4-12.1 ms where the claim carries a signal; the margin is for a loaded box. */
	const INTERRUPT_BOUND_MS = 50;
	const DOCUMENT = "## Goal\nHandoff published after its cancellation";
	const EARLIER_SUMMARY = "summary of the earlier turns";
	const MANUAL_MARK = "handoff-claim-abort-manual-pass";
	type Interrupt = "abort" | "abortCompaction";
	const INTERRUPTS: readonly Interrupt[] = ["abort", "abortCompaction"];

	type Outcome<T> = { status: "resolved"; value: T } | { status: "rejected"; message: string };
	interface Observed<T> {
		result: Promise<Outcome<T>>;
		settled(): boolean;
		/** Milliseconds from `from` to settling, once settled. */
		settledAfter(from: number): number | undefined;
	}

	function observe<T>(work: Promise<T>): Observed<T> {
		let at: number | undefined;
		const result = work.then(
			value => {
				at = performance.now();
				return { status: "resolved" as const, value };
			},
			(error: unknown) => {
				at = performance.now();
				return { status: "rejected" as const, message: error instanceof Error ? error.message : String(error) };
			},
		);
		return {
			result,
			settled: () => at !== undefined,
			settledAfter: from => (at === undefined ? undefined : +(at - from).toFixed(1)),
		};
	}

	/** A session resumed from its newest compaction, whose older entries are not read yet. */
	async function coldSession(dir: TempDir) {
		const fixture = await seedPrompt(dir, true);
		const storage = new FileSessionStorage();
		const opened = await openAgentSession(
			fixture.file,
			dir.path(),
			storage,
			{
				...options(dir, "Build with ninja."),
				settings: Settings.isolated({
					"compaction.enabled": true,
					"compaction.autoContinue": false,
					"compaction.asyncEnabled": false,
					"compaction.keepRecentTokens": 1,
					"compaction.methodOrder": ["handoff"],
					"retry.enabled": false,
					"compaction.thresholdTokens": 50000,
					"compaction.modelThresholdsEnabled": false,
				}),
			},
			answerFrom(28000),
		);
		// Apply the stored prompt now, so the handoff reaches SessionMaintenance without awaiting it.
		await opened.session.applyPendingPrompt("handoff claim abort: stored prompt applied up front");
		expect(opened.path).toBe("partial");
		expect(opened.manager.isHistoryLoaded()).toBe(false);
		return { ...opened, storage };
	}

	/** Both overloads of `FileSessionStorage.readChunks`, forwarded with the caller's argument count. */
	type ReadChunksArgs = [path: string, fromByte?: number, view?: "stored", maxBytes?: number];

	/** Holds the physical read of the older entries at its first chunk until `release`; `release(message)` fails it. */
	function holdRead(storage: FileSessionStorage) {
		const started = Promise.withResolvers<void>();
		const released = Promise.withResolvers<string | undefined>();
		const original = storage.readChunks.bind(storage);
		const reads = vi.spyOn(storage, "readChunks").mockImplementation((...args: ReadChunksArgs) => {
			return (async function* () {
				started.resolve();
				const failure = await released.promise;
				if (failure) throw new Error(failure);
				yield* Reflect.apply(original, storage, args);
			})();
		});
		return { started: started.promise, release: released.resolve, reads };
	}

	/** Generation calls, by the pass that made them: the manual handoff carries {@link MANUAL_MARK}. */
	function mockGeneration() {
		const passes: string[] = [];
		const spy = vi.spyOn(compaction, "generateHandoffFromContext").mockImplementation(async (...args) => {
			passes.push(JSON.stringify(args).includes(MANUAL_MARK) ? "manual" : "automatic");
			return DOCUMENT;
		});
		return { spy, passes };
	}

	async function persistedSummaries(manager: SessionManager): Promise<string[]> {
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a file-backed session");
		return (await Bun.file(file).text())
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(entry => entry.type === "compaction")
			.map(entry => entry.summary);
	}

	async function readStarted(gate: { started: Promise<void> }, work: Observed<unknown>, what: string) {
		await withTimeout(
			Promise.race([
				gate.started,
				work.result.then(outcome => {
					throw new Error(`${what} settled before the history read: ${JSON.stringify(outcome)}`);
				}),
			]),
			5_000,
			`${what} never reached the history read`,
		);
	}

	/** Sends the interrupt; returns what settles when it takes effect: abort()'s promise, or the handoff itself. */
	function interrupt(
		session: OpenedSession["session"],
		kind: Interrupt,
		handoff: Observed<unknown>,
	): Observed<unknown> {
		if (kind === "abort") return observe(session.abort({ reason: USER_INTERRUPT_LABEL }));
		const returned = session.abortCompaction();
		expect(returned).toBeUndefined();
		return handoff;
	}

	for (const kind of INTERRUPTS) {
		it(`${kind}() resolves within the bound while the handoff's history read is held`, async () => {
			using dir = TempDir.createSync("@omp-handoff-claim-bound-");
			const opened = await coldSession(dir);
			const { session, manager, storage } = opened;
			const gate = holdRead(storage);
			mockGeneration();
			const handoff = observe(session.handoff(MANUAL_MARK));
			let stop: Observed<unknown> | undefined;
			try {
				await readStarted(gate, handoff, "the handoff");
				const sent = performance.now();
				stop = interrupt(session, kind, handoff);
				await Bun.sleep(HELD_READ_MS);
				const held = {
					interruptMs: stop.settledAfter(sent) ?? "pending",
					handoff: handoff.settled() ? "settled" : "pending",
					claimed: session.isCompacting,
					loaded: manager.isHistoryLoaded(),
					reads: gate.reads.mock.calls.length,
				};
				gate.release(undefined);
				const outcome = await withTimeout(handoff.result, 5_000, "the handoff never settled");
				console.log("handoff-claim bound", JSON.stringify({ kind, heldMs: HELD_READ_MS, held, outcome }));
				expect({ loaded: held.loaded, reads: held.reads }).toEqual({ loaded: false, reads: 1 });
				expect(held.interruptMs).toBeNumber();
				expect(held.interruptMs as number).toBeLessThanOrEqual(INTERRUPT_BOUND_MS);
				expect({ handoff: held.handoff, claimed: held.claimed }).toEqual({ handoff: "settled", claimed: false });
			} finally {
				gate.release(undefined);
				await Promise.allSettled([handoff.result, stop?.result]);
				await opened.close();
			}
		}, 20_000);
	}

	for (const kind of INTERRUPTS) {
		it(`${kind}() leaves no generation call and no compaction entry when the read then succeeds`, async () => {
			using dir = TempDir.createSync("@omp-handoff-claim-nogen-");
			const opened = await coldSession(dir);
			const { session, manager, storage } = opened;
			const gate = holdRead(storage);
			const generation = mockGeneration();
			const handoff = observe(session.handoff(MANUAL_MARK));
			let stop: Observed<unknown> | undefined;
			try {
				await readStarted(gate, handoff, "the handoff");
				stop = interrupt(session, kind, handoff);
				await Bun.sleep(HELD_READ_MS);
				gate.release(undefined);
				const outcome = await withTimeout(handoff.result, 5_000, "the handoff never settled");
				await withTimeout(stop.result, 5_000, "the interrupt never settled");
				const summaries = await persistedSummaries(manager);
				console.log(
					"handoff-claim no-generation",
					JSON.stringify({ kind, outcome, generated: generation.passes, summaries }),
				);
				expect(generation.passes).toEqual([]);
				expect(summaries).toEqual([EARLIER_SUMMARY]);
				expect(outcome).toEqual({
					status: "rejected",
					message: kind === "abort" ? USER_INTERRUPT_LABEL : "Handoff cancelled",
				});
			} finally {
				gate.release(undefined);
				await Promise.allSettled([handoff.result, stop?.result]);
				await opened.close();
			}
		}, 20_000);
	}

	it("beginDispose() stops the handoff while its history read is held: no generation, claim released", async () => {
		// Interactive shutdown marks the session disposing first and tears down later; the handoff's claim follows the
		// disposal signal, so it does not wait for the read and then generate.
		using dir = TempDir.createSync("@omp-handoff-claim-dispose-");
		const opened = await coldSession(dir);
		const { session, manager, storage } = opened;
		const gate = holdRead(storage);
		const generation = mockGeneration();
		const handoff = observe(session.handoff(MANUAL_MARK));
		try {
			await readStarted(gate, handoff, "the handoff");
			const sent = performance.now();
			session.beginDispose();
			await Bun.sleep(HELD_READ_MS);
			const held = {
				settledMs: handoff.settledAfter(sent) ?? "pending",
				claimed: session.isCompacting,
				loaded: manager.isHistoryLoaded(),
			};
			gate.release(undefined);
			const outcome = await withTimeout(handoff.result, 5_000, "the handoff never settled");
			console.log("handoff-claim dispose", JSON.stringify({ held, outcome, generated: generation.passes }));
			expect(held.loaded).toBe(false);
			expect(held.settledMs).toBeNumber();
			expect(held.settledMs as number).toBeLessThanOrEqual(INTERRUPT_BOUND_MS);
			expect(held.claimed).toBe(false);
			expect(outcome).toEqual({ status: "rejected", message: "Session disposed" });
			expect(generation.passes).toEqual([]);
		} finally {
			gate.release(undefined);
			await Promise.allSettled([handoff.result]);
			await opened.close();
		}
	}, 20_000);

	it("releases the claim on abort() so a later prompt starts a turn while the read is still held", async () => {
		using dir = TempDir.createSync("@omp-handoff-claim-prompt-");
		const opened = await coldSession(dir);
		const { session, manager, storage } = opened;
		const gate = holdRead(storage);
		const generation = mockGeneration();
		const handoff = observe(session.handoff(MANUAL_MARK));
		const text = "ordinary prompt after the interrupted handoff";
		const sentPrompt = () => opened.requests.filter(request => JSON.stringify(request).includes(text)).length;
		let stop: Observed<unknown> | undefined;
		let turn: Observed<boolean> | undefined;
		try {
			await readStarted(gate, handoff, "the handoff");
			stop = observe(session.abort({ reason: USER_INTERRUPT_LABEL }));
			await Promise.race([stop.result, Bun.sleep(INTERRUPT_BOUND_MS)]);
			const promptedAt = performance.now();
			turn = observe(session.prompt(text));
			while (sentPrompt() === 0 && performance.now() - promptedAt < HELD_READ_MS) await Bun.sleep(5);
			const held = {
				requestMs: sentPrompt() > 0 ? +(performance.now() - promptedAt).toFixed(1) : "none",
				claimed: session.isCompacting,
				loaded: manager.isHistoryLoaded(),
				reads: gate.reads.mock.calls.length,
			};
			gate.release(undefined);
			const outcome = await withTimeout(handoff.result, 5_000, "the handoff never settled");
			const turnOutcome = await withTimeout(turn.result, 10_000, "the prompt never settled");
			console.log(
				"handoff-claim prompt",
				JSON.stringify({ held, outcome, turnOutcome, generated: generation.passes }),
			);
			expect({ loaded: held.loaded, reads: held.reads }).toEqual({ loaded: false, reads: 1 });
			expect(held.claimed).toBe(false);
			expect(held.requestMs).toBeNumber();
			expect(turnOutcome.status).toBe("resolved");
			expect(generation.passes).toEqual([]);
		} finally {
			gate.release(undefined);
			await Promise.allSettled([handoff.result, stop?.result, turn?.result]);
			await opened.close();
		}
	}, 30_000);

	it("stops only the handoff: an idle pass that shares the held read still gets it", async () => {
		using dir = TempDir.createSync("@omp-handoff-claim-shared-");
		const opened = await coldSession(dir);
		const { session, manager, storage } = opened;
		for (let i = 0; i < 4; i++) {
			manager.appendMessage(user(`Additional retained question ${i} ${"question ".repeat(800)}`));
			manager.appendMessage(assistant(`Additional retained answer ${i} ${"answer ".repeat(800)}`, "anthropic"));
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		expect(manager.isHistoryLoaded()).toBe(false);
		const gate = holdRead(storage);
		const generation = mockGeneration();
		const before = await persistedSummaries(manager);
		const idle = observe(session.runIdleCompaction());
		let handoff: Observed<unknown> | undefined;
		try {
			await readStarted(gate, idle, "the idle pass");
			handoff = observe(session.handoff(MANUAL_MARK));
			await Bun.sleep(10);
			const sent = performance.now();
			session.abortCompaction();
			await Bun.sleep(HELD_READ_MS);
			const held = {
				handoffMs: handoff.settledAfter(sent) ?? "pending",
				idle: idle.settled() ? "settled" : "pending",
				loaded: manager.isHistoryLoaded(),
				reads: gate.reads.mock.calls.length,
			};
			gate.release(undefined);
			const handoffOutcome = await withTimeout(handoff.result, 5_000, "the handoff never settled");
			const idleOutcome = await withTimeout(idle.result, 10_000, "the idle pass never settled");
			const after = await persistedSummaries(manager);
			console.log(
				"handoff-claim shared read",
				JSON.stringify({ held, handoffOutcome, idleOutcome, generated: generation.passes, before, after }),
			);
			expect(held).toMatchObject({ idle: "pending", loaded: false, reads: 1 });
			expect(held.handoffMs).toBeNumber();
			expect(held.handoffMs as number).toBeLessThanOrEqual(INTERRUPT_BOUND_MS);
			expect(handoffOutcome).toEqual({ status: "rejected", message: "Handoff cancelled" });
			// The idle pass gets the read the handoff stopped waiting for, and compacts on it.
			expect(idleOutcome.status).toBe("resolved");
			expect(manager.isHistoryLoaded()).toBe(true);
			expect(generation.passes).toEqual(["automatic"]);
			expect(after).toEqual([...before, DOCUMENT]);
		} finally {
			gate.release(undefined);
			await Promise.allSettled([idle.result, handoff?.result]);
			await opened.close();
		}
	}, 30_000);

	it("refuses a second handoff during the held read and still releases the first's claim on abortCompaction()", async () => {
		using dir = TempDir.createSync("@omp-handoff-claim-reentrant-");
		const opened = await coldSession(dir);
		const { session, manager, storage } = opened;
		const gate = holdRead(storage);
		const generation = mockGeneration();
		const first = observe(session.handoff(MANUAL_MARK));
		let second: Observed<unknown> | undefined;
		try {
			await readStarted(gate, first, "the first handoff");
			second = observe(session.handoff(MANUAL_MARK));
			const refusal = await withTimeout(second.result, 1_000, "the second handoff was not refused");
			const claimedAfterRefusal = session.isCompacting;
			const sent = performance.now();
			session.abortCompaction();
			await Bun.sleep(HELD_READ_MS);
			const held = {
				firstMs: first.settledAfter(sent) ?? "pending",
				claimed: session.isCompacting,
				loaded: manager.isHistoryLoaded(),
				reads: gate.reads.mock.calls.length,
			};
			gate.release(undefined);
			const outcome = await withTimeout(first.result, 5_000, "the first handoff never settled");
			const summaries = await persistedSummaries(manager);
			console.log(
				"handoff-claim reentrant",
				JSON.stringify({ refusal, claimedAfterRefusal, held, outcome, generated: generation.passes, summaries }),
			);
			expect(refusal).toEqual({ status: "rejected", message: "Compaction already in progress" });
			expect(claimedAfterRefusal).toBe(true);
			expect({ loaded: held.loaded, reads: held.reads }).toEqual({ loaded: false, reads: 1 });
			expect(held.firstMs).toBeNumber();
			expect(held.firstMs as number).toBeLessThanOrEqual(INTERRUPT_BOUND_MS);
			expect(held.claimed).toBe(false);
			expect(outcome).toEqual({ status: "rejected", message: "Handoff cancelled" });
			expect(generation.passes).toEqual([]);
			expect(summaries).toEqual([EARLIER_SUMMARY]);
		} finally {
			gate.release(undefined);
			await Promise.allSettled([first.result, second?.result]);
			await opened.close();
		}
	}, 20_000);

	it("reports the abort, not the read that fails after it, and a retry reads and hands off", async () => {
		using dir = TempDir.createSync("@omp-handoff-claim-late-failure-");
		const opened = await coldSession(dir);
		const { session, manager, storage } = opened;
		const gate = holdRead(storage);
		const generation = mockGeneration();
		// The shared read outlives a handoff that stopped waiting for it; the retry must not join it before it fails.
		const sharedReads: Promise<void>[] = [];
		const loadHistory = manager.loadHistory.bind(manager);
		vi.spyOn(manager, "loadHistory").mockImplementation((...args) => {
			const read = loadHistory(...args);
			sharedReads.push(read);
			return read;
		});
		const handoff = observe(session.handoff(MANUAL_MARK));
		let stop: Observed<unknown> | undefined;
		try {
			await readStarted(gate, handoff, "the handoff");
			const sent = performance.now();
			stop = observe(session.abort({ reason: USER_INTERRUPT_LABEL }));
			await Bun.sleep(HELD_READ_MS);
			const held = {
				abortMs: stop.settledAfter(sent) ?? "pending",
				claimed: session.isCompacting,
				loaded: manager.isHistoryLoaded(),
			};
			gate.release("injected failure of the older-history read");
			const outcome = await withTimeout(handoff.result, 5_000, "the handoff never settled");
			await withTimeout(stop.result, 5_000, "abort() never settled");
			const readOutcomes = (await Promise.allSettled(sharedReads)).map(read => read.status);
			const claimedAfter = session.isCompacting;
			gate.reads.mockRestore();
			const retry = await withTimeout(session.handoff(MANUAL_MARK), 10_000, "the retry never settled");
			const summaries = await persistedSummaries(manager);
			console.log(
				"handoff-claim late failure",
				JSON.stringify({
					held,
					outcome,
					readOutcomes,
					claimedAfter,
					retry,
					generated: generation.passes,
					summaries,
				}),
			);
			expect(held.loaded).toBe(false);
			expect(held.abortMs).toBeNumber();
			expect(held.abortMs as number).toBeLessThanOrEqual(INTERRUPT_BOUND_MS);
			expect(held.claimed).toBe(false);
			expect(outcome).toEqual({ status: "rejected", message: USER_INTERRUPT_LABEL });
			expect(readOutcomes).toEqual(["rejected"]);
			expect(claimedAfter).toBe(false);
			expect(retry?.document).toBe(DOCUMENT);
			expect(generation.passes).toEqual(["manual"]);
			expect(summaries).toEqual([EARLIER_SUMMARY, DOCUMENT]);
		} finally {
			gate.release(undefined);
			await Promise.allSettled([handoff.result, stop?.result]);
			await opened.close();
		}
	}, 30_000);

	it("guard: a read that fails with no interrupt rejects with its own error and releases the claim", async () => {
		using dir = TempDir.createSync("@omp-handoff-claim-read-failure-");
		const opened = await coldSession(dir);
		const { session, manager, storage } = opened;
		const gate = holdRead(storage);
		const generation = mockGeneration();
		const handoff = observe(session.handoff(MANUAL_MARK));
		try {
			await readStarted(gate, handoff, "the handoff");
			await Bun.sleep(HELD_READ_MS);
			const held = { handoff: handoff.settled() ? "settled" : "pending", claimed: session.isCompacting };
			gate.release("injected failure of the older-history read");
			const outcome = await withTimeout(handoff.result, 5_000, "the handoff never settled");
			const claimedAfter = session.isCompacting;
			gate.reads.mockRestore();
			const retry = await withTimeout(session.handoff(MANUAL_MARK), 10_000, "the retry never settled");
			console.log(
				"handoff-claim read failure",
				JSON.stringify({ held, outcome, claimedAfter, retry, generated: generation.passes }),
			);
			expect(held).toEqual({ handoff: "pending", claimed: true });
			expect(outcome).toEqual({ status: "rejected", message: "injected failure of the older-history read" });
			expect(claimedAfter).toBe(false);
			expect(retry?.document).toBe(DOCUMENT);
			expect(generation.passes).toEqual(["manual"]);
			expect(await persistedSummaries(manager)).toEqual([EARLIER_SUMMARY, DOCUMENT]);
		} finally {
			gate.release(undefined);
			await Promise.allSettled([handoff.result]);
			await opened.close();
		}
	}, 30_000);
});
