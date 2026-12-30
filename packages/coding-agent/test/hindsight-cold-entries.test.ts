import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	BankProfileResponse,
	CreateBankOptions,
	RetainOptions,
	RetainResponse,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { type HindsightConfig, loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import {
	type HindsightMessage,
	prepareRetentionTranscript,
	sliceLastTurnsByUserBoundary,
} from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { countUserTurns, extractLastTurns, extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { FakeBank, Process, startClock, stopClock } from "./hindsight-retain-harness";

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-20250514",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

/** Turns before the cut: their 12 cold entries outnumber the records a cold store keeps parsed. */
const OLDER_TURNS = 6;
const KEPT = OLDER_TURNS + 1;
const NEWEST = OLDER_TURNS + 2;

/** `OLDER_TURNS` turns before the cut of `c1` (cold), one turn it keeps, one after it. */
async function writeSession(dir: string): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	const ids: string[] = [];
	for (let turn = 1; turn <= OLDER_TURNS; turn++) ids.push(`u${turn}`, `a${turn}`);
	ids.push(`u${KEPT}`, "c1", `a${KEPT}`, `u${NEWEST}`, `a${NEWEST}`);
	const entries = ids.map((id, index) => {
		const parentId = index === 0 ? null : ids[index - 1]!;
		if (id === "c1") {
			return {
				type: "compaction",
				id,
				parentId,
				timestamp: TIMESTAMP,
				summary: `c1 ${BODY}`,
				firstKeptEntryId: `u${KEPT}`,
				tokensBefore: 1000,
			};
		}
		const message = id.startsWith("u")
			? { role: "user", content: `${id} ${BODY}`, timestamp: 1 }
			: assistant(`${id} ${BODY}`);
		return { type: "message", id, parentId, timestamp: TIMESTAMP, message };
	});
	await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
	return file;
}

function open(file: string, coldStore: boolean): Promise<SessionManager> {
	return SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true, coldStore });
}

class FakeHindsightApi extends HindsightApi {
	transcripts: string[] = [];

	constructor() {
		super({ baseUrl: "http://localhost" });
	}

	override async createBank(_bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return {};
	}

	override async retain(_bankId: string, transcript: string, _options?: RetainOptions): Promise<RetainResponse> {
		this.transcripts.push(transcript);
		return {};
	}
}

/** The defaults of every field, so a field the config gains later needs no line here. */
function config(overrides: Partial<HindsightConfig>): HindsightConfig {
	return {
		...loadHindsightConfig(Settings.isolated()),
		hindsightApiUrl: "http://localhost:8888",
		hindsightApiToken: null,
		bankId: null,
		bankIdPrefix: "",
		scoping: "global",
		globalScope: false,
		bankMission: "",
		retainMission: null,
		autoRecall: false,
		autoRetain: true,
		retainMode: "full-session",
		retainEveryNTurns: 1,
		retainOverlapTurns: 0,
		retainContext: "omp",
		recallBudget: "mid",
		recallMaxTokens: 1024,
		recallTypes: ["world", "experience"],
		recallContextTurns: 1,
		recallMaxQueryChars: 800,
		recallPromptPreamble: "preamble",
		debug: false,
		requestTimeoutMs: 30_000,
		reflectTimeoutMs: 30_000,
		recallTimeoutMs: 30_000,
		retainTimeoutMs: 30_000,
		mentalModelsEnabled: false,
		mentalModelAutoSeed: false,
		mentalModelMaxRenderChars: 16_000,
		...overrides,
	};
}

/** The transcript a full-session retain sends for every message of `sessionManager`. */
function wholeTranscript(sessionManager: SessionManager): string | null {
	return prepareRetentionTranscript(extractMessages(sessionManager.getEntries()), true, { includeTimestamps: true })
		.transcript;
}

/**
 * Retains `sessionManager` to `client` as a live session does. `endRun` ends a run and waits until its retain has
 * settled, not only until it is sent: the state records what a retain covered after the bank's answer, and a tracking
 * reset before that drops the record.
 */
