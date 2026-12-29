/**
 * `core.last-message` read from a partial manager's resume record, against the whole-branch walk it replaced
 * (`branchEndsOnTurn`, copied below), on the whole branch of a full manager given the same appends.
 *
 * Boundaries the release-readers cases do not reach: tool results and non-transcript entries after the turn, every
 * kind of cut a public compaction can have (at the turn, at the newest entry, at a custom entry, at a hidden message,
 * before the turn), a compaction that is appended on a partial manager whose record is itself built on the opening
 * compaction's, a reopen of the stored file that reads the new record, and a leaf that moves (branch, then append)
 * between reads of the same reducer.
 */
import { afterAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type LastMessage,
	lastMessageOf,
	lastMessageReducer,
	sessionMessagePersistenceKey,
} from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	assistant,
	deterministic,
	FIXED_NOW,
	FullReadStorage,
	REOPEN_IDS,
	toolResult,
	user,
} from "./resume-tail-fixture";
import { countSuffixReads, readFromCutInThisCase } from "../helpers/read-from-cut";

// Cases here that open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, turn
// it on for themselves (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does.

const KiB = 1024;

/** `branchEndsOnTurn` as it was before `core.last-message`, verbatim (the whole-branch walk the reducer replaced). */
function oldBranchEndsOnTurn(
	branch: readonly SessionEntry[],
	entryId: string | undefined,
	persistenceKey: string,
): boolean {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (!isTranscriptEntry(entry) || (entry.type === "message" && entry.message.role === "toolResult")) continue;
		if (entry.type !== "message" || entry.message.role !== "assistant") return false;
		return entry.id === entryId || sessionMessagePersistenceKey(entry.message) === persistenceKey;
	}
	return false;
}

/** `endsOnTurn` of `turn-recovery.ts`, verbatim (it is not exported). */
function newEndsOnTurn(last: LastMessage | undefined, entryId: string | undefined, persistenceKey: string): boolean {
	return last?.assistantKey !== undefined && (last.entryId === entryId || last.assistantKey === persistenceKey);
}

/** A reply of its own timestamp and response id, so no two replies share a persistence key. */
function reply(text: string, n: number): AssistantMessage {
	return { ...assistant(text, "anthropic"), timestamp: FIXED_NOW + n, responseId: `resp-${n}` };
}

function result(n: number) {
	return { ...toolResult("probe", undefined), toolCallId: `call-${n}`, timestamp: FIXED_NOW + 100 + n };
}

interface Fixture {
	dir: string;
	file: string;
	bytes: Uint8Array<ArrayBuffer>;
}

