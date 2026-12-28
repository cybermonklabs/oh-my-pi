/**
 * A partial resume gives the model and each reader what a full resume gives, on generated sessions with every entry
 * kind (`resume-same-session.ts`): each opened through the SDK once from its newest compaction on and once whole, with
 * memory off and with Hindsight as Legion's pods run it against a bank stand-in, and with pi-envoy and pi-legion
 * loaded where `OMP_TEST_RESUME_EXTENSIONS` names them (pi-envoy on, through an envoy.json naming a listener stand-in
 * and a NATS server this file runs). The context, every reader at open, each `session_start` handler's effect, the
 * first request the mock provider receives and the turn's retain are equal byte for byte; the usage answer equals the
 * base's reader in both opens; and every read of the partial open past what it holds is a `core.usage` load for a
 * copy of an origin its record dropped, or with Hindsight on a `core.memory-transcript` read whose cause the replay's
 * oracles find in the recorded markers. `RESUME_SAME_CASES` and `RESUME_SAME_MEMORY` pick the cases (comma lists).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { type ExtensionFactory, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { MemoryTranscriptQuery } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	MEMORY_ACCEPTED_UNSURE,
	MEMORY_REFUSED_DROPPED,
	memoryTranscriptReducer,
	readMemoryTranscript,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { countUserTurns } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { recallReducer } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { dateCwdPlacementsReducer } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { restorableTurnReducer, turnTailReducer } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { modelMentionsReducer } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	branchFactsReducer,
	modeNotesReducer,
	sessionFactsReducer,
} from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { imageDropsReducer } from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { readModelCandidatesEntry } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionReducersModule from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	type AnySessionReducer,
	foldSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptRecordsReducer, toolDefinitionsReducer } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { lastMessageReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { ircRostersReducer } from "@oh-my-pi/pi-coding-agent/task/irc-roster-records";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { vibeLifecycleReducer } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle-records";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type } from "@oh-my-pi/omptype";
import { baseUsageTotals, usageOriginOf } from "./base-readers";
import { ReplayDoubtOracle } from "./resume-replay/doubt-oracle";
import { ReplayPositionOracle } from "./resume-replay/position-oracle";
import { PLUGIN_REDUCERS } from "./resume-replay/plugin-size-fixture";
import {
	decideReads,
	memoryReadCause,
	openPodSession,
	type PastRead,
	type PodServices,
	removeSessionArtifacts,
	shown,
	startPodServices,
	storedEntries,
	watchRecordBuilds,
	watchSessionStart,
} from "./resume-same-harness";
import {
	COUNTER_TOOL,
	counterReducer,
	forkPodSession,
	generatePodSession,
	keyedInForce,
	type PodSession,
	registerPodRules,
	smallForkPodSession,
} from "./resume-same-session";
import {
	declareResumeExtensions,
	deterministic,
	foldedCardsReducer,
	FullReadStorage,
	type NewestCompaction,
	PLUGIN_ROWS_SKIPPED,
	registerFoldedCards,
	REOPEN_IDS,
	RESUME_EXTENSIONS,
	usage,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { branchTimeReducer, branchTimesFullRead, branchTimesInWindow } from "./session-reducers-extension";

/**
 * The generated sessions: each newest-compaction shape; the session's own journal with a copy, after the newest cut,
 * of a usage origin its record dropped; a fork that holds copies of origins without their originals; and a fork of
 * fewer than 2,048 origins whose kept tails copy origins it never counted. `loadsAtOpen`: the partial open's first
 * usage read throws past the bound, so the open reads every entry before its hooks run.
 */
const CASES: readonly {
	name: string;
	newest: NewestCompaction;
	fork?: "many origins" | "few origins";
	copyAfterCut?: true;
	loadsAtOpen?: true;
}[] = [
	{ name: "keeps", newest: "keeps" },
	{ name: "unreplayable", newest: "unreplayable" },
	{ name: "keeps-none-ended", newest: "keeps-none-ended" },
	{ name: "keeps-none-cut-off", newest: "keeps-none-cut-off" },
	{ name: "replay-through", newest: "replay-through" },
	{ name: "a copy after the cut", newest: "keeps", copyAfterCut: true, loadsAtOpen: true },
	{ name: "a fork of many usage origins", newest: "keeps", fork: "many origins", loadsAtOpen: true },
	{ name: "a fork of few usage origins", newest: "keeps", fork: "few origins" },
];
const PICKED = process.env.RESUME_SAME_CASES?.split(",");
const MEMORY = (process.env.RESUME_SAME_MEMORY ?? "off,hindsight").split(",") as ("off" | "hindsight")[];