function retainOnRunEnd(
	sessionManager: SessionManager,
	client: FakeHindsightApi,
	agentDir: string,
	overrides: Partial<HindsightConfig> = {},
): { endRun: () => Promise<void>; state: HindsightSessionState } {
	const listeners = new Set<(event: AgentSessionEvent) => void | Promise<void>>();
	const session = {
		sessionManager,
		subscribe(listener: (event: AgentSessionEvent) => void | Promise<void>) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	} as object as AgentSession;
	const state = new HindsightSessionState({
		sessionId: "cold-session",
		client,
		bankId: "bank",
		config: config(overrides),
		session,
		banksSet: new Set<string>(),
		agentDir,
	});
	state.attachSessionListeners();
	const endRun = async () => {
		await Promise.all([...listeners].map(listener => listener({ type: "agent_end", messages: [] })));
	};
	return { endRun, state };
}

describe("Hindsight per-turn reads of a session whose older bodies are cold", () => {
	it("counts user turns as a manager holding every entry does, reading each older body once", async () => {
		using dir = TempDir.createSync("@omp-hindsight-cold-");
		const file = await writeSession(dir.path());
		const cold = await open(file, true);
		const whole = await open(file, false);
		expect(cold.coldStoreStats().coldEntries).toBe(OLDER_TURNS * 2);

		expect(countUserTurns(cold.getEntries())).toBe(countUserTurns(whole.getEntries()));
		// Reading the older answers pushes the older questions out of the store's few parsed records.
		for (let turn = 1; turn <= OLDER_TURNS; turn++) expect(JSON.stringify(cold.getEntry(`a${turn}`))).toContain(BODY);
		const beforeSecondCount = cold.coldStoreStats().materializations;
		expect(countUserTurns(cold.getEntries())).toBe(NEWEST);
		expect(cold.coldStoreStats().materializations).toBe(beforeSecondCount);
	});

	it("slices the last turns from the newest entries only", async () => {
		using dir = TempDir.createSync("@omp-hindsight-cold-");
		const file = await writeSession(dir.path());
		const cold = await open(file, true);
		const whole = await open(file, false);

		const lastTurns = extractLastTurns(cold.getEntriesView(), 2);
		expect(lastTurns.map(message => message.content.split(" ")[0])).toEqual([
			`u${KEPT}`,
			`a${KEPT}`,
			`u${NEWEST}`,
			`a${NEWEST}`,
		]);
		expect(lastTurns).toEqual(sliceLastTurnsByUserBoundary(extractMessages(whole.getEntries()), 2));
		expect(cold.coldStoreStats().materializations).toBe(0);
	});

	it("retains a last-turn window from the newest entries only, before the first marker and after it", async () => {
		using dir = TempDir.createSync("@omp-hindsight-cold-");
		const file = await writeSession(dir.path());
		const cold = await open(file, true);
		const whole = await open(file, false);
		const client = new FakeHindsightApi();
		const { endRun } = retainOnRunEnd(cold, client, dir.path(), { retainMode: "last-turn" });
		// The turn gate counts user turns, which reads each older question once (the test above); the window reads none.
		expect(countUserTurns(cold.getEntries())).toBe(NEWEST);
		const materializations = cold.coldStoreStats().materializations;

		// No marker yet: the last user turn, read back to the user turn before it.
		await endRun();
		cold.appendMessage({ role: "user", content: "u-next", timestamp: 5 });
		cold.appendMessage(assistant("a-next"));
		// From the marker the first retain left: the turn after it.
		await endRun();
		expect(cold.coldStoreStats().materializations).toBe(materializations);

		const sent = (messages: HindsightMessage[]) =>
			prepareRetentionTranscript(messages, true, { includeTimestamps: true }).transcript!;
		expect(client.transcripts).toEqual([
			sent(sliceLastTurnsByUserBoundary(extractMessages(whole.getEntries()), 1)),
			sent(extractMessages(cold.getEntries()).slice(-2)),
		]);
	});

	it("retains the whole session from the messages after the last retained entry, rebuilding after an in-place rewrite", async () => {
		using dir = TempDir.createSync("@omp-hindsight-cold-");
		const cold = await open(await writeSession(dir.path()), true);
		const client = new FakeHindsightApi();
		const { endRun, state } = retainOnRunEnd(cold, client, dir.path());

		await endRun();
		expect(client.transcripts.at(-1)).toBe(wholeTranscript(cold)!);

		cold.appendMessage({ role: "user", content: `u-next ${BODY}`, timestamp: 5 });
		cold.appendMessage(assistant(`a-next ${BODY}`));
		const tracking = state.conversationTracking();
		state.resetConversationTracking();
		state.restoreConversationTracking(tracking);
		const materializations = cold.coldStoreStats().materializations;
		await endRun();
		expect(cold.coldStoreStats().materializations).toBe(materializations);
		expect(client.transcripts.at(-1)).toBe(wholeTranscript(cold)!);

		// A message already retained is rewritten in place (as an elide does): the next retain starts over.
		const kept = cold.getEntry(`a${KEPT}`);
		if (kept?.type !== "message" || kept.message.role !== "assistant") throw new Error("kept answer missing");
		(kept.message as AssistantMessage).content = [{ type: "text", text: "kept answer rewritten" }];
		invalidateMessageCache(kept.message);
		cold.appendMessage({ role: "user", content: "u-last", timestamp: 6 });
		await endRun();
		expect(client.transcripts.at(-1)).toContain("kept answer rewritten");
		expect(client.transcripts.at(-1)).toBe(wholeTranscript(cold)!);
	});
});

