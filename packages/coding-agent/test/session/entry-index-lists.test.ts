/**
 * Contract: where a change makes an entry a job frame, the session's tool facts index places the frame at the entry's
 * position in file order; where a change names no entry, its cold-mark index drops the marks of every entry the
 * instance noted, in file order, and of no other. Both hold over generated appends, changes, changes naming no entry,
 * restores, branched sessions and branch switches; over a compaction's cut (a session read from the cut on, then its
 * older entries spliced in front of every entry), a branch switch, a reload, a fork copy, a fork from the file, a
 * rolled-back batch, another writer's line spliced in before an append, and an instance that fresh ones replaced over
 * a list grown past what it noted. The same indexes made over a stale list, over the list the session holds when they
 * are read, over the active branch, or over more entries than they noted answer otherwise there. For a branch of
 * 120,000 entries the two hold less than 4 bytes an entry.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import { heapStats } from "bun:jsc";
import * as fs from "node:fs";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import * as coldEntries from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { type ColdMarkChanges, coldMarkChanges } from "@oh-my-pi/pi-coding-agent/session/cold-mark-changes";
import {
	readToolExecutionStart,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	ToolFactsIndex,
	toolFactsIndex,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	registerSessionEntryIndex,
	type SessionEntryIndexHooks,
	type SessionEntryIndexKind,
} from "@oh-my-pi/pi-coding-agent/session/session-entry-indexes";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	JOB_RESULT_CUSTOM_TYPE,
	type JobResultData,
	jobResultOf,
} from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "../helpers/agent-session-9";
import { collectGarbage } from "../helpers/heap-snapshot";

const T0 = Date.parse("2026-12-01T08:00:00.000Z");
/** The custom type of an entry no index records a fact of: what a change turns into a job frame. */
const STEP = "test.entry-index-lists.step";
const CALLS = ["c0", "c1", "c2", "c3"];
/** Entries of the branch whose indexes' bytes are counted. */
const LONG = 120_000;
/**
 * The bytes for each entry the two indexes the appends fed may hold. An index that keeps an array of a slot per entry
 * holds 8 bytes an entry or more. A count holds what it counts alive through its collections ({@link held}), and the
 * count after a release waits until weak references show the released targets gone. The control counts one array of a
 * slot per entry by the same protocol and must find more than 6 bytes an entry, 8 less the collections' noise: above
 * this bound, so either index keeping such an array fails it.
 */
const BYTES_PER_ENTRY = 4;
let clock = 0;

function prompt(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: T0 + clock++ };
}

function call(id: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "bash", arguments: { command: `run ${id}` } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: T0 + clock++,
	};
}

function reply(text: string): AssistantMessage {
	return { ...call("none"), content: [{ type: "text", text }], stopReason: "stop" };
}

function result(id: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: "started" }],
		isError: false,
		timestamp: T0 + clock++,
	};
}

function frameData(id: string, text: string) {
	return {
		toolCallId: id,
		toolName: "bash",
		result: { content: [{ type: "text", text }], details: {}, isError: false },
	};
}

function step(manager: SessionManager): string {
	return manager.appendCustomEntry(STEP, { n: clock++ });
}

function start(manager: SessionManager, id: string): string {
	return manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: id,
		toolName: "bash",
		startedAt: new Date(T0 + clock++ * 1_000).toISOString(),
	});
}

function frame(manager: SessionManager, id: string, text: string): string {
	return manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, frameData(id, text));
}

/** One round: a prompt, a reply calling `id`, its start marker, its result. */
function round(manager: SessionManager, id: string): void {
	manager.appendMessage(prompt(`run ${id}`));
	manager.appendMessage(call(id));
	start(manager, id);
	manager.appendMessage(result(id));
}

/** Step entry `id` turned in place into a job frame of call `callId`, announced as a change that names it. */
function becomesFrame(manager: SessionManager, id: string, callId: string): void {
	manager.updateEntryBody(id, entry => {
		Object.assign(entry, { customType: JOB_RESULT_CUSTOM_TYPE, data: frameData(callId, `${callId} from ${id}`) });
	});
}