/** The Envoy listener stand-in and NATS server pi-envoy registers with, where the plugins are loaded. */
let services: PodServices | undefined;
/** The plugins' reducers, as the plugins registered them. */
let pluginReducers: AnySessionReducer[] = [];

beforeAll(async () => {
	if (RESUME_EXTENSIONS.length === 0) return;
	services = await startPodServices();
	using dir = TempDir.createSync("@omp-resume-same-plugins-");
	const registering = spyOn(sessionReducersModule, "registerSessionReducer");
	await declareResumeExtensions(dir.path());
	pluginReducers = registering.mock.calls.map(([reducer]) => reducer as AnySessionReducer);
	registering.mockRestore();
	expect(pluginReducers.map(reducer => reducer.id).toSorted()).toEqual(PLUGIN_REDUCERS.toSorted());
}, 120_000);

afterAll(async () => {
	await services?.stop();
	console.log(`resume same peak RSS: ${Math.round(process.resourceUsage().maxRSS / 1024)} MiB`);
});

/** An `experiments` record as pi-legion's launch reader writes one, which no generated session journals. */
const UNJOURNALED_TRIAL_RECORD = {
	v: 1,
	live: {
		experiment: "experiment-absent",
		arm: "old",
		issueKey: "POD-1",
		intendedText: "Instructions no launch carried.",
		surface: "system_prompt",
	},
};

/**
 * The queries a pod's plugins read their reducers with, by reducer id, and for `pi-envoy.stale-asks` also session
 * "other", whose ledgers the generated sessions hold beside the session's own; any other reducer is read once with none.
 */
function pluginQueries(id: string, session: PodSession): unknown[] {
	switch (id) {
		case "pi-envoy.replay-ledger":
			return ["restore"];
		case "pi-envoy.card-times":
			return [session.events];
		case "pi-envoy.card-reads":
			return [{ cards: new Set(session.cards), owed: new Set() }];
		case "pi-envoy.consumer-state":
			return [session.envoySession];
		case "pi-envoy.stale-asks":
			return [session.envoySession, "other"];
		case "pi-envoy.handled-attempts":
			return [{ attempts: [], messages: [] }];
		case "pi-envoy.command-receipts":
			return [{ session: session.envoySession, keys: [] }];
		case "pi-envoy.user-turn-origins":
			return [[]];
		case "pi-legion.trial-journal":
			// A prompt asks whether the branch journals a prepared policy, and a journal write whether it journals a
			// record: the generated sessions journal no prepared policy, and not this record.
			return [{ prepared: true }, { record: UNJOURNALED_TRIAL_RECORD }];
		case "pi-legion.vendor-base-record":
			return [...session.vendorExposures, UNJOURNALED_TRIAL_RECORD];
		default:
			return [undefined];
	}
}

/**
 * The reads a resume makes at open, core and plugin, each by its name: the product's readers the SDK runs at open and
 * every reducer read with the queries of the generated session. With Hindsight on, also the memory windows of both
 * scopes as its retains read them.
 */
