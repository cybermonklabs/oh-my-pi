import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { CompactionCancelledError, type CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import { countRequestTokens } from "@oh-my-pi/pi-agent-core/output-budget";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AppendOnlySystemPrompt } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { CompactMode } from "@oh-my-pi/pi-coding-agent/session/compact-modes";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as sessionContext from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompactModule from "@oh-my-pi/snapcompact";
import {
	countFacts,
	HOUR_MS,
	NATIVE_STATE,
	PLACEHOLDER,
	type RouteRequest,
	requestText,
	routeOf,
	routesOf,
	seedRemoteCompaction,
	seedTurns,
	useRouteRows,
} from "./helpers/model-route-rows";
import { assistantMsg, userMsg } from "./utilities";

/**
 * INFRA-9191, readability: a compaction is appended only when the route live at the append can start its context
 * from it, and its cut keeps the entries its pass never read.
 * - The append asks the live route (`isCompactionReadable`, the rule the context reads by) after the resume record's
 *   carry rules, just before the journal holds the entry. A refusal writes nothing, and the pass falls to its next
 *   method; case 5 of the brief (a pinned `/compact remote` whose session moves to Claude, or comes to need visible
 *   history, after the request went out) then writes `soft`.
 * - A pass counts as committed once the journal holds the entry, before its append observers hear of it.
 * - The configured route readers keep deciding method selection only, as on the parents: cases 1-3 are controls.
 *
 * Measured before the fix (2026-12-30) on tree C 002355ef and release line e151466b: case 5 committed OpenAI `remote`
 * with Claude live, the unread entries of a pass were lost from the context it started, and a released session's
 * append returned an id for an entry it dropped.
 */
const rows = useRouteRows({
	name: "infra-9191-compaction-readability",
	// Claude's window here: the history behind an OpenAI remote compaction is larger than it. Sonnet 4.5 is a kept
	// route of 100k, and Sonnet 4.6 a hop target of 24k; Haiku keeps its bundled window, larger than that history.
	extraYml:
		"  anthropic:\n    modelOverrides:\n      claude-opus-5-5:\n        contextWindow: 64000\n      claude-sonnet-4-5:\n        contextWindow: 100000\n      claude-sonnet-4-6:\n        contextWindow: 24000\n",
});

const openai = getBundledModel("openai", "gpt-5.4") as Model;
const claude = getBundledModel("anthropic", "claude-opus-5-5") as Model;
const route = (model: Model) => `${model.provider}/${model.id}`;
/** The encrypted content of the mock `/responses/compact` answer: in a request, an OpenAI payload was replayed. */
const ENCRYPTED = "fixture-encrypted-compaction";
const PROMPT = "Go on with the proof";

const openAiPayload = (encrypted: string) => ({
	openaiRemoteCompaction: {
		provider: "openai",
		replacementHistory: [{ type: "compaction", encrypted_content: encrypted }],
		compactionItem: { type: "compaction", encrypted_content: encrypted },
	},
});

const compactionsOf = (manager: SessionManager) =>
	manager.getEntries().filter((entry): entry is CompactionEntry => entry.type === "compaction");

/** The text of the context `manager` builds for its leaf. */
const contextText = (manager: SessionManager) => JSON.stringify(manager.buildSessionContext().messages);

