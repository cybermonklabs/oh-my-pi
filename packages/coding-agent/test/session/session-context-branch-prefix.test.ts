/**
 * A model-context build that passes the session's slot (`branchPrefix`) reads the entries one by one only from the
 * region its compaction keeps; what it needs of the entries before comes from the slot. It gives what a build that
 * walks the whole branch gives.
 */
import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	type BranchPrefixSlot,
	type BuildSessionContextOptions,
	buildBranchContext,
	type SessionContext,
} from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { madeUpSession } from "./made-up-sessions";

const claude = getBundledModel("anthropic", "claude-opus-5-5") as Model;
const gpt = getBundledModel("openai", "gpt-5.4") as Model;
const MODELS: readonly (Model | undefined)[] = [undefined, claude, gpt];

const START = Date.UTC(2026, 11, 1);
/** How many entries before it a made-up compaction keeps. */
const KEPT = 20;
const USAGE = {
	input: 10,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 11,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Where `grow` puts the entries other than turns, by index on the path. */
interface Plan {
	/** Compactions, each keeping the {@link KEPT} entries before it. */
	compactions?: readonly number[];
	notes?: readonly number[];
	/** Custom messages that open a live voice call. */
	voiceOpen?: readonly number[];
	resets?: readonly number[];
}

/** Append `count` entries to `path`: a chain of turns, a model and a thinking level at its start, and `plan`'s. */
function grow(path: SessionEntry[], count: number, plan: Plan = {}): SessionEntry[] {
	const at = (list: readonly number[] | undefined, index: number) => list?.includes(index) === true;
	for (let n = 0; n < count; n++) {
		const index = path.length;
		const timestamp = START + index * 1000;
		let body: object;
		if (index === 0) body = { type: "model_change", model: "anthropic/claude-opus-5-5" };
		else if (index === 1) body = { type: "thinking_level_change", thinkingLevel: "high" };
		else if (at(plan.compactions, index)) {
			body = {
				type: "compaction",
				summary: `summary ${index}`,
				firstKeptEntryId: path[index - KEPT]!.id,
				tokensBefore: 1,
			};
		} else if (at(plan.notes, index)) {
			body = {
				type: "custom",
				customType: "experimental_context_notes",
				data: { version: 1, text: `notes ${index}` },
			};
		} else if (at(plan.voiceOpen, index)) {
			body = {
				type: "custom_message",
				customType: "live-delegation",
				content: "call",
				display: false,
				attribution: "agent",
			};
		} else if (at(plan.resets, index)) body = { type: "reset_boundary" };
		else if (index % 2 === 0) {
			// Written during the call: a prompt written outside one would end it.
			body = {
				type: "message",
				message: { role: "user", content: `request ${index}`, timestamp, duringLiveCall: true },
			};
		} else {
			body = {
				type: "message",
				message: {
					role: "assistant",
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-opus-5-5",
					content: [{ type: "text", text: `answer ${index}` }],
					usage: USAGE,
					stopReason: "stop",
					timestamp,
				},
			};
		}
		path.push({
			id: `e${index}`,
			parentId: index === 0 ? null : path[index - 1]!.id,
			timestamp: new Date(timestamp).toISOString(),
			...body,
		} as SessionEntry);
	}
	return path;
}

/** `path` behind a proxy that counts the reads of its entries by index. */
function counted(path: readonly SessionEntry[]): { path: readonly SessionEntry[]; reads: () => number } {
	let reads = 0;
	const proxy = new Proxy(path, {
		get(target, key, receiver) {
			if (typeof key === "string" && key.length > 0 && key.charCodeAt(0) >= 48 && key.charCodeAt(0) <= 57) reads++;
			return Reflect.get(target, key, receiver);
		},
	});
	return { path: proxy, reads: () => reads };
}

/** What a provider is sent of `context` for `model`, and the context itself, as text. */
function sent(context: SessionContext, model: Model | undefined): string {
	return JSON.stringify({ context, llm: convertToLlm(context.messages, model) });
}

/** The index of the first entry a model context keeps before the newest compaction of `path`. */
function keptFrom(path: readonly SessionEntry[]): number {
	const at = path.findLastIndex(entry => entry.type === "compaction");
	return at - KEPT;
}

describe("a model-context build with the session's slot", () => {
	it("reads the entries from the region the compaction keeps, and then only those added", () => {
		const path = grow([], 20_000, {
			compactions: [5_000, 10_000, 15_000, 19_950],
			notes: [50],
			voiceOpen: [60],
		});
		const keep = { slot: {} as BranchPrefixSlot, changeCount: 0 };
		const whole = counted(path);
		const full = buildBranchContext(whole.path);
		buildBranchContext(path, { branchPrefix: keep });

		const again = counted(path);
		const fast = buildBranchContext(again.path, { branchPrefix: keep });
		expect(sent(fast, undefined)).toBe(sent(full, undefined));
		// The notebook and the open call, both before the kept region, still reach the context.
		expect(JSON.stringify(fast.messages)).toContain("notes 50");
		expect(fast.messages[0]).toMatchObject({ role: "compactionSummary", liveVoiceOpen: true });
		const tail = path.length - keptFrom(path);
		expect(again.reads()).toBeLessThan(40 * tail);
		expect(whole.reads()).toBeGreaterThan(5 * path.length);

		// A longer branch walks what was added since, from the prefix the slot holds.
		const before = keptFrom(path);
		grow(path, 4_000, { compactions: [23_950] });
		const longer = counted(path);
		const fastLonger = buildBranchContext(longer.path, { branchPrefix: keep });
		expect(sent(fastLonger, undefined)).toBe(sent(buildBranchContext(path), undefined));
		expect(longer.reads()).toBeLessThan(6 * (keptFrom(path) - before) + 40 * (path.length - keptFrom(path)));
	});

	it("reads what lies before again when the session changed an entry in place, or the branch is another", () => {
		const path = grow([], 3_000, { compactions: [1_000, 2_950], notes: [40], voiceOpen: [45] });
		const keep = { slot: {} as BranchPrefixSlot, changeCount: 0 };
		buildBranchContext(path, { branchPrefix: keep });
		// In place, as the session's change count records: the first entry says another model now.
		(path[0] as SessionEntry & { model: string }).model = "openai/gpt-5.4";
		expect(buildBranchContext(path, { branchPrefix: { ...keep, changeCount: 1 } }).models).toEqual({
			default: "openai/gpt-5.4",
		});
		// Another branch with the same first entry: it leaves the notebook and the call out.
		const other = grow(path.slice(0, 10), 2_990, { compactions: [2_950] });
		const fast = buildBranchContext(other, { branchPrefix: { ...keep, changeCount: 1 } });
		expect(sent(fast, undefined)).toBe(sent(buildBranchContext(other), undefined));
		expect(JSON.stringify(fast.messages)).not.toContain("notes 40");
	});

	it("takes a notebook and a call that open before the kept region but after a `/clear`, and none from before it", () => {
		const path = grow([], 3_000, {
			compactions: [1_000, 2_000, 2_950],
			notes: [40, 1_500],
			voiceOpen: [45],
			resets: [1_200],
		});
		const keep = { slot: {} as BranchPrefixSlot, changeCount: 0 };
		for (const end of [1_100, 1_300, 2_100, 3_000]) {
			const at = path.slice(0, end);
			for (const model of MODELS) {
				const fast = buildBranchContext(at, { model, branchPrefix: keep });
				expect(sent(fast, model)).toBe(sent(buildBranchContext(at, { model }), model));
			}
		}
		const fast = buildBranchContext(path, { branchPrefix: keep });
		expect(JSON.stringify(fast.messages)).toContain("notes 1500");
		expect(fast.messages[0]).not.toMatchObject({ liveVoiceOpen: true });
	});
});

/** mulberry32, as in the made-up sessions: a failing seed gives the same writes again. */
function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Writes a made-up session does not make, or makes rarely, that the facts before a kept region depend on. */
function writeMore(session: SessionManager, next: () => number, step: number): void {
	const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(next() * list.length)];
	const branch = session.getBranch();
	const roll = next();
	if (roll < 0.06 && branch.length > 2) {
		// A compaction that keeps a few entries.
		session.appendCompaction(`summary ${step}`, undefined, branch.at(-1 - Math.floor(next() * 12))?.id ?? "", 1);
	} else if (roll < 0.08 && branch.length > 2) {
		// A remote one: the replacement history stands for the turns before the entry it replays through.
		const item = { type: "compaction", encrypted_content: `item ${step}` };
		session.appendCompaction(`remote ${step}`, undefined, branch.at(-4)?.id ?? "", 1, {
			preserveData: {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [item], compactionItem: item },
			},
			providerReplayThroughEntryId: branch.at(-2)!.id,
		});
	} else if (roll < 0.09) {
		// One whose kept entry is gone or lies on a branch that was left.
		const elsewhere = session.getEntries().filter(entry => !branch.includes(entry));
		session.appendCompaction(`lost ${step}`, undefined, pick(elsewhere)?.id ?? "lost-id", 1);
	} else if (roll < 0.14) {
		session.appendCustomEntry("experimental_context_notes", { version: 1, text: `notes ${step}` });
	} else if (roll < 0.18) {
		session.appendCustomMessageEntry("live-delegation", `call ${step}`, false, undefined, "agent");
	} else if (roll < 0.2) {
		session.appendCustomMessageEntry("live-ended", `ended ${step}`, false, undefined, "agent");
	} else if (roll < 0.26) {
		session.appendMessage({
			role: "user",
			content: `in the call ${step}`,
			timestamp: START + step,
			duringLiveCall: true,
		});
	} else if (roll < 0.29) {
		const replies = branch.filter(entry => entry.type === "message" && entry.message.role === "assistant");
		const reply = pick(replies);
		if (reply) session.appendCustomEntry("retry-replaced-turn", { entryId: reply.id });
	} else if (roll < 0.31) {
		session.appendResetBoundary();
	} else if (roll < 0.34) {
		// An in-place change to an entry the builds read before the kept region.
		const change = pick(
			branch.filter(entry => entry.type === "model_change" || entry.type === "thinking_level_change"),
		);
		if (change) {
			session.updateEntryBody(change.id, entry => {
				if (entry.type === "model_change") entry.model = `openai/edited-${step}`;
				else if (entry.type === "thinking_level_change") entry.thinkingLevel = "minimal";
			});
		}
	}
}