/** A compacted session of about 1.2 MB (a resume reads such a session from its newest compaction's cut on). */
async function baseFixture(dir: string): Promise<Fixture> {
	const undo = deterministic();
	try {
		const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		manager.appendModelChange("anthropic/claude-opus-5-5");
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const storage = new FileSessionStorage();
		const until = storage.statSync(file).size + 1200 * KiB;
		const ids: string[] = [];
		for (let n = 0; storage.statSync(file).size < until; n++) {
			const text = `message ${n} `.repeat(320);
			ids.push(manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")));
		}
		manager.appendCompaction("summary", undefined, ids.at(-25)!, 1000);
		manager.appendMessage(user("an earlier request"));
		manager.appendMessage(reply("an earlier answer", 1));
		await manager.close();
		return { dir, file, bytes: await Bun.file(file).bytes() };
	} finally {
		undo();
	}
}

/** What one read of the reducer decides for each target, and which entry it names as the branch's last message. */
interface Observed {
	/** Whether the manager held every entry when it was read. */
	loaded: boolean;
	last: string | undefined;
	decisions: Record<string, boolean>;
}

type Names = Map<string, string>;

const FAKE_KEY = "assistant:0:anthropic:claude-opus-5-5::stop";

interface Target {
	name: string;
	id: string | undefined;
	key: string;
}

/**
 * The decisions asked for T, the earlier answer P (by id and key, and T by key alone) and an entry the session never
 * stored: taken while the manager still holds the entries, since a reopened partial manager does not hold T.
 */
function targetsOf(manager: SessionManager, names: Names): Target[] {
	const keyOf = (label: string) => {
		const id = [...names].find(([, value]) => value === label)![0];
		const entry = manager.getEntry(id);
		if (entry?.type !== "message") throw new Error(`No message entry ${label}`);
		return { id, key: sessionMessagePersistenceKey(entry.message)! };
	};
	const t = keyOf("T");
	const p = keyOf("P");
	return [
		{ name: "T by id and key", id: t.id, key: t.key },
		{ name: "T by key alone", id: undefined, key: t.key },
		{ name: "P by id and key", id: p.id, key: p.key },
		{ name: "never stored", id: "no-such-entry", key: FAKE_KEY },
	];
}

/** The reducer's read of a partial manager, the whole-branch walk of one that holds every entry. */
function observe(
	manager: SessionManager,
	names: Names,
	targets: readonly Target[],
	algorithm: "reducer-or-walk" | "old",
): Observed {
	const loaded = manager.isHistoryLoaded();
	let last: LastMessage | undefined;
	let decide: (id: string | undefined, key: string) => boolean;
	if (algorithm === "old") {
		const branch = manager.getBranchView();
		for (let index = branch.length - 1; index >= 0 && !last; index--) last = lastMessageOf(branch[index]!);
		decide = (id, key) => oldBranchEndsOnTurn(branch, id, key);
	} else if (!loaded) {
		last = manager.readReducer(lastMessageReducer);
		decide = (id, key) => newEndsOnTurn(last, id, key);
	} else {
		const branch = manager.getBranchView();
		for (let index = branch.length - 1; index >= 0 && !last; index--) last = lastMessageOf(branch[index]!);
		decide = (id, key) => newEndsOnTurn(last, id, key);
	}
	return {
		loaded,
		last: last ? (names.get(last.entryId) ?? `unnamed:${last.entryId}`) : undefined,
		decisions: Object.fromEntries(targets.map(target => [target.name, decide(target.id, target.key)])),
	};
}

type Name = (label: string, id: string) => string;
type IdOf = (label: string) => string;

/** A step of a scenario: appends to a manager, naming the entries it makes, and may ask for a read after it. */
interface Step {
	label: string;
	run(manager: SessionManager, name: Name, id: IdOf): void;
	read?: true;
}

/** The scenario's reads on a partial manager and on a full one, and of the stored file reopened after it. */
interface Outcome {
	reads: { label: string; partial: Observed; full: Observed; fullOld: Observed }[];
	reopened: { partial: Observed; full: Observed };
	fences: number;
}

async function openManager(f: Fixture, storage: SessionStorage): Promise<SessionManager> {
	await Bun.write(f.file, f.bytes);
	return SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
}

/** `steps` on a manager over the fixture opened from `storage`: its observations after each `read` step. */
async function play(
	f: Fixture,
	storage: SessionStorage,
	steps: readonly Step[],
): Promise<{
	reads: { label: string; observed: Observed; old: Observed | undefined }[];
	names: Names;
	targets: Target[];
}> {
	const undo = deterministic(REOPEN_IDS);
	const manager = await openManager(f, storage);
	const names: Names = new Map();
	const ids = new Map<string, string>();
	const name = (label: string, id: string) => {
		names.set(id, label);
		ids.set(label, id);
		return id;
	};
	const idOf = (label: string) => ids.get(label)!;
	try {
		name("P", manager.getLeafId()!);
		const reads: { label: string; observed: Observed; old: Observed | undefined }[] = [];
		let targets: Target[] | undefined;
		for (const step of steps) {
			step.run(manager, name, idOf);
			targets ??= targetsOf(manager, names);
			if (step.read) {
				reads.push({
					label: step.label,
					observed: observe(manager, names, targets, "reducer-or-walk"),
					old: manager.isHistoryLoaded() ? observe(manager, names, targets, "old") : undefined,
				});
			}
		}
		await manager.close();
		return { reads, names, targets: targets! };
	} finally {
		undo();
	}
}

/** The whole scenario: partial manager, full manager, and the stored file reopened from each kind of storage. */
async function scenario(f: Fixture, steps: readonly Step[]): Promise<Outcome> {
	const fencesBefore = SessionManager.historyFenceHits.total;
	const partial = await play(f, new FileSessionStorage(), steps);
	const fences = SessionManager.historyFenceHits.total - fencesBefore;
	const partialFile = await Bun.file(f.file).bytes();
	const reopen = async (storage: SessionStorage, names: Names, targets: readonly Target[]) => {
		await Bun.write(f.file, partialFile);
		const undo = deterministic(REOPEN_IDS * 2);
		const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
		try {
			return {
				observed: observe(manager, names, targets, "reducer-or-walk"),
				old: manager.isHistoryLoaded() ? observe(manager, names, targets, "old") : undefined,
			};
		} finally {
			await manager.close();
			undo();
		}
	};
	const reopenedPartial = await reopen(new FileSessionStorage(), partial.names, partial.targets);
	const reopenedFull = await reopen(new FullReadStorage(), partial.names, partial.targets);
	const full = await play(f, new FullReadStorage(), steps);
	return {
		reads: partial.reads.map((read, index) => ({
			label: read.label,
			partial: read.observed,
			full: full.reads[index]!.observed,
			fullOld: full.reads[index]!.old!,
		})),
		reopened: { partial: reopenedPartial.observed, full: reopenedFull.old ?? reopenedFull.observed },
		fences,
	};
}

/** What the turn is followed by. */
const TAILS: Record<string, (manager: SessionManager, name: Name, id: IdOf) => void> = {
	nothing: () => {},
	"a tool result": (m, name) => void name("E1", m.appendMessage(result(1))),
	"two tool results": (m, name) => {
		name("E1", m.appendMessage(result(1)));
		name("E2", m.appendMessage(result(2)));
	},
	"a user message": (m, name) => void name("E1", m.appendMessage(user("a follow-up"))),
	"a hidden custom message": (m, name) => void name("E1", m.appendCustomMessageEntry("test.note", "a note", false)),
	"a custom entry": (m, name) => void name("E1", m.appendCustomEntry("test.note", { n: 1 })),
	"a model change, a label and a thinking level": (m, name, id) => {
		name("E1", m.appendModelChange("anthropic/claude-opus-5-5"));
		name("E2", m.appendLabelChange(id("T"), "label"));
		name("E3", m.appendThinkingLevelChange("high"));
	},
	"a tool result, then a custom entry": (m, name) => {
		name("E1", m.appendMessage(result(1)));
		name("E2", m.appendCustomEntry("test.note", { n: 1 }));
	},
	"a hidden message, then a tool result": (m, name) => {
		name("E1", m.appendCustomMessageEntry("test.note", "a note", false));
		name("E2", m.appendMessage(result(1)));
	},
	"a later reply, then a tool result": (m, name) => {
		name("E1", m.appendMessage(reply("a later reply", 3)));
		name("E2", m.appendMessage(result(2)));
	},
};

/** The cut of the public compaction appended after the tail, `undefined` for none. */
const CUTS: Record<string, ((manager: SessionManager, id: IdOf, name: Name) => string) | undefined> = {
	"no new compaction": undefined,
	"kept from the turn": (_m, id) => id("T"),
	"kept from the request before the turn": (_m, id) => id("U"),
	"kept from the newest entry": (m, _id, name) => name("X", m.getLeafId()!),
	"kept from a custom entry after": (m, _id, name) => name("X", m.appendCustomEntry("test.cut", { note: "after" })),
	"kept from a hidden message after": (m, _id, name) =>
		name("X", m.appendCustomMessageEntry("test.cut", "after", false)),
};

function stepsFor(tail: string, cut: string): Step[] {
	const appendCut = CUTS[cut];
	const steps: Step[] = [
		{
			label: "the request and the turn",
			run(m, name) {
				name("U", m.appendMessage(user("the next request")));
				name("T", m.appendMessage(reply("the turn", 2)));
			},
			read: true,
		},
		{ label: tail, run: (m, name, id) => TAILS[tail]!(m, name, id), read: true },
	];
	if (appendCut) {
		steps.push({
			label: cut,
			run(m, name, id) {
				const kept = appendCut(m, id, name);
				name("C", m.appendCompaction("a summary written while the turn runs", undefined, kept, 1000));
			},
			read: true,
		});
	}
	return steps;
}

describe("core.last-message against the walk it replaced", () => {
	let fixture: Fixture | undefined;
	const stale: TempDir[] = [];

	afterAll(() => {
		for (const dir of stale) dir.removeSync();
	});

	async function base(): Promise<Fixture> {
		if (!fixture) {
			const dir = TempDir.createSync("@omp-resume-last-message-");
			stale.push(dir);
			fixture = await baseFixture(dir.path());
		}
		return fixture;
	}

	it.each(Object.keys(TAILS))(
		"agrees with the old walk for a turn followed by %s, for every cut",
		async tail => {
			using _cut = readFromCutInThisCase();
			const f = await base();
			for (const cut of Object.keys(CUTS)) {
				const outcome = await scenario(f, stepsFor(tail, cut));
				for (const read of outcome.reads) {
					// The reducer read (partial manager) must never be the whole walk: the history is not loaded.
					expect(read.partial.loaded).toBe(false);
					expect(read.partial.decisions).toEqual(read.fullOld.decisions);
					expect(read.partial.last).toBe(read.fullOld.last);
					// The walk `storedLastMessage` takes on a full manager equals the walk it replaced.
					expect(read.full.decisions).toEqual(read.fullOld.decisions);
					expect(read.full.last).toBe(read.fullOld.last);
				}
				expect(outcome.reopened.partial.decisions).toEqual(outcome.reopened.full.decisions);
				expect(outcome.reopened.partial.last).toBe(outcome.reopened.full.last);
				expect(outcome.fences).toBe(0);
			}
		},
		180_000,
	);

	it("composes the state across two successive public compactions, each cut past the last message", async () => {
		using _cut = readFromCutInThisCase();
		const f = await base();
		const steps: Step[] = [
			{
				label: "request and turn",
				run(m, name) {
					name("U", m.appendMessage(user("the next request")));
					name("T", m.appendMessage(reply("the turn", 2)));
				},
				read: true,
			},
			{
				label: "first compaction kept from a custom entry after the turn",
				run: (m, name) => {
					const cut = name("X1", m.appendCustomEntry("test.cut", { n: 1 }));
					name("C1", m.appendCompaction("first summary", undefined, cut, 1000));
				},
				read: true,
			},
			{
				label: "second compaction kept from a custom entry after the first",
				run: (m, name) => {
					const cut = name("X2", m.appendCustomEntry("test.cut", { n: 2 }));
					name("C2", m.appendCompaction("second summary", undefined, cut, 1000));
				},
				read: true,
			},
			{
				label: "a tool result after both",
				run: (m, name) => void name("E1", m.appendMessage(result(1))),
				read: true,
			},
			{
				label: "third compaction kept from the tool result",
				run: (m, name, id) => void name("C3", m.appendCompaction("third summary", undefined, id("E1"), 1000)),
				read: true,
			},
			{
				label: "a reply after all three",
				run: (m, name) => void name("T2", m.appendMessage(reply("a later turn", 6))),
				read: true,
			},
		];
		const outcome = await scenario(f, steps);
		for (const read of outcome.reads) {
			expect(read.partial.loaded).toBe(false);
			expect(read.partial.decisions).toEqual(read.fullOld.decisions);
			expect(read.partial.last).toBe(read.fullOld.last);
		}
		expect(outcome.reopened.partial.loaded).toBe(false);
		expect(outcome.reopened.partial.decisions).toEqual(outcome.reopened.full.decisions);
		expect(outcome.reopened.partial.last).toBe(outcome.reopened.full.last);
		expect(outcome.fences).toBe(0);
	}, 180_000);

	it("follows the leaf across a branch move, with and without a public compaction on the path", async () => {
		// The subject is the reducer read of a partial manager (`read.partial`), which only a session read from its
		// newest compaction's cut makes; a whole open walks the branch instead (INFRA-9191 review).
		using _cut = readFromCutInThisCase();
		using suffix = countSuffixReads();
		const f = await base();
		const steps: Step[] = [
			{
				label: "request and turn",
				run(m, name) {
					name("U", m.appendMessage(user("the next request")));
					name("T", m.appendMessage(reply("the turn", 2)));
				},
				read: true,
			},
			{
				label: "branch to the request, append a second reply",
				run: (m, name, id) => {
					m.branch(id("U"));
					name("T2", m.appendMessage(reply("the other turn", 4)));
				},
				read: true,
			},
			{ label: "back to the first turn", run: (m, _n, id) => m.branch(id("T")), read: true },
			{ label: "a tool result on it", run: (m, name) => void name("E1", m.appendMessage(result(1))), read: true },
			{
				label: "a public compaction kept from the turn",
				run: (m, name, id) => void name("C", m.appendCompaction("summary", undefined, id("T"), 1000)),
				read: true,
			},
			{
				label: "branch back to the request, off the compaction's path",
				run: (m, _n, id) => m.branch(id("U")),
				read: true,
			},
			{
				label: "a reply there",
				run: (m, name) => void name("T3", m.appendMessage(reply("a third turn", 5))),
				read: true,
			},
		];
		const before = suffix.count;
		const outcome = await scenario(f, steps);
		// The partial runs read their windows back from the end; the full ones read none.
		expect(suffix.count - before).toBeGreaterThan(0);
		for (const read of outcome.reads) {
			// The reducer read (partial manager) must never be the whole walk: the history is not loaded.
			expect(read.partial.loaded).toBe(false);
			expect(read.partial.decisions).toEqual(read.fullOld.decisions);
			expect(read.partial.last).toBe(read.fullOld.last);
		}
		expect(outcome.reopened.partial.loaded).toBe(false);
		expect(outcome.reopened.partial.decisions).toEqual(outcome.reopened.full.decisions);
		expect(outcome.fences).toBe(0);
	}, 180_000);
});