describe("INFRA-9191 readability: the session manager's append", () => {
	let tempDir: TempDir | undefined;

	afterEach(() => {
		tempDir?.removeSync();
		tempDir = undefined;
	});

	/** A file-backed session of two exchanges; returns it and its entries' ids. */
	function twoExchanges(): { manager: SessionManager; ids: string[] } {
		tempDir = TempDir.createSync("@pi-infra-9191-readability-");
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		const ids = [
			manager.appendMessage(userMsg("first question")),
			manager.appendMessage(assistantMsg("first answer")),
			manager.appendMessage(userMsg("second question")),
			manager.appendMessage(assistantMsg("second answer")),
		];
		return { manager, ids };
	}

	describe("C2: the entries the pass never read stay in the context the compaction starts", () => {
		it.each([
			["C2a: OpenAI replacement history without a replay point", openAiPayload("c2a")],
			["C2b: a summary that keeps no tail", undefined],
			[
				"C2c: an Anthropic summary that keeps no tail",
				{ anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } },
			],
		] as const)("%s, also after a cold reopen", async (_label, preserveData) => {
			const { manager, ids } = twoExchanges();
			// The pass read through the first exchange; the second arrived while it ran.
			const id = manager.appendCompaction("summary of the first exchange", undefined, "", 100, {
				...(preserveData ? { preserveData } : {}),
				readLeafId: ids[1],
			});
			const entry = compactionsOf(manager).find(candidate => candidate.id === id);
			expect(entry).toBeDefined();
			expect(contextText(manager)).toContain("second question");
			expect(contextText(manager)).toContain("second answer");
			expect(contextText(manager)).not.toContain("first question");

			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			const reopened = await SessionManager.open(file);
			try {
				expect(contextText(reopened)).toContain("second question");
				expect(contextText(reopened)).not.toContain("first question");
			} finally {
				await reopened.close();
				await manager.close();
			}
		});

		it("control: a pass that read through the leaf keeps the cut it was given", () => {
			const { manager, ids } = twoExchanges();
			manager.appendCompaction("summary of everything", undefined, "", 100, { readLeafId: ids[3] });
			const [entry] = compactionsOf(manager);
			expect(entry?.firstKeptEntryId).toBe("");
			expect(entry?.providerReplayThroughEntryId).toBeUndefined();
			expect(contextText(manager)).not.toContain("second question");
		});

		it("control: a producer's replay point is kept as given", () => {
			const { manager, ids } = twoExchanges();
			manager.appendCompaction("native", undefined, "", 100, {
				preserveData: openAiPayload("own-point"),
				providerReplayThroughEntryId: ids[2],
				readLeafId: ids[1],
			});
			expect(compactionsOf(manager)[0]?.providerReplayThroughEntryId).toBe(ids[2]);
		});

		it("projects tokensAfter from the final cut", () => {
			const { manager, ids } = twoExchanges();
			const cuts: unknown[] = [];
			manager.appendCompaction("summary", undefined, "", 100, {
				readLeafId: ids[1],
				tokensAfter: cut => {
					cuts.push(cut);
					return 7;
				},
			});
			expect(cuts).toEqual([{ firstKeptEntryId: ids[2], providerReplayThroughEntryId: undefined }]);
			expect(compactionsOf(manager)[0]?.tokensAfter).toBe(7);
		});

		it("C2d: the collapsed transcript shows the unread entries after an OpenAI compaction that keeps no tail", async () => {
			const { manager, ids } = twoExchanges();
			manager.appendCompaction("native summary of the first exchange", undefined, "", 100, {
				preserveData: openAiPayload("c2d"),
				readLeafId: ids[1],
			});
			const collapsed = JSON.stringify(
				manager.buildSessionContext({ transcript: true, collapseCompactedHistory: true }).messages,
			);
			expect(collapsed).toContain("second question");
			expect(collapsed).toContain("second answer");
			expect(collapsed).not.toContain("first question");
			expect(contextText(manager)).toContain("second question");
			await manager.close();
		});
	});

	describe("the reader and the insertion mark", () => {
		it("a refusal throws the reader's error and writes nothing", () => {
			const { manager } = twoExchanges();
			const leaf = manager.getLeafId();
			const refusal = new Error("the live route cannot read it");
			const inserted: string[] = [];
			expect(() =>
				manager.appendCompaction("native", undefined, "", 100, {
					preserveData: openAiPayload("refused"),
					reader: () => refusal as never,
					onInserted: id => inserted.push(id),
				}),
			).toThrow(refusal);
			expect(compactionsOf(manager)).toEqual([]);
			expect(manager.getLeafId()).toBe(leaf);
			expect(inserted).toEqual([]);
		});

		it("the mark runs once the journal holds the entry, before its append observers hear of it", () => {
			const { manager } = twoExchanges();
			const order: string[] = [];
			manager.onEntryAppended = entry => order.push(`observed ${entry.type}`);
			const id = manager.appendCompaction("summary", undefined, "", 100, {
				reader: () => undefined,
				onInserted: insertedId => {
					order.push("inserted");
					expect(manager.getLeafId()).toBe(insertedId);
					expect(manager.getEntry(insertedId)?.type).toBe("compaction");
				},
			});
			expect(order).toEqual(["inserted", "observed compaction"]);
			expect(manager.getLeafId()).toBe(id);
		});
	});

	describe("C10: a released session writes no compaction and says so", () => {
		it.each([
			["C10a: after releaseRetainedEntries", (manager: SessionManager) => manager.releaseRetainedEntries()],
			["C10b: after seal", (manager: SessionManager) => manager.seal()],
		] as const)("%s the append throws CompactionCancelledError, projects and asks nothing", (_label, release) => {
			const { manager } = twoExchanges();
			release(manager);
			const warn = vi.spyOn(logger, "warn");
			const calls: string[] = [];
			expect(() =>
				manager.appendCompaction("summary", undefined, "", 100, {
					tokensAfter: () => {
						calls.push("tokensAfter");
						throw new Error("a released append projects nothing");
					},
					reader: () => {
						calls.push("reader");
						return undefined;
					},
					onInserted: () => calls.push("inserted"),
				}),
			).toThrow(CompactionCancelledError);
			expect(calls).toEqual([]);
			expect(compactionsOf(manager)).toEqual([]);
			expect(warn.mock.calls).toContainEqual([
				"Dropped session entry appended after terminal release",
				{ type: "compaction" },
			]);
		});

		it("C10c: a release inside a carry rule throws CompactionCancelledError before the reader or a rebuild", () => {
			const { manager, ids } = twoExchanges();
			const kind = "infra-9191.release-in-carry";
			registerCarryRule(kind, {
				rule: "newest",
				key: () => {
					manager.seal();
					return ["k"];
				},
			});
			manager.appendCustomEntry(kind, { value: 1 });
			manager.appendMessage(userMsg("third question"));
			const kept = manager.appendMessage(assistantMsg("third answer"));
			const calls: string[] = [];
			expect(() =>
				manager.appendCompaction("summary", undefined, kept, 100, {
					readLeafId: kept,
					tokensAfter: () => {
						calls.push("tokensAfter");
						return 1;
					},
					reader: () => {
						calls.push("reader");
						return undefined;
					},
					onInserted: () => calls.push("inserted"),
				}),
			).toThrow(CompactionCancelledError);
			// The first build ran before the carry rule released the session; nothing after it did.
			expect(calls).toEqual(["tokensAfter"]);
			expect(compactionsOf(manager)).toEqual([]);
			expect(ids).toHaveLength(4);
		});
	});

	describe("a leaf that moves while the record is built", () => {
		function carryThatAppends(manager: SessionManager, kind: string, times: number): void {
			let calls = 0;
			registerCarryRule(kind, {
				rule: "newest",
				key: () => {
					if (calls++ < times) manager.appendCustomEntry(`${kind}.side`, { calls });
					return ["k"];
				},
			});
		}

		it("one move: the compaction is built again on the new leaf and lands there", () => {
			const { manager } = twoExchanges();
			const kind = "infra-9191.move-once";
			manager.appendCustomEntry(kind, { value: 1 });
			manager.appendMessage(userMsg("third question"));
			const kept = manager.appendMessage(assistantMsg("third answer"));
			carryThatAppends(manager, kind, 1);
			const id = manager.appendCompaction("summary", undefined, kept, 100, { readLeafId: kept });
			const entry = manager.getEntry(id) as CompactionEntry;
			const side = manager
				.getEntries()
				.find(candidate => candidate.type === "custom" && candidate.customType === `${kind}.side`);
			if (!side) throw new Error("Expected the carry rule's side entry");
			expect(entry.parentId).toBe(side.id);
			expect(manager.getLeafId()).toBe(id);
		});

		it("a second move writes nothing and throws CompactionCancelledError", () => {
			const { manager } = twoExchanges();
			const kind = "infra-9191.move-always";
			manager.appendCustomEntry(kind, { value: 1 });
			manager.appendMessage(userMsg("third question"));
			const kept = manager.appendMessage(assistantMsg("third answer"));
			carryThatAppends(manager, kind, Number.POSITIVE_INFINITY);
			const inserted: string[] = [];
			expect(() =>
				manager.appendCompaction("summary", undefined, kept, 100, {
					readLeafId: kept,
					onInserted: id => inserted.push(id),
				}),
			).toThrow(CompactionCancelledError);
			expect(inserted).toEqual([]);
			expect(compactionsOf(manager)).toEqual([]);
		});
	});

	it("C9: isCompactionReadable and getReadableCompactionEntry decide each payload, route and replay policy alike", () => {
		const { isCompactionReadable, getReadableCompactionEntry } = sessionContext;
		const anthropicPayload = {
			anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true },
		};
		const cases: Array<[string, Record<string, unknown> | undefined, Model | undefined, boolean, boolean]> = [
			["text summary, no route", undefined, undefined, true, true],
			["text summary, OpenAI", undefined, openai, true, true],
			["text summary, Claude", undefined, claude, true, true],
			["text summary, Claude, no native replay", undefined, claude, false, true],
			["OpenAI payload, no route", openAiPayload("c9"), undefined, true, true],
			["OpenAI payload, OpenAI", openAiPayload("c9"), openai, true, true],
			["OpenAI payload, Claude", openAiPayload("c9"), claude, true, false],
			["OpenAI payload, no route, no native replay", openAiPayload("c9"), undefined, false, false],
			["OpenAI payload, OpenAI, no native replay", openAiPayload("c9"), openai, false, false],
			["Anthropic payload, OpenAI", anthropicPayload, openai, true, true],
			["Anthropic payload, Claude", anthropicPayload, claude, true, true],
			["Anthropic payload, Claude, no native replay", anthropicPayload, claude, false, true],
		];
		const decisions = cases.map(([label, preserveData, model, allow]) => {
			const entry: CompactionEntry = {
				type: "compaction",
				id: "c",
				parentId: null,
				timestamp: new Date().toISOString(),
				summary: "s",
				firstKeptEntryId: "",
				tokensBefore: 1,
				...(preserveData ? { preserveData } : {}),
			};
			const listed = getReadableCompactionEntry([entry], model, allow) === entry;
			return [label, isCompactionReadable(entry, model, allow), listed];
		});
		expect(decisions).toEqual(cases.map(([label, , , , readable]) => [label, readable, readable]));
	});
});

