/**
 * The real open path (`SessionManager.open` + `createAgentSession` of sdk.ts) on a whole session
 * file and on the header + the record's copies + the entries from the cut on, with a mock provider. Compared: the
 * entries the open appends, and the first request the provider receives.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { reducerResumeBase } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { answer, gatewayModelsYml, gatewaySessionOptions, mockGatewayFetch } from "../helpers/anthropic-gateway";

const NOW = Date.now() - 60_000;
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: NOW });
function assistant(text: string, calls: string[] = []): AssistantMessage {
	return {
		role: "assistant",
		content: calls.length
			? calls.map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: `/tmp/${id}` } }))
			: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: calls.length ? "toolUse" : "stop",
		timestamp: NOW,
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.125 },
		},
	};
}
function result(toolCallId: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text: `${toolCallId} done` }],
		isError: false,
		timestamp: NOW,
	};
}
const NATIVE_KEPT_NONE = { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } };

/** Writes `session` whole, and as the record of `compactionId` plus the entries from its cut on, under `root`. */
async function writeFiles(root: string, session: SessionManager, compactionId: string) {
	const entries = session.getEntries();
	const branch = session.getBranch();
	const index = branch.findIndex(entry => entry.id === compactionId);
	const compaction = branch[index] as CompactionEntry;
	const record = readResumeRecord(compaction, session.getSessionId());
	if (!record) throw new Error("no record");
	const pathCut = compactionKeptStart(branch, compaction, index);
	const fileCut = pathCut < branch.length ? entries.indexOf(branch[pathCut]!) : entries.length;
	const lines = (list: readonly object[]) =>
		[session.getHeader(), ...list].map(entry => `${JSON.stringify(entry)}\n`).join("");
	const carried: SessionEntry[] = [];
	let lastOnPath: string | null = null;
	for (const item of record.carried) {
		carried.push(item.onPath ? { ...item.entry, parentId: lastOnPath } : item.entry);
		if (item.onPath) lastOnPath = item.entry.id;
	}
	const cutId = branch[pathCut]!.id;
	const tail = entries.slice(fileCut).map(entry => (entry.id === cutId ? { ...entry, parentId: lastOnPath } : entry));
	const full = path.join(root, "full", "session.jsonl");
	const partial = path.join(root, "partial", "session.jsonl");
	await Bun.write(
		full,
		lines(
			entries.map(entry => {
				if (entry.type !== "compaction") return entry;
				const { resume: _resume, ...plain } = entry;
				return plain;
			}),
		),
	);
	await Bun.write(partial, lines([...carried, ...tail]));
	return { full, partial };
}

/** One process on `sessionFile`: the entries its open appends, and the first request of the prompt `text`. */
async function openAndPrompt(tempDir: TempDir, sessionFile: string, text: string) {
	const { requests, restore } = mockGatewayFetch(turn => answer(turn));
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const model = modelRegistry.find("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
	const sessionManager = await SessionManager.open(sessionFile);
	const recordBase =
		reducerResumeBase(
			sessionManager.getEntries(),
			sessionManager.getBranch(),
			Date.now(),
			sessionManager.getSessionId(),
		)?.record.cutEntryId ?? null;
	const before = sessionManager.getEntries().length;
	const { session } = await createAgentSession({
		...gatewaySessionOptions(tempDir),
		sessionManager,
		authStorage,
		modelRegistry,
		settings: Settings.isolated({ "compaction.enabled": false }),
		model,
		toolNames: ["read"],
		contextFiles: [],
		skills: [],
	});
	try {
		const appended = sessionManager
			.getEntries()
			.slice(before)
			.map(entry =>
				entry.type === "message"
					? `message:${entry.message.role}:${"toolCallId" in entry.message ? entry.message.toolCallId : ""}:${
							"stopReason" in entry.message ? entry.message.stopReason : ""
						}`
					: `${entry.type}:${"customType" in entry ? entry.customType : ""}`,
			);
		await session.prompt(text);
		const request = requests[0];
		if (!request) throw new Error("The SDK comparison did not reach the first provider request");
		return { appended, request, recordBase };
	} finally {
		await session.dispose();
		authStorage.close();
		restore();
	}
}

describe("the real open path: a whole session file against its resume record", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("appends the same entries at open and sends the same first request after a turn of parallel tool calls was compacted mid-way and killed", async () => {
		using tempDir = TempDir.createSync("@resume-record-sdk-open-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-opus-5-5");
		s.appendThinkingLevelChange("high");
		s.appendCustomEntry("experimental_context_notes", {
			version: 1,
			text: "Preserve the parser checkpoint invariant.",
		});
		s.appendMessage(user("go"));
		s.appendMessage(assistant("", ["call-1", "call-2"]));
		s.appendMessage(result("call-1"));
		s.appendMessage(result("call-2"));
		// The native compaction lands mid-turn, after both results and before the next reply; then the pod stops.
		const c = s.appendCompaction("native summary", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		const { full, partial } = await writeFiles(tempDir.path(), s, c);
		const whole = await openAndPrompt(tempDir, full, "what now?");
		const resumed = await openAndPrompt(tempDir, partial, "what now?");
		expect(whole.recordBase).toBeNull();
		expect(resumed.recordBase).toBe((s.getEntry(c) as CompactionEntry).resume!.cutEntryId);
		expect(JSON.stringify(whole.request.messages)).toContain("Preserve the parser checkpoint invariant.");
		console.log("full appended", JSON.stringify(whole.appended));
		console.log("partial appended", JSON.stringify(resumed.appended));
		console.log("full request messages", JSON.stringify(whole.request?.messages).slice(0, 1500));
		console.log("partial request messages", JSON.stringify(resumed.request?.messages).slice(0, 1500));
		expect(resumed.request, "first request payload differs").toEqual(whole.request);
		expect(resumed.appended).toEqual(whole.appended);
		expect(JSON.stringify(resumed.request?.messages)).toBe(JSON.stringify(whole.request?.messages));
	}, 120_000);
});
