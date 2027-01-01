/**
 * Two faults of a compaction whose provider answers late:
 * - A: what arrives while the provider compacts (an extension message that asks for no turn) stands before the
 *   compaction entry. A provider-native result that keeps no tail replays nothing of the branch unless its entry
 *   names the last entry its pass read, so the model never got that message.
 * - B: the session moves to a model that cannot read the provider-native result while the request runs. The entry
 *   must not be written: the pass goes on to its next method.
 * The provider's answer is held with a promise, so each case runs in one order whatever the machine's speed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactionPreparation, CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistantMsg, userMsg } from "../utilities";

const openai = getBundledModel("openai", "gpt-5.4") as Model;
const claude = getBundledModel("anthropic", "claude-opus-5-5") as Model;
const NOTE = "NOTE-SENT-WHILE-THE-PROVIDER-COMPACTED";
const ENCRYPTED = "fixture-encrypted-compaction";
/** Makes each seeded message large enough that a compaction of them reduces the context. */
const FILLER = ` ${"conversation ".repeat(2_000)}`;

/**
 * What the scripted provider answers for one summary request: OpenAI's `/responses/compact` result (the whole
 * history replaced, no replay point of its own), Claude's native summary that keeps no tail or keeps the tail it was
 * given, a local summary, or a failure.
 */
type Answer = "openai-whole-history" | "anthropic-no-tail" | "anthropic-tail" | "soft" | "fail";

interface Harness {
	live: AgentSession;
	/** One entry per summary request: whether it asked for the provider-native method. */
	requests: Array<{ remote: boolean; provider: string }>;
	/** Resolves when the request numbered `index` (0-based) reached the provider. */
	dispatched(index: number): Promise<void>;
	/** Lets the provider answer the request numbered `index`. */
	answer(index: number): void;
	compactions(): CompactionEntry[];
	/** How often `needle` is in the messages the live agent sends on its next request. */
	sent(needle: string): number;
	/** How often `needle` is in the context rebuilt from the session, as a reopened session reads it. */
	rebuilt(needle: string): number;
	sendNote(): Promise<boolean>;
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("a compaction whose provider answers late", () => {
	let tempDir: TempDir | undefined;
	let session: AgentSession | undefined;

	beforeEach(() => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
		vi.restoreAllMocks();
	});

	/**
	 * A session of two exchanges on `start`, compacting by `order`; summary requests answer as `answers` says. With
	 * `billedTokensBefore`, the exchanges are short and each summary reports that larger size before it, as a
	 * provider's billed usage can: the pass's check that a compaction reduces the context then passes.
	 */
	function harness(start: Model, order: string[], answers: Answer[], billedTokensBefore?: number): Harness {
		tempDir = TempDir.createSync("@pi-compaction-unread-");
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": order,
			// The order of an idle pass, where the session has this setting.
			"compaction.idleMethodOrder": order,
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: start, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: () => {
				throw new Error("No turn is expected in this test");
			},
		});
		const modelRegistry = new ModelRegistry(createInMemoryAuthStorage(), path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([openai, claude]);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
		const live = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		session = live;
		const filler = billedTokensBefore === undefined ? FILLER : "";
		for (const [question, answer] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			for (const message of [userMsg(question + filler), assistantMsg(answer + filler)]) {
				live.agent.appendMessage(message);
				live.sessionManager.appendMessage(message);
			}
		}

		const requests: Harness["requests"] = [];
		const reached = answers.map(() => Promise.withResolvers<void>());
		const released = answers.map(() => Promise.withResolvers<void>());
		vi.spyOn(compactionModule, "compact").mockImplementation(
			async (preparation: CompactionPreparation, model: Model): Promise<CompactionResult> => {
				const index = requests.length;
				requests.push({ remote: preparation.settings.remoteEnabled === true, provider: model.provider });
				const kind = answers[index];
				if (!kind) throw new Error(`Unexpected summary request ${index + 1}`);
				reached[index]!.resolve();
				await released[index]!.promise;
				const base = {
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: billedTokensBefore ?? preparation.tokensBefore,
					details: {},
				};
				switch (kind) {
					case "fail":
						throw new Error("summary fixture failed");
					case "soft":
						return { ...base, summary: "soft summary" };
					case "anthropic-no-tail":
					case "anthropic-tail":
						return {
							...base,
							summary: "native summary",
							...(kind === "anthropic-no-tail" ? { firstKeptEntryId: "" } : {}),
							preserveData: {
								anthropicCompaction: { provider: model.provider, content: "native summary", exactTail: true },
							},
						};
					case "openai-whole-history":
						return {
							...base,
							summary: "Remote compaction preserved provider-native history for this session.",
							preserveData: {
								openaiRemoteCompaction: {
									provider: model.provider,
									replacementHistory: [{ type: "compaction", encrypted_content: ENCRYPTED }],
									compactionItem: { type: "compaction", encrypted_content: ENCRYPTED },
								},
							},
						};
				}
			},
		);
		return {
			live,
			requests,
			dispatched: index => reached[index]!.promise,
			answer: index => released[index]!.resolve(),
			compactions: () =>
				live.sessionManager.getEntries().filter((entry): entry is CompactionEntry => entry.type === "compaction"),
			sent: needle => count(JSON.stringify(convertToLlm(live.agent.state.messages)), needle),
			rebuilt: needle => count(JSON.stringify(live.sessionManager.buildSessionContext().messages), needle),
			sendNote: () =>
				live.sendCustomMessage({ customType: "test-note", content: NOTE, display: true }, { triggerTurn: false }),
		};
	}

