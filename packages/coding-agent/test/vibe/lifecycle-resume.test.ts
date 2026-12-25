/**
 * The Vibe workers a resume restores come from the parent session's lifecycle records as the `core.vibe-lifecycle`
 * reducer folds them: a session a resume read from its newest compaction on answers from the record's stored state.
 * The answer is the one the readers it replaces gave over every entry of the session (rehydrate's two walks,
 * `#persistedIds`, `#hasInMemoryTombstone`), in their orders, across two compactions and branches; and the state of
 * many workers stays inside the record's cap.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { RESUME_RECORD_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	VIBE_LIFECYCLE_VERSION,
	type VibeTombstoneReason,
	vibeLifecycleReducer,
} from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { vibeAnswerShape, vibeReadersAnswer } from "../session/reducer-readers";

const KiB = 1024;

afterEach(() => {
	VibeSessionRegistry.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "fixture",
		model: "fresh",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Messages of about `bytes` bytes in all; returns their ids. */
function pad(manager: SessionManager, bytes: number, label: string): string[] {
	const ids: string[] = [];
	for (let n = 0; n * 3 * KiB < bytes; n++) {
		const text = `${label}${n} `.repeat(KiB / 2).slice(0, 3 * KiB);
		ids.push(
			manager.appendMessage(n % 2 === 0 ? { role: "user", content: text, timestamp: Date.now() } : reply(text)),
		);
	}
	return ids;
}

/** Appends the lifecycle records of `ownerId`'s workers; `id` names the worker, `fields` its action. */
function lifecycle(manager: SessionManager, ownerId: string) {
	const base = (id: string) => ({
		version: VIBE_LIFECYCLE_VERSION,
		id,
		ownerId,
		parentSessionId: manager.getSessionId(),
	});
	return {
		spawn: (id: string) =>
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
				...base(id),
				action: "spawn",
				cli: "fast",
				agent: "sonic",
				childSessionFile: `${id}.jsonl`,
				createdAt: 1_700_000_000_000,
			}),
		started: (id: string, turn: number) =>
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base(id), action: "turn-started", turn }),
		settled: (id: string, turn: number) =>
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base(id), action: "turn-settled", turn }),
		tombstone: (id: string, reason: VibeTombstoneReason) =>
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base(id), action: "tombstone", reason }),
		revoked: (id: string) =>
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
				...base(id),
				action: "tombstone-revoked",
				reason: "mode-exit",
			}),
	};
}

