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
import { type ExtensionFactory, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { MemoryTranscriptQuery } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { memoryTranscriptReducer, readMemoryTranscript } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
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
import {
	decideReads,
	openPodSession,
	type PastRead,
	type PodServices,
	readOrFenced,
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
	registerFoldedCards,
	REOPEN_IDS,
	RESUME_EXTENSIONS,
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
	expect(pluginReducers.map(reducer => reducer.id)).toEqual(
		expect.arrayContaining(["pi-envoy.replay-ledger", "pi-envoy.card-times", "pi-legion.workspace-notices"]),
	);
}, 120_000);

afterAll(async () => {
	await services?.stop();
	console.log(`resume same peak RSS: ${Math.round(process.resourceUsage().maxRSS / 1024)} MiB`);
});

/** The queries a pod's plugins read their reducers with, by reducer id; any other reducer is read with none. */
function pluginQuery(id: string, session: PodSession): unknown {
	switch (id) {
		case "pi-envoy.replay-ledger":
			return "restore";
		case "pi-envoy.card-times":
			return session.events;
		case "pi-envoy.card-reads":
			return { cards: new Set(session.cards), owed: new Set() };
		case "pi-envoy.consumer-state":
			return session.envoySession;
		case "pi-envoy.answers":
			return { messages: [], position: false };
		case "pi-envoy.answers-takes":
			return { session: session.envoySession, ids: [], messages: [] };
		case "pi-envoy.handled-attempts":
			return { attempts: [], messages: [] };
		case "pi-envoy.command-receipts":
			return { session: session.envoySession, keys: [] };
		case "pi-envoy.user-turn-origins":
		case "pi-legion.controller-records":
			return [];
		default:
			return undefined;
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
		...pluginReducers.map((reducer): [string, () => unknown] => [
			reducer.id,
			() => read(reducer as SessionReducer<unknown, unknown, unknown>, pluginQuery(reducer.id, session)),
		]),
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
			readers.push([`memory ${name} of ${scope}`, () => readMemoryTranscript(manager, query)]);
	}
	return readers;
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
 * Whether a `core.memory-recall` read past its bound asks whether a text was recalled that its state at the read (the
 * record's, folded over the entries from the cut on) does not hold by text: dropped where a recall of that text lies
 * before the cut, possibly dropped (a hit in the state's filter of texts that left it) where none does.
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
	const held = foldSessionReducer(recallReducer, tail, path, { record, start: 0 }).texts;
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
	const asked = texts.find(text => !Object.hasOwn(held, text));
	if (asked === undefined) return undefined;
	return before.has(asked)
		? `dropped: the recall text "${asked}" left the state`
		: `possibly dropped: "${asked}" hits the filter of texts that left`;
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
 * `text` with every id minted at a reopen (`REOPEN_IDS` on) in place of the id, the two opens minting at their own
 * pace, and with pi-envoy's client instance id, which each process draws at random and no session holds before it.
 */
function minted(text: string): string {
	// The instance id first, and a minted id only as a whole token: a random id may hold a minted id's digits.
	return text
		.replaceAll(/(client_instance_id\\*":\\*")[0-9a-f]{32}/g, "$1<this process>")
		.replaceAll(/(?<![0-9a-f])0010[0-9a-f]{4}(?![0-9a-f])/g, "<minted at open>");
}

describe("the normalization of ids a reopen mints", () => {
	// A process draws its client instance id at random: one that holds a minted id's digits must normalize as any other.
	it("gives one text for client instance ids whether or not they hold a minted id's digits", () => {
		const records = (id: string) => [
			JSON.stringify({ client_instance_id: id }),
			JSON.stringify({ body: JSON.stringify({ client_instance_id: id }) }),
		];
		expect(records("03249e0de357ed9e30010abcd3a251d9").map(minted)).toEqual(
			records("03249e0de357ed9e3ffffffff3a251d9").map(minted),
		);
		expect(minted(JSON.stringify({ id: "0010abcd", parentId: "00100fff" }))).toBe(
			JSON.stringify({ id: "<minted at open>", parentId: "<minted at open>" }),
		);
	});
});

describe("a partial resume gives the model and each reader what a full resume gives", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setSystemTime();
	});

	for (const item of CASES.filter(candidate => !PICKED || PICKED.includes(candidate.name))) {
		for (const memory of MEMORY) {
			it(`on a generated session where ${item.name}, memory ${memory}`, async () => {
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
				try {
					session = await generatePodSession(dir.path(), item.newest, { copyAfterCut: item.copyAfterCut });
					if (item.fork === "many origins") session = await forkPodSession(dir.path(), session);
					if (item.fork === "few origins") session = await smallForkPodSession(dir.path(), session);
				} finally {
					undo();
				}
				// Every record built from every entry after a refused `exact`, at the compaction the session wrote it.
				const rebuilt = builds.decided();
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
						hookEffects.push(minted(shown(effects())));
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
						for (const [name, read] of openReaders(manager, session, memory === "hindsight")) {
							if (deferred.includes(name)) continue;
							const answer = await readOrFenced(read);
							if (answer === "fenced" && !full) deferred.push(name);
							else readers[name] = answer;
						}
						answers.push(minted(shown({ at, readers })));
						ledger.enter("first request");
						await opened.session.prompt("the next request");
						expect(opened.requests).toHaveLength(1);
						requests.push(minted(shown(opened.requests[0])));
						if (memory === "hindsight") {
							ledger.enter("retain");
							const state = opened.session.getHindsightSessionState();
							expect(state).toBeDefined();
							await state!.maybeRetainOnAgentEnd();
							expect(opened.bank!.requests.length).toBeGreaterThan(0);
							retains.push(minted(shown(opened.bank!.requests)));
						}
						ledger.enter("readers after the loads they start");
						const loaded: Record<string, unknown> = {};
						const started = performance.now();
						for (const [name, read] of openReaders(manager, session, memory === "hindsight")) {
							if (deferred.includes(name)) loaded[name] = await manager.withHistory(read);
						}
						const usage = await manager.withHistory(() => manager.getUsageStatistics());
						const loadMs = Math.round(performance.now() - started);
						await manager.flush();
						// The base's reader over every entry the session holds now, the turn's included.
						expect(usage).toEqual(baseUsageTotals(await storedEntries(session.file)));
						later.push(minted(shown({ loaded, usage })));
						ledger.close();
						if (services) listener.push(shown(services.requests.map(({ method, path }) => `${method} ${path}`)));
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
			}, 300_000);
		}
	}
});