/** Pseudo-random numbers in [0, 1) from `seed` (mulberry32): a failing sequence replays from its seed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The calls `dropChangedColdMarks` takes while a test of the equivalence runs; what a cold-mark index dropped. */
let drops: Mock<typeof coldEntries.dropChangedColdMarks> | undefined;
/** Whether a test of the equivalence runs: outside one, the mirror each session makes keeps nothing. */
let active = false;
/** The session the controls that read a live list read. */
let live: SessionManager | undefined;
/** The list a test pinned before a step that replaces the session's list. */
let pinned: readonly SessionEntry[] | undefined;
/** Where the session is: the step since the last check. */
let where = "";
/** Each drop list of the session's cold-mark index that differed from the reference's. */
const mismatches: string[] = [];
/** The controls that answered otherwise than the reference, each with where it first did. */
const diverged = new Map<string, string>();

const serials = new WeakMap<object, number>();
let nextSerial = 0;

/** A number for `entry` itself, so drop lists compare by identity. */
function serialOf(entry: object): number {
	let serial = serials.get(entry);
	if (serial === undefined) {
		serial = nextSerial++;
		serials.set(entry, serial);
	}
	return serial;
}

/** The entries dropped since the log was last cleared, by identity. */
function dropped(): number[] {
	return (drops?.mock.calls ?? []).map(([entry]) => serialOf(entry));
}

function diverge(name: string, at: string): void {
	if (!diverged.has(name)) diverged.set(name, at);
}

/** Runs `read` on control `name`; a throw is an answer other than the reference's. Whether it returned. */
function guarded(name: string, read: () => void): boolean {
	try {
		read();
		return true;
	} catch {
		diverge(name, `${where}: threw`);
		return false;
	}
}

/** A list read anew from `current()` at each read, as an index that held no list of its own would read one. */
function liveList(current: () => readonly SessionEntry[]): readonly SessionEntry[] {
	return new Proxy<SessionEntry[]>([], {
		get: (_target, key) => Reflect.get(current(), key),
		has: (_target, key) => Reflect.has(current(), key),
	});
}

/** The lists the controls are made over in place of the list the session makes its indexes over. */
const CONTROL_LISTS: Readonly<Record<string, (entries: readonly SessionEntry[]) => readonly SessionEntry[]>> = {
	/** The list pinned before a step that replaced it, which the indexes made after the step read as before. */
	stale: entries => pinned ?? entries,
	/** The list the session holds when the index reads it, not the one the index was made over. */
	current: () => liveList(() => live!.getEntriesView()),
	/** The session's active branch, in branch order, not its entries in file order. */
	branch: () => liveList(() => live!.getLoadedBranch()),
};

interface JobFact {
	readonly id: string;
	readonly position: number;
	readonly value: JobResultData;
}

/**
 * The answers the two indexes must give, from every entry noted kept at its position in an array: each call's job
 * frames in file order, the calls a start marker with a time named, and the entries an unknown change drops the marks
 * of.
 */
class ReferenceAnswers {
	readonly noted: SessionEntry[] = [];
	readonly #jobs = new Map<string, JobFact[]>();
	readonly #frames = new Map<SessionEntry, JobFact>();
	readonly #started = new Set<string>();

	note(entry: SessionEntry, position: number): void {
		this.noted[position] = entry;
		this.#noteStart(entry);
		const value = jobResultOf(entry);
		if (value) this.#keep(entry, position, value);
	}

	changed(entry: SessionEntry): void {
		this.#noteStart(entry);
		const held = this.#frames.get(entry);
		if (held) {
			const facts = this.#jobs.get(held.id)!;
			facts.splice(facts.indexOf(held), 1);
			if (facts.length === 0) this.#jobs.delete(held.id);
			this.#frames.delete(entry);
		}
		const value = jobResultOf(entry);
		if (!value) return;
		const position = held?.position ?? this.noted.lastIndexOf(entry);
		if (position !== -1) this.#keep(entry, position, value);
	}

	job(id: string, from?: number): JobResultData | undefined {
		const newest = this.#jobs.get(id)?.at(-1);
		return newest && (from === undefined || newest.position >= from) ? newest.value : undefined;
	}

	started(id: string): boolean {
		return this.#started.has(id);
	}