/** One scripted method attempt: fail (switching the model first), or succeed and act once the request went out. */
interface Step {
	fail?: boolean;
	switchTo?: Model;
	switchAfterDispatch?: Model;
	afterDispatch?: () => void;
}

interface Pass {
	start: Model;
	order: string[];
	/** Claude configured as OpenAI's fallback route. */
	claudeFallsBackForOpenAi: boolean;
	mode?: CompactMode;
	readerModel?: Model;
	steps: Step[];
	longHistory?: boolean;
	available?: Model[];
	/** A `session_compact` hook that throws once the entry is written. */
	compactHookThrows?: boolean;
}

describe("INFRA-9191 readability: manual compaction", () => {
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	beforeEach(() => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	/** A manual compaction through `AgentSession.compact`, scripted by `pass`; the session's requests are recorded. */
	async function compact(pass: Pass) {
		tempDir = TempDir.createSync("@pi-infra-9191-readability-manual-");
		const settings = Settings.isolated({
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": pass.order,
			"contextPromotion.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.modelFallback": true,
			"retry.fallbackChains": pass.claudeFallsBackForOpenAi ? { [route(openai)]: [route(claude)] } : {},
		});
		const requests: RouteRequest[] = [];
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: pass.start, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: rows.recorder(() => ({ content: ["served"] }), "agent", { requests, calls: [], run: () => 0 }),
		});
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime(openai.provider, "openai-token");
		authStorage.keys.setRuntime(claude.provider, "anthropic-token");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(pass.available ?? [openai, claude]);
		const hookCalls: string[] = [];
		const extensionRunner = pass.compactHookThrows
			? {
					hasHandlers: (type: string) => type === "session_compact",
					emit: async (event: { type: string }) => {
						hookCalls.push(event.type);
						if (event.type === "session_compact") throw new Error("session_compact hook failed");
						return undefined;
					},
					emitBeforeAgentStart: async () => undefined,
				}
			: undefined;
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			...(extensionRunner ? { extensionRunner: extensionRunner as never } : {}),
		});
		session = live;
		const notices: string[] = [];
		live.subscribe(event => {
			if (event.type === "notice" && event.source === "compaction") notices.push(event.message);
		});
		const filler = pass.longHistory ? ` ${"conversation ".repeat(4_000)}` : "";
		for (const [question, answer] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(question + filler);
			const assistant = assistantMsg(answer + filler);
			live.agent.appendMessage(user);
			live.sessionManager.appendMessage(user);
			live.agent.appendMessage(assistant);
			live.sessionManager.appendMessage(assistant);
		}

		let remoteDispatches = 0;
		let step = 0;
		const originalCompact = compactionModule.compact;
		vi.spyOn(compactionModule, "compact").mockImplementation(
			async (preparation: CompactionPreparation, model, apiKey, customInstructions, signal, options) => {
				const method = preparation.settings.remoteEnabled === true ? "remote" : "soft";
				const script = pass.steps[step++] ?? {};
				if (script.fail) {
					if (script.switchTo) await live.setModel(script.switchTo);
					throw new Error(`${method} fixture failed`);
				}
				if (method === "remote" && model.provider === "openai") {
					// The real path: the dispatch hold, then `/responses/compact`, answered here.
					return originalCompact(preparation, model, apiKey, customInstructions, signal, {
						...options,
						fetch: async () => {
							remoteDispatches++;
							if (script.switchAfterDispatch) await live.setModel(script.switchAfterDispatch);
							script.afterDispatch?.();
							return Response.json({ output: [{ type: "compaction", encrypted_content: ENCRYPTED }] });
						},
					});
				}
				if (method === "remote") throw new Error("no Anthropic native compaction in this fixture");
				return {
					summary: "soft summary",
					shortSummary: "soft",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: 42,
					details: {},
				};
			},
		);
		const originalSnapcompact = snapcompactModule.compact;
		vi.spyOn(snapcompactModule, "compact").mockImplementation(async (preparation, options) => {
			const script = pass.steps[step++] ?? {};
			if (script.fail) {
				if (script.switchTo) await live.setModel(script.switchTo);
				throw new Error("snapcompact fixture failed");
			}
			return originalSnapcompact(preparation, options);
		});

		let error: Error | undefined;
		const reportedErrors: string[] = [];
		try {
			await live.compact(undefined, {
				...(pass.mode ? { mode: pass.mode } : {}),
				...(pass.readerModel ? { readerModel: pass.readerModel } : {}),
				onError: reported => reportedErrors.push(reported.message),
			});
		} catch (caught) {
			error = caught as Error;
		}
		const entries = compactionsOf(live.sessionManager);
		return {
			live,
			requests,
			entries,
			entry: entries.at(-1),
			error,
			reportedErrors,
			remoteDispatches,
			notices,
			hookCalls,
		};
	}

	/** Prompts `live` once and returns the requests it sent. */
	async function serve(outcome: { live: AgentSession; requests: RouteRequest[] }): Promise<RouteRequest[]> {
		const before = outcome.requests.length;
		await outcome.live.prompt(PROMPT);
		await outcome.live.waitForIdle();
		return outcome.requests.slice(before);
	}

	/** Whether the route on `model` can start its context from `entry`, by the rule the context reads by. */
	const readsIt = (entry: CompactionEntry | undefined, model: Model) =>
		entry !== undefined && compactionModule.canReplayRemoteCompaction(entry.preserveData, model);

	describe("A1, case 5: a pinned /compact remote whose live route changes after dispatch writes soft", () => {
		it("A1a: the session moves to Claude after the request went out: one soft entry, which Claude reads", async () => {
			const outcome = await compact({
				start: openai,
				order: ["remote", "handoff", "shake"],
				claudeFallsBackForOpenAi: false,
				mode: "remote",
				steps: [{ switchAfterDispatch: claude }],
			});

			expect(routeOf(outcome.live.model as Model)).toBe(routeOf(claude));
			expect(outcome.remoteDispatches).toBe(1);
			expect(outcome.entries.map(entry => entry.method)).toEqual(["soft"]);
			expect(readsIt(outcome.entry, claude)).toBe(true);
			expect(outcome.notices.some(notice => notice.includes(route(claude)))).toBe(true);
			const served = await serve(outcome);
			expect(routesOf(served)).toEqual([route(claude)]);
			expect(requestText(served[0])).toContain("soft summary");
			expect(requestText(served[0])).not.toContain(ENCRYPTED);
		});

		it("A1b: the session comes to need visible history after the request went out: one soft entry", async () => {
			// An append-only route whose system prompt is replaced once the request went out: the session then requires
			// visible compaction, which no provider-native summary satisfies.
			const appendOnly: Model = {
				...openai,
				thinking: { ...openai.thinking, prefixBinding: true } as Model["thinking"],
				compat: { ...openai.compat, supportsDeveloperRole: true } as Model["compat"],
			};
			let replaced = false;
			const originalReplaces = AppendOnlySystemPrompt.prototype.replaces;
			vi.spyOn(AppendOnlySystemPrompt.prototype, "replaces").mockImplementation(function (
				this: AppendOnlySystemPrompt,
				...args: Parameters<AppendOnlySystemPrompt["replaces"]>
			) {
				return replaced || originalReplaces.apply(this, args);
			});
			const outcome = await compact({
				start: appendOnly,
				order: ["remote", "handoff", "shake"],
				claudeFallsBackForOpenAi: false,
				mode: "remote",
				available: [appendOnly, claude],
				steps: [{ afterDispatch: () => (replaced = true) }],
			});

			expect(outcome.remoteDispatches).toBe(1);
			expect(outcome.entries.map(entry => entry.method)).toEqual(["soft"]);
			expect(outcome.entry?.preserveData?.openaiRemoteCompaction).toBeUndefined();
			expect(outcome.notices.some(notice => notice.includes("system prompt replacement"))).toBe(true);
		});
	});

	describe("A2, cases 1-3 (controls): the live OpenAI route reads what is committed, as on the parents", () => {
		it.each([
			["A2a: [snapcompact, remote, handoff]", ["snapcompact", "remote", "handoff"], false],
			["A2b: [soft, remote, snapcompact]", ["soft", "remote", "snapcompact"], true],
			["A2c: [soft, remote]", ["soft", "remote"], false],
		] as const)(
			"%s after a switch to OpenAI commits remote, which OpenAI reads",
			async (_label, order, longHistory) => {
				const outcome = await compact({
					start: claude,
					order: [...order],
					claudeFallsBackForOpenAi: true,
					steps: [{ fail: true, switchTo: openai }],
					longHistory,
				});
				expect(outcome.entries.map(entry => entry.method)).toEqual(["remote"]);
				expect(readsIt(outcome.entry, openai)).toBe(true);
				expect(outcome.remoteDispatches).toBe(1);
			},
		);
	});

	it("A3, case 4 (control): an explicit Claude reader after a switch to OpenAI commits nothing", async () => {
		const outcome = await compact({
			start: claude,
			order: ["soft", "remote"],
			claudeFallsBackForOpenAi: true,
			readerModel: claude,
			steps: [{ fail: true, switchTo: openai }],
		});
		expect(outcome.entries).toHaveLength(0);
		expect(outcome.remoteDispatches).toBe(0);
		// The parent's report: remote has no candidate the named reader can replay from.
		expect(outcome.reportedErrors).toEqual([`remote compaction is unavailable for ${openai.id}`]);
	});

	it("C1a: a session_compact hook that rejects after the entry is written counts as committed: no next method", async () => {
		const outcome = await compact({
			start: openai,
			order: ["remote", "handoff", "shake"],
			claudeFallsBackForOpenAi: false,
			mode: "remote",
			steps: [],
			compactHookThrows: true,
		});
		expect(outcome.hookCalls).toContain("session_compact");
		expect(outcome.entries.map(entry => entry.method)).toEqual(["remote"]);
		expect(outcome.error?.message).toBe("session_compact hook failed");
		expect(outcome.notices.some(notice => notice.includes("trying the next preferred method"))).toBe(false);
	});

	// The control: the readability assertion must be able to fail on a real committed entry. Claude reads none of
	// OpenAI's server compaction, so the assertion that it reads one throws.
	it("control: the readability assertion fails on an OpenAI remote entry checked against Claude", async () => {
		const outcome = await compact({
			start: openai,
			order: ["remote", "handoff", "shake"],
			claudeFallsBackForOpenAi: false,
			mode: "remote",
			steps: [],
		});
		expect(outcome.entry?.method).toBe("remote");
		expect(readsIt(outcome.entry, openai)).toBe(true);
		expect(() => expect(readsIt(outcome.entry, claude)).toBe(true)).toThrow();
	});
});

