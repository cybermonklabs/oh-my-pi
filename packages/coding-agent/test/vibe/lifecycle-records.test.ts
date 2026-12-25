/**
 * The Vibe lifecycle records a restore, a spawn and a kill read (`vibeLifecycleReducer`): a resume record keeps every
 * worker, those with a tombstone compact, and drops the scopes touched longest ago while the kept scopes' sizes pass
 * 16 KiB, so a session read from its newest compaction on answers as the runtime's walks of every entry and of the
 * branch do without reading the history, except for a dropped scope; and each record is built on the one before.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { buildResumeRecordCandidate } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionReducersModule from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	decodeReducerState,
	encodeReducerState,
	SessionReducerStateInexact,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	parseLifecycleEvent,
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	VIBE_LIFECYCLE_VERSION,
	type VibeSpawnLifecycleEvent,
	type VibeTombstoneReason,
} from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import {
	readVibeLifecycle,
	type VibeLifecycle,
	type VibeLifecycleScope,
	type VibeLifecycleState,
	type VibeRestoreCandidate,
	vibeLifecycleReducer,
} from "@oh-my-pi/pi-coding-agent/vibe/lifecycle-records";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, KiB, MiB, openFullReference, user } from "../session/resume-tail-fixture";

/** The scope of the workers a session a fork copied its records from spawned. */
const FORKED: VibeLifecycleScope = { ownerId: MAIN_AGENT_ID, parentSessionId: "forked-from" };

/** The records of worker `id` of `scope`: its spawn and first settled turn, and with `killed` its kill. */
function workerRecords(scope: VibeLifecycleScope, id: string, killed = false): object[] {
	const base = { version: VIBE_LIFECYCLE_VERSION, id, ...scope };
	return [
		{ ...base, action: "spawn", cli: "good", agent: "task", childSessionFile: `${id}.jsonl`, createdAt: 1 },
		{ ...base, action: "turn-settled", turn: 1 },
		...(killed ? [{ ...base, action: "tombstone", reason: "explicit-kill" }] : []),
	];
}

/**
 * What the runtime read before the reducer: its walk of every entry (the ids, each worker's newest spawn record and
 * its tombstone) and its walk of the branch (each worker spawned there), as the reducer answers it.
 */
function walkedLifecycle(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
	scope: VibeLifecycleScope,
): VibeLifecycle {
	const events = (list: readonly SessionEntry[]) =>
		list.flatMap(entry => {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) return [];
			const event = parseLifecycleEvent(entry.data);
			return event && event.ownerId === scope.ownerId && event.parentSessionId === scope.parentSessionId
				? [{ entry, event }]
				: [];
		});
	const ids = new Set<string>();
	const spawns = new Map<string, VibeSpawnLifecycleEvent>();
	const terminal = new Map<string, VibeTombstoneReason>();
	for (const { event } of events(entries)) {
		ids.add(event.id);
		if (event.action === "spawn") spawns.set(event.id, event);
		else if (event.action === "tombstone") terminal.set(event.id, event.reason);
		else if (event.action === "tombstone-revoked" && terminal.get(event.id) === "mode-exit")
			terminal.delete(event.id);
	}
	const candidates = new Map<string, VibeRestoreCandidate>();
	for (const { entry, event } of events(branch)) {
		const time = Date.parse(entry.timestamp);
		if (event.action === "spawn") {
			candidates.set(event.id, {
				spawn: event,
				turnCount: 0,
				lastActivityAt: Number.isFinite(time) ? time : event.createdAt,
				inFlight: false,
			});
			continue;
		}
		const candidate = candidates.get(event.id);
		if (!candidate) continue;
		if (Number.isFinite(time)) candidate.lastActivityAt = time;
		if (event.action === "turn-started" && event.turn >= candidate.turnCount) {
			candidate.turnCount = event.turn;
			candidate.inFlight = true;
		} else if (event.action === "turn-settled" && event.turn >= candidate.turnCount) {
			candidate.turnCount = event.turn;
			candidate.inFlight = false;
		} else if (event.action === "tombstone") {
			candidate.tombstoneReason = event.reason;
		} else if (event.action === "tombstone-revoked" && candidate.tombstoneReason === "mode-exit") {
			delete candidate.tombstoneReason;
		}
	}
	return {
		ids: [...ids].sort(),
		terminal: [...terminal.keys()].map(id => ({ id, spawned: spawns.get(id)?.childSessionFile === `${id}.jsonl` })),
		candidates: [...candidates.values()].filter(candidate => !terminal.has(candidate.spawn.id)),
	};
}