	describe("A: what arrives while the provider compacts reaches the model once", () => {
		it("A: a message that arrives during OpenAI's whole-history compaction reaches the model once", async () => {
			const h = harness(openai, ["remote", "soft"], ["openai-whole-history"]);
			const pass = h.live.compact();
			await h.dispatched(0);
			await h.sendNote();
			h.answer(0);
			await pass;

			const [entry] = h.compactions();
			expect(entry?.preserveData?.openaiRemoteCompaction).toBeDefined();
			// The live agent's next request, and a context rebuilt from the session, both hold the message once.
			expect(h.sent(NOTE)).toBe(1);
			expect(h.rebuilt(NOTE)).toBe(1);
			// The history the provider replaced stays out.
			expect(h.sent("first question")).toBe(0);
			expect(h.sent(ENCRYPTED)).toBeGreaterThan(0);
		});

		it("A, automatic: a message that arrives during an idle pass's OpenAI compaction reaches the model once", async () => {
			const h = harness(openai, ["remote", "soft"], ["openai-whole-history"]);
			const pass = h.live.runIdleCompaction();
			await h.dispatched(0);
			await h.sendNote();
			h.answer(0);
			await pass;

			expect(h.compactions().map(entry => entry.method)).toEqual(["remote"]);
			expect(h.sent(NOTE)).toBe(1);
			expect(h.rebuilt(NOTE)).toBe(1);
			expect(h.sent("first question")).toBe(0);
		});

		it("A: a message that arrives during Claude's native compaction that keeps no tail reaches the model once", async () => {
			const h = harness(claude, ["remote", "soft"], ["anthropic-no-tail"]);
			const pass = h.live.compact();
			await h.dispatched(0);
			await h.sendNote();
			h.answer(0);
			await pass;

			const [entry] = h.compactions();
			expect(entry?.firstKeptEntryId).toBe("");
			expect(entry?.preserveData?.anthropicCompaction).toBeDefined();
			expect(h.sent(NOTE)).toBe(1);
			expect(h.rebuilt(NOTE)).toBe(1);
			expect(h.sent("first question")).toBe(0);
		});

		it.each([
			["Claude's native summary that keeps a tail", claude, "anthropic-tail"],
			["a local summary", openai, "soft"],
		] as const)("control: %s keeps the cut it was given and the message once", async (_label, start, kind) => {
			const h = harness(start, kind === "soft" ? ["soft"] : ["remote", "soft"], [kind]);
			const pass = h.live.compact();
			await h.dispatched(0);
			await h.sendNote();
			h.answer(0);
			await pass;

			const entries = h.compactions();
			expect(entries).toHaveLength(1);
			expect(entries[0]?.firstKeptEntryId).not.toBe("");
			expect(entries[0]?.providerReplayThroughEntryId).toBeUndefined();
			// The compaction took effect: the summarized history is gone from what the model gets.
			expect(h.sent("first question")).toBe(0);
			expect(h.sent(NOTE)).toBe(1);
			expect(h.rebuilt(NOTE)).toBe(1);
		});
	});