describe("INFRA-9191 readability: automatic maintenance and the kept route", () => {
	const TURNS = 200;
	const answered: MockResponse = { content: ["answered"] };
	const RESIDUAL = "First request of a run accepted above the context window";

	/**
	 * Summaries call the provider directly: OpenAI's remote one writes its payload, the others a text summary.
	 * `onRemote` runs before a remote summary returns; `failsWhileLive` fails every summary while that route is live.
	 */
	function stubSummaries(
		options: { onRemote?: () => Promise<void> | void; failsWhileLive?: () => boolean } = {},
	): Array<{ provider: string; remote: boolean }> {
		const summaries: Array<{ provider: string; remote: boolean }> = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
			const remote = preparation.settings.remoteEnabled === true;
			summaries.push({ provider: model.provider, remote });
			if (options.failsWhileLive?.()) throw new Error("summary refused while this route is live");
			if (remote && model.provider !== "openai") throw new Error("no Anthropic native compaction in this fixture");
			if (remote) await options.onRemote?.();
			return {
				summary: remote ? PLACEHOLDER : `SUMMARY by ${model.provider}`,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				...(remote
					? {
							preserveData: {
								openaiRemoteCompaction: {
									provider: model.provider,
									replacementHistory: [
										{ type: "message", role: "user", content: [{ type: "input_text", text: "retained" }] },
										{ type: "compaction", encrypted_content: NATIVE_STATE },
									],
									compactionItem: { type: "compaction", encrypted_content: NATIVE_STATE },
								},
							},
						}
					: {}),
			};
		});
		return summaries;
	}

	const autoCompactOn = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
		"compaction.enabled": true,
		"compaction.asyncEnabled": false,
		"compaction.autoContinue": false,
		"compaction.methodOrder": ["remote", "soft"],
		"compaction.thresholdTokens": 40_000,
		...more,
	});
	const autoCompactOff = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
		"compaction.enabled": false,
		"compaction.asyncEnabled": false,
		"compaction.autoContinue": false,
		"compaction.methodOrder": ["soft"],
		...more,
	});
	/** The size of `request` as sent to `model`: its system prompt, tools and messages ({@link countRequestTokens}). */
	const requestTokens = (request: RouteRequest | undefined, model: Model): number =>
		request ? countRequestTokens(request.context, model, new Tokenizer(model)) : 0;
	const compactions = (live: AgentSession) => compactionsOf(live.sessionManager);
	/** An append-only OpenAI route whose system prompt can be replaced: then it replays no provider-native summary. */
	const appendOnlyOf = (model: Model, contextWindow = model.contextWindow): Model => ({
		...model,
		contextWindow,
		thinking: { ...model.thinking, prefixBinding: true } as Model["thinking"],
		compat: { ...model.compat, supportsDeveloperRole: true } as Model["compat"],
	});

	describe("C1a: automatic maintenance counts a pass committed from the insertion on", () => {
		it("(a) case 5 by visibility: visible history becomes required during OpenAI's remote pass; soft is written", async () => {
			const appendOnly = appendOnlyOf(rows.sol);
			let replaced = false;
			const originalReplaces = AppendOnlySystemPrompt.prototype.replaces;
			vi.spyOn(AppendOnlySystemPrompt.prototype, "replaces").mockImplementation(function (
				this: AppendOnlySystemPrompt,
				...args: Parameters<AppendOnlySystemPrompt["replaces"]>
			) {
				return replaced || originalReplaces.apply(this, args);
			});
			const summaries = stubSummaries({ onRemote: () => void (replaced = true) });
			const { live, requests } = rows.session({
				model: appendOnly,
				seed: sessionManager => seedTurns(sessionManager, appendOnly, TURNS),
				settings: autoCompactOn(),
				answer: () => answered,
			});
			const ends: string[] = [];
			live.subscribe(event => {
				if (event.type === "auto_compaction_end") ends.push(event.errorMessage ?? "");
			});

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(summaries.map(summary => summary.remote)).toEqual([true, false]);
			expect(compactions(live).map(entry => entry.method)).toEqual(["soft"]);
			expect(compactions(live)[0]?.preserveData?.openaiRemoteCompaction).toBeUndefined();
			// The pass after the turn: its append refused the remote result, and the same pass went on to soft.
			expect(ends[0]).toContain("replays no provider-native compaction after a system prompt replacement");
			expect(ends[0]).toContain("trying the next preferred compaction method");
			expect(requests).toHaveLength(1);
			expect(requestText(requests[0])).not.toContain(NATIVE_STATE);
		});

		it("(a) control: a move to Claude during OpenAI's remote pass falls to soft, as on the parents", async () => {
			const { sol, opus } = rows;
			const { live, requests } = rows.session({
				model: sol,
				seed: sessionManager => seedTurns(sessionManager, sol, TURNS),
				settings: autoCompactOn(),
				answer: () => answered,
			});
			const summaries = stubSummaries({
				onRemote: async () => {
					await live.setModel(opus);
				},
			});

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(routeOf(live.model as Model)).toBe(routeOf(opus));
			expect(summaries.map(summary => summary.remote)).toEqual([true, false]);
			expect(compactions(live).map(entry => entry.method)).toEqual(["soft"]);
			expect(routesOf(requests)).toEqual([routeOf(opus)]);
		});

		it("(b) control: a session_compact hook that rejects after the entry is written runs no next method", async () => {
			const summaries = stubSummaries();
			const { sol } = rows;
			const hookCalls: string[] = [];
			const { live } = rows.session({
				model: sol,
				seed: sessionManager => seedTurns(sessionManager, sol, TURNS),
				settings: autoCompactOn(),
				answer: () => answered,
				extra: {
					extensionRunner: {
						hasHandlers: (type: string) => type === "session_compact",
						emit: async (event: { type: string }) => {
							hookCalls.push(event.type);
							if (event.type === "session_compact") throw new Error("session_compact hook failed");
							return undefined;
						},
						emitBeforeAgentStart: async () => undefined,
					} as never,
				},
			});

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(hookCalls).toContain("session_compact");
			expect(summaries.map(summary => summary.remote)).toEqual([true]);
			expect(compactions(live).map(entry => entry.method)).toEqual(["remote"]);
		});
	});

	describe("the kept-route fit: with Auto-Compact off, a route behind a compaction it cannot read is fitted", () => {
		it("A4: a kept Claude route behind OpenAI's remote compaction: one soft entry, one summary call, a send within the window", async () => {
			const summaries = stubSummaries();
			const { sol, opus } = rows;
			const { live, requests, stops } = rows.session({
				model: sol,
				chains: { [routeOf(sol)]: [routeOf(opus)] },
				seed: sessionManager => seedRemoteCompaction(sessionManager, sol, TURNS),
				settings: autoCompactOff(),
				answer: () => answered,
			});
			await live.setModel(opus);

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(stops.filter(Boolean)).toEqual([]);
			expect(summaries).toHaveLength(1);
			expect(routesOf(requests)).toEqual([routeOf(opus)]);
			const sent = requestText(requests[0]);
			expect(sent).toContain(PROMPT);
			expect(sent).not.toContain(NATIVE_STATE);
			expect(countFacts(sent)).toBeLessThan(TURNS / 4);
			expect(requestTokens(requests[0], opus)).toBeLessThan(64_000 * 0.75);
			const written = compactions(live);
			expect(written.map(entry => entry.method)).toEqual(["remote", "soft"]);
			expect(sessionContext.getReadableCompactionEntry(live.sessionManager.getBranch(), opus)?.id).toBe(
				written[1]?.id,
			);
		});

		it("A5: the same through createAgentSession startup", async () => {
			const summaries = stubSummaries();
			const { sol, opus } = rows;
			const sessionManager = SessionManager.inMemory();
			seedRemoteCompaction(sessionManager, sol, TURNS);
			const { live, requests, stops } = await rows.start(
				{ sessionManager, model: opus },
				{ ...autoCompactOff(), "retry.fallbackChains": { [routeOf(sol)]: [routeOf(opus)] } },
				() => answered,
			);
			expect(routeOf(live.model as Model)).toBe(routeOf(opus));

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(stops.filter(Boolean)).toEqual([]);
			expect(summaries).toHaveLength(1);
			expect(routesOf(requests)).toEqual([routeOf(opus)]);
			expect(countFacts(requestText(requests[0]))).toBeLessThan(TURNS / 4);
			expect(compactions(live).map(entry => entry.method)).toEqual(["remote", "soft"]);
		});

		it("A7: a prompt too large for the route even after the fit is sent once, and the residual line says so", async () => {
			stubSummaries();
			const { sol, opus } = rows;
			const { live, requests } = rows.session({
				model: sol,
				chains: { [routeOf(sol)]: [routeOf(opus)] },
				seed: sessionManager => seedRemoteCompaction(sessionManager, sol, TURNS),
				settings: autoCompactOff(),
				answer: () => answered,
			});
			await live.setModel(opus);
			const warn = vi.spyOn(logger, "warn");

			await live.prompt(`${PROMPT}${" the".repeat(90_000)}`);
			await live.waitForIdle();

			expect(compactions(live).map(entry => entry.method)).toEqual(["remote", "soft"]);
			expect(routesOf(requests)).toEqual([routeOf(opus)]);
			const lines = warn.mock.calls.filter(call => call[0] === RESIDUAL);
			expect(lines).toHaveLength(1);
			expect(lines[0]?.[1]).toMatchObject({ route: routeOf(opus), contextWindow: 64_000, opener: "prompt" });
		});

		it("declared, as on the parents: a session that replays no native summary after a system prompt replacement is not fitted", async () => {
			const summaries = stubSummaries();
			const appendOnly = appendOnlyOf(rows.sol, 64_000);
			const { live, requests } = rows.session({
				model: appendOnly,
				seed: sessionManager => seedRemoteCompaction(sessionManager, appendOnly, TURNS),
				settings: autoCompactOff(),
				answer: () => answered,
			});
			vi.spyOn(AppendOnlySystemPrompt.prototype, "replaces").mockReturnValue(true);

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(summaries).toEqual([]);
			expect(compactions(live).map(entry => entry.method)).toEqual(["remote"]);
			expect(requests).toHaveLength(1);
			expect(countFacts(requestText(requests[0]))).toBe(TURNS);
		});

		it("N4 (control): OpenAI serving its own remote compaction is not fitted", async () => {
			const summaries = stubSummaries();
			const { sol } = rows;
			const { live, requests } = rows.session({
				model: sol,
				seed: sessionManager => seedRemoteCompaction(sessionManager, sol, TURNS),
				settings: autoCompactOff(),
				answer: () => answered,
			});

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(summaries).toEqual([]);
			expect(compactions(live).map(entry => entry.method)).toEqual(["remote"]);
			expect(routesOf(requests)).toEqual([routeOf(sol)]);
			expect(requestText(requests[0])).toContain(NATIVE_STATE);
		});

		it("N4b: a route that reads the newest compaction is not fitted, even over its window; the residual line says so", async () => {
			const summaries = stubSummaries();
			const small: Model = { ...rows.sol, contextWindow: 64_000 };
			const { live, requests } = rows.session({
				model: small,
				seed: sessionManager => {
					seedRemoteCompaction(sessionManager, small, 4);
					seedTurns(sessionManager, small, TURNS);
				},
				settings: autoCompactOff(),
				answer: () => answered,
			});
			const warn = vi.spyOn(logger, "warn");

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(summaries).toEqual([]);
			expect(compactions(live).map(entry => entry.method)).toEqual(["remote"]);
			expect(routesOf(requests)).toEqual([routeOf(small)]);
			expect(requestText(requests[0])).toContain(NATIVE_STATE);
			expect(countFacts(requestText(requests[0]))).toBe(TURNS);
			expect(warn.mock.calls.filter(call => call[0] === RESIDUAL)).toHaveLength(1);
		});

		it("N5 (control): a compaction before the last reset does not count; the history after it is not fitted", async () => {
			const summaries = stubSummaries();
			const { sol, opus } = rows;
			const { live, requests } = rows.session({
				model: sol,
				chains: { [routeOf(sol)]: [routeOf(opus)] },
				seed: sessionManager => {
					seedRemoteCompaction(sessionManager, sol, 4);
					sessionManager.appendResetBoundary();
					seedTurns(sessionManager, sol, TURNS);
				},
				settings: autoCompactOff(),
				answer: () => answered,
			});
			await live.setModel(opus);

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(summaries).toEqual([]);
			expect(compactions(live).map(entry => entry.method)).toEqual(["remote"]);
			expect(routesOf(requests)).toEqual([routeOf(opus)]);
		});

		it("N6: a classifier that throws is logged, and the run goes on", async () => {
			stubSummaries();
			const { sol, opus } = rows;
			const { live, requests, stops, sessionManager } = rows.session({
				model: sol,
				chains: { [routeOf(sol)]: [routeOf(opus)] },
				seed: manager => seedRemoteCompaction(manager, sol, 4),
				settings: autoCompactOff(),
				answer: () => answered,
			});
			await live.setModel(opus);
			const warn = vi.spyOn(logger, "warn");
			const loadedBranch = sessionManager.getLoadedBranch.bind(sessionManager);
			vi.spyOn(sessionManager, "getLoadedBranch").mockImplementation(() => {
				if (new Error().stack?.includes("readsOlderCompaction")) throw new Error("fenced read");
				return loadedBranch();
			});

			await live.prompt(PROMPT);
			await live.waitForIdle();

			expect(stops.filter(Boolean)).toEqual([]);
			expect(routesOf(requests)).toEqual([routeOf(opus)]);
			expect(warn.mock.calls.some(call => call[0] === "Kept-route fit failed; the run goes on")).toBe(true);
		});
	});

	describe("R5h: a hop is fitted by its install alone; the kept-route fit runs only once the route is kept", () => {
		/**
		 * `requested` is kept behind OpenAI's remote compaction with Auto-Compact off; it cools, so the run hops to
		 * `target`, whose install fit compacts the raw history. `fails` decides each summary attempt (1-based).
		 */
		async function hopFrom(requested: Model, target: Model, fails: (live: AgentSession, attempt: number) => boolean) {
			const { sol } = rows;
			const session = rows.session({
				model: sol,
				chains: { [routeOf(requested)]: [routeOf(target)] },
				seed: sessionManager => seedRemoteCompaction(sessionManager, sol, TURNS),
				settings: autoCompactOff(),
				answer: () => answered,
			});
			const { live, requests, stops } = session;
			const summaries = stubSummaries({ failsWhileLive: () => fails(live, summaries.length) });
			await live.setModel(requested);
			rows.registry.suppressSelector(routeOf(requested), Date.now() + HOUR_MS);
			await live.prompt(PROMPT);
			await live.waitForIdle();
			return {
				summaries: summaries.length,
				methods: compactions(live).map(entry => entry.method),
				routes: routesOf(requests),
				stop: stops.find(Boolean)?.code,
			};
		}

		it("reverse: a hop whose install fit needs one summary sends once after that one summary", async () => {
			const target = rows.model("anthropic", "claude-sonnet-4-6");
			expect(target.contextWindow).toBe(24_000);
			// Only the first summary attempt succeeds: a fit for the route the run leaves would spend it.
			const outcome = await hopFrom(rows.opus, target, (_live, attempt) => attempt > 1);
			expect(outcome).toEqual({
				summaries: 1,
				methods: ["remote", "soft"],
				routes: [routeOf(target)],
				stop: undefined,
			});
		});

		it("forward (control): a target that cannot repair the raw history stops before any request, as on the parents", async () => {
			const sonnet = rows.model("anthropic", "claude-sonnet-4-5");
			const outcome = await hopFrom(sonnet, rows.opus, live => routeOf(live.model as Model) === routeOf(rows.opus));
			expect(outcome).toMatchObject({ methods: ["remote"], routes: [], stop: "context_overflow" });
		});

		it("quiet control: a target whose window takes the raw history sends once with no summary", async () => {
			const sonnet = rows.model("anthropic", "claude-sonnet-4-5");
			const haiku = rows.model("anthropic", "claude-haiku-4-5");
			expect(haiku.contextWindow).toBeGreaterThan(150_000);
			const outcome = await hopFrom(sonnet, haiku, live => routeOf(live.model as Model) === routeOf(haiku));
			expect(outcome).toEqual({ summaries: 0, methods: ["remote"], routes: [routeOf(haiku)], stop: undefined });
		});
	});
});