function openReaders(
	manager: SessionManager,
	session: PodSession,
	hindsight: boolean,
): [name: string, read: () => unknown][] {
	const read = <State, Answer, Query>(reducer: SessionReducer<State, Answer, Query>, query: Query) =>
		manager.readReducer(reducer, query);
	const readers: [string, () => unknown][] = [
		// A text no recall holds, read first so the record's bounded state answers it: the state's filter of texts
		// that left it holds none of its bits, so it cannot fence.
		...session.recallScopes.map((scope): [string, () => unknown] => [
			`recall ${scope} of a text no entry holds`,
			() => read(recallReducer, { scope, texts: ["a recall no entry holds"] }),
		]),
		["todo", () => read(todoReducer, undefined)],
		["restorable turn", () => read(restorableTurnReducer, undefined)],
		["turn tail at exit", () => read(turnTailReducer, "process-exit")],
		["turn tail at fork", () => read(turnTailReducer, "fork")],
		["last message", () => read(lastMessageReducer, undefined)],
		["prompt cache", () => read(promptCacheReducer, undefined)],
		["session facts", () => read(sessionFactsReducer, undefined)],
		["branch facts", () => read(branchFactsReducer, undefined)],
		["model mentions", () => read(modelMentionsReducer, undefined)],
		["tool definitions", () => read(toolDefinitionsReducer, undefined)],
		["image drops", () => read(imageDropsReducer, undefined)],
		["plan mode note", () => read(modeNotesReducer, "plan")],
		["user turns", () => read(memoryTranscriptReducer, {}).userTurns],
		["rosters", () => read(ircRostersReducer, session.rosterBlocks)],
		...["prompt-0", "prompt-1", "never"].map((digest): [string, () => unknown] => [
			`prompt records ${digest}`,
			() => read(promptRecordsReducer, digest),
		]),
		...session.vibeOwners.map((ownerId): [string, () => unknown] => [
			`vibe ${ownerId}`,
			() => read(vibeLifecycleReducer, { ownerId, parentSessionId: manager.getSessionId() }),
		]),
		...session.dateCwdRoots.map((root): [string, () => unknown] => [
			`date and cwd ${root}`,
			() => read(dateCwdPlacementsReducer, { root, digest: "never" }),
		]),
		...session.recallScopes.map((scope): [string, () => unknown] => [
			`recall ${scope}`,
			() => read(recallReducer, { scope, texts: session.recallTexts }),
		]),
		...pluginReducers.flatMap(reducer =>
			pluginQueries(reducer.id, session).map((query, _index, queries): [string, () => unknown] => [
				queries.length === 1 ? reducer.id : `${reducer.id} ${JSON.stringify(query)}`,
				() => read(reducer as SessionReducer<unknown, unknown, unknown>, query),
			]),
		),
	];
	if (!hindsight) return readers;
	for (const { scope, documentId } of session.documents) {
		const queries: [string, MemoryTranscriptQuery][] = [
			[
				"append window",
				{
					scope,
					documentId,
					append: {
						everyNTurns: 1,
						options: { cwd: manager.getCwd(), excludePatterns: [], editMode: "hashline" },
					},
				},
			],
			["document summary", { scope, documentId, metadataOnly: true }],
			["document entities", { scope, documentId, documentEntities: true }],
		];
		for (const [name, query] of queries)
			readers.push([`memory ${name} of ${scope}`, () => readMemoryTranscript(manager, query, undefined, "caller")]);
	}
	return readers;
}

/**
 * The answers of the readers that fenced at open (`fenced`: each one's fence message, by its name), each as its caller
 * ends with it: read again after the history load its fence starts. They are read on a second partial open of the
 * session as it stands, so that the open whose request and retain are compared stays partial through them.
 */
async function answersAfterLoad(
	session: PodSession,
	hindsight: boolean,
	fenced: ReadonlyMap<string, string>,
): Promise<Record<string, unknown>> {
	using dir = TempDir.createSync("@omp-resume-same-at-open-");
	const file = path.join(dir.path(), path.basename(session.file));
	await Bun.write(file, Bun.file(session.file));
	const second = await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
	try {
		expect(second.isHistoryLoaded()).toBe(false);
		const answers: Record<string, unknown> = {};
		for (const [name, read] of openReaders(second, session, hindsight)) {
			const reason = fenced.get(name);
			if (reason === undefined) continue;
			await second.loadHistory(reason);
			answers[name] = await read();
		}
		return answers;
	} finally {
		await second.close();
	}
}

/** The cost of a read past the bound: the bytes before the open's cut, which the history load reads. */
async function bytesBeforeCut(file: string, session: PodSession): Promise<number> {
	const text = await Bun.file(file).text();
	const compaction = (await storedEntries(file)).find(entry => entry.id === session.newest) as CompactionEntry;
	const cut = compaction.resume?.cutEntryId ?? compaction.id;
	return Buffer.byteLength(text.slice(0, text.indexOf(`"id":"${cut}"`)), "utf8");
}

/** The open's record, and the index among `entries` of its cut's first entry; -1 where the session holds none. */
function recordOf(session: PodSession, entries: readonly SessionEntry[]) {
	const compaction = entries.find(entry => entry.id === session.newest) as CompactionEntry | undefined;
	const record = compaction?.resume;
	return { record, cut: entries.findIndex(entry => entry.id === record?.cutEntryId) };
}

/**
 * Whether a `core.usage` read of the partial open past its bound is the load the check allows: where the record's
 * usage state kept fewer origins than it had counted (more than its newest two buckets of 1,024), for a copy, at or
 * after the record's cut, of an origin that state does not hold; undefined otherwise. Decided from the entries alone:
 * the origins counted before the cut in file order, the two newest buckets of them kept.
 */
function usageLoad(session: PodSession, entries: readonly SessionEntry[]): string | undefined {
	const { cut } = recordOf(session, entries);
	if (cut === -1) return undefined;
	const counted: string[] = [];
	const seen = new Set<string>();
	for (const entry of entries.slice(0, cut)) {
		const origin = usageOriginOf(entry);
		if (origin !== undefined && !seen.has(origin)) {
			seen.add(origin);
			counted.push(origin);
		}
	}
	const newestBucket = Math.floor(counted.length / 1024);
	if (newestBucket < 2) return undefined;
	const held = new Set(counted.slice((newestBucket - 1) * 1024));
	for (const entry of entries.slice(cut)) {
		const origin = usageOriginOf(entry);
		if (origin === undefined || held.has(origin)) continue;
		if (entry.copyOf !== undefined) {
			return `possibly dropped: the copy ${entry.id} at or after the record's cut names an origin the record kept none of (${counted.length - held.size} of ${counted.length} origins dropped)`;
		}
		held.add(origin);
	}
	return undefined;
}

