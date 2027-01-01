import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MnemopiBank } from "@oh-my-pi/pi-coding-agent/mnemopi/bank";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { TempDir } from "@oh-my-pi/pi-utils";
import { memoryRelevanceJudge } from "./helpers/memory-relevance-judge";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const SESSION_ID = "recall-features-session";
const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

function startSession(overrides: Record<string, unknown>): { state: MnemopiSessionState; tools: ToolSession } {
	const dir = TempDir.createSync("mnemopi-recall-features-");
	dirs.push(dir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		...overrides,
	});
	const state = new MnemopiSessionState({
		sessionId: SESSION_ID,
		config: loadMnemopiConfig(settings, dir.path()),
		session: {
			sessionId: SESSION_ID,
			settings,
			modelRegistry: {
				getApiKeyForProvider: async () => undefined,
				resolver: () => async () => undefined,
			} as never,
			sessionManager: { getEntries: () => [], getCwd: () => dir.path() } as never,
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
	});
	setMnemopiSessionState(state.session as never, state);
	states.push(state);
	const tools = {
		cwd: dir.path(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => SESSION_ID,
		getSessionSpawns: () => null,
		getHindsightSessionState: () => undefined,
		getMnemopiSessionState: () => state,
	} as unknown as ToolSession;
	return { state, tools };
}

async function retain(tools: ToolSession, ...contents: string[]): Promise<void> {
	await MemoryRetainTool.createIf(tools)!.execute("retain", { items: contents.map(content => ({ content })) });
}

async function recallText(tools: ToolSession, query: string): Promise<string> {
	const [block] = (await MemoryRecallTool.createIf(tools)!.execute("recall", { query })).content;
	if (block?.type !== "text") throw new Error("memory recall returned no text block");
	return block.text;
}

afterEach(async () => {
	for (const state of states.splice(0)) await state.dispose();
	for (const dir of dirs.splice(0)) await dir.remove();
});

it.each([false, true])("follows graph-linked memories only with polyphonic recall (%s)", async polyphonicRecall => {
	const { tools } = startSession({ "mnemopi.polyphonicRecall": polyphonicRecall, "mnemopi.proactiveLinking": true });
	const owner = "Alice owns the durable launch checklist";
	const linked = "The durable launch checklist lives in the Notion workspace";
	await retain(tools, owner, linked);
	const text = await recallText(tools, "Alice");
	expect(text).toContain(owner);
	if (polyphonicRecall) expect(text).toContain(linked);
	else expect(text).not.toContain("Notion workspace");
});

it.each([false, true])("only enhanced recall uses the per-instance query cache (%s)", async enhancedRecall => {
	const { state, tools } = startSession({ "mnemopi.enhancedRecall": enhancedRecall });
	await retain(tools, "The deploy runbook lives in the ops wiki");
	const memory = state.getScopedRecallTargets()[0].memory;
	// Each recall bumps the row's recall count; a cache hit replays the first recall's
	// results, recorded before that bump, while a fresh ranking reads the bumped count.
	const counts: number[] = [];
	for (let i = 0; i < 2; i++) {
		const [hit] = await memory.recallEnhanced("deploy runbook", 5);
		counts.push(Number(hit?.recall_count));
	}
	expect(counts).toEqual(enhancedRecall ? [0, 0] : [0, 1]);
});

describe("a remote compaction's memory recall under its send policy", () => {
	/** A remote compaction attempt's send policy. The recall sends nothing through it: only its presence counts. */
	const policy: SendPolicy = {
		admit: () => {},
		admitCredential: () => {},
		refuse: error => {
			throw error;
		},
		refusal: () => undefined,
	};
	const messages = [{ role: "user", content: "espresso launch checklist" }] as never;

	/**
	 * A session whose recall relevance is `relevance`, with the relevance judge fixture; with `remoteEmbeddings`, its
	 * query embeddings go to an embedding service. Its notices land in `notices`.
	 */
	function compactionRecallSession(relevance: "on" | "off", remoteEmbeddings = false) {
		const dir = TempDir.createSync("mnemopi-recall-features-");
		dirs.push(dir);
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "global",
			"mnemopi.dbPath": dir.join("mnemopi.db"),
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.recallRelevance": relevance,
		});
		const loaded = loadMnemopiConfig(settings, dir.path());
		const config = remoteEmbeddings
			? {
					...loaded,
					providerOptions: {
						...loaded.providerOptions,
						noEmbeddings: false,
						embeddingApiUrl: "http://127.0.0.1:9/v1",
					},
				}
			: loaded;
		const notices: { level: string; message: string }[] = [];
		const judge = memoryRelevanceJudge();
		const state = new MnemopiSessionState({
			sessionId: SESSION_ID,
			config,
			automaticRecallJudge: judge,
			session: {
				sessionId: SESSION_ID,
				settings,
				modelRegistry: {
					getApiKeyForProvider: async () => undefined,
					resolver: () => async () => undefined,
				} as never,
				sessionManager: { getEntries: () => [], getCwd: () => dir.path() } as never,
				emitNotice: (level: string, message: string) => notices.push({ level, message }),
				getHindsightSessionState: () => undefined,
				subscribe: () => () => {},
			} as never,
		});
		setMnemopiSessionState(state.session as never, state);
		states.push(state);
		return { state, notices, judge };
	}

	// The relevance judge's requests go through the session's judge chain, which the compaction does not own.
	it.each([
		{ name: "under the policy, a required relevance check skips the recall with a notice", guarded: true },
		{ name: "control: with no policy, the judge reads the recalled memory", guarded: false },
	])("$name", async ({ guarded }) => {
		const { state, notices, judge } = compactionRecallSession("on");
		await state.rememberScoped("espresso launch checklist lives in the ops wiki", { source: "test", extract: false });
		const context = await state.recallForCompaction(messages, undefined, guarded ? policy : undefined);
		if (guarded) {
			expect({ context, judged: judge.requests, notices }).toEqual({
				context: undefined,
				judged: [],
				notices: [
					{
						level: "warning",
						message:
							"Memory recall skipped for the remote compaction: its relevance check sends through a transport the compaction does not own.",
					},
				],
			});
		} else {
			expect(context).toContain("ops wiki");
			expect(judge.requests.length).toBeGreaterThan(0);
			expect(notices).toEqual([]);
		}
	});

	// A query embedding service is a transport the compaction does not own: under the policy the recall asks no
	// embedding and ranks by keywords.
	it.each([
		{
			name: "under the policy, no query embedding is asked: the recall ranks by keywords, with a notice",
			guarded: true,
		},
		{ name: "control: with no policy, the recall asks the query embedding", guarded: false },
	])("$name", async ({ guarded }) => {
		const { state, notices } = compactionRecallSession("off", true);
		const embed = spyOn(MnemopiBank.prototype, "embedQuery").mockResolvedValue(null);
		try {
			await state.recallForCompaction(messages, undefined, guarded ? policy : undefined);
			if (guarded) {
				expect({ embeddings: embed.mock.calls.length, notices }).toEqual({
					embeddings: 0,
					notices: [
						{
							level: "info",
							message:
								"Memory recall for the remote compaction ranks by keywords alone: its query embedding goes to a service the compaction does not own.",
						},
					],
				});
			} else {
				expect(embed.mock.calls.length).toBeGreaterThan(0);
				expect(notices).toEqual([]);
			}
		} finally {
			embed.mockRestore();
		}
	});
});
