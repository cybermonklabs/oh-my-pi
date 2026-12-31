import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { makeAssistantMessage } from "./helpers";

const managers: SessionManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
});

function toolResult(id: string, output: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		details: { trace: { history: Array.from({ length: 400 }, (_, seq) => ({ seq, kind: "RunStart" })) } },
		isError: false,
		timestamp: 2,
	};
}

/** A file-backed session whose first tool result falls behind a compaction's kept point; returns that result's entry id. */
function compactedSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const old = toolResult("old", "x".repeat(20_000));
	const oldId = manager.appendMessage(old);
	const contentRef = new WeakRef(old.content);
	const detailsRef = new WeakRef(detailsOf(manager, oldId));
	convertToLlm([old]);
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);
	// The context a session builds as it finishes compacting puts the entries the compaction left behind in the store.
	manager.buildSessionContext();
	return { manager, oldId, contentRef, detailsRef };
}

function detailsOf(manager: SessionManager, id: string): Record<string, unknown> {
	const entry = manager.getEntry(id);
	const details = entry?.type === "message" && entry.message.role === "toolResult" ? entry.message.details : undefined;
	if (!isRecord(details)) throw new Error(`${id} has no tool result details`);
	return details;
}

function messageJson(manager: SessionManager, id: string): string {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`${id} is not a message`);
	return JSON.stringify(entry.message);
}

it(
	"releases a compacted-away tool result from memory while it reads and persists unchanged",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const original = JSON.stringify(toolResult("old", "x".repeat(20_000)));
		const { manager, oldId, contentRef, detailsRef } = compactedSession(dir);

		expect(await collected(contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		await manager.rewriteEntries();
		expect(messageJson(manager, oldId)).toBe(original);

		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		expect(messageJson(reopened, oldId)).toBe(original);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

it("services input between cold reads and stores an append before the slow replacement is published", async () => {
	using dir = TempDir.createSync("omp-cold-rewrite-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const older = "first history ".repeat(512);
	const later = "later history ".repeat(512);
	const olderId = manager.appendMessage({ role: "user", content: older, timestamp: 1 });
	const laterId = manager.appendMessage({ role: "user", content: later, timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "original kept prompt", timestamp: 3 });
	manager.appendCompaction("summary", undefined, keptId, 1000);
	manager.buildSessionContext();
	await manager.flush();

	const file = manager.getSessionFile()!;
	const original = await Bun.file(file).text();
	const first = manager.getEntry(olderId);
	const second = manager.getEntry(laterId);
	if (first?.type !== "message" || second?.type !== "message") {
		throw new Error("Missing journal messages");
	}
	const readFirst = Object.getOwnPropertyDescriptor(first.message, "content")?.get;
	const readSecond = Object.getOwnPropertyDescriptor(second.message, "content")?.get;
	if (!readFirst || !readSecond) throw new Error("Expected both old messages to be cold");
	manager.updateEntryBody(keptId, entry => {
		if (entry.type !== "message" || entry.message.role !== "user") throw new Error("Expected the kept prompt");
		entry.message.content = "edited kept prompt";
	});

	let skew = 0;
	let input: Promise<{ before: string; snapshot: string; id: string }> | undefined;
	let inputServiced = false;
	let servicedBeforeSecondRead: boolean | undefined;
	const realNow = performance.now.bind(performance);
	const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
	try {
		Object.defineProperty(first.message, "content", {
			get() {
				if (!input) {
					// Force one slice boundary regardless of disk speed, then run input on the next turn.
					skew += 1000;
					input = setImmediate().then(() => {
						inputServiced = true;
						const before = fs.readFileSync(file, "utf8");
						const id = manager.appendMessage({ role: "user", content: "during rewrite", timestamp: 4 });
						return { before, snapshot: fs.readFileSync(file, "utf8"), id };
					});
				}
				return readFirst.call(this);
			},
		});
		Object.defineProperty(second.message, "content", {
			get() {
				servicedBeforeSecondRead ??= inputServiced;
				return readSecond.call(this);
			},
		});
		await manager.rewriteEntries();
	} finally {
		clock.mockRestore();
	}
	if (!input) throw new Error("The rewrite did not read the cold field");
	const { before, snapshot, id } = await input;
	expect(servicedBeforeSecondRead).toBe(true);
	expect(before).toBe(original);
	// Recorded while the whole journal is written, an entry is on disk at once: a second whole write takes it, at the
	// cost of a pause as long as that write.
	expect(snapshot).toContain("during rewrite");
	expect(snapshot).toContain("edited kept prompt");

	const reopened = await SessionManager.open(file, dir.path());
	managers.push(reopened);
	expect(reopened.getEntries().map(entry => entry.id)).toEqual(manager.getEntries().map(entry => entry.id));
	expect(messageJson(reopened, olderId)).toContain(older);
	expect(messageJson(reopened, laterId)).toContain(later);
	expect(messageJson(reopened, keptId)).toContain("edited kept prompt");
	expect(messageJson(reopened, id)).toContain("during rewrite");
});

it("persists an edit of a compacted-away tool result", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const { manager, oldId } = compactedSession(dir);

	// What a cold entry reads back is frozen: an edit of it fails where it is made instead of being lost.
	expect(() => {
		detailsOf(manager, oldId).note = "lost";
	}).toThrow(TypeError);
	manager.updateEntryBody(oldId, () => {
		detailsOf(manager, oldId).note = "edited";
	});
	await manager.rewriteEntries();

	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	expect(detailsOf(reopened, oldId)).toMatchObject({ note: "edited" });
});