	#keep(entry: SessionEntry, position: number, value: JobResultData): void {
		const fact = { id: value.toolCallId, position, value };
		let facts = this.#jobs.get(fact.id);
		if (!facts) this.#jobs.set(fact.id, (facts = []));
		let at = facts.length;
		while (at > 0 && facts[at - 1]!.position > position) at--;
		facts.splice(at, 0, fact);
		this.#frames.set(entry, fact);
	}

	#noteStart(entry: SessionEntry): void {
		const marker = readToolExecutionStart(entry);
		if (marker && Number.isFinite(Date.parse(marker.startedAt))) this.#started.add(marker.toolCallId);
	}
}

interface Control {
	readonly name: string;
	readonly facts: ToolFactsIndex;
	readonly marks: ColdMarkChanges;
}

/**
 * Made by each session beside its own indexes and fed what they are fed: the reference answers, and the session's tool
 * facts and cold-mark indexes made over each control's list. At an unknown change it holds what the session's own
 * cold-mark index dropped just before it, as the session calls the indexes in the order their kinds registered, to
 * the reference's.
 */
class Mirror implements SessionEntryIndexHooks {
	readonly reference = new ReferenceAnswers();
	readonly controls: Control[] = [];
	readonly #active = active;

	constructor(entries: readonly SessionEntry[]) {
		if (!this.#active) return;
		for (const [name, listOf] of Object.entries(CONTROL_LISTS)) {
			const list = listOf(entries);
			this.controls.push({ name, facts: toolFactsIndex.create(list), marks: coldMarkChanges.create(list) });
		}
	}

	note(entry: SessionEntry, position: number): void {
		if (!this.#active) return;
		this.reference.note(entry, position);
		for (const control of this.controls) {
			guarded(control.name, () => {
				control.facts.note(entry, position);
				control.marks.note(entry, position);
			});
		}
		drops?.mockClear();
	}

	changed(entry: SessionEntry): void {
		if (!this.#active) return;
		this.reference.changed(entry);
		for (const control of this.controls) {
			guarded(control.name, () => {
				control.facts.changed(entry);
				control.marks.changed(entry);
			});
		}
		drops?.mockClear();
	}

	unknownChange(): void {
		if (!this.#active) return;
		const expected = this.reference.noted.filter(Boolean).map(serialOf);
		const own = dropped();
		if (!Bun.deepEquals(own, expected)) {
			mismatches.push(`${where}: the session's cold-mark index dropped [${own}], the reference [${expected}]`);
		}
		for (const control of this.controls) {
			drops?.mockClear();
			if (guarded(control.name, () => control.marks.unknownChange()) && !Bun.deepEquals(dropped(), expected)) {
				diverge(control.name, `${where}: cold marks`);
			}
		}
		drops?.mockClear();
	}
}

const mirror: SessionEntryIndexKind<Mirror> = {
	id: "test.entry-index-lists.mirror",
	create: entries => new Mirror(entries),
};
registerSessionEntryIndex(mirror);

interface Facts {
	job(id: string, from?: number): JobResultData | undefined;
	started(id: string): boolean;
}

/** The call ids the entries' job frames and start markers name, and {@link CALLS}. */
function callIdsOf(entries: readonly SessionEntry[]): string[] {
	const ids = new Set(CALLS);
	for (const entry of entries) {
		const id = jobResultOf(entry)?.toolCallId ?? readToolExecutionStart(entry)?.toolCallId;
		if (id !== undefined) ids.add(id);
	}
	return [...ids];
}

/**
 * For each of `ids`: its newest job frame, how far into the file it reaches (`job(id, from)` answers for each `from`
 * below that, so it is the frame's position plus one), and whether it started.
 */
function factsOf(index: Facts, ids: readonly string[], length: number): unknown[] {
	return ids.map(id => {
		let reach = 0;
		while (reach <= length && index.job(id, reach) !== undefined) reach++;
		return [id, index.job(id) ?? null, reach, index.started(id)];
	});
}

/**
 * Holds what the session's tool facts index answers, and every drop list of its cold-mark index since the last check,
 * to the reference's after step `label`, and notes each control whose tool facts answer otherwise.
 */
function check(manager: SessionManager, label: string): void {
	const { reference, controls } = manager.entryIndex(mirror);
	const ids = callIdsOf(reference.noted);
	const length = reference.noted.length;
	const expected = factsOf(reference, ids, length);
	const facts = factsOf(manager.entryIndex(toolFactsIndex), ids, length);
	expect({ label, facts, mismatches }).toEqual({ label, facts: expected, mismatches: [] });
	for (const control of controls) {
		if (!Bun.deepEquals(factsOf(control.facts, ids, length), expected)) diverge(control.name, label);
	}
	where = `since ${label}`;
}

async function settledBytes(): Promise<number> {
	await collectGarbage();
	return heapStats().heapSize;
}

/**
 * What a count of the heap holds alive through the collections before it. A module binding stays rooted across every
 * await; a local the test no longer reads need not, as the engine saves across a suspension only the locals read
 * after it.
 */
const held: {
	manager?: SessionManager;
	indexes?: readonly SessionEntryIndexHooks[];
	copy?: readonly SessionEntry[];
} = {};

/**
 * Full collections until every target of `refs` is gone, at most 20; whether they all went. Each round starts in a
 * fresh task ({@link collectGarbage}): a target a round finds alive stays alive to the end of the task that read it.
 */
async function collected(refs: readonly WeakRef<object>[]): Promise<boolean> {
	for (let round = 0; round < 20; round++) {
		await collectGarbage(1);
		if (refs.every(ref => ref.deref() === undefined)) return true;
	}
	return false;
}

/**
 * An array of a slot per entry of `entries`, built by appends as an index keeping one would, held in `held.copy`. Built
 * in a call that returns only a weak reference, so once `held` lets go nothing else holds it.
 */
function holdCopyOf(entries: readonly SessionEntry[]): WeakRef<object> {
	const copy: SessionEntry[] = [];
	for (let position = 0; position < entries.length; position++) copy[position] = entries[position]!;
	held.copy = copy;
	return new WeakRef(copy);
}

/** The session's tool facts and cold-mark indexes, held in `held.indexes`; weak references to them, as for a copy. */
function holdIndexesOf(manager: SessionManager): WeakRef<object>[] {
	const indexes = [manager.entryIndex(toolFactsIndex), manager.entryIndex(coldMarkChanges)];
	held.indexes = indexes;
	return indexes.map(index => new WeakRef(index));
}

describe("the tool facts and cold-mark indexes over the session's own entry list", () => {
	beforeEach(() => {
		active = true;
		drops = spyOn(coldEntries, "dropChangedColdMarks");
		mismatches.length = 0;
		diverged.clear();
		live = undefined;
		pinned = undefined;
		where = "";
	});

	afterEach(() => {
		drops?.mockRestore();
		drops = undefined;
		active = false;
		live = undefined;
		pinned = undefined;
	});

	// A frame at another position would be the newest of its call when it is not, or the reverse, and reach a replay
	// from a place it should not; marks dropped from other entries would leave stale ones answering for a changed entry.
	it("answer as the reference over generated appends, frames a change makes, unknown changes, restores, branched sessions and branch switches", () => {
		for (let seed = 1; seed <= 16; seed++) {
			const rand = random(seed);
			const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
			const manager = SessionManager.inMemory(process.cwd());
			live = manager;
			const steps: string[] = [];
			for (let op = 0; op < 48; op++) {
				const roll = rand();
				const present = steps.filter(id => manager.getEntry(id) !== undefined);
				let label: string;
				if (roll < 0.3 || present.length === 0) {
					steps.push(step(manager));
					label = "a step appended";
				} else if (roll < 0.4) {
					start(manager, pick(CALLS));
					label = "a start marker appended";
				} else if (roll < 0.5) {
					frame(manager, pick(CALLS), `frame ${op}`);
					label = "a job frame appended";
				} else if (roll < 0.65) {
					becomesFrame(manager, pick(present), pick(CALLS));
					label = "a step became a job frame";
				} else if (roll < 0.75) {
					Object.assign(manager.getEntry(pick(present))!, {
						customType: JOB_RESULT_CUSTOM_TYPE,
						data: frameData(pick(CALLS), `written at ${op}`),
					});
					manager.notifyBodyMutated();
					label = "a step written into a job frame, then a change naming no entry";
				} else if (roll < 0.83) {
					manager.restoreState(manager.captureState());
					label = "a captured state restored";
				} else if (roll < 0.92) {
					manager.branch(pick(manager.getEntries()).id);
					label = "a branch switch";
				} else {
					manager.createBranchedSession(pick(manager.getEntries()).id);
					label = "a branched session";
				}
				check(manager, `seed ${seed}, op ${op}: ${label}`);
			}
		}
	});

	it("answer as the reference over a compaction's cut: a session read from the cut on, then its older entries spliced in front", async () => {
		using dir = TempDir.createSync("@omp-entry-index-lists-");
		const writer = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live = writer;
		const file = writer.getSessionFile()!;
		const later: string[] = [];
		try {
			// More than twice a resume's first window of 512 KiB lies before the cut, so a resume reads from the cut on.
			for (let n = 0; n < 300; n++) {
				const filler = `${n} ${"x".repeat(3_800)}`;
				writer.appendMessage(n % 2 === 0 ? prompt(filler) : reply(filler));
			}
			let kept = "";
			for (let n = 0; n < 12; n++) {
				const id = CALLS[n % CALLS.length]!;
				const opening = writer.appendMessage(prompt(`run ${id}`));
				if (n === 8) kept = opening;
				writer.appendMessage(call(id));
				start(writer, id);
				writer.appendMessage(result(id));
				const appended = step(writer);
				if (n >= 8) later.push(appended);
				if (n % 3 === 0) frame(writer, id, `built ${n}`);
			}
			await writer.flush();
			writer.appendCompaction("summary so far", undefined, kept, 40_000);
			await writer.flush();
			check(writer, "compacted");
		} finally {
			await writer.close();
		}

		const reader = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live = reader;
		try {
			// The list holds the entries from the cut on: those before it are not in it.
			expect(reader.isHistoryLoaded()).toBe(false);
			check(reader, "read from the cut on");
			becomesFrame(reader, later[0]!, "c1");
			check(reader, "read from the cut on, a step after the cut became a job frame");
			pinned = reader.getEntriesView();
			await reader.loadHistory();
			expect(reader.isHistoryLoaded()).toBe(true);
			check(reader, "the entries before the cut spliced in front, moving every entry");
			becomesFrame(reader, later[1]!, "c2");
			check(reader, "after the splice, a step became the newest job frame");
			reader.notifyBodyMutated();
			check(reader, "after the splice, a change naming no entry");
		} finally {
			await reader.close();
		}
		// Over the list read from the cut, an entry is found where it lay before every entry moved.
		expect(diverged.has("stale")).toBe(true);
	});

	it("answer as the reference over a branch switch, where entries keep their places in file order", () => {
		const manager = SessionManager.inMemory(process.cwd());
		live = manager;
		round(manager, "c0");
		const fork = step(manager);
		const left = [step(manager), step(manager)];
		frame(manager, "c1", "c1 on the branch left");
		manager.branch(fork);
		check(manager, "switched back to the fork");
		const taken = [step(manager), step(manager)];
		frame(manager, "c1", "c1 on the branch taken");
		check(manager, "appended on the branch taken");
		becomesFrame(manager, left[1]!, "c2");
		check(manager, "a step on the branch left became a job frame");
		becomesFrame(manager, taken[0]!, "c1");
		check(manager, "a step on the branch taken became an older job frame");
		manager.notifyBodyMutated();
		check(manager, "a change naming no entry after the branch switch");
		// Read in branch order, an entry the branch left has no place, and the entries after the fork other places.
		expect([...diverged.keys()]).toEqual(["branch"]);
	});

	it("answer as the reference over a reload, which holds new entries at the places of the old", async () => {
		using dir = TempDir.createSync("@omp-entry-index-lists-");
		const writer = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live = writer;
		const file = writer.getSessionFile()!;
		round(writer, "c0");
		const first = step(writer);
		frame(writer, "c0", "c0's output");
		const second = step(writer);
		round(writer, "c1");
		try {
			await writer.flush();
			check(writer, "written");
		} finally {
			await writer.close();
		}
		pinned = writer.getEntriesView();

		const reader = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live = reader;
		try {
			check(reader, "read again");
			becomesFrame(reader, second, "c0");
			check(reader, "after the reload, a step became the newest job frame");
			becomesFrame(reader, first, "c1");
			check(reader, "after the reload, a step became a job frame");
			reader.notifyBodyMutated();
			check(reader, "after the reload, a change naming no entry");
		} finally {
			await reader.close();
		}
		// Over the list before the reload, the entries read again have no place.
		expect(diverged.has("stale")).toBe(true);
	});

	it("answer as the reference over a fork copy, a fork from the file and a branched session", async () => {
		using dir = TempDir.createSync("@omp-entry-index-lists-");
		const source = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live = source;
		const file = source.getSessionFile()!;
		const forks: SessionManager[] = [];
		try {
			round(source, "c0");
			const first = step(source);
			frame(source, "c0", "c0's output");
			const second = step(source);
			round(source, "c1");
			await source.flush();
			check(source, "the source");

			pinned = source.getEntriesView();
			const copy = await source.persistCopy(
				{ sessionDir: dir.join("copies"), suppressBreadcrumb: true },
				new FileSessionStorage(),
			);
			forks.push(copy);
			live = copy;
			check(copy, "a fork copy");
			becomesFrame(copy, second, "c0");
			check(copy, "in the fork copy, a step became the newest job frame");
			copy.notifyBodyMutated();
			check(copy, "in the fork copy, a change naming no entry");
			// Over the source's list, the copied entries have no place.
			expect(diverged.has("stale")).toBe(true);

			diverged.clear();
			live = source;
			const fork = await SessionManager.forkFrom(file, dir.path(), dir.join("forks"), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			forks.push(fork);
			live = fork;
			check(fork, "a fork from the file");
			becomesFrame(fork, first, "c1");
			check(fork, "in the fork from the file, a step became a job frame");
			expect(diverged.has("stale")).toBe(true);
		} finally {
			for (const fork of forks) await fork.close();
			await source.close();
		}

		diverged.clear();
		pinned = undefined;
		const tree = SessionManager.inMemory(process.cwd());
		live = tree;
		round(tree, "c0");
		const forkPoint = step(tree);
		step(tree);
		step(tree);
		frame(tree, "c2", "c2 on the branch left");
		tree.branch(forkPoint);
		const taken = step(tree);
		const leaf = step(tree);
		check(tree, "the tree");
		pinned = tree.getEntriesView();
		tree.createBranchedSession(leaf);
		check(tree, "a branched session of the branch taken");
		becomesFrame(tree, taken, "c2");
		check(tree, "in the branched session, a step became a job frame");
		// Over the tree's list, a kept entry lies after the entries the branched session left out.
		expect(diverged.has("stale")).toBe(true);
	});

	it("answer as the reference over a rolled-back batch, after which appends take the places its entries held", async () => {
		using dir = TempDir.createSync("@omp-entry-index-lists-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live = manager;
		try {
			round(manager, "c0");
			step(manager);
			frame(manager, "c0", "c0's output");
			await manager.flush();
			check(manager, "before the batch");
			pinned = manager.getEntriesView();
			const staged: string[] = [];
			const refused = manager.appendEntriesAtomically(() => {
				staged.push(step(manager), frame(manager, "c1", "staged"));
				throw new Error("refused batch");
			});
			await expect(refused).rejects.toThrow("refused batch");
			expect(staged.map(id => manager.getEntry(id))).toEqual([undefined, undefined]);
			check(manager, "the batch rolled back");
			const after = step(manager);
			check(manager, "a step appended after the rollback");
			becomesFrame(manager, after, "c0");
			check(manager, "the step appended after the rollback became the newest job frame");
			manager.notifyBodyMutated();
			check(manager, "after the rollback, a change naming no entry");
		} finally {
			await manager.close();
		}
		// Over the list before the rollback, the place of the step appended after it holds a staged entry.
		expect(diverged.has("stale")).toBe(true);
	});

	it("answer as the reference over another writer's line spliced in before an append, heard after the list moved", async () => {
		using dir = TempDir.createSync("@omp-entry-index-lists-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live = manager;
		try {
			round(manager, "c0");
			step(manager);
			frame(manager, "c0", "c0's output");
			await manager.flush();
			check(manager, "flushed");
			const theirs = {
				type: "custom",
				customType: JOB_RESULT_CUSTOM_TYPE,
				id: "otherwriter",
				parentId: manager.getLeafId(),
				timestamp: new Date(T0 + clock++ * 1_000).toISOString(),
				data: frameData("c1", "another writer's output"),
			};
			fs.appendFileSync(manager.getSessionFile()!, `${JSON.stringify(theirs)}\n`);
			// The next append finds the line past what this manager wrote and splices it in before the append.
			const next = step(manager);
			await manager.flush();
			const ids = manager.getEntries().map(entry => entry.id);
			expect(ids.indexOf("otherwriter")).toBe(ids.indexOf(next) - 1);
			check(manager, "another writer's line spliced in before an append");
			becomesFrame(manager, next, "c1");
			check(manager, "the append the splice moved became the newest job frame");
		} finally {
			await manager.close();
		}
		// The session tells its indexes of the splice once its list holds the other writer's entry where the append lay.
		expect(diverged.has("current")).toBe(true);
	});

	it("answer as the reference for an instance fresh ones replaced, over its list grown past what it noted", () => {
		const manager = SessionManager.inMemory(process.cwd());
		live = manager;
		round(manager, "c0");
		const early = step(manager);
		frame(manager, "c0", "c0's output");
		const replaced = {
			facts: manager.entryIndex(toolFactsIndex),
			marks: manager.entryIndex(coldMarkChanges),
			reference: manager.entryIndex(mirror).reference,
		};
		// Fresh instances over the same list replace these, and the next append is theirs alone.
		manager.notifyBodyMutated();
		expect(manager.entryIndex(toolFactsIndex)).not.toBe(replaced.facts);
		check(manager, "fresh instances over the same list");
		const grown = step(manager);
		const list = manager.getEntriesView();
		for (const [id, callId] of [
			[early, "c1"],
			[grown, "c0"],
		] as const) {
			const entry = manager.getEntry(id)!;
			Object.assign(entry, {
				customType: JOB_RESULT_CUSTOM_TYPE,
				data: frameData(callId, `${callId} from ${id}`),
			});
			replaced.facts.changed(entry);
			replaced.reference.changed(entry);
		}
		const ids = callIdsOf(list);
		const expected = factsOf(replaced.reference, ids, list.length);
		expect(factsOf(replaced.facts, ids, list.length)).toEqual(expected);
		drops!.mockClear();
		replaced.marks.unknownChange();
		const expectedDrops = replaced.reference.noted.map(serialOf);
		expect(dropped()).toEqual(expectedDrops);

		// Indexes that took the whole list for what they noted place the grown entry and drop its marks.
		const whole = ToolFactsIndex.of(list);
		expect(factsOf(whole, ids, list.length)).not.toEqual(expected);
		const wholeMarks = coldMarkChanges.create(list);
		list.forEach((entry, position) => wholeMarks.note(entry, position));
		drops!.mockClear();
		wholeMarks.unknownChange();
		expect(dropped()).not.toEqual(expectedDrops);
	});
});

describe("the bytes the tool facts and cold-mark indexes hold", () => {
	afterEach(() => {
		held.manager = undefined;
		held.indexes = undefined;
		held.copy = undefined;
	});

	// Every full collection scans each slot of a per-entry array: on a long session, at each one a compaction forces.
	it("hold no slot per entry for a branch of 120,000 entries the session appended", async () => {
		const manager = SessionManager.inMemory(process.cwd());
		held.manager = manager;
		for (let n = 0; n < LONG; n++) manager.appendCustomEntry(STEP);
		expect(manager.getLoadedBranch().length).toBe(LONG);

		// The control comes first, so it holds where the bound below fails: the counts see one array of a slot per entry.
		const copy = holdCopyOf(manager.getEntriesView());
		const withCopy = await settledBytes();
		held.copy = undefined;
		expect(await collected([copy])).toBe(true);
		const withoutCopy = await settledBytes();
		expect((withCopy - withoutCopy) / LONG).toBeGreaterThan(6);

		// The instances the appends fed. A change naming no entry replaces them, and then only `held` holds them.
		const indexes = holdIndexesOf(manager);
		manager.notifyBodyMutated();
		expect(held.indexes?.includes(manager.entryIndex(toolFactsIndex))).toBe(false);
		expect(held.indexes?.includes(manager.entryIndex(coldMarkChanges))).toBe(false);
		const holding = await settledBytes();
		held.indexes = undefined;
		expect(await collected(indexes)).toBe(true);
		const released = await settledBytes();
		expect((holding - released) / LONG).toBeLessThan(BYTES_PER_ENTRY);
	}, 120_000);
});
