import { expect, it, spyOn } from "bun:test";
import {
	messageEstimateVersion,
	registerMessageCacheInvalidator,
} from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { TRANSCRIPT_READ_CAP } from "../../src/collab/protocol";
import { ENTRY_PATCH_CUSTOM_TYPE } from "../../src/session/entry-patches";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

async function seed(dir: TempDir, oversized: boolean) {
	const storage = new FileSessionStorage();
	const creator = SessionManager.create(dir.path(), dir.path(), storage);
	creator.setStoreMasking({ enabled: () => false, agentDir: dir.path() });
	const prefix = creator.appendMessage(user("prefix before replay"));
	const priorAnswer = creator.appendMessage({
		...createAssistantMessage("prefix answer"),
		...(!oversized
			? { provider: "github-copilot", providerPayload: { type: "openaiResponsesHistory" as const, items: [] } }
			: {}),
	});
	await creator.ensureOnDisk();
	if (!oversized) {
		creator.appendCustomEntry(ENTRY_PATCH_CUSTOM_TYPE, {
			patches: [{ entryId: prefix, message: { content: "prefix after replay" } }],
		});
	}
	for (let index = 0; index < (oversized ? 29 : 3); index++) {
		creator.appendMessage(user("P".repeat(430_000)));
	}
	const kept = creator.appendMessage(user("kept below cut"));
	const target = oversized
		? creator.appendMessage({
				role: "toolResult",
				toolCallId: "fixture-call",
				toolName: "read",
				content: Array.from({ length: Math.ceil(TRANSCRIPT_READ_CAP / 450_000) + 1 }, () => ({
					type: "text" as const,
					text: "X".repeat(450_000),
				})),
				details: {},
				isError: false,
				timestamp: 3,
			})
		: kept;
	const leaf = creator.appendCompaction("prefix summary", undefined, kept, 100);
	await creator.flush();
	const file = creator.getSessionFile()!;
	const checkpoint = creator.getEntry(leaf);
	if (checkpoint?.type !== "compaction" || !checkpoint.resume) throw new Error("fixture produced no resume record");
	await creator.close();
	const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
	return { manager, storage, file, prefix, priorAnswer, target, leaf };
}

it("A07 publishes a rewrite obligation for an oversized kept entry while its prefix load is held", async () => {
	using dir = TempDir.createSync("@omp-oversize-ownership-");
	const { manager, storage, file, prefix, target, leaf } = await seed(dir, true);
	const start = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const load = manager.loadHistory.bind(manager);
	let loadRequested = false;
	let rewriteBeforeReturningHistory: boolean | undefined;
	const spy = spyOn(manager, "loadHistory").mockImplementation(async () => {
		loadRequested = true;
		start.resolve();
		await resume.promise;
		await load();
		rewriteBeforeReturningHistory = manager.captureState().needsRewrite;
	});
	const held = manager.getEntry(target);
	if (held?.type !== "message" || held.message.role !== "toolResult") throw new Error("no kept tool result");
	const seen: unknown[][] = [];
	const version = messageEstimateVersion(held.message);
	const stop = registerMessageCacheInvalidator(message => {
		if (message !== held.message || message.role !== "toolResult") return;
		seen.push([
			message.content,
			loadRequested,
			manager.isHistoryLoaded(),
			manager.getLeafId(),
			messageEstimateVersion(message) - version,
		]);
	});
	let patching: Promise<void> | undefined;
	try {
		const original = (await storage.readText(file)).split("\n").find(row => row.includes(`"id":"${target}"`))!;
		expect(Buffer.byteLength(original)).toBeGreaterThanOrEqual(TRANSCRIPT_READ_CAP);
		expect(manager.isHistoryLoaded()).toBe(false);
		expect(manager.getBranchFromCut().map(entry => entry.id)).not.toContain(prefix);
		const replacement = [{ type: "text" as const, text: "small replacement" }];
		patching = manager.patchEntries([{ entryId: target, message: { content: replacement } }]);
		void patching.catch(() => undefined);
		await withTimeout(start.promise, 5_000, "oversized edit did not try a full rewrite with a missing prefix");
		expect(seen).toEqual([[replacement, true, false, leaf, 1]]);
		expect(await storage.readText(file)).toContain(original);
		resume.resolve();
		await patching;
		expect(rewriteBeforeReturningHistory).toBe(true);
		const saved = await storage.readText(file);
		expect(saved).toContain("small replacement");
		expect(saved).not.toContain(original);
		expect(saved).toContain(prefix);
	} finally {
		resume.resolve();
		stop();
		await patching?.catch(() => undefined);
		spy.mockRestore();
		await manager.close();
	}
});

it("A14/A15 settles all prefix replay, sanitization and rewrite routing before the first invalidation", async () => {
	using dir = TempDir.createSync("@omp-splice-ownership-");
	const { manager, storage, file, prefix, priorAnswer, leaf } = await seed(dir, false);
	const seen: unknown[][] = [];
	const stop = registerMessageCacheInvalidator(message => {
		const installed = manager.getEntry(prefix);
		const answer = manager.getEntry(priorAnswer);
		if (
			installed?.type !== "message" ||
			installed.message.role !== "user" ||
			answer?.type !== "message" ||
			answer.message.role !== "assistant"
		)
			return;
		if (message !== installed.message && message.role !== "assistant") return;
		seen.push([
			message.role,
			installed.message.content,
			answer.message.providerPayload,
			manager.captureState().needsRewrite,
			manager.getLeafId(),
		]);
	});
	try {
		expect(manager.isHistoryLoaded()).toBe(false);
		expect(manager.getBranchFromCut().map(entry => entry.id)).not.toContain(priorAnswer);
		expect((await storage.readText(file)).split("\n").find(row => row.includes(`"id":"${priorAnswer}"`))).toContain(
			"openaiResponsesHistory",
		);
		await manager.loadHistory();
		expect(manager.isHistoryLoaded()).toBe(true);
		expect(seen).toEqual([
			["user", "prefix after replay", undefined, true, leaf],
			["assistant", "prefix after replay", undefined, true, leaf],
		]);
		await manager.rewriteEntries();
		const lines = (await storage.readText(file)).split("\n");
		expect(lines.find(row => row.includes(`"id":"${priorAnswer}"`))).not.toContain("openaiResponsesHistory");
		expect(lines.find(row => row.includes(`"id":"${prefix}"`))).toContain("prefix after replay");
	} finally {
		stop();
		await manager.close();
	}
});
