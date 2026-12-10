import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { systemPromptDigest } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptRecordsReducer } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { storedPromptDigestOf, storedPromptOfEntry } from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RELOAD_CALLS, reloadOverlay } from "../helpers/agent-session-setup";
import { answer, type MessagesRequest, textOf, withoutCacheControl } from "../helpers/anthropic-gateway";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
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

const ROLE = "You review the parser changes of this repository.";
const BODY = "x".repeat(4096);
const cachedAnswer = (turn: number) => answer(turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" });
/**
 * The replies of a later process on a seeded session, numbered from `base`. The clock is fixed, so a reply whose id
 * and text repeat a stored one is that stored message to the persistence check (`sessionMessagePersistenceKey`), which
 * stores it no second time: each process that writes to the same file numbers its replies from its own base.
 */
const answerFrom = (base: number) => (turn: number) => cachedAnswer(base + turn);

/** Base64 zstd JSON of `value`, as a compaction's resume record stores a reducer state and a kept prompt's copy. */
function encoded(value: unknown): string {
	return Buffer.from(Bun.zstdCompressSync(Buffer.from(JSON.stringify(value)))).toString("base64");
}

function decoded(text: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(Bun.zstdDecompressSync(Buffer.from(text, "base64"))).toString("utf8"));
}

/** Damage to the copy of one kept prompt in a resume record whose reducer states all still decode. */
const DAMAGED_PROMPT_COPIES: Record<string, (copy: string) => string> = {
	"bytes that are no compressed JSON": () => Buffer.from("not a zstd frame").toString("base64"),
	"a decoded value that is no stored prompt": copy => encoded({ ...decoded(copy), blocks: "not a list" }),
	"a decoded prompt of another digest than the record it is kept under": copy =>
		encoded({ ...decoded(copy), digest: "another-digest" }),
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

/** Read the resume record's prompt through the live reducer cache, keeping only a weak reference to its blocks. */
function weakResumedBlocks(manager: SessionManager, digest: string): WeakRef<object> {
	const stored = manager.readReducer(promptRecordsReducer, digest).storedPrompt;
	if (!stored) throw new Error("Expected the resume record to serve the stored prompt");
	return new WeakRef(stored.blocks);
}

/**
 * A real provider-recorded prompt with its sole record before a compaction's cut. The file exceeds the partial-open
 * threshold. With `trim`, three later stored prompts push that prompt past the reducer's bound; a reply after the
 * cut returns to it, without recording its blocks twice.
 */
async function seedPrompt(dir: TempDir, trim: boolean) {
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendModelChange("anthropic/claude-opus-5-5");
	const opened = await openAgentSession(
		"",
		dir.path(),
		new FileSessionStorage(),
		{ ...options(dir, "Build with make."), sessionManager: manager },
		cachedAnswer,
	);
	try {
		await opened.session.prompt("first");
		await opened.session.prompt("second");
		const digest = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
		if (!digest) throw new Error("Expected the provider-recorded prompt digest");
		const source = manager.getBranchView().find(entry => storedPromptDigestOf(entry) === digest);
		if (!source) throw new Error("Expected the prompt's source record");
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
		if (trim) {
			expect(() => readFromRecord(manager, compaction, promptRecordsReducer, digest)).toThrow(
				SessionHistoryNotLoadedError,
			);
		}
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
		await opened.close();
	}
}

/** The gateway's model that binds no thinking to the prompt: the session stores and restores no prompt for it. */
const UNBOUND_MODEL = "claude-sonnet-4-6";
/** The gateway's model that binds its thinking to the prompt: the session stores and restores a prompt for it. */
const BOUND_MODEL = "claude-opus-5-5";

/**
 * What a compaction's record answers for the prompt of a digest: its copy, no stored prompt, or a read past its bound,
 * for a stored prompt whose copy the record dropped.
 */
type PromptAnswer = "copy" | "none" | "dropped";

function promptAnswer(manager: SessionManager, compaction: string, digest: string): PromptAnswer {
	try {
		return readFromRecord(manager, compaction, promptRecordsReducer, digest).storedPrompt ? "copy" : "none";
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError) return "dropped";
		throw error;
	}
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
async function seedPrompts(dir: TempDir, shape: PromptsShape) {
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
			{ ...options(dir, "Build with make."), sessionManager: manager },
			cachedAnswer,
		);
		try {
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
			await opened.close();
		}
	} finally {
		undo();
	}
}

/**
 * Runs `run` on the session `bytes` hold, written to `file` and opened from `storage` as a resume opens it (file
 * storage from its newest compaction on, {@link FullReadStorage} whole), on the clock it was written on, with the
 * fixture's prompt inputs and `inputs`. The whole open is a full open: it reads the bytes without their resume records
 * ({@link withoutResumeRecords}), so no reader starts from a record.
 */