describe("Hindsight retains of a session whose older bodies are cold", () => {
	beforeEach(startClock);
	afterEach(() => {
		vi.restoreAllMocks();
		stopClock();
	});

	it.each(["last-turn", "append"] as const)("a %s retain reads back no body before its window", async retainMode => {
		using dir = TempDir.createSync("@omp-hindsight-cold-");
		const cold = await open(await writeSession(dir.path()), true);
		const bank = new FakeBank();
		const omp = new Process(cold, bank, { retainMode });
		omp.userTurn("question after the cut");
		const materializations = cold.coldStoreStats().materializations;
		await omp.endTurn();

		expect(bank.sent()).toEqual([["question after the cut", "reply to question after the cut"]]);
		expect(cold.coldStoreStats().materializations).toBe(materializations);
		await omp.exit();
	});

	it.each([
		["last-turn", "auto"],
		["last-turn", "forced"],
		["append", "auto"],
		["append", "forced"],
		["full-session", "auto"],
		["full-session", "forced"],
	] as const)(
		"a %s %s retain that cannot read an older body reports it and records nothing, and the next one sends every message once",
		async (retainMode, consumer) => {
			using dir = TempDir.createSync("@omp-hindsight-cold-");
			const cold = await open(await writeSession(dir.path()), true);
			const bank = new FakeBank();
			const omp = new Process(cold, bank, { retainMode, retainEveryNTurns: NEWEST });
			const run = () => (consumer === "forced" ? omp.enqueue() : omp.endTurn());
			const entries = cold.getEntries();
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const unreadable = vi.spyOn(ColdEntryStore.prototype, "materialize").mockImplementation(() => {
				throw new Error("older body unreadable");
			});
			await run();
			unreadable.mockRestore();

			expect(warn.mock.calls.map(([, detail]) => detail)).toEqual([
				expect.objectContaining({ error: "Error: older body unreadable" }),
			]);
			expect(bank.requests).toEqual([]);
			expect(omp.state.lastRetainedTurn).toBe(0);
			expect(cold.getEntries()).toEqual(entries);

			await run();
			const turns = Array.from({ length: NEWEST }, (_, index) => index + 1);
			expect(bank.sent().map(texts => texts.map(text => text.split(" ")[0]))).toEqual([
				turns.flatMap(turn => [`u${turn}`, `a${turn}`]),
			]);
			expect(omp.state.lastRetainedTurn).toBe(NEWEST);
			await omp.exit();
		},
	);
});