/**
 * Whether the recall state's filter of texts that left it (`seen`: 4,096 bits, each text setting the bits of seven
 * 16-bit words of its SHA-256, as the stored state holds them) holds every bit of `text`.
 */
function recallFilterHolds(seen: string | undefined, text: string): boolean {
	if (seen === undefined) return false;
	const filter = Buffer.from(seen, "base64");
	const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(text).digest());
	for (let index = 0; index < 7; index++) {
		const bit = ((digest[index * 2]! << 8) | digest[index * 2 + 1]!) % 4096;
		if ((filter[bit >> 3]! & (1 << (bit & 7))) === 0) return false;
	}
	return true;
}

/**
 * Whether a `core.memory-recall` read past its bound asks whether a text was recalled that its state at the read (the
 * record's, folded over the entries from the cut on) does not hold by text but whose filter of texts that left it
 * holds: dropped where a recall of that text lies before the cut, possibly dropped (a false hit) where none does. A
 * text the filter does not hold cannot start the load.
 */
function recallLoad(session: PodSession, read: PastRead, entries: readonly SessionEntry[]): string | undefined {
	const { record, cut } = recordOf(session, entries);
	const query = read.query;
	if (!record || cut === -1 || typeof query !== "object" || query === null || !("texts" in query)) return undefined;
	// The state at the read: the record's, folded by the head's reducer over the entries from the cut on.
	const tail = entries.slice(cut);
	const byId = new Map(tail.map(entry => [entry.id, entry]));
	const path: SessionEntry[] = [];
	for (let entry = tail.at(-1); entry; entry = entry.parentId === null ? undefined : byId.get(entry.parentId)) {
		path.unshift(entry);
	}
	const state = foldSessionReducer(recallReducer, tail, path, { record, start: 0 });
	const before = new Set(
		entries
			.slice(0, cut)
			.flatMap(entry =>
				entry.type === "custom" &&
				entry.customType === "memory_recall" &&
				typeof entry.data === "object" &&
				entry.data !== null &&
				"text" in entry.data
					? [String(entry.data.text)]
					: [],
			),
	);
	const texts = Array.isArray(query.texts)
		? query.texts.filter((text): text is string => typeof text === "string")
		: [];
	for (const text of texts) {
		if (Object.hasOwn(state.texts, text) || !recallFilterHolds(state.seen, text)) continue;
		return before.has(text)
			? `dropped: the recall text "${text}" left the state`
			: `possibly dropped: "${text}" hits the filter of texts that left`;
	}
	return undefined;
}

/**
 * The load a read of `read.reducer` past its bound may start, and why: one the passed-bounds clause allows, or the open
 * of a session whose newest compaction the model cannot replay, which reads every entry by design.
 */
function boundedLoad(session: PodSession, newest: NewestCompaction) {
	return (read: PastRead, entries: readonly SessionEntry[]): string | undefined => {
		if (read.operation.startsWith(`Cannot read ${usageReducer.id} (`)) return usageLoad(session, entries);
		if (read.operation.startsWith(`Cannot read ${recallReducer.id} (`)) return recallLoad(session, read, entries);
		if (
			newest === "unreplayable" &&
			/^Cannot read core\.model-context \(no compaction .* can replay\)/.test(read.operation)
		)
			return "the whole open by design: the newest compaction is one the model cannot replay";
		return undefined;
	};
}

/**
 * The normalization of every compared output of one open: each mint of the reopen (`REOPEN_IDS` on) named through one
 * mapping the open's outputs share. An entry the open wrote is named by its place among the open's writes (`written`,
 * its ids in file order: `<written 1>`, `<written 2>`, …); any other mint by the order it first appears across the
 * outputs, in the order they are named (`<minted 1>`, …). The two opens mint at their own pace, so their ids differ;
 * which entry or mint a reference names, in any output of the open, must not. A mint is a minted uuid (`deterministic`
 * counts in its tail) or the eight-hex id taken from one; both forms of one mint take one name. pi-envoy's client
 * instance id, which each process draws at random and no session holds before it, becomes `<this process>`.
 */
