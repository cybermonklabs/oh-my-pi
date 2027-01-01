/**
 * Contract: a cold assistant reply keeps its `usage` in the store, not on its message, and only its two prompt-cache
 * counters in a mark. A resumed session still counts the same usage totals and prompt-cache counters as one opened
 * without the store, gives each reply's prompt-cache counters, and tells what the branch left in the prompt cache,
 * reading no older body for them or for a context build.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { assistantCacheTokens, COLD_CACHE_TOKENS_BOUND } from "@oh-my-pi/pi-coding-agent/session/cold-message";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { cfgProvidersCacheWarming } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "../helpers/agent-session-9";

const TIMESTAMP = "2026-12-01T08:00:00.000Z";
/** Assistant replies before the newest compaction's cut. */
const ROUNDS = 1_000;
/** The rounds whose reply has a counter the mark cannot hold: one at the mark's bound, one not an integer. */
const UNMARKED = { cacheRead: 7, cacheWrite: 8 };

/**
 * A session of `rounds` prompts, each answered by a reply with usage, compacted every 250 rounds; the newest compaction
 * keeps the last round and one round follows it.
 */
function sessionText(cwd: string, rounds: number): string {
	const lines: object[] = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: path.basename(cwd), timestamp: TIMESTAMP, cwd },
	];
	let parentId: string | null = null;
	const add = (type: string, id: string, fields: object): void => {
		lines.push({ type, id, parentId, timestamp: TIMESTAMP, ...fields });
		parentId = id;
	};
	const round = (n: number): void => {
		add("message", `u${n}`, {
			message: { role: "user", content: [{ type: "text", text: `prompt ${n}` }], timestamp: n },
		});
		add("message", `a${n}`, {
			message: {
				role: "assistant",
				content: [{ type: "text", text: `reply ${n}` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: n,
					output: 2,
					cacheRead: n === UNMARKED.cacheRead ? COLD_CACHE_TOKENS_BOUND : 3 * n,
					cacheWrite: n === UNMARKED.cacheWrite ? 0.5 : n % 5,
					totalTokens: 4 * n + 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: n / 1_000 },
				},
				stopReason: "stop",
				timestamp: n,
			},
		});
	};
	for (let n = 1; n <= rounds; n++) {
		round(n);
		if (n % 250 === 0 || n === rounds) {
			add("compaction", `c${n}`, { summary: `summary ${n}`, firstKeptEntryId: `u${n}`, tokensBefore: 1_000 });
		}
	}
	round(rounds + 1);
	return lines.map(line => `${JSON.stringify(line)}\n`).join("");
}

describe("the usage of a cold assistant reply", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function open(rounds: number, coldStore: boolean): Promise<SessionManager> {
		const dir = TempDir.createSync("@omp-cold-usage-");
		cleanups.push(() => dir.removeSync());
		const file = path.join(dir.path(), "sessions", "session.jsonl");
		await Bun.write(file, sessionText(dir.path(), rounds));
		const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore,
		});
		cleanups.push(() => manager.close());
		return manager;
	}

	const coldReplies = (manager: SessionManager): SessionEntry[] =>
		manager
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "assistant" && isColdEntry(entry));

	it("stays in the store, behind an accessor of the reply's message", async () => {
		const cold = await open(ROUNDS, true);
		const replies = coldReplies(cold);
		expect(replies.length).toBeGreaterThanOrEqual(ROUNDS - 1);
		const held = replies.filter(
			entry =>
				entry.type === "message" && Object.getOwnPropertyDescriptor(entry.message, "usage")?.get === undefined,
		);
		expect(held.map(entry => entry.id)).toEqual([]);
	});

	it("counts the totals and prompt-cache counters a whole session counts, reading no older body", async () => {
		const cold = await open(ROUNDS, true);
		const whole = await open(ROUNDS, false);
		expect(coldReplies(cold).length).toBeGreaterThanOrEqual(ROUNDS - 1);
		expect(coldReplies(whole)).toEqual([]);
		const before = cold.coldStoreStats().materializations;
		cold.buildSessionContext();
		expect({
			usage: cold.getUsageStatistics(),
			cache: cold.getAssistantCacheStatistics(),
			reads: cold.coldStoreStats().materializations - before,
		}).toEqual({ usage: whole.getUsageStatistics(), cache: whole.getAssistantCacheStatistics(), reads: 0 });
		// The counters are the last round's: the newest compaction set them to zero.
		expect(cold.getAssistantCacheStatistics()).toEqual({
			input: ROUNDS + 1,
			cacheRead: 3 * (ROUNDS + 1),
			cacheWrite: (ROUNDS + 1) % 5,
		});
	});

	it("gives each reply's prompt-cache counters from memory, reading only a reply whose counter its mark cannot hold", async () => {
		const cold = await open(ROUNDS, true);
		const whole = await open(ROUNDS, false);
		const counters = (manager: SessionManager) =>
			manager.getEntries().flatMap(entry => {
				if (entry.type !== "message" || entry.message.role !== "assistant") return [];
				const { cacheRead, cacheWrite } = assistantCacheTokens(entry);
				return [{ id: entry.id, cacheRead, cacheWrite }];
			});
		const before = cold.coldStoreStats().materializations;
		const fromCold = counters(cold);
		expect({ counters: fromCold, reads: cold.coldStoreStats().materializations - before }).toEqual({
			counters: counters(whole),
			reads: Object.keys(UNMARKED).length,
		});
		expect(fromCold).toHaveLength(ROUNDS + 1);
		expect(fromCold.find(reply => reply.id === `a${UNMARKED.cacheRead}`)?.cacheRead).toBe(COLD_CACHE_TOKENS_BOUND);
	});

	const harness = useSessionHarness();

	// The status line asks it of every resumed session: a new branch view folds every reply on the branch.
	it("tells what the branch left in the prompt cache, reading only a reply whose counter its mark cannot hold", async () => {
		const manager = await open(ROUNDS, true);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled claude-sonnet-4-5 model");
		const settings = Settings.isolated();
		const warmer = new CacheWarmer({
			getMode: () => cfgProvidersCacheWarming.get(settings),
			getPromptTokens: () => 0,
			stream: async () => {
				throw new Error("This test sends no warm request");
			},
		});
		harness.defer(() => warmer.cancel());
		const before = manager.coldStoreStats().materializations;
		const { session } = harness.create({ model, settings, sessionManager: manager, cacheWarmer: warmer });
		try {
			const status = session.getPromptCacheStatus(Date.now());
			expect({
				reads: manager.coldStoreStats().materializations - before,
				observed: status !== undefined,
			}).toEqual({ reads: Object.keys(UNMARKED).length, observed: true });
		} finally {
			// Before the manager closes: the disposal reads the branch.
			await session.dispose();
		}
	});

	it("holds no usage or cost object of a cold reply: two objects per cold entry", async () => {
		// A cold entry holds its entry object and its message shell; a reply that keeps its usage holds its usage and cost
		// objects too, about 129 bytes, so a resume with as many replies as prompts holds three objects per cold entry.
		const objects = (): number => heapStats().objectTypeCounts.Object ?? 0;
		Bun.gc(true);
		const before = objects();
		const manager = await open(10_000, true);
		Bun.gc(true);
		const held = objects() - before;
		const cold = manager.getEntries().filter(entry => isColdEntry(entry)).length;
		expect(cold).toBeGreaterThanOrEqual(2 * 10_000 - 2);
		expect(held / cold).toBeLessThan(2.5);
	}, 60_000);
});