/**
 * A session of about 1.25 MiB whose lifecycle records lie before its newest compaction's cut: 120 workers of the
 * {@link FORKED} scope without a tombstone, about 21 KiB of scope JSON; then of its own scope `Kept`, `Revoked`
 * (killed at a mode exit, the kill revoked, then killed), `Killed`, and `OffBranch`, spawned on a branch the session
 * left; then request and reply pairs of about 3.9 KB each and a compaction that keeps the last 100 KB. Its resume
 * record drops the forked scope, which alone passed 16 KiB, and keeps its own.
 */
async function sessionPastTheCap(dir: string): Promise<{ file: string; bytes: Uint8Array; own: VibeLifecycleScope }> {
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-opus-5-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const own = { ownerId: MAIN_AGENT_ID, parentSessionId: manager.getSessionId() };
	const append = (records: object[]) => {
		for (const record of records) manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, record);
	};
	for (let n = 0; n < 120; n++) append(workerRecords(FORKED, `Forked${n}`));
	append(workerRecords(own, "Kept"));
	const revoked = { version: VIBE_LIFECYCLE_VERSION, id: "Revoked", ...own };
	append([
		...workerRecords(own, "Revoked"),
		{ ...revoked, action: "tombstone", reason: "mode-exit" },
		{ ...revoked, action: "tombstone-revoked", reason: "mode-exit" },
		{ ...revoked, action: "turn-started", turn: 2 },
		{ ...revoked, action: "tombstone", reason: "unrecoverable" },
	]);
	append(workerRecords(own, "Killed", true));
	const leaf = manager.getLeafId()!;
	append(workerRecords(own, "OffBranch"));
	manager.branch(leaf);
	const stat = new FileSessionStorage();
	const size = () => stat.statSync(file).size;
	const offsets: { id: string; at: number }[] = [];
	for (let n = 0; size() < 1.25 * MiB; n++) {
		const at = size();
		const text = `pad${n} `.repeat(500);
		offsets.push({ id: manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")), at });
	}
	const kept = offsets.findLast(entry => entry.at <= size() - 100 * KiB) ?? offsets[0]!;
	manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
	await manager.close();
	return { file, bytes: await Bun.file(file).bytes(), own };
}

const opened: SessionManager[] = [];
afterEach(async () => {
	for (const manager of opened.splice(0)) await manager.close();
});

async function openBoth(dir: string) {
	const { file, bytes, own } = await sessionPastTheCap(dir);
	const partial = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	const full = await openFullReference(file, dir, bytes);
	opened.push(partial, full);
	expect(partial.isHistoryLoaded()).toBe(false);
	return { partial, full, own };
}

describe("lifecycle records of a session read from its newest compaction on, past the record's size", () => {
	it("answers the reads of a scope the record kept as the runtime's walks, staying partial", async () => {
		using dir = TempDir.createSync("@omp-vibe-lifecycle-kept-");
		const { partial, full, own } = await openBoth(dir.path());
		const fallbacks = { ...SessionManager.historyFallbacks };
		const fromRecord = await readVibeLifecycle(partial, own);
		expect(fromRecord).toEqual(walkedLifecycle(full.getEntries(), full.getBranch(), own));
		expect(fromRecord.candidates.map(candidate => candidate.spawn.id)).toEqual(["Kept"]);
		expect(fromRecord.terminal).toEqual([
			{ id: "Revoked", spawned: true },
			{ id: "Killed", spawned: true },
		]);
		expect(fromRecord.ids).toEqual(["Kept", "Killed", "OffBranch", "Revoked"]);
		expect(partial.isHistoryLoaded()).toBe(false);
		expect(SessionManager.historyFallbacks).toEqual(fallbacks);
	}, 60_000);

	it("throws past the bound for a scope past 16 KiB, and reads it in full then, counted", async () => {
		using dir = TempDir.createSync("@omp-vibe-lifecycle-dropped-");
		const { partial, full } = await openBoth(dir.path());
		let thrown: unknown;
		try {
			partial.readReducer(vibeLifecycleReducer, FORKED);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SessionHistoryNotLoadedError);
		expect((thrown as SessionHistoryNotLoadedError).pastBound).toBe(true);
		const reason = (thrown as Error).message;
		const before = SessionManager.historyFallbacks[reason] ?? 0;
		const answer = await readVibeLifecycle(partial, FORKED);
		expect(answer).toEqual(walkedLifecycle(full.getEntries(), full.getBranch(), FORKED));
		expect(answer.ids).toHaveLength(120);
		expect(partial.isHistoryLoaded()).toBe(true);
		expect(SessionManager.historyFallbacks[reason]).toBe(before + 1);
	}, 60_000);

	it("reads the scope in use through 100 displacing scopes from the record, staying partial", async () => {
		using dir = TempDir.createSync("@omp-vibe-lifecycle-in-use-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		manager.appendModelChange("anthropic/claude-opus-5-5");
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const own = { ownerId: MAIN_AGENT_ID, parentSessionId: manager.getSessionId() };
		for (const record of displacing(own)) manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, record);
		const stat = new FileSessionStorage();
		const size = () => stat.statSync(file).size;
		const start = size();
		const offsets: { id: string; at: number }[] = [];
		for (let n = 0; size() < start + 200 * KiB; n++) {
			const at = size();
			const text = `pad${n} `.repeat(500);
			offsets.push({ id: manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")), at });
		}
		const kept = offsets.findLast(entry => entry.at <= size() - 100 * KiB) ?? offsets[0]!;
		manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
		await manager.close();
		const partial = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const full = await openFullReference(file, dir.path(), await Bun.file(file).bytes());
		opened.push(partial, full);
		expect(partial.isHistoryLoaded()).toBe(false);
		const fallbacks = { ...SessionManager.historyFallbacks };
		const answer = await readVibeLifecycle(partial, own);
		expect(answer).toEqual(walkedLifecycle(full.getEntries(), full.getBranch(), own));
		expect(answer.candidates).toHaveLength(5);
		expect(partial.isHistoryLoaded()).toBe(false);
		expect(SessionManager.historyFallbacks).toEqual(fallbacks);
	}, 120_000);
});

/** A lifecycle record entry, with whether it lies on the branch. */
interface Folded {
	entry: SessionEntry;
	onPath: boolean;
}

function folded(records: readonly object[], from: number, onPath = true): Folded[] {
	return records.map((data, index) => ({
		entry: {
			type: "custom",
			customType: VIBE_LIFECYCLE_CUSTOM_TYPE,
			id: `e${from + index}`,
			parentId: from + index === 0 ? null : `e${from + index - 1}`,
			timestamp: new Date(Date.UTC(2026, 10, 1, 0, 0, from + index)).toISOString(),
			data,
		} as SessionEntry,
		onPath,
	}));
}

function fold(state: VibeLifecycleState, list: readonly Folded[]): VibeLifecycleState {
	for (const { entry, onPath } of list) vibeLifecycleReducer.step(state, entry, { onPath });
	return state;
}

/** A state as a record stores it and a resume decodes it. */
function stored(state: VibeLifecycleState): VibeLifecycleState {
	return JSON.parse(JSON.stringify(vibeLifecycleReducer.bound!(state, 0)));
}

/** The read of `scope` from `state`, or `"past the bound"` where it throws so. */
function readOrPast(state: VibeLifecycleState, scope: VibeLifecycleScope): VibeLifecycle | "past the bound" {
	try {
		return vibeLifecycleReducer.read(state, 0, scope);
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError && error.pastBound) return "past the bound";
		throw error;
	}
}

/** A deterministic generator of numbers in [0, 1). */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

const OWN: VibeLifecycleScope = { ownerId: MAIN_AGENT_ID, parentSessionId: "own-session" };
const LATE: VibeLifecycleScope = { ownerId: MAIN_AGENT_ID, parentSessionId: "late-session" };
const REASONS = ["explicit-kill", "mode-exit", "spawn-failed", "unrecoverable"] as const;

/** The key a state lists a dropped scope by. */
function key(scope: VibeLifecycleScope): string {
	return `${scope.ownerId}\u0000${scope.parentSessionId}`;
}

/**
 * Records over the two scopes: spawns of new workers, turns, tombstones of every reason, revokes, a spawn again of a
 * worker (some as copies), spawns naming another transcript, some off the branch.
 */
function generated(seed: number, length: number): Folded[] {
	const next = random(seed);
	const workers: Record<string, string[]> = { own: [], forked: [] };
	const list: Folded[] = [];
	for (let index = 0; index < length; index++) {
		const which = next() < 0.6 ? "own" : "forked";
		const scope = which === "own" ? OWN : FORKED;
		const known = workers[which]!;
		const roll = next();
		let id: string;
		let data: object;
		let spawn = false;
		const base = (worker: string) => ({ version: VIBE_LIFECYCLE_VERSION, id: worker, ...scope });
		if (known.length === 0 || roll < 0.3) {
			id = `${which}${known.length}`;
			known.push(id);
			spawn = true;
			const childSessionFile = next() < 0.05 ? `${id}-other.jsonl` : `${id}.jsonl`;
			data = { ...base(id), action: "spawn", cli: "good", agent: "task", childSessionFile, createdAt: index };
		} else {
			id = known[Math.floor(next() * known.length)]!;
			if (roll < 0.55) {
				const action = next() < 0.5 ? "turn-started" : "turn-settled";
				data = { ...base(id), action, turn: 1 + Math.floor(next() * 4) };
			} else if (roll < 0.8) {
				data = { ...base(id), action: "tombstone", reason: REASONS[Math.floor(next() * 4)] };
			} else if (roll < 0.92) {
				data = { ...base(id), action: "tombstone-revoked", reason: "mode-exit" };
			} else {
				spawn = true;
				const childSessionFile = next() < 0.2 ? `${id}-other.jsonl` : `${id}.jsonl`;
				data = { ...base(id), action: "spawn", cli: "fast", agent: "sonic", childSessionFile, createdAt: index };
			}
		}
		const [item] = folded([data], index, next() < 0.9);
		if (spawn && next() < 0.3) item!.entry.copyOf = `e${Math.max(0, index - 1)}`;
		list.push(item!);
	}
	return list;
}

/** A record of {@link chain} after the first: the state folded on from the record before it, and the build from every entry. */
interface ChainStep {
	onward: VibeLifecycleState;
	whole: VibeLifecycleState;
	exact: boolean;
}

/**
 * The records built along `list`, one at each of `cuts`: the first from every entry, each later one on the record before
 * it where its state folded on is exact and from every entry where not, as `buildResumeRecordCandidate` builds them.
 */
function chain(list: readonly Folded[], cuts: readonly number[]): ChainStep[] {
	let record = stored(fold(vibeLifecycleReducer.init(), list.slice(0, cuts[0])));
	const steps: ChainStep[] = [];
	for (let index = 1; index < cuts.length; index++) {
		const onward = fold(JSON.parse(JSON.stringify(record)), list.slice(cuts[index - 1], cuts[index]));
		const whole = fold(vibeLifecycleReducer.init(), list.slice(0, cuts[index]));
		const exact = vibeLifecycleReducer.exact!(onward);
		steps.push({ onward, whole, exact });
		record = stored(exact ? onward : whole);
	}
	return steps;
}

/** The step's two states, each as its record stores it, encoded. */
function encodedBoth(step: ChainStep): [string, string] {
	return [
		encodeReducerState(vibeLifecycleReducer.bound!(step.onward, 0)),
		encodeReducerState(vibeLifecycleReducer.bound!(step.whole, 0)),
	];
}

/**
 * Records of three scopes named in turn, {@link FORKED} (20 workers, about 3.5 KiB), {@link OWN} and {@link LATE}; then
 * {@link OWN} spawns `own` workers (about 175 bytes each) while {@link LATE} spawns one every tenth; with `shrink`, every
 * worker of {@link OWN} then gets a mode-exit tombstone, and with `regrow` {@link OWN} spawns 40 more and {@link LATE}
 * one every fifth, {@link OWN} last.
 */
function growShrink({ own = 70, shrink = false, regrow = false } = {}): Folded[] {
	const records: object[] = [];
	for (let n = 0; n < 20; n++) records.push(...workerRecords(FORKED, `Forked${n}`));
	records.push(...workerRecords(OWN, "Own0"), ...workerRecords(LATE, "Late0"));
	for (let n = 1; n <= own; n++) {
		records.push(...workerRecords(OWN, `Own${n}`));
		if (n % 10 === 0) records.push(...workerRecords(LATE, `Late${n}`));
	}
	if (shrink) {
		for (let n = 0; n <= own; n++) {
			records.push({
				version: VIBE_LIFECYCLE_VERSION,
				id: `Own${n}`,
				...OWN,
				action: "tombstone",
				reason: "mode-exit",
			});
		}
	}
	if (regrow) {
		for (let n = own + 1; n <= own + 40; n++) {
			if (n % 5 === 0) records.push(...workerRecords(LATE, `Late${n}`));
			records.push(...workerRecords(OWN, `Own${n}`));
		}
	}
	return folded(records, 0);
}

/**
 * Records of the scope in use, `inUse`, one between each two of the others, through 100 displacing scopes that each
 * spawn 60 workers (about 10 KiB): each one's growth takes the kept sizes past 16 KiB with the one before it. The scope
 * in use keeps five workers running, its records their turns, and spawns a new one in place of the oldest, killed,
 * every 200th record.
 */
function displacing(inUse: VibeLifecycleScope): object[] {
	const records: object[] = [];
	const live: string[] = [];
	let made = 0;
	let tick = 0;
	const touchInUse = () => {
		tick++;
		if (live.length < 5 || tick % 200 === 0) {
			const id = `InUse${made++}`;
			live.push(id);
			records.push({ ...workerRecords(inUse, id)[0]!, createdAt: tick });
			if (live.length > 5) {
				records.push({
					version: VIBE_LIFECYCLE_VERSION,
					id: live.shift()!,
					...inUse,
					action: "tombstone",
					reason: "explicit-kill",
				});
			}
		} else {
			const id = live[tick % live.length]!;
			records.push({ version: VIBE_LIFECYCLE_VERSION, id, ...inUse, action: "turn-settled", turn: tick });
		}
	};
	for (let scope = 0; scope < 100; scope++) {
		const other = { ownerId: MAIN_AGENT_ID, parentSessionId: `displacing-${scope}` };
		for (let n = 0; n < 60; n++) {
			records.push(workerRecords(other, `D${scope}W${n}`)[0]!);
			touchInUse();
		}
	}
	return records;
}

/** The record of `compaction` built from every entry before it, at its own record's build time. */
function builtAnew(session: SessionManager, compaction: CompactionEntry) {
	const all = session.getEntries();
	const entries = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, resumeLeftOut: _leftOut, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	return buildResumeRecordCandidate({
		sessionId: session.getSessionId(),
		entries,
		path: session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		now: compaction.resume!.builtAt,
		copy: structuredClone,
	})!;
}

describe("a lifecycle state folded on from the record's bound", () => {
	it("equals the build from every entry, encoded, wherever it is exact, and reads as a full read or past the bound", () => {
		const seen = { exact: 0, inexact: 0, droppedBySize: 0, broughtBack: 0, readsEqual: 0, readsPast: 0 };
		for (let seed = 1; seed <= 80; seed++) {
			const next = random(seed * 7919);
			const list = generated(seed, 300 + Math.floor(next() * 900));
			const cuts = [Math.floor(list.length * (0.2 + next() * 0.3)), Math.floor(list.length * (0.6 + next() * 0.3))];
			// The record of the first cut is built from every entry; each later one on the previous record where its
			// state folded on is exact, else from every entry, as `buildResumeRecordCandidate` does.
			let record = stored(fold(vibeLifecycleReducer.init(), list.slice(0, cuts[0])));
			if (record.dropped.length > 0) seen.droppedBySize++;
			for (const [index, cut] of cuts.entries()) {
				const end = cuts[index + 1] ?? list.length;
				const onward = fold(JSON.parse(JSON.stringify(record)), list.slice(cut, end));
				const whole = fold(vibeLifecycleReducer.init(), list.slice(0, end));
				for (const scope of [OWN, FORKED, { ownerId: MAIN_AGENT_ID, parentSessionId: "never" }]) {
					const answer = readOrPast(onward, scope);
					if (answer === "past the bound") seen.readsPast++;
					else {
						expect(answer).toEqual(vibeLifecycleReducer.read(whole, 0, scope));
						seen.readsEqual++;
					}
				}
				if (onward.dropped.length > record.dropped.length) seen.broughtBack++;
				const built = vibeLifecycleReducer.bound!(whole, 0);
				if (vibeLifecycleReducer.exact!(onward)) {
					seen.exact++;
					expect(encodeReducerState(vibeLifecycleReducer.bound!(onward, 0))).toBe(encodeReducerState(built));
					record = JSON.parse(JSON.stringify(vibeLifecycleReducer.bound!(onward, 0)));
				} else {
					seen.inexact++;
					record = JSON.parse(JSON.stringify(built));
				}
				if (record.dropped.length > 0) seen.droppedBySize++;
			}
		}
		// The generator makes each case it checks.
		expect(Object.entries(seen).filter(([, count]) => count === 0)).toEqual([]);
	});

	it("keeps 800 stopped workers of a scope and 5 others within 16 KiB, dropping nothing", () => {
		const records: object[] = [];
		for (let n = 0; n < 805; n++) records.push(...workerRecords(OWN, `Stopped${n}`, n >= 5));
		const state = stored(fold(vibeLifecycleReducer.init(), folded(records, 0)));
		expect(state.dropped).toEqual([]);
		expect(Buffer.byteLength(JSON.stringify(state.scopes))).toBeLessThanOrEqual(16 * 1024);
		const answer = vibeLifecycleReducer.read(state, 0, OWN);
		expect(answer.ids).toHaveLength(805);
		expect(answer.terminal).toHaveLength(800);
		expect(answer.candidates.map(candidate => candidate.spawn.id)).toEqual(
			Array.from({ length: 5 }, (_, n) => `Stopped${n}`),
		);
	});

	it("is not exact once a revoke brings back a stopped worker, and its scope then reads past the bound", () => {
		const base = { version: VIBE_LIFECYCLE_VERSION, id: "Back", ...OWN };
		const record = stored(
			fold(
				vibeLifecycleReducer.init(),
				folded([...workerRecords(OWN, "Back"), { ...base, action: "tombstone", reason: "mode-exit" }], 0),
			),
		);
		expect(record.scopes[0]!.stopped).toEqual([["Back", 3]]);
		const onward = fold(record, folded([{ ...base, action: "tombstone-revoked", reason: "mode-exit" }], 3));
		expect(vibeLifecycleReducer.exact!(onward)).toBe(false);
		expect(readOrPast(onward, OWN)).toBe("past the bound");
	});

	it("builds each of 40 records on the one before across scopes past 16 KiB, a shrink and a regrowth", () => {
		const list = growShrink({ shrink: true, regrow: true });
		const cuts = Array.from({ length: 41 }, (_, index) => Math.floor(((index + 1) * list.length) / 42));
		const steps = chain(list, cuts);
		for (const step of steps) {
			expect(step.exact).toBe(true);
			const [onward, whole] = encodedBoth(step);
			expect(onward).toBe(whole);
			for (const scope of [FORKED, OWN, LATE]) {
				const answer = readOrPast(step.onward, scope);
				if (answer !== "past the bound") expect(answer).toEqual(vibeLifecycleReducer.read(step.whole, 0, scope));
			}
		}
		// The first record holds every scope; the growth dropped the scope touched longest ago, and no other.
		expect(steps[0]!.onward.dropped).toEqual([]);
		expect(steps.at(-1)!.whole.dropped).toEqual([key(FORKED)]);
		expect(readOrPast(steps.at(-1)!.onward, OWN)).not.toBe("past the bound");
		expect(readOrPast(steps.at(-1)!.onward, LATE)).not.toBe("past the bound");
	});

	it("keeps a scope dropped once it passed 16 KiB, though tombstones shrink it after", () => {
		const list = growShrink({ own: 120, shrink: true });
		const steps = chain(list, [10, list.length - 121, list.length]);
		const last = steps.at(-1)!;
		expect(last.exact).toBe(true);
		const [onward, whole] = encodedBoth(last);
		expect(onward).toBe(whole);
		expect(last.whole.dropped).toContain(key(OWN));
		expect(last.whole.scopes.map(scope => scope.parentSessionId)).not.toContain(OWN.parentSessionId);
		expect(readOrPast(last.onward, OWN)).toBe("past the bound");
	});

	it("never drops the scope in use through 100 displacing scopes, each record built on the one before", () => {
		const list = folded(displacing(OWN), 0);
		const cuts = Array.from({ length: 41 }, (_, index) => Math.floor(((index + 1) * list.length) / 42));
		const steps = chain(list, cuts);
		for (const step of steps) {
			expect(step.exact).toBe(true);
			const [onward, whole] = encodedBoth(step);
			expect(onward).toBe(whole);
			expect(step.whole.dropped).not.toContain(key(OWN));
			expect(readOrPast(step.onward, OWN)).toEqual(vibeLifecycleReducer.read(step.whole, 0, OWN));
		}
		// Every displacing scope went but the newest; the scope in use stayed through all of them.
		const { dropped } = fold(vibeLifecycleReducer.init(), list);
		expect(dropped).toHaveLength(99);
		expect(dropped).not.toContain(key({ ownerId: MAIN_AGENT_ID, parentSessionId: "displacing-99" }));
		expect(dropped).not.toContain(key(OWN));
	});

	it("rebuilds from every entry once after a revoke brings back a stopped worker, then on the record before", () => {
		const back = { version: VIBE_LIFECYCLE_VERSION, id: "Back", ...OWN };
		const records: object[] = [...workerRecords(OWN, "Back"), { ...back, action: "tombstone", reason: "mode-exit" }];
		for (let n = 0; n < 5; n++) records.push(...workerRecords(LATE, `Late${n}`));
		records.push({ ...back, action: "tombstone-revoked", reason: "mode-exit" });
		for (let n = 5; n < 15; n++) records.push(...workerRecords(LATE, `Late${n}`));
		const list = folded(records, 0);
		const steps = chain(list, [3, 13, 14, 20, 26, list.length]);
		expect(steps.map(step => step.exact)).toEqual([true, false, true, true, true]);
		expect(readOrPast(steps[1]!.onward, OWN)).toBe("past the bound");
		for (const step of steps.slice(2)) {
			const [onward, whole] = encodedBoth(step);
			expect(onward).toBe(whole);
			expect(readOrPast(step.onward, OWN)).toEqual(vibeLifecycleReducer.read(step.whole, 0, OWN));
		}
		expect(vibeLifecycleReducer.read(steps.at(-1)!.whole, 0, OWN).candidates.map(item => item.spawn.id)).toEqual([
			"Back",
		]);
	});

	it("builds each record of a session on the one before through 30 compactions after a scope passes 16 KiB", () => {
		const session = SessionManager.inMemory();
		const own = { ownerId: MAIN_AGENT_ID, parentSessionId: session.getSessionId() };
		const refused: string[] = [];
		let onRecord = 0;
		const foldAll = sessionReducersModule.foldSessionReducerSteps;
		const spy = spyOn(sessionReducersModule, "foldSessionReducerSteps").mockImplementation(
			function* (entries, onPath, builtAt, base, maxBytes) {
				if (base) onRecord++;
				try {
					return yield* foldAll(entries, onPath, builtAt, base, maxBytes);
				} catch (error) {
					if (error instanceof SessionReducerStateInexact) refused.push(error.reducerId);
					throw error;
				}
			},
		);
		let last: CompactionEntry | undefined;
		try {
			for (let round = 0; round < 30; round++) {
				for (let n = 0; n < 8; n++) {
					for (const record of workerRecords(own, `R${round}W${n}`, round % 4 === 3 && n < 4)) {
						session.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, record);
					}
				}
				const kept = session.appendMessage({ role: "user", content: `round ${round}`, timestamp: Date.now() });
				last = session.getEntry(session.appendCompaction(`round ${round}`, undefined, kept, 10)) as CompactionEntry;
				expect(last.resume).toBeDefined();
			}
		} finally {
			spy.mockRestore();
		}
		expect(onRecord).toBe(29);
		expect(refused.filter(id => id === vibeLifecycleReducer.id)).toEqual([]);
		const state = decodeReducerState(last!.resume!.reducers, vibeLifecycleReducer.id);
		expect(state).toMatchObject({ dropped: [key(own)] });
		expect(state).toEqual(decodeReducerState(builtAnew(session, last!).reducers, vibeLifecycleReducer.id));
	});
});