const SEEDS = 12;

describe("the slot gives what a walk of the whole branch gives", () => {
	for (let seed = 1; seed <= SEEDS; seed++) {
		it(`after every write of a made-up session: seed ${seed}`, async () => {
			using dir = TempDir.createSync("@omp-branch-prefix-");
			const next = seeded(seed * 7919);
			let fastReads = 0;
			let fullReads = 0;
			const prefixes = new Set<unknown>();
			await madeUpSession(seed, dir.path(), async (session, step) => {
				writeMore(session, next, step);
				// The session's own build: it applies the cold cut, and keeps its prefixes in the same slot.
				session.buildSessionContext();
				const view = [...session.getModelBranchView()];
				const leaf = view.at(-1);
				// The branch with a compaction not written yet, as a commit's estimate builds it.
				const pending = leaf && {
					type: "compaction",
					id: `pending-${step}`,
					parentId: leaf.id,
					timestamp: new Date(START + step).toISOString(),
					summary: `pending ${step}`,
					firstKeptEntryId: view[Math.max(0, view.length - 1 - Math.floor(next() * 6))]!.id,
					tokensBefore: 1,
				};
				const paths = pending ? [view, [...view, pending as SessionEntry], view] : [view];
				for (const path of paths) {
					for (const model of MODELS) {
						const options: BuildSessionContextOptions = { model };
						const fast = counted(path);
						const withSlot = buildBranchContext(fast.path, { ...options, branchPrefix: session.branchPrefix });
						const full = counted(path);
						const whole = buildBranchContext(full.path, options);
						expect(sent(withSlot, model), `step ${step}, ${model?.id ?? "no model"}`).toBe(sent(whole, model));
						fastReads += fast.reads();
						fullReads += full.reads();
						for (const prefix of session.branchPrefix.slot.prefixes ?? []) prefixes.add(prefix);
					}
				}
			});
			// The slot was used: its prefixes spared reads.
			expect(prefixes.size).toBeGreaterThan(3);
			expect(fastReads).toBeLessThan(fullReads);
		}, 120_000);
	}
});