function openMints(written: readonly string[]): (text: string) => string {
	const names = new Map(written.map((id, index) => [id, `written ${index + 1}`]));
	let others = 0;
	// The instance id first, and a minted id only as a whole token: a random id may hold a minted id's digits.
	return text =>
		text
			.replaceAll(/(client_instance_id\\*":\\*")[0-9a-f]{32}/g, "$1<this process>")
			.replaceAll(
				/00000000-0000-4000-8000-0000(0010[0-9a-f]{4})(?![0-9a-f])|(?<![0-9a-f])(0010[0-9a-f]{4})(?![0-9a-f])/g,
				(_match, inUuid: string | undefined, id: string | undefined) => {
					const mint = (inUuid ?? id)!;
					let name = names.get(mint);
					if (name === undefined) {
						name = `minted ${++others}`;
						names.set(mint, name);
					}
					return inUuid === undefined ? `<${name}>` : `<${name} as a uuid>`;
				},
			);
}

/** The ids of the entries a reopen wrote (`REOPEN_IDS` on), in file order. */
function writtenByReopen(entries: readonly SessionEntry[]): string[] {
	return entries.filter(entry => /^0010[0-9a-f]{4}$/.test(entry.id)).map(entry => entry.id);
}

describe("the normalization of ids a reopen mints", () => {
	// A process draws its client instance id at random: one that holds a minted id's digits must normalize as any other.
	it("gives one text for client instance ids whether or not they hold a minted id's digits", () => {
		const records = (id: string) => [
			JSON.stringify({ client_instance_id: id }),
			JSON.stringify({ body: JSON.stringify({ client_instance_id: id }) }),
		];
		expect(records("03249e0de357ed9e30010abcd3a251d9").map(openMints([]))).toEqual(
			records("03249e0de357ed9e3ffffffff3a251d9").map(openMints([])),
		);
		expect(openMints([])(JSON.stringify({ id: "0010abcd", parentId: "00100fff" }))).toBe(
			JSON.stringify({ id: "<minted 1>", parentId: "<minted 2>" }),
		);
	});

	// Each open mints at its own pace, so the ids differ between the opens; which minted entry a reference names must not.
	it("keeps which minted entry each reference names, whatever ids the open minted", () => {
		const record = (id: string, parentId: string) => openMints([])(JSON.stringify({ id, parentId }));
		expect(record("0010abcd", "0010abcd")).toBe(record("00100fff", "00100fff"));
		expect(record("0010abcd", "00100fff")).toBe(record("00100001", "00100002"));
		expect(record("0010abcd", "0010abcd")).not.toBe(record("0010abcd", "00100fff"));
	});

	// A minted uuid (an epoch, a request id) carries its mint's counter in its tail, as the entry id of that mint does.
	it("names a minted uuid by its mint, as the id of the same mint", () => {
		const uuid = (counter: string) => `00000000-0000-4000-8000-0000${counter}`;
		const record = (epoch: string, id: string) => openMints([])(JSON.stringify({ epoch, id }));
		expect(record(uuid("00100003"), "00100003")).toBe(record(uuid("00100004"), "00100004"));
		expect(record(uuid("00100003"), "00100003")).not.toBe(record(uuid("00100003"), "00100004"));
	});

	// The outputs of one open are compared one by one, so a later output naming another mint than the one an earlier
	// output showed must differ, not start its names over.
	it("keeps which mint a later output names, across the outputs of one open", () => {
		const outputs = (written: readonly string[], shown: readonly [string, string], later: string) => {
			const name = openMints(written);
			return [name(JSON.stringify({ entries: shown })), name(JSON.stringify({ parentId: later }))];
		};
		expect(outputs([], ["00100001", "00100002"], "00100001")).not.toEqual(
			outputs([], ["00100001", "00100002"], "00100002"),
		);
		expect(outputs([], ["00100001", "00100002"], "00100002")).toEqual(
			outputs([], ["00100005", "00100009"], "00100009"),
		);
		expect(outputs(["00100001", "00100002"], ["00100001", "00100002"], "00100001")).not.toEqual(
			outputs(["00100005", "00100009"], ["00100005", "00100009"], "00100009"),
		);
		expect(outputs(["00100001", "00100002"], ["00100001", "00100002"], "00100002")).toEqual(
			outputs(["00100005", "00100009"], ["00100005", "00100009"], "00100009"),
		);
	});

	// An entry the open wrote is named by its place among the open's writes, wherever an output first shows it.
	it("names an entry the open wrote by its place among the open's writes", () => {
		const output = (written: readonly string[], parentId: string) => openMints(written)(JSON.stringify({ parentId }));
		expect(output(["00100001", "00100002"], "00100002")).toBe(JSON.stringify({ parentId: "<written 2>" }));
		expect(output(["00100001", "00100002"], "00100002")).not.toBe(output(["00100005", "00100009"], "00100005"));
	});
});

