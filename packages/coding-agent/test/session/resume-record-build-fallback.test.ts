/**
 * The "record cannot be built" path: a compaction still lands, carries no record, and a resume of it
 * reads the whole session; the next compaction, once the cause is gone, builds its record from every entry. Then the
 * same for a cause the path does not name: an extension's carry rule function that throws.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { buildResumeRecord, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type SessionEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const NOW = Date.now();
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
afterEach(() => vi.restoreAllMocks());

function assistant(text: string, call?: string): AssistantMessage {
	return {
		role: "assistant",
		content: call ? [{ type: "toolCall", id: call, name: "screenshot", arguments: {} }] : [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: call ? "toolUse" : "stop",
		timestamp: NOW,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: NOW });

function builtAnew(session: SessionManager, compaction: CompactionEntry) {
	const all = session.getEntries();
	const before = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(before.map(entry => [entry.id, entry]));
	return buildResumeRecord({
		sessionId: session.getSessionId(),
		entries: before,
		path: session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		copy: clone,
	});
}

describe("a compaction whose record cannot be built", () => {
	it("lands without a record when a tool result's image before the cut cannot be stored; a resume reads in full", async () => {
		using dir = TempDir.createSync("@omp-resume-record-build-fallback-");
		const storage = new FileSessionStorage();
		const timestamp = new Date(NOW).toISOString();
		const image: ImageContent = {
			type: "image",
			data: Buffer.alloc(4096, 9).toString("base64"),
			mimeType: "image/png",
		};
		const result = "r1";
		// A session an older build wrote, its screenshot inline in the line of the tool result its last turn ended on.
		const file = path.join(dir.path(), "session.jsonl");
		const lines = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: path.basename(dir.path()),
				timestamp,
				cwd: dir.path(),
			},
			{ type: "message", id: "u1", parentId: null, timestamp, message: user("take a screenshot") },
			{ type: "message", id: "a1", parentId: "u1", timestamp, message: assistant("", "shot-1") },
			{
				type: "message",
				id: result,
				parentId: "a1",
				timestamp,
				message: {
					role: "toolResult",
					toolCallId: "shot-1",
					toolName: "screenshot",
					content: [image],
					isError: false,
					timestamp: NOW,
				},
			},
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const s = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		const warn = vi.spyOn(logger, "warn");
		const put = vi.spyOn(BlobStore.prototype, "putSync").mockImplementation(() => {
			throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
		});
		const kept = s.appendMessage(user("kept"));
		const c1 = s.appendCompaction("one", undefined, kept, 100);
		put.mockRestore();
		expect(s.getEntry(c1)?.type).toBe("compaction");
		expect(readResumeRecord(s.getEntry(c1) as CompactionEntry, s.getSessionId())).toBeUndefined();
		const warned = warn.mock.calls.find(([message]) => String(message).includes("without its resume record"));
		expect(String(warned?.[0])).toContain(`entry ${result}`);
		// The store is back: the next compaction builds a record, from every entry since none before it holds one.
		s.appendMessage(assistant("after the first compaction"));
		const kept2 = s.appendMessage(user("kept two"));
		const c2 = s.getEntry(s.appendCompaction("two", undefined, kept2, 100)) as CompactionEntry;
		expect(readResumeRecord(c2, s.getSessionId())).toBeDefined();
		expect(clone(c2.resume!.carried)).toEqual(clone(builtAnew(s, c2)!.carried));
		const whole = clone(s.getEntries()).map(entry => {
			if (entry.type !== "compaction") return entry;
			const { resume: _resume, ...rest } = entry;
			return rest;
		});
		const context = clone(s.buildSessionContext());
		await s.close();
		const written = (await Bun.file(file).text())
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { type: string; id?: string; resume?: unknown });
		expect(
			written.filter(line => line.type === "compaction").map(line => [line.id, line.resume !== undefined]),
		).toEqual([
			[c1, false],
			[c2.id, true],
		]);
		const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		const reread = clone(reopened.getEntries()).map(entry => {
			if (entry.type !== "compaction") return entry;
			const { resume: _resume, ...rest } = entry;
			return rest;
		});
		expect(reread).toEqual(whole);
		expect(clone(reopened.buildSessionContext())).toEqual(context);
		await reopened.close();
		expect(path.basename(file)).toContain(".jsonl");
	});

	it("lands when an extension's carry rule function throws on an entry of its kind", () => {
		const kind = "fallback.throwing-key";
		// A key read from `data.peer.id`: an older build of the extension wrote entries with no peer.
		registerCarryRule(kind, {
			rule: "newest",
			key: entry => (entry as { data: { peer: { id: string } } }).data.peer.id,
		});
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { peer: { id: "p1" } });
		s.appendCustomEntry(kind, {});
		const kept = s.appendMessage(user("kept"));
		let landed: string | undefined;
		let thrown: unknown;
		try {
			landed = s.appendCompaction("one", undefined, kept, 100);
		} catch (error) {
			thrown = error;
		}
		console.log(`throwing key: appendCompaction ${thrown ? `threw ${String(thrown)}` : "returned"}`);
		expect(thrown).toBeUndefined();
		expect(landed && s.getEntry(landed)?.type).toBe("compaction");
	});
});