describe("core.vibe-lifecycle read from a record", () => {
	it("gives what the readers it replaced read over every entry, in their orders, across two compactions", async () => {
		using dir = TempDir.createSync("@omp-vibe-lifecycle-");
		const storage = new FileSessionStorage();
		const writer = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		writer.appendModelChange("fixture/fresh");
		await writer.ensureOnDisk();
		const main = lifecycle(writer, "Main");
		const other = lifecycle(writer, "Other");
		main.spawn("W1");
		main.started("W1", 1);
		main.settled("W1", 1);
		const fork = writer.getLeafId()!;
		// A sibling branch: W3 spawned there first, and a mode-exit tombstone of W1 in force on any branch.
		main.spawn("W3");
		main.tombstone("W1", "mode-exit");
		main.tombstone("W5", "mode-exit");
		writer.branch(fork);
		// The branch spawns W4, then W3: the branch's order is W1, W4, W3, the first records' order W1, W3, W5, W4.
		main.spawn("W4");
		main.spawn("W3");
		main.started("W3", 1);
		main.settled("W3", 1);
		// W1's tombstone is revoked (it was a mode-exit one), then W1 is killed: its tombstone comes into force last.
		main.revoked("W1");
		main.revoked("W5");
		main.tombstone("W5", "explicit-kill");
		main.tombstone("W1", "explicit-kill");
		// W6 respawns: the branch's candidate starts over; a stale settle after turn 2 started moves only the time.
		main.spawn("W6");
		main.started("W6", 1);
		main.settled("W6", 1);
		main.spawn("W6");
		main.started("W6", 2);
		main.settled("W6", 1);
		other.spawn("W7");
		other.started("W7", 1);
		writer.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { version: 9, id: "W9", action: "spawn" });
		let kept = pad(writer, 700 * KiB, "a");
		writer.appendCompaction("one", undefined, kept.at(-24)!, 1000);
		main.started("W4", 1);
		main.spawn("W8");
		main.tombstone("W6", "mode-exit");
		main.revoked("W6");
		main.tombstone("W4", "mode-exit");
		kept = pad(writer, 700 * KiB, "b");
		writer.appendCompaction("two", undefined, kept.at(-24)!, 1000);
		main.settled("W8", 1);
		main.tombstone("W3", "unrecoverable");
		other.settled("W7", 1);
		writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
		const file = writer.getSessionFile()!;
		const sessionId = writer.getSessionId();
		const scopes = [
			{ ownerId: "Main", parentSessionId: sessionId },
			{ ownerId: "Other", parentSessionId: sessionId },
		];
		const expected = scopes.map(scope => vibeReadersAnswer(writer.getEntries(), writer.getBranch(), scope));
		await writer.close();

		const resumed = await SessionManager.open(file, dir.join("sessions"), storage, { suppressBreadcrumb: true });
		try {
			// The control: the open read the session from its newest compaction on.
			expect(resumed.isHistoryLoaded()).toBe(false);
			const read = scopes.map(scope => vibeAnswerShape(resumed.readReducer(vibeLifecycleReducer, scope)));
			// Served from the record: nothing read the entries before the cut.
			expect(resumed.isHistoryLoaded()).toBe(false);
			expect(read).toEqual(expected);
			// Not a comparison of empty answers.
			expect(expected[0]!.ids).toEqual(["W1", "W3", "W5", "W4", "W6", "W8"]);
			expect(expected[0]!.onBranch.map(worker => worker.spawn.id)).toEqual(["W1", "W4", "W3", "W6", "W8"]);
			expect(expected[0]!.tombstones).toEqual([
				["W5", "explicit-kill"],
				["W1", "explicit-kill"],
				["W4", "mode-exit"],
				["W3", "unrecoverable"],
			]);
			expect(expected[1]!.onBranch.map(worker => [worker.spawn.id, worker.turnCount])).toEqual([["W7", 1]]);
		} finally {
			await resumed.close();
		}
	}, 60_000);

	it("keeps the state of 200 workers of 20 turns each inside the record's cap, with its id set", () => {
		const manager = SessionManager.inMemory();
		manager.appendModelChange("fixture/fresh");
		const main = lifecycle(manager, "Main");
		for (let worker = 0; worker < 200; worker++) {
			main.spawn(`Worker-${worker}`);
			for (let turn = 1; turn <= 20; turn++) {
				main.started(`Worker-${worker}`, turn);
				main.settled(`Worker-${worker}`, turn);
			}
		}
		const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		const id = manager.appendCompaction("summary", undefined, kept, 1000);
		const record = (manager.getEntry(id) as CompactionEntry).resume;
		expect(record?.ids).toBeDefined();
		const bytes = Buffer.byteLength(JSON.stringify(record), "utf8");
		console.log(`record of 200 workers x 20 turns: ${bytes} bytes (cap ${RESUME_RECORD_MAX_BYTES})`);
		expect(bytes).toBeLessThan(RESUME_RECORD_MAX_BYTES);
		expect(
			manager.readReducer(vibeLifecycleReducer, { ownerId: "Main", parentSessionId: manager.getSessionId() })
				.onBranch,
		).toHaveLength(200);
	});
});

