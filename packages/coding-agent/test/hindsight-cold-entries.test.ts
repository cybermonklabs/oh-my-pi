import { describe, expect, it } from "bun:test";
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
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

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
	#sent = Promise.withResolvers<void>();

	/** Settles when the next retain is sent. */
	nextRetain(): Promise<void> {
		return this.#sent.promise;
	}

	constructor() {
		super({ baseUrl: "http://localhost" });
	}

	override async createBank(_bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return {};
	}

	override async retain(_bankId: string, transcript: string, _options?: RetainOptions): Promise<RetainResponse> {
		this.transcripts.push(transcript);
		this.#sent.resolve();
		this.#sent = Promise.withResolvers<void>();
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

/** Retains `sessionManager` to `client` as a live session does. The result ends a run and waits for its send. */
function retainOnRunEnd(
	sessionManager: SessionManager,
	client: FakeHindsightApi,
	agentDir: string,
	overrides: Partial<HindsightConfig> = {},
): () => Promise<void> {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const session = {
		sessionManager,
		subscribe(listener: (event: AgentSessionEvent) => void) {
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
	// The listener fires the retain without a promise, so wait for its send.
	return async () => {
		const sent = client.nextRetain();
		for (const listener of listeners) listener({ type: "agent_end", messages: [] });
		await sent;
	};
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

		const lastTurns = extractLastTurns(cold, 2);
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
		const endRun = retainOnRunEnd(cold, client, dir.path(), { retainMode: "last-turn" });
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
		const endRun = retainOnRunEnd(cold, client, dir.path());

		await endRun();
		expect(client.transcripts.at(-1)).toBe(wholeTranscript(cold)!);

		cold.appendMessage({ role: "user", content: `u-next ${BODY}`, timestamp: 5 });
		cold.appendMessage(assistant(`a-next ${BODY}`));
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
