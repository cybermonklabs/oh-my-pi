/**
 * Every core session reducer (`coreSessionReducers`) leaves the entries it folds as they were: a compaction's resume
 * record carries the same copies its reducers fold, and the writer counts their bytes before the fold. Each reducer
 * folds, from `init()`, copies of the sessions the two generators of the reducer comparisons write
 * (`resume-record-sequence-fixture.ts`, `resume-record-generated-fixture.ts`, which `session-reducers-compare.test.ts`
 * runs each core reducer against its reader on), and of one session written here with the kinds ten core reducers read
 * that those generators do not write, each copied as the writer copies it; every copy must be deep-equal to what it was
 * before the fold. Each reducer's state after some session differs from its `init()`, so each folded entries of the
 * kinds it reads. A reducer that changes an entry fails the same check.
 */
import { beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { coldEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { coreSessionReducers } from "@oh-my-pi/pi-coding-agent/session/core-reducers";
import { GOAL_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { MEMORY_SNAPSHOT_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { SCHEDULED_PROMPTS_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { rememberStoredSessionLine, storedSessionLine } from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type AnySessionReducer,
	foldSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { PLAN_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { stringifyDeepJson } from "@oh-my-pi/pi-utils";
import * as fable from "./resume-record-generated-fixture";
import * as r3 from "./resume-record-sequence-fixture";

/** Seeds of each generator, each written once without and once with hidden recalls. */
const SEEDS = 12;

interface Rng {
	next(): number;
	int(n: number): number;
	pick<T>(list: readonly T[]): T;
}
interface Generator {
	seeded(seed: number): Rng;
	compact(session: SessionManager, random: Rng, step: number): string;
	appendRandom(session: SessionManager, random: Rng, step: number, hidden: boolean): void;
}

/** A generated session's entries in file order and its branch, root first. */
interface Written {
	readonly label: string;
	readonly entries: readonly SessionEntry[];
	readonly path: readonly SessionEntry[];
}

/**
 * A session with an entry of each kind the generators write none of, that a core reducer reads: an autoresearch control
 * record, plan and goal mode notes, stored tool definitions, a memory snapshot, a sampling change, an image-drop
 * record, a reasoning-extraction refusal, a user message binding an image and a saved secret, and scheduled prompts.
 */
function everyKind(): Written {
	const session = SessionManager.inMemory();
	const at = Date.now();
	session.appendModelChange("anthropic/a");
	session.appendCustomEntry("autoresearch-control", { mode: "on", goal: "a faster build" });
	session.appendCustomMessageEntry(PLAN_MODE_CONTEXT_MESSAGE_TYPE, "plan mode", false);
	session.appendCustomMessageEntry(GOAL_MODE_CONTEXT_MESSAGE_TYPE, "goal mode", false);
	session.appendCustomEntry("tool-definitions", [
		{ name: "read", description: "Reads a file", parameters: { type: "object", properties: {} } },
	]);
	session.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, {
		root: "/memory",
		summary: "a summary",
		learned: "a lesson",
	});
	session.appendSamplingChange({ temperature: 0.5 });
	session.appendCustomEntry("provider-image-drop", { version: 1, turn: "turn-1", budget: 4, dropped: ["image-1"] });
	session.appendCustomEntry(PROVIDER_REFUSAL_CUSTOM_TYPE, {
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		stopType: "refusal",
		category: "reasoning_extraction",
		demotedReasoningBlocks: 2,
		timestamp: at,
		content: [],
	});
	session.appendMessage({
		role: "user",
		content: "see the image",
		richText: ["see ", { type: "image", n: 1, ref: 3 }, " with ", { type: "secret", id: "saved-secret-1" }],
		timestamp: at,
	});
	session.appendCustomEntry(SCHEDULED_PROMPTS_CUSTOM_TYPE, {
		nextId: 2,
		prompts: [{ id: 1, text: "later", dueAt: at + 60_000, createdAt: at }],
	});
	return { label: "every kind", entries: session.getEntries(), path: session.getBranch() };
}

const written: Written[] = [];
beforeAll(() => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	for (const [name, generator] of [
		["r3", r3],
		["fable", fable],
	] as const satisfies readonly (readonly [string, Generator])[]) {
		for (let seed = 1; seed <= SEEDS; seed++) {
			for (const hidden of [false, true]) {
				// As `session-reducers-compare.test.ts` writes them: 90 steps, a compaction every 15 and at random.
				const random = generator.seeded(seed);
				const session = SessionManager.inMemory();
				session.appendModelChange("anthropic/a");
				for (let step = 1; step <= 90; step++) {
					if (step % 15 === 0 || random.int(30) === 0) generator.compact(session, random, step);
					else generator.appendRandom(session, random, step, hidden);
				}
				written.push({
					label: `${name} seed=${seed} hidden=${hidden}`,
					entries: session.getEntries(),
					path: session.getBranch(),
				});
			}
		}
	}
	written.push(everyKind());
	setSystemTime();
});

/**
 * Copies of `session`'s entries as the resume record writer folds them: each read in its whole stored form, through a
 * JSON round trip, a compaction without its record, with its stored line; the branch is the same copies.
 */
function copiesOf(session: Written): { entries: SessionEntry[]; path: SessionEntry[] } {
	const entries = session.entries.map(entry => {
		const whole = coldEntryForPersistence(entry) ?? entry;
		const { resume: _resume, ...withoutRecord } = whole as SessionEntry & { resume?: unknown };
		const copy = JSON.parse(JSON.stringify(withoutRecord)) as SessionEntry;
		const line = storedSessionLine(entry);
		if (line) rememberStoredSessionLine(copy, line);
		return copy;
	});
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	return { entries, path: session.path.map(entry => byId.get(entry.id)!) };
}

/**
 * `reducer` folded from `init()` over copies of every written session: the copies it changed, each named by its
 * session and id, and whether its state after some session differs from its `init()`.
 */
function foldOverCopies(reducer: AnySessionReducer): { changed: string[]; folded: boolean } {
	const changed: string[] = [];
	const initial = stringifyDeepJson(reducer.init());
	let folded = false;
	for (const session of written) {
		const { entries, path } = copiesOf(session);
		const before = structuredClone(entries);
		const state = foldSessionReducer(reducer, entries, path, undefined);
		entries.forEach((entry, index) => {
			if (!Bun.deepEquals(entry, before[index], true)) changed.push(`${session.label} ${entry.id}`);
		});
		folded ||= stringifyDeepJson(state) !== initial;
	}
	return { changed, folded };
}

describe("the core session reducers", () => {
	it("leave every entry they fold as it was, and each folds entries of the kinds it reads", () => {
		expect(written.length).toBe(2 * SEEDS * 2 + 1);
		const results = coreSessionReducers().map(([reducer]) => ({ id: reducer.id, ...foldOverCopies(reducer) }));
		console.log(`core reducers folded over ${written.length} sessions: ${results.map(({ id }) => id).join(", ")}`);
		expect(results).toEqual(results.map(({ id }) => ({ id, changed: [], folded: true })));
	});

	it("find an entry a reducer changes", () => {
		const changing: SessionReducer<{ count: number }, number> = {
			id: "test.changes-its-entry",
			version: 1,
			scope: "file",
			retains: "how many messages it folded",
			init: () => ({ count: 0 }),
			step(state, entry) {
				if (entry.type !== "message") return;
				state.count++;
				Object.assign(entry, { seen: true });
			},
			read: state => state.count,
			validate: (state): state is { count: number } =>
				typeof state === "object" && state !== null && "count" in state,
		};
		const { changed, folded } = foldOverCopies(changing as AnySessionReducer);
		expect(folded).toBe(true);
		expect(changed.length).toBeGreaterThan(0);
	});
});
