import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import {
	JournalHolder,
	type JournalHolderChange,
	leaveTicket,
	openForkDebt,
	withJournalHolderCensusForTests,
} from "@oh-my-pi/pi-coding-agent/session/journal-holder";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const source = { file: "source.jsonl", sessionId: "source-id" };
const next = "sibling.jsonl";

function debtFor(journal = source) {
	return openForkDebt({
		source: journal,
		base: new Map(),
		known: { lines: new Map(), records: new Map() },
		mask: undefined,
		excludedIds: new Set(),
	});
}

describe("JournalHolder", () => {
	it("refuses to open a second journal through firstOpen", () => {
		const holder = new JournalHolder();
		holder.firstOpen(source.file, source.sessionId);

		expect(() => holder.firstOpen(next, "sibling-id")).toThrow(/no journal is held/);
		expect(holder.path).toBe(source.file);
	});

	it("refuses to start a new journal under the held session id", () => {
		const holder = new JournalHolder();
		holder.firstOpen(source.file, source.sessionId);

		expect(() => holder.startSession(next, source.sessionId)).toThrow(/different session id/);
		expect(holder.path).toBe(source.file);
	});

	it("rejects copies of a debt proof or leave ticket at runtime", () => {
		const holder = new JournalHolder();
		holder.firstOpen(source.file, source.sessionId);
		const debt = debtFor();
		const ticket = leaveTicket(debt, next, "sibling-id", "contested");
		const changes: JournalHolderChange[] = [];

		withJournalHolderCensusForTests(
			change => changes.push(change),
			() => {
				expect(() => leaveTicket({ ...debt }, next, "sibling-id", "contested")).toThrow(/opened fork debt/);
				expect(() => holder.leave({ ...ticket })).toThrow(/valid leave ticket/);
				expect(holder.path).toBe(source.file);
				holder.leave(ticket);
			},
		);

		expect(holder.path).toBe(next);
		expect(changes).toEqual([
			{
				method: "leave",
				before: { path: source.file, sessionId: source.sessionId },
				after: { path: next, sessionId: "sibling-id" },
				debt,
				mechanism: "contested",
			},
		]);
	});

	it.each([
		["path", { file: "elsewhere.jsonl", sessionId: source.sessionId }],
		["session id", { file: source.file, sessionId: "earlier-id" }],
	] as const)("refuses a genuine leave ticket with the wrong source %s", (_field, journal) => {
		const holder = new JournalHolder();
		holder.firstOpen(source.file, source.sessionId);
		const ticket = leaveTicket(debtFor(journal), next, "sibling-id", "contested");

		expect(() => holder.leave(ticket)).toThrow(/held journal/);
		expect(holder.path).toBe(source.file);
	});

	it("restores a pathless session id without reporting a journal change", () => {
		const holder = new JournalHolder();
		const changes: JournalHolderChange[] = [];
		withJournalHolderCensusForTests(
			change => changes.push(change),
			() => {
				holder.restore({ path: undefined, sessionId: source.sessionId, debts: [debtFor()] });
			},
		);

		expect(holder.path).toBeUndefined();
		expect(changes).toEqual([]);
		expect(() => holder.startSession(next, source.sessionId)).toThrow(/different session id/);
	});

	it("refuses to restore a snapshot containing an invalid debt", () => {
		const holder = new JournalHolder();
		holder.firstOpen(source.file, source.sessionId);
		const debt = debtFor();

		expect(() => holder.restore({ path: next, sessionId: "sibling-id", debts: [{ ...debt }] })).toThrow(
			/invalid fork debt/,
		);
		expect(holder.path).toBe(source.file);
	});
});

describe("session journal transition rule", () => {
	it("warns on new exception calls and leaves debt transitions alone", async () => {
		const name = "session-journal-transitions";
		const ruleFile = Bun.file(new URL(`../../../../.omp/rules/${name}.md`, import.meta.url));
		const source = createSourceMeta("native", ruleFile.name!, "project");
		const rule = buildRuleFromMarkdown(name, await ruleFile.text(), ruleFile.name!, source);
		const ttsr = new TtsrManager({ enabled: true });
		expect(ttsr.addRule(rule)).toBe(true);
		const manager = "packages/coding-agent/src/session/session-manager.ts";
		const context = { source: "tool" as const, toolName: "edit", filePaths: [manager] };
		for (const call of [
			"this.#journalHolder.nothingToOwe(next, 'unpublished-fresh', id)",
			"this.#journalHolder.startSession(next, id)",
		]) {
			expect(await ttsr.checkAstSnapshot(`class X { #newWritePath() { ${call}; } }`, context)).toEqual([rule]);
		}
		expect(
			await ttsr.checkAstSnapshot("class X { #newWritePath() { this.#journalHolder.leave(ticket); } }", context),
		).toEqual([]);
		expect(
			await ttsr.checkAstSnapshot("class X { setup() { this.#journalHolder.startSession(next, id); } }", {
				...context,
				filePaths: ["test/session/journal-holder.test.ts"],
			}),
		).toEqual([]);
	});
});

describe("SessionManager journal changes", () => {
	it("keeps a detached clone pathless throughout restore", async () => {
		using dir = TempDir.createSync("@omp-journal-holder-clone-");
		await using scope = new AsyncDisposableStack();
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		scope.defer(() => manager.close());
		manager.appendMessage({ role: "user", content: "kept for the detached shell", timestamp: 1 });
		await manager.ensureOnDisk();
		const original = manager.getSessionFile();
		if (!original) throw new Error("Expected a persisted source journal");
		const changes: JournalHolderChange[] = [];

		const clone = withJournalHolderCensusForTests(
			change => changes.push(change),
			() => manager.cloneCurrentSession({ persist: false }),
		);
		scope.defer(() => clone.close());

		expect(clone.getSessionFile()).toBeUndefined();
		expect(clone.getSessionId()).toBe(manager.getSessionId());
		expect(manager.getSessionFile()).toBe(original);
		expect(changes).toEqual([]);
	});

	it("classifies a move under the same id and a fork under a new id", async () => {
		using dir = TempDir.createSync("@omp-journal-holder-move-");
		await using scope = new AsyncDisposableStack();
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		scope.defer(() => manager.close());
		await manager.ensureOnDisk();
		manager.appendMessage({ role: "user", content: "copied on fork", timestamp: 1 });
		await manager.flush();
		const original = manager.getSessionFile();
		if (!original) throw new Error("Expected a persisted source journal");
		const originalId = manager.getSessionId();
		const destinationDir = dir.join("moved");
		const moved = path.join(destinationDir, path.basename(original));
		const changes: JournalHolderChange[] = [];

		const forked = await withJournalHolderCensusForTests(
			change => changes.push(change),
			async () => {
				await manager.moveTo(dir.path(), destinationDir);
				expect(manager.getSessionFile()).toBe(moved);
				expect(manager.getSessionId()).toBe(originalId);
				return manager.fork();
			},
		);

		if (!forked) throw new Error("Expected a fork after the move");
		const forkId = manager.getSessionId();
		expect(forkId).not.toBe(originalId);
		expect(changes).toEqual([
			{
				method: "nothingToOwe",
				before: { path: original, sessionId: originalId },
				after: { path: moved, sessionId: originalId },
				reason: "moved-with",
			},
			{
				method: "startSession",
				before: { path: moved, sessionId: originalId },
				after: { path: forked.newSessionFile, sessionId: forkId },
			},
		]);
	});
});