	it("control: OpenAI's compaction with nothing arriving and no model change stores the remote entry as before", async () => {
		const h = harness(openai, ["remote", "soft"], ["openai-whole-history"]);
		const pass = h.live.compact();
		await h.dispatched(0);
		h.answer(0);
		await pass;

		const entries = h.compactions();
		expect(entries.map(entry => entry.method)).toEqual(["remote"]);
		expect(entries[0]?.preserveData?.openaiRemoteCompaction).toBeDefined();
		// The pass read through the leaf: the entry has no replay point, as before.
		expect(entries[0]?.providerReplayThroughEntryId).toBeUndefined();
		expect(h.requests.map(request => request.remote)).toEqual([true]);
		expect(h.sent("first question")).toBe(0);
	});

	describe("B: a compaction the live model cannot read is not stored", () => {
		it("B: a switch to Claude while OpenAI compacts writes no OpenAI entry; the pass goes on to soft", async () => {
			const h = harness(openai, ["remote", "soft"], ["openai-whole-history", "soft"]);
			const pass = h.live.compact();
			await h.dispatched(0);
			await h.live.setModel(claude);
			h.answer(0);
			h.answer(1);
			await pass;

			expect(h.live.model?.provider).toBe(claude.provider);
			const entries = h.compactions();
			expect(entries.map(entry => entry.method)).toEqual(["soft"]);
			expect(h.requests.map(request => request.remote)).toEqual([true, false]);
			expect(entries.every(entry => compactionModule.canReplayRemoteCompaction(entry.preserveData, claude))).toBe(
				true,
			);
			expect(h.sent("soft summary")).toBe(1);
			expect(h.sent(ENCRYPTED)).toBe(0);
		});

		it("B, automatic: a switch to Claude during an idle pass's OpenAI compaction writes soft", async () => {
			// The pass's check that a compaction reduces the context passes on the billed size, so only the live
			// model's reading stands between the OpenAI entry and the store.
			const h = harness(openai, ["remote", "soft"], ["openai-whole-history", "soft"], 100_000);
			const failures: string[] = [];
			h.live.subscribe(event => {
				if (event.type === "auto_compaction_end" && event.errorMessage) failures.push(event.errorMessage);
			});
			const pass = h.live.runIdleCompaction();
			await h.dispatched(0);
			await h.live.setModel(claude);
			h.answer(0);
			h.answer(1);
			await pass;

			const entries = h.compactions();
			expect(entries.map(entry => entry.method)).toEqual(["soft"]);
			expect(h.requests.map(request => request.remote)).toEqual([true, false]);
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain(`${claude.provider}/${claude.id} cannot replay`);
			expect(h.sent(ENCRYPTED)).toBe(0);
		});

		it("B, no method left: the refused last method writes nothing, runs once and reports its failure", async () => {
			const h = harness(openai, ["soft", "remote"], ["fail", "openai-whole-history"]);
			const errors: string[] = [];
			const pass = h.live.compact(undefined, { onError: error => errors.push(error.message) });
			await h.dispatched(0);
			h.answer(0);
			await h.dispatched(1);
			await h.live.setModel(claude);
			h.answer(1);
			await expect(pass).rejects.toThrow();

			expect(h.compactions()).toEqual([]);
			expect(h.requests.map(request => request.remote)).toEqual([false, true]);
			expect(errors).toHaveLength(1);
			// Nothing was cut: the live model still reads the whole history.
			expect(h.sent("first question")).toBe(1);
		});
	});
});