describe("core.vibe-lifecycle validate", () => {
	/** A state the fold built: worker W1 spawned, settled and tombstoned on the branch, W2 spawned elsewhere. */
	function builtState() {
		const manager = SessionManager.inMemory();
		manager.appendModelChange("fixture/fresh");
		const main = lifecycle(manager, "Main");
		main.spawn("W1");
		main.started("W1", 1);
		main.settled("W1", 1);
		main.tombstone("W1", "mode-exit");
		const fork = manager.getLeafId()!;
		main.spawn("W2");
		manager.branch(fork);
		const state = vibeLifecycleReducer.init();
		for (const entry of manager.getEntries()) {
			const onPath = manager.getBranch().some(item => item.id === entry.id);
			vibeLifecycleReducer.step(state, entry, { onPath });
		}
		return structuredClone(state);
	}

	it("accepts a state the fold built, and rejects one naming a worker it holds no state of or missing a worker's fields", () => {
		const state = builtState();
		expect(vibeLifecycleReducer.validate(state)).toBe(true);
		const damaged: [string, (scope: (typeof state.scopes)[number]) => void][] = [
			["a branch order naming a missing worker", scope => scope.branchOrder.push("Ghost")],
			["a branch order naming a worker not on the branch", scope => scope.branchOrder.push("W2")],
			["a branch order naming a worker twice", scope => scope.branchOrder.push("W1")],
			["a worker on the branch missing from the branch order", scope => scope.branchOrder.splice(0)],
			["a tombstone order naming a missing worker", scope => scope.tombstoneOrder.push("Ghost")],
			["a tombstoned worker missing from the tombstone order", scope => scope.tombstoneOrder.splice(0)],
			[
				"a branch state without its spawn",
				scope => Object.assign(scope.workers[0]!, { onBranch: { turnCount: 1 } }),
			],
			[
				"a branch state with a non-numeric turn count",
				scope => Object.assign(scope.workers[0]!.onBranch!, { turnCount: "1" }),
			],
			["a spawn that is not a spawn record", scope => Object.assign(scope.workers[1]!, { spawn: { id: "W2" } })],
			["a tombstone with an unknown reason", scope => Object.assign(scope.workers[0]!, { tombstone: "gone" })],
		];
		for (const [what, damage] of damaged) {
			const copy = structuredClone(state);
			damage(copy.scopes[0]!);
			expect(vibeLifecycleReducer.validate(copy), what).toBe(false);
		}
	});

	it("rejects a second scope of one owner, which the read's first match could answer from", () => {
		const state = builtState();
		const real = state.scopes[0]!;
		const empty = {
			ownerId: real.ownerId,
			parentSessionId: real.parentSessionId,
			workers: [],
			branchOrder: [],
			tombstoneOrder: [],
		};
		// Before the real scope, as the read finds it first; and after it, where a read of another owner would.
		const before = structuredClone(state);
		before.scopes.unshift(structuredClone(empty));
		const after = structuredClone(state);
		after.scopes.push(structuredClone(empty));
		const twoWorkers = structuredClone(state);
		twoWorkers.scopes.unshift(structuredClone(state.scopes[0]!));
		expect(vibeLifecycleReducer.validate(before), "an empty duplicate scope before the real one").toBe(false);
		expect(vibeLifecycleReducer.validate(after), "an empty duplicate scope after the real one").toBe(false);
		expect(vibeLifecycleReducer.validate(twoWorkers), "two scopes of one owner holding workers").toBe(false);
		// The control: a scope of another owner first, as the fold builds it, is accepted, and the read skips it.
		const manager = SessionManager.inMemory();
		manager.appendModelChange("fixture/fresh");
		lifecycle(manager, "Other").spawn("O1");
		lifecycle(manager, "Main").spawn("W1");
		const twoOwners = vibeLifecycleReducer.init();
		for (const entry of manager.getEntries()) vibeLifecycleReducer.step(twoOwners, entry, { onPath: true });
		expect(twoOwners.scopes.map(scope => scope.ownerId)).toEqual(["Other", "Main"]);
		expect(vibeLifecycleReducer.validate(structuredClone(twoOwners)), "a scope of another owner first").toBe(true);
		expect(
			vibeLifecycleReducer.read(twoOwners, Date.now(), { ownerId: "Main", parentSessionId: manager.getSessionId() })
				.ids,
		).toEqual(["W1"]);
	});

	it("rejects an empty scope, which no record of that owner leaves", () => {
		const state = builtState();
		const empty = structuredClone(state);
		empty.scopes[0]!.workers = [];
		empty.scopes[0]!.branchOrder = [];
		empty.scopes[0]!.tombstoneOrder = [];
		expect(vibeLifecycleReducer.validate(empty)).toBe(false);
	});

	it("accepts a worker whose branch turn count is 0, the state a spawn with no turn leaves", () => {
		// A turn count the fold can build is accepted: a restore skips such a worker, as it skips one whose session
		// records no turn. The state is checked for what the fold can leave, not for agreement with records the
		// session no longer holds; a hand-edited count reads as the session whose records give it.
		const manager = SessionManager.inMemory();
		manager.appendModelChange("fixture/fresh");
		const main = lifecycle(manager, "Main");
		main.spawn("W1");
		const spawnOnly = vibeLifecycleReducer.init();
		for (const entry of manager.getEntries()) vibeLifecycleReducer.step(spawnOnly, entry, { onPath: true });
		const settled = structuredClone(spawnOnly);
		main.started("W1", 1);
		main.settled("W1", 1);
		for (const entry of manager.getEntries().slice(-2)) vibeLifecycleReducer.step(settled, entry, { onPath: true });
		expect(settled.scopes[0]!.workers[0]!.onBranch!.turnCount).toBe(1);
		const lowered = structuredClone(settled);
		lowered.scopes[0]!.workers[0]!.onBranch!.turnCount = 0;
		expect(vibeLifecycleReducer.validate(lowered)).toBe(true);
		// It answers as the session that never ran the turn: the same state the fold leaves after the spawn alone.
		expect(lowered).toEqual(spawnOnly);
	});
});
