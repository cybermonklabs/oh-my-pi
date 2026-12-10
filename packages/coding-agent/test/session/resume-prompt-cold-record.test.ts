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
import { answer, withoutCacheControl } from "../helpers/anthropic-gateway";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { readFromRecord } from "./reducer-readers";
import { assistant, openAgentSession, rewriteCompaction, user } from "./resume-tail-fixture";

const ROLE = "You review the parser changes of this repository.";
const BODY = "x".repeat(4096);
const cachedAnswer = (turn: number) => answer(turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" });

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
