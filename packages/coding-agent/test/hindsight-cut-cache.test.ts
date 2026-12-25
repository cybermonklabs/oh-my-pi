import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type MemoryTranscriptAnswer,
	memoryTranscriptReducer,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	type AppendEntryPart,
	type AppendExtractOptions,
	appendEntryPart,
	cutExcludedText,
} from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "./hindsight-retain-harness";

const LOOKBEHIND_PATTERN = "(?<=(?<![\\s\\S])Working copy: [^\\n]*\\n)Task text: .*$";
const PATTERNS = [LOOKBEHIND_PATTERN, "^Working copy: .*$"];
const OTHER_PATTERNS = ["^Please .*$"];
const OPTIONS: AppendExtractOptions = { cwd: "/work", excludePatterns: PATTERNS, editMode: "replace" as never };
const HEADER = "Working copy: branch legion/infra\nTask text: fix the cache\n";
const SCOPE = "bank-cut-cache";

let settingsDir: TempDir | undefined;

beforeEach(async () => {
	resetSettingsForTest();
	settingsDir = TempDir.createSync("@omp-cut-cache-settings-");
	await Settings.init({
		agentDir: settingsDir.path(),
		inMemory: true,
		overrides: { "memory.backend": "hindsight", "hindsight.retainMode": "append" },
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	settingsDir?.removeSync();
	settingsDir = undefined;
});

function countPatternRuns(): () => number {
	const sources = new Set([...PATTERNS, ...OTHER_PATTERNS].map(pattern => new RegExp(pattern, "gm").source));
	const replace = spyOn(RegExp.prototype, Symbol.replace);
	return () => replace.mock.contexts.filter(regex => regex instanceof RegExp && sources.has(regex.source)).length;
}

function messageEntry(id: string, message: AgentMessage): SessionMessageEntry {
	return { type: "message", id, parentId: null, timestamp: new Date(0).toISOString(), message };
}

function cutOf(part: AppendEntryPart | undefined): string | undefined {
	if (part?.kind === "user") return part.messages[0]?.content;
	if (part?.kind === "assistant") return part.text?.content;
	return undefined;
}

function readWindow(session: SessionManager, now: number): MemoryTranscriptAnswer {
	return session.readReducer(
		memoryTranscriptReducer,
		{ scope: SCOPE, append: { everyNTurns: 100, options: OPTIONS } },
		now,
	);
}

function textsOf(answer: MemoryTranscriptAnswer): string[] {
	return (answer.appendWindow ?? []).flatMap(record => record.messages.map(message => message.content));
}

describe("the cut text of a message entry", () => {
	const userText = `${HEADER}Please fix the bug.`;
	const blockTexts = [HEADER.trimEnd(), "Then ship it."];
	const answerText = `${HEADER}Fixed.`;

	it("is served again without running the patterns, equal to a fresh cut", () => {
		const entries = [
			messageEntry("user-string", { role: "user", content: userText, timestamp: 0 }),
			messageEntry("user-blocks", {
				role: "user",
				content: blockTexts.map(text => ({ type: "text" as const, text })),
				timestamp: 0,
			}),
			messageEntry(
				"answer",
				assistantMessage(
					[
						{ type: "text", text: answerText },
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/work/a.ts" } },
					],
					"toolUse",
				),
			),
		];
		const fresh = [userText, blockTexts.join("\n"), answerText].map(text => cutExcludedText(text, PATTERNS));
		expect(fresh).toEqual(["Please fix the bug.", "Then ship it.", "Fixed."]);

		const runs = countPatternRuns();
		const first = entries.map(entry => appendEntryPart(entry, OPTIONS));
		expect(first.map(cutOf)).toEqual(fresh);
		expect(runs()).toBe(entries.length * PATTERNS.length);

		const second = entries.map(entry => appendEntryPart(entry, OPTIONS));
		expect(second).toEqual(first);
		expect(runs()).toBe(entries.length * PATTERNS.length);
	});

	it("is served again under a reloaded list of the same patterns", () => {
		const entry = messageEntry("user", { role: "user", content: userText, timestamp: 0 });
		const first = appendEntryPart(entry, OPTIONS);

		const runs = countPatternRuns();
		expect(appendEntryPart(entry, { ...OPTIONS, excludePatterns: [...PATTERNS] })).toEqual(first);
		expect(runs()).toBe(0);
	});

	it("is cut again under another pattern list", () => {
		const entry = messageEntry("user", { role: "user", content: userText, timestamp: 0 });
		expect(cutOf(appendEntryPart(entry, OPTIONS))).toBe("Please fix the bug.");

		const other = cutOf(appendEntryPart(entry, { ...OPTIONS, excludePatterns: OTHER_PATTERNS }));
		expect(other).toBe(cutExcludedText(userText, OTHER_PATTERNS));
		expect(other).toBe(HEADER.trimEnd());
	});

	it("is cut again after its body changes in place", () => {
		const session = SessionManager.inMemory("/work");
		const question = session.appendMessage({ role: "user", content: userText, timestamp: Date.now() });
		const answer = session.appendMessage(assistantMessage([{ type: "text", text: answerText }], "stop"));
		expect(textsOf(readWindow(session, Date.now()))).toEqual(["Please fix the bug.", "Fixed."]);

		session.updateEntryBody(question, entry => {
			if (entry.type === "message" && entry.message.role === "user") {
				entry.message.content = `${HEADER}Please fix the other bug.`;
			}
		});
		session.updateEntryBody(answer, entry => {
			if (entry.type === "message" && entry.message.role === "assistant") {
				entry.message.content = [{ type: "text", text: `${HEADER}Fixed both.` }];
			}
		});
		expect(textsOf(readWindow(session, Date.now()))).toEqual(["Please fix the other bug.", "Fixed both."]);
	});
});

describe("a memory transcript read of an append window", () => {
	it("runs no pattern over a message a read before it cut", () => {
		const session = SessionManager.inMemory("/work");
		const turns = 5;
		for (let turn = 0; turn < turns; turn++) {
			session.appendMessage({ role: "user", content: `${HEADER}Question ${turn}.`, timestamp: Date.now() });
			session.appendMessage(assistantMessage([{ type: "text", text: `${HEADER}Answer ${turn}.` }], "stop"));
		}

		const now = Date.now();
		const runs = countPatternRuns();
		const first = readWindow(session, now);
		expect(runs()).toBe(2 * turns * PATTERNS.length);
		expect(textsOf(first)).toEqual(
			Array.from({ length: turns }, (_, turn) => [`Question ${turn}.`, `Answer ${turn}.`]).flat(),
		);

		const second = readWindow(session, now);
		expect(runs()).toBe(2 * turns * PATTERNS.length);
		expect(second).toEqual(first);
	});
});