async function reopen(
	dir: TempDir,
	file: string,
	bytes: Uint8Array,
	storage: FileSessionStorage,
	run: (opened: OpenedSession) => Promise<void>,
	inputs: Partial<CreateAgentSessionOptions> = {},
): Promise<void> {
	await Bun.write(file, storage instanceof FullReadStorage ? withoutResumeRecords(bytes) : bytes);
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

async function storedOutcome(dir: TempDir, file: string): Promise<StoredOutcome> {
	const manager = await openFullReference(file, dir.path(), await Bun.file(file).bytes());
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
 * The newest reply's prompt as a compaction's record holds it, with what the record answers for the newest digest and
 * for the first prompt of another build. Unstored after three stored prompts (the record dropped the oldest one's
 * copy and stores no prompt of the newest digest), and its two controls: stored after three (the record keeps the
 * newest one's copy), and unstored after one (the record dropped no copy).
 */
const NEWEST_PROMPTS = [
	{
		name: "newest prompt unstored after three stored ones, under a model that binds no prompt",
		shape: { model: UNBOUND_MODEL, before: 3, after: 0, replyAfterCut: true },
		recorded: "none",
		other: "dropped",
	},
	{
		name: "newest prompt stored after three stored ones, under a model that binds its prompt",
		shape: { model: BOUND_MODEL, before: 3, after: 0, replyAfterCut: true },
		recorded: "copy",
		other: "dropped",
	},
	{
		name: "newest prompt unstored after one stored one, under a model that binds no prompt",
		shape: { model: UNBOUND_MODEL, before: 1, after: 0, replyAfterCut: true },
		recorded: "none",
		other: "copy",
	},
] as const;

afterEach(() => vi.restoreAllMocks());

describe("stored prompts after a resume-record partial open", () => {
	it("releases decoded record blocks and blocks whose loaded source later goes cold, without reading cold records to find a digest", async () => {
		using dir = TempDir.createSync("@omp-resume-prompt-cold-");
		const fixture = await seedPrompt(dir, false);
		const before = SessionManager.transcriptLoads.partial;
		const manager = await SessionManager.open(fixture.file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		expect(SessionManager.transcriptLoads.partial).toBe(before + 1);
		expect(manager.isHistoryLoaded()).toBe(false);
		try {
			const blocks = weakResumedBlocks(manager, fixture.digest);
			expect(await collected(blocks, COLLECT_DEADLINE_MS)).toBe(true);
			// The live reducer cache remains reachable across collection and still answers from the record.
			expect(manager.readReducer(promptRecordsReducer, fixture.digest).storedPrompt?.digest).toBe(fixture.digest);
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

	it("restores the sole pre-cut prompt after pastReducerBound loads history, and sends its original bytes", async () => {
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
			expect(manager.isHistoryLoaded()).toBe(true);
			expect(loadHistory).toHaveBeenCalledTimes(1);
			expect(isColdEntry(manager.getEntry(fixture.sourceId)!)).toBe(true);
			await opened.session.prompt("resume after the fence");
			expect(withoutCacheControl(opened.requests[0]?.system)).toBe(fixture.system);
			expect(manager.getBranchView().filter(entry => storedPromptDigestOf(entry) === fixture.digest)).toHaveLength(
				1,
			);
		} finally {
			await opened.close();
		}
	}, 60_000);

	for (const [damage, damaged] of Object.entries(DAMAGED_PROMPT_COPIES)) {
		it(`refuses a resume record whose kept prompt copy holds ${damage}, and restores the prompt from the whole history`, async () => {
			using dir = TempDir.createSync("@omp-resume-prompt-damaged-");
			const fixture = await seedPrompt(dir, false);
			await rewriteCompaction(fixture.file, fixture.compaction, compaction => {
				const states = compaction.resume!.reducers.states;
				const state = decoded(states["core.prompt-records"]!) as { stored: { digest: string; prompt: string }[] };
				const kept = state.stored.find(record => record.digest === fixture.digest);
				if (!kept) throw new Error("Expected the resume record to keep the prompt's copy");
				kept.prompt = damaged(kept.prompt);
				states["core.prompt-records"] = encoded(state);
			});
			const before = SessionManager.transcriptLoads.partial;
			const manager = await SessionManager.open(fixture.file, undefined, new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			expect(SessionManager.transcriptLoads.partial).toBe(before + 1);
			expect(manager.isHistoryLoaded()).toBe(false);
			// Precondition: the record and every reducer state still decode; only the kept prompt's copy is damaged.
			const compaction = manager.getEntry(fixture.compaction) as CompactionEntry;
			expect(readResumeRecord(compaction, manager.getSessionId(), { deferDeclarations: true })).toBeDefined();
			expect(readResumeRecord(compaction, manager.getSessionId())).toBeUndefined();
			const opened = await openAgentSession(
				fixture.file,
				dir.path(),
				new FileSessionStorage(),
				{ ...options(dir, "Build with ninja."), sessionManager: manager },
				cachedAnswer,
			);
			try {
				expect(manager.isHistoryLoaded()).toBe(true);
				const source = manager.getEntry(fixture.sourceId)!;
				expect(isColdEntry(source)).toBe(true);
				expect(storedPromptOfEntry(source)?.digest).toBe(fixture.digest);
				await opened.session.prompt("resume after the refused record");
				expect(withoutCacheControl(opened.requests[0]?.system)).toBe(fixture.system);
				expect(
					manager.getBranchView().filter(entry => storedPromptDigestOf(entry) === fixture.digest),
				).toHaveLength(1);
			} finally {
				await opened.close();
			}
		}, 60_000);
	}
});

describe("prompt records after a resume-record partial open", () => {
	for (const { name, shape, recorded, other } of NEWEST_PROMPTS) {
		it(`${name}: the partial open reads no history, and its first request equals a full open's`, async () => {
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

	it("newest prompt stored with the copy the record dropped, resumed under a model that binds no prompt: the skipped startup read leaves the history unread, and the first request equals a full open's", async () => {
		using dir = TempDir.createSync("@omp-resume-prompt-skip-");
		const seed = await seedPrompts(dir, {
			model: BOUND_MODEL,
			before: 0,
			after: 3,
			replyAfterCut: true,
			lastModel: UNBOUND_MODEL,
		});
		expect(seed.recorded).toBe(seed.own);
		expect(seed.answers.recorded).toBe("dropped");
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
		using dir = TempDir.createSync("@omp-resume-prompt-switch-");
		const seed = await seedPrompts(dir, NEWEST_PROMPTS[0].shape);
		expect(seed.answers.recorded).toBe("none");
		expect(seed.answers.other).toBe("dropped");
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
		using dir = TempDir.createSync("@omp-resume-prompt-tools-");
		const seed = await seedPrompts(dir, NEWEST_PROMPTS[0].shape);
		expect(seed.answers.other).toBe("dropped");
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

	it("newest prompt stored with its copy kept, this process's operator inputs changed: the first reply stores the new prompt and reads no history, as after a full open", async () => {
		using dir = TempDir.createSync("@omp-resume-prompt-changed-");
		const seed = await seedPrompts(dir, NEWEST_PROMPTS[1].shape);
		expect(seed.answers.recorded).toBe("copy");
		expect(seed.answers.other).toBe("dropped");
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

	it("this process's own build is a stored prompt whose copy the record dropped: the first reply stores it no second time and reads no history, a rebuild of those bytes reads the history first, awaited and reported, and both requests equal a full open's", async () => {
		using dir = TempDir.createSync("@omp-resume-prompt-dropped-");
		const seed = await seedPrompts(dir, { model: BOUND_MODEL, before: 0, after: 3, replyAfterCut: false });
		expect(seed.answers.own).toBe("dropped");
		expect(seed.answers.recorded).toBe("copy");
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
				// The branch stores the reply's prompt already, which the record answers without its copy.
				expect(endsWithReply(manager)).toBe(true);
				expect(manager.isHistoryLoaded()).toBe(path === "full");
				if (path === "partial") expect(loadHistory).not.toHaveBeenCalled();
				// The commit lists what the stored prompt of the same bytes lists, whose copy only the whole history holds.
				await session.refreshBaseSystemPrompt();
				expect(manager.isHistoryLoaded()).toBe(true);
				if (path === "partial") {
					expect(loadHistory.mock.calls.map(([reason]) => reason)).toEqual([
						expect.stringContaining("core.prompt-records"),
					]);
					expect(SessionManager.transcriptLoads.history).toBe(loads + 1);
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
async function writeStoredPrompt(dir: TempDir, manager: SessionManager, settings: Settings) {
	const opened = await openAgentSession(
		"",
		dir.path(),
		new FileSessionStorage(),
		{ ...options(dir, "Build with make."), settings, sessionManager: manager },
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
async function seedHeldChange(dir: TempDir) {
	const undo = deterministic();
	try {
		const overlay = dir.join("overlay.yml");
		await Bun.write(overlay, personalityConfig("default"));
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		manager.appendModelChange(`anthropic/${BOUND_MODEL}`);
		const { file, system } = await writeStoredPrompt(dir, manager, await overlaySettings(dir, overlay));
		const settings = await overlaySettings(dir, overlay);
		const second = await openAgentSession(
			file,
			dir.path(),
			new FileSessionStorage(),
			{ ...options(dir, "Build with make."), settings },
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