describe("the causes the harness allows a memory read past its bound", () => {
	// v31 and composition-bounds.ts allow a doubt's fence only while the document holds that doubt: a written doubt
	// explains the written-claim read alone.
	it("allows a pending doubtful claim's or an accepted doubt's fence only while the oracles find that doubt", () => {
		const view = {
			position: new ReplayPositionOracle().snapshot("scope"),
			causes: ["written-doubt" as const],
			document: new ReplayDoubtOracle().snapshot("scope", "document"),
		};
		expect(memoryReadCause(MEMORY_ACCEPTED_UNSURE, view)).toBeUndefined();
		expect(memoryReadCause(MEMORY_REFUSED_DROPPED, view)).toBeUndefined();
		expect(memoryReadCause("whether an append document holds a claim the bank kept", view)).toBe(
			"the written-claim read while no sure claim answers it",
		);
	});
});

describe("the record rebuilds the check allows", () => {
	// The allowance is decided from the entries and the record's stored count, never from the head's reducer: a head that
	// leaves its state uncertain for a copy of an origin its record holds refuses `exact` where nothing allows it.
	it("allows no core.usage rebuild for a copy of an origin the previous record holds", () => {
		const builds = watchRecordBuilds();
		const session = SessionManager.inMemory();
		let newest = "";
		let decided: { allowed: string[]; refused: string[]; onRecord: number };
		try {
			// More origins than the record's newest two buckets of 1,024 keep, so it drops the oldest.
			for (let n = 0; n < 2 * 1024 + 100; n++) {
				newest =
					session.appendModelUsage(
						{
							purpose: "side",
							api: "anthropic-messages",
							provider: "anthropic",
							model: "claude-side",
							usage: usage(3, 0.125),
							stopReason: "stop",
						},
						{ sessionId: session.getSessionId(), parentId: session.getLeafId() },
					) ?? newest;
			}
			session.appendCompaction("one", undefined, session.appendMessage(user("kept")), 100);
			session.appendEntryCopies([session.getEntry(newest)!]);
			session.appendCompaction("two", undefined, session.appendMessage(user("next")), 100);
		} finally {
			decided = builds.decided([session.getEntries()]);
		}
		expect(decided.onRecord).toBeGreaterThan(0);
		expect(decided.refused).toEqual([]);
	});
});

describe("a partial resume gives the model and each reader what a full resume gives", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setSystemTime();
	});

	for (const item of CASES.filter(candidate => !PICKED || PICKED.includes(candidate.name))) {
		for (const memory of MEMORY) {
			const title = `on a generated session where ${item.name}, memory ${memory}`;
			// Without the plugins the case checks the core rows alone, and the run's report names the plugins' as skipped.
			if (RESUME_EXTENSIONS.length === 0) it.skip(`${title}: ${PLUGIN_ROWS_SKIPPED}`, () => {});
			it(
				title,
				async () => {
					if (RESUME_EXTENSIONS.length > 0 && pluginReducers.length === 0) {
						throw new Error(
							"The plugins OMP_TEST_RESUME_EXTENSIONS names registered no reducer: their rows would compare nothing",
						);
					}
					using dir = TempDir.createSync("@omp-resume-same-");
					registerFoldedCards();
					registerPodRules();
					const suffix = `${item.name.replaceAll(" ", "-")}.${memory}`;
					const cards = { ...foldedCardsReducer, id: `fixture.resume-same.cards.${suffix}` };
					const branchTime = { ...branchTimeReducer, id: `fixture.resume-same.branch-time.${suffix}` };
					const counter = { ...counterReducer, id: `fixture.resume-same.counter.${suffix}` };
					// The counter tool rebuilds its state from its own results at session start, as its reducer folds them.
					const extension: ExtensionFactory = pi => {
						pi.registerSessionReducer(cards);
						pi.registerSessionReducer(branchTime);
						pi.registerSessionReducer(counter);
						pi.registerTool({
							name: COUNTER_TOOL,
							label: "Counter",
							description: "Counts",
							parameters: type({}),
							execute: async () => ({ content: [{ type: "text", text: "counted" }], details: { count: 0 } }),
						});
						pi.on("session_start", (_event, ctx) => {
							ctx.sessionManager.readReducer(counter);
							ctx.sessionManager.readReducer(cards);
						});
					};
					await loadExtensionFromFactory(extension, dir.path(), new EventBus(), new ExtensionRuntime());
					const undo = deterministic();
					const builds = watchRecordBuilds();
					let session: PodSession;
					const files: string[] = [];
					try {
						session = await generatePodSession(dir.path(), item.newest, { copyAfterCut: item.copyAfterCut });
						files.push(session.file);
						if (item.fork === "many origins") session = await forkPodSession(dir.path(), session);
						if (item.fork === "few origins") session = await smallForkPodSession(dir.path(), session);
						if (session.file !== files[0]) files.push(session.file);
					} finally {
						undo();
					}
					// Every record built from every entry after a refused `exact`, at the compaction the session wrote it.
					const rebuilt = builds.decided(await Promise.all(files.map(storedEntries)));
					expect(rebuilt.onRecord).toBeGreaterThan(0);
					expect(rebuilt.refused).toEqual([]);
					// A partial open holds of the keyed rule only what the newest record carries: the newest record of each
					// key in force at its build, as a fold of every entry before its cut finds them, alpha's ended by its
					// newest record.
					const stored = await storedEntries(session.file);
					const newestRecord = recordOf(session, stored);
					expect(newestRecord.record).toBeDefined();
					const carried = newestRecord.record!.carried.map(item => item.entry);
					expect(keyedInForce(carried, newestRecord.record!.builtAt)).toEqual(
						keyedInForce(stored.slice(0, newestRecord.cut), newestRecord.record!.builtAt),
					);
					// The small fork branches before alpha's ending record, so alpha stays in force there.
					expect(Object.keys(keyedInForce(carried, newestRecord.record!.builtAt))).toEqual(
						item.fork === "few origins" ? ["alpha", "beta", "gamma"] : ["beta", "gamma"],
					);
					const bytes = await Bun.file(session.file).bytes();
					const cutBytes = await bytesBeforeCut(session.file, session);
					const answers: string[] = [];
					const later: string[] = [];
					const requests: string[] = [];
					const hookEffects: string[] = [];
					const retains: string[] = [];
					const listener: string[] = [];
					const posted: string[] = [];
					let deferred: string[] = [];
					for (const full of [false, true]) {
						await Bun.write(session.file, full ? withoutResumeRecords(bytes) : bytes);
						await removeSessionArtifacts(session.file);
						if (services) services.requests.length = 0;
						const reset = deterministic(REOPEN_IDS);
						setSystemTime(new Date(session.endedAt + 60_000));
						const opened = await openPodSession(
							session.file,
							dir.path(),
							full ? new FullReadStorage() : new FileSessionStorage(),
							{
								memory,
								extensions: [extension],
								services,
							},
						);
						const { manager, ledger } = opened;
						// Each output of the open as it was at its point, named once the open's writes are known.
						const outputs: [into: string[], text: string][] = [];
						try {
							expect(opened.path).toBe(full ? "full" : "partial");
							// Read whole by design: a newest compaction the model cannot replay, or a first usage read past the bound.
							expect(manager.isHistoryLoaded()).toBe(
								full || item.newest === "unreplayable" || item.loadsAtOpen === true,
							);
							ledger.enter("hooks");
							const effects = watchSessionStart(opened.session, ledger, services);
							const errors: unknown[] = [];
							await initializeExtensions(opened.session, {
								reportSendError: (_action, error) => errors.push(error),
								reportRuntimeError: error => errors.push(error),
							});
							expect(errors).toEqual([]);
							const hooked = effects();
							// The plugins' hooks are compared where the plugins are named: a run without them would compare nothing of theirs.
							if (RESUME_EXTENSIONS.length > 0) {
								expect(
									Object.keys(hooked).filter(file => /pi-(envoy|legion)\/extensions\//.test(file)),
								).toHaveLength(2);
							}
							outputs.push([hookEffects, shown(hooked)]);
							ledger.enter("readers");
							const facts = manager.readReducer(sessionFactsReducer);
							const branch = manager.readReducer(branchFactsReducer);
							const leaf = manager.getLeafEntry();
							const at = {
								context: manager.buildSessionContext({ model: opened.session.model }),
								messages: opened.session.messages,
								model: `${opened.session.model!.provider}/${opened.session.model!.id}`,
								thinkingLevel: opened.session.thinkingLevel ?? null,
								todoPhases: opened.session.getTodoPhases(),
								checkpoint: opened.session.getCheckpointState() ?? null,
								completedRewind: opened.session.getLastCompletedRewind() ?? null,
								credentialPins: [...manager.getCredentialPins()],
								injectedTtsrRules: manager.getInjectedTtsrRules(),
								assignedRole: manager.getLastModelChangeRole({ skipEphemeral: true }) ?? null,
								sessionInit: full
									? extractSessionInit(manager.getEntries())
									: extractSessionInit(facts.sessionInit ? [facts.sessionInit] : []),
								modelCandidates:
									(full ? readModelCandidatesEntry(manager.getBranch()) : branch.modelCandidates) ?? null,
								transfer: (full ? lastSessionTransfer(manager.getEntries()) : facts.transfer) ?? null,
								title: manager.getSessionName() ?? null,
								leaf: leaf ? { ...leaf } : null,
								userTurns: full
									? countUserTurns(manager)
									: manager.readReducer(memoryTranscriptReducer, {}).userTurns,
								foldedCards: manager.readReducer(cards),
								counter: manager.readReducer(counter),
								newestTimeOnPath: full
									? branchTimesInWindow(branchTimesFullRead(manager.getBranch()), Date.now()).get("after-cut")
									: manager.readReducer(branchTime).get("after-cut"),
							};
							const readers: Record<string, unknown> = {};
							const fenced = new Map<string, string>();
							let loadMs = 0;
							for (const [name, read] of openReaders(manager, session, memory === "hindsight")) {
								try {
									readers[name] = await read();
								} catch (error) {
									if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
									// The reader keeps its place among the answers; its answer is the one its caller ends with.
									readers[name] = null;
									fenced.set(name, error.message);
									if (!full) deferred.push(name);
								}
							}
							// Both legs store what the open and its hooks wrote before the first request; a fenced reader's
							// second open then copies the file as it stands.
							await manager.flush();
							if (fenced.size > 0) {
								const started = performance.now();
								const afterLoad = await answersAfterLoad(session, memory === "hindsight", fenced);
								loadMs += Math.round(performance.now() - started);
								// Each fenced reader's placeholder gives way to its answer: one left in place would compare
								// equal to a reader that answers null on the other leg.
								expect(Object.keys(afterLoad)).toEqual([...fenced.keys()]);
								Object.assign(readers, afterLoad);
							}
							// The first request and the retain run on the open as the product leaves it, never on one these reads loaded.
							expect(manager.isHistoryLoaded()).toBe(
								full || item.newest === "unreplayable" || item.loadsAtOpen === true,
							);
							outputs.push([answers, shown({ at, readers })]);
							ledger.enter("first request");
							await opened.session.prompt("the next request");
							expect(opened.requests).toHaveLength(1);
							outputs.push([requests, shown(opened.requests[0])]);
							if (memory === "hindsight") {
								ledger.enter("retain");
								const state = opened.session.getHindsightSessionState();
								expect(state).toBeDefined();
								await state!.maybeRetainOnAgentEnd();
								expect(opened.bank!.requests.length).toBeGreaterThan(0);
								outputs.push([retains, shown(opened.bank!.requests)]);
							}
							ledger.enter("readers after the loads they start");
							const loaded: Record<string, unknown> = {};
							const started = performance.now();
							for (const [name, read] of openReaders(manager, session, memory === "hindsight")) {
								if (deferred.includes(name)) loaded[name] = await manager.withHistory(read);
							}
							const usage = await manager.withHistory(() => manager.getUsageStatistics());
							loadMs += Math.round(performance.now() - started);
							await manager.flush();
							// The base's reader over every entry the session holds now, the turn's included.
							const stored = await storedEntries(session.file);
							expect(usage).toEqual(baseUsageTotals(stored));
							outputs.push([later, shown({ loaded, usage })]);
							const naming = openMints(writtenByReopen(stored));
							for (const [into, text] of outputs) into.push(naming(text));
							ledger.close();
							if (services)
								listener.push(shown(services.requests.map(({ method, path }) => `${method} ${path}`)));
							if (full) {
								expect(ledger.reads.map(read => read.operation)).toEqual([]);
							} else {
								const decided = await decideReads(session.file, ledger.reads, {
									hindsight: memory === "hindsight",
									boundedLoad: boundedLoad(session, item.newest),
								});
								expect(decided.refused).toEqual([]);
								for (const read of decided.allowed)
									posted.push(`${read} / ${cutBytes} bytes before the cut / ${loadMs} ms`);
							}
						} finally {
							await opened.close();
							reset();
						}
						deferred = [...deferred];
					}
					console.log(
						`resume same ${item.name}, memory ${memory}: ${JSON.stringify({ heldShape: session.heldShape, rebuilds: rebuilt.allowed, deferred, readsPastTheBound: posted })}`,
					);
					expect(hookEffects[0]).toBe(hookEffects[1]);
					expect(answers[0]).toBe(answers[1]);
					expect(requests[0]).toBe(requests[1]);
					expect(retains[0]).toBe(retains[1]);
					expect(later[0]).toBe(later[1]);
					expect(listener[0]).toBe(listener[1]);
				},
				300_000,
			);
		}
	}
});
