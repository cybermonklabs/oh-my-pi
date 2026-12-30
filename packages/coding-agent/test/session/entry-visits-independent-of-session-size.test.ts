/**
 * An append, a turn, the first render after a resume, the chat's clearing rebuild, the turn-end work, the tree
 * picker and a compaction do as much work on a resumed session of 100,000 entries as on one of 10,000: each visits
 * the entries it adds or changes and a tail of the same size at both lengths, never the whole session.
 *
 * A reader that has to answer from the whole branch or file may walk it once, at its first read, and keeps the answer.
 * That holds for each of {@link KEPT_READERS} wherever its first read comes, and in the first turn for the five of
 * {@link FIRST_TURN_WALKS}. From then on the count is exact: a turn after a prune (`pruned-turn`) or a patch
 * (`patched-turn`) visits the entries from the first changed one on, a turn after neither (`turn`) those added.
 *
 * The sessions are files in the format the CLI writes. A head is written through `SessionManager` on file storage and
 * ends in a compaction; the rest is appended through the storage's writer as the CLI's own lines: rounds of a prompt,
 * a reply calling `read`, `bash` or `edit`, the call's start marker, its result and a closing reply; an extension's
 * custom message every 25 rounds; a prompt the user edited (a branch); a checkpoint that was rewound (a second branch,
 * its summary and the rewind report); and near the end a compaction keeping eight rounds before it, with six after it.
 * Every entry before that compaction's cut is cold: its body lives in the cold-entry store. The two sizes differ only
 * in the middle, so a tail or window the operation reads holds the same entries at both.
 *
 * Counting. Before each operation every entry the manager holds is instrumented; while it runs, each entry it reads
 * counts once:
 * 1. each own data field of an entry and of its message, symbol-keyed slots included, is an accessor that counts it;
 * 2. the manager's entry list, its branch (each branch it builds during the operation too) and its id index count
 *    each element read, copied or looked up;
 * 3. each record read back from the cold-entry store (`materialize`, `parse`) counts its entry;
 * 4. each entry in the list after the operation that was not instrumented before it (added, or a copy replacing one)
 *    counts;
 * 5. each line of the session file read back through the storage counts.
 * No walk passes unseen. Code that selects, compares, follows, folds or draws an entry reads one of its fields (1).
 * Code that handles entries without reading a field (copies the list, searches it by identity, checks a cold slot
 * that a whole entry lacks) takes them out of the list, the branch or the index (2). A body is read through the store
 * (3), a rebuild makes new objects (4), and a read of the transcript from disk goes through the storage (5). A list
 * the code builds from these is itself filled through them, and each entry of it the code uses is read through (1).
 *
 * Attribution. Some whole-session work the published build also does, in the same shape, is known and not yet
 * bounded: the context build, `checkCompaction`'s own work in the first turn, `pathTo`, the vibe registry's rehydrate
 * at open, the to-do HUD's walk back to its newest snapshot, the transcript replay's copies of the entry list for its
 * length, and the tree picker's tree build, tool-call index, the parent map and row layout its component builds
 * over every node, the entry-tab filter it runs on every row (it reads every reply's text to hide those that only call
 * tools and, on the user-only tab, every custom message's content), and the search text it reads of every row a
 * search tests. Seams set the site of every visit made inside such a call, for the call's synchronous extent: on the
 * manager's, the entry index's, the vibe registry's and the session's methods, on `checkCompaction` (whose site
 * follows its awaits), and on module functions through a spy on their module, which Bun
 * puts in place of the binding both their importers and their own module call (the to-do HUD walk, the tool-call
 * index, the entry-tab filter, the search text, and the picker component, inside which the conversation tree it
 * builds for its Branches tab still counts).
 * One kind of known call no seam reaches is found by its caller, read once per call: a copy of the entry list made by
 * the replay's private `#renderInitialMessages`. A seam that does not find its target fails the test, so a rename
 * cannot move a site's visits out of the count. The innermost seam names the site, so a required site's walk inside a
 * known call (a re-cool inside the first `checkCompaction`) still counts, and so does every later call of a kept
 * reader. Visits at a known site are printed and left out of the bound; every
 * other visit counts against it, whatever site makes it, so a required site's growth fails here while a known one
 * still grows. The first reads and the first turn's walks are held to the entry heads: a cold body
 * one of them reads counts. The tree picker and the compaction keep their walk over the entries by design; they are
 * held to the cold bodies they read outside the known sites (the picker's tool-call index reads every reply's body,
 * as the published build's picker does). The picker opens on its Branches tab, searches there, then shows each entry
 * tab and searches on the last, so each tab's rows count.
 */
import { afterAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import {
	DEFAULT_PRUNE_CONFIG,
	pruneSupersededToolResults,
	readToolSupersedeKey,
} from "@oh-my-pi/pi-agent-core/compaction/pruning";
import * as branchReferences from "@oh-my-pi/pi-coding-agent/atoms/branch-references";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import * as treeEntryLabels from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/tree-entry-labels";
import * as agentSession from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as appendOnlySystemPrompt from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import * as coldEntries from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import * as coldEntryPolicy from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { ColdEntryStore, type ColdRecord } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import * as conversationTree from "@oh-my-pi/pi-coding-agent/session/conversation-tree";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { REWIND_REPORT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as modelMentions from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { PromptCacheObservationReader } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionStats from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as sessionTools from "@oh-my-pi/pi-coding-agent/session/session-tools";
import * as storedSystemPrompt from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import {
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	toToolResultPruneData,
} from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { TurnPersistenceIndex } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { isCompleteReadResult } from "@oh-my-pi/pi-coding-agent/tools/read-supersede";
import * as todo from "@oh-my-pi/pi-coding-agent/tools/todo";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as treeSelector from "../../src/ui/overlays/pickers/tree-selector";
import { initTheme } from "../../src/ui/theme/service";
import { answer, type MessagesRequest, toolCallAnswer } from "../helpers/anthropic-gateway";
import { createModeTerminal, pressKey } from "../helpers/mode-terminal";
import { openAgentSession } from "./resume-tail-fixture";

const SMALL = 10_000;
const LARGE = 100_000;
/**
 * Entries an operation may visit at 100,000 beyond what it visits at 10,000. An operation here adds at most a dozen
 * entries, and those, like any tail or window it reads (the transcript replay's 1,000 messages, the context from the
 * newest cut), count at both sizes; the allowance takes entries whose place relative to such a window differs by
 * one round. A walk over the session adds 90,000.
 */
const SLACK = 64;
/** The first test measures both sizes; a walk at today's code makes each operation take seconds at 100,000. */
const TIMEOUT = 1_800_000;
const MODEL = "claude-opus-5-5";
const HEAD_ROUNDS = 20;
const KEPT_ROUNDS = 8;
const TAIL_ROUNDS = 6;
const NOTE_EVERY = 25;
/** Entries a round writes: the prompt, the call, its start marker, its result and the closing reply. */
const ROUND_ENTRIES = 5;
/**
 * Past the interactive mode's 150 ms quiet wait, so its deferred startup reads land in the first render. That wait is
 * a platform-clock timer started inside `init`, beside the shell's own real-time painting, so no fake clock drives it.
 */
const STARTUP_BACKGROUND_WAIT_MS = 400;
/**
 * One read in this many outside the known sites has its callers sampled, so every site that reads entries shows,
 * also one that walks entries an earlier walk of the same operation visited.
 */
const SAMPLE_EVERY = 512;

const OPERATIONS = [
	"append",
	"first-turn",
	"pruned-turn",
	"patched-turn",
	"turn",
	"render",
	"clear-rebuild",
	"turn-end",
	"tree-picker",
	"compaction",
] as const;
type Operation = (typeof OPERATIONS)[number];

type Metric = "visits" | "coldReads";
/** What each operation is held to: the entries it visits, or the cold bodies it reads where it walks by design. */
const MEASURE: Record<Operation, readonly Metric[]> = {
	append: ["visits"],
	"first-turn": ["visits", "coldReads"],
	"pruned-turn": ["visits"],
	"patched-turn": ["visits"],
	turn: ["visits"],
	render: ["visits"],
	"clear-rebuild": ["visits"],
	"turn-end": ["visits"],
	"tree-picker": ["coldReads"],
	compaction: ["coldReads"],
};

interface Site {
	readonly site: string;
	readonly known: boolean;
	/** A known site whose cold reads count all the same: it may walk the entry heads, not bring bodies back. */
	readonly headsOnly?: boolean;
}
/**
 * Sites a seam names; `known` ones are left out of the bound: work the published build does in the same shape, not
 * yet bounded.
 */
const SITES = {
	tree: { site: "1 tree position", known: false },
	fromCut: { site: "12 getBranchFromCut", known: false },
	recool: { site: "16 re-cool", known: false },
	branchView: { site: "21 branch walk outside the context build", known: false },
	contextUsage: { site: "24 context usage", known: false },
	contextBuild: { site: "4 context build", known: true },
	checkCompaction: { site: "17 checkCompaction", known: false },
	pathTo: { site: "23 pathTo", known: true },
	vibeRehydrate: { site: "vibe rehydrate", known: true },
	todoHud: { site: "to-do HUD walk", known: true },
	replayCopies: { site: "replay entry-count copies", known: true },
	pickerTree: { site: "picker tree build", known: true },
	pickerToolCalls: { site: "picker tool-call index", known: true },
	pickerBody: { site: "picker parent map and row layout", known: true },
	factsRebuild: {
		site: "rare: branch facts found again after an in-place change of an input (E: each cold boundary scans the branch)",
		known: true,
	},
	wholeBoundary: {
		site: "rare: whole cold boundary after a cut, entry list or store change (E: every re-cool)",
		known: true,
	},
	pickerTabFilter: { site: "picker entry-tab filter", known: true },
	pickerSearchText: { site: "picker search text", known: true },
} as const satisfies Record<string, Site>;
/** A reader of the whole branch or file that keeps its answer between calls. */
interface KeptReader {
	/** Its first call for a session, which may walk the entry heads. */
	readonly first: Site;
	/** Each later call, which reads what was added or changed since. */
	readonly later: Site;
}
const keptReader = (reader: string): KeptReader => ({
	first: { site: `first read: ${reader}`, known: true, headsOnly: true },
	later: { site: `later read: ${reader}`, known: false },
});
const KEPT_READERS = {
	modelChanges: keptReader("model changes"),
	credentialPins: keptReader("credential pins"),
	storedMessages: keptReader("stored messages"),
	promptCache: keptReader("prompt cache"),
	promptRecords: keptReader("prompt and tool records"),
	journaledPrompts: keptReader("journaled prompts"),
	reasoningBoundaries: keptReader("reasoning boundaries"),
	sideUsage: keptReader("side calls' usage"),
	evalHistory: keptReader("eval history"),
	todoList: keptReader("to-do list"),
	modelMentions: keptReader("model mentions"),
	references: keptReader("image numbers and secrets"),
} as const satisfies Record<string, KeptReader>;
/** The kept readers that have read the session under measurement, counted or not. */
const readBefore = new Set<KeptReader>();
const firstTurnWalk = (reader: string): Site => ({ site: `first turn: ${reader}`, known: true, headsOnly: true });
/** The first turn's `checkCompaction` walks the branch once; that of each later turn counts. */
const FIRST_CHECK_COMPACTION = firstTurnWalk("checkCompaction, the whole branch once");
/**
 * The readers that walk the session once at the first request after an open, found by a frame of their callers and
 * known in the first turn alone. Upstream's full load walks at its first request too.
 */
const FIRST_TURN_WALKS: readonly { frame: string; site: Site }[] = [
	{
		// The whole file when it holds no such record; later calls read only the entries appended since.
		frame: "recordedProviderFallbacks",
		site: firstTurnWalk("provider fallbacks, the file back to the newest record"),
	},
	{ frame: "recordedImageDrops", site: firstTurnWalk("image drops, the whole file once per load") },
	{
		frame: "#recordModelCallSystemPrompt",
		site: firstTurnWalk("session contract, the file back to the newest session_init"),
	},
	{
		frame: "demotedReasoningRefusals",
		site: firstTurnWalk("reasoning refusals, the whole branch once per session"),
	},
	{ frame: "date-cwd-reminder.ts", site: firstTurnWalk("date and folder notes, the branch since the last /clear") },
];
interface SourceFrame {
	readonly fn: string;
	readonly file: string;
	readonly line: string;
}
const UNATTRIBUTED: Site = { site: "unattributed", known: false };
/**
 * The listed walk sites (`WALK-SITES.md` of the release work), each found by a frame on the stack of a sampled read;
 * a read under several counts for each. Reporting only: the bound reads every visit outside the known sites.
 */
const NAMED_SITES: readonly { site: string; frame: string }[] = [
	{ site: "1 tree position", frame: "computeTreePosition" },
	{ site: "4 context build", frame: "buildSessionContext" },
	{ site: "7 thinking display", frame: "noteDisplayableThinkingContent" },
	{ site: "13 tree picker", frame: "TreeSelector" },
	{ site: "14 turn-persistence state", frame: "turn-persistence.ts" },
	{ site: "16 re-cool", frame: "recoolEntries" },
	{ site: "17 checkCompaction", frame: "checkCompaction" },
	{ site: "18/27 TUI render", frame: "renderNow" },
	{ site: "19 selector fallback", frame: "requestedSelectorFallback" },
	{ site: "21 branchPath", frame: "branchPath" },
	{ site: "23 pathTo", frame: "pathTo" },
	{ site: "24 context usage", frame: "getContextUsage" },
	{ site: "unlisted: snapcompact archive lookup", frame: "archiveEntry" },
];

// ── Counting ────────────────────────────────────────────────────────────────

interface CountWindow {
	readonly startedAt: number;
	readonly bySite: Map<Site, Set<object>>;
	/** Cold records read outside the known sites. */
	readonly coldRecords: Set<string>;
	readonly allColdRecords: Set<string>;
	diskLines: number;
	readonly samples: Map<string, number>;
	readonly namedSamples: Map<string, number>;
}

interface OperationCount {
	/** Entries visited outside the known sites, the added ones and the session-file lines read back. */
	readonly visits: number;
	/** Cold bodies read outside the known sites. */
	readonly coldReads: number;
	readonly allColdReads: number;
	/** Entries each seam's site visited, known and required. */
	readonly bySite: Readonly<Record<string, number>>;
	readonly added: number;
	readonly diskLines: number;
	readonly sites: readonly string[];
	readonly named: readonly string[];
	readonly ms: number;
	readonly problem?: string;
}

const windows = new Map<string, CountWindow>();
let paused = 0;
/** The site of the innermost seam the running code is inside, for the seam's synchronous extent. */
let site: Site | undefined;
/** The site of an asynchronous seam (`checkCompaction`), carried across its awaits. */
const asyncSite = new AsyncLocalStorage<Site>();

function counting(): boolean {
	return paused === 0 && windows.size > 0;
}

function quietly<T>(read: () => T): T {
	paused++;
	try {
		return read();
	} finally {
		paused--;
	}
}

function openWindow(name: string): void {
	if (windows.has(name)) return;
	windows.set(name, {
		startedAt: performance.now(),
		bySite: new Map(),
		coldRecords: new Set(),
		allColdRecords: new Set(),
		diskLines: 0,
		samples: new Map(),
		namedSamples: new Map(),
	});
}

let countedReads = 0;

function noteEntry(entry: object, at?: Site): void {
	if (!counting()) return;
	const key = at ?? siteOfRead();
	if (!key.known && ++countedReads % SAMPLE_EVERY === 0) {
		const frames = callerFrames(80);
		const chain = callerChain(frames);
		const named = NAMED_SITES.filter(({ frame }) => frames.some(line => line.includes(frame)));
		for (const window of windows.values()) {
			window.samples.set(chain, (window.samples.get(chain) ?? 0) + 1);
			for (const { site: name } of named) window.namedSamples.set(name, (window.namedSamples.get(name) ?? 0) + 1);
		}
	}
	for (const window of windows.values()) {
		let seen = window.bySite.get(key);
		if (!seen) window.bySite.set(key, (seen = new Set()));
		seen.add(entry);
	}
}

/** The site of a read: its innermost seam's, else in the first turn the walk of {@link FIRST_TURN_WALKS} that made it. */
function siteOfRead(): Site {
	const seamed = site ?? asyncSite.getStore();
	if (seamed || !windows.has("first-turn")) return seamed ?? UNATTRIBUTED;
	const frames = callerFrames(40);
	return FIRST_TURN_WALKS.find(({ frame }) => frames.some(line => line.includes(frame)))?.site ?? UNATTRIBUTED;
}

function noteDiskLines(lines: number): void {
	if (lines === 0 || !counting()) return;
	for (const window of windows.values()) window.diskLines += lines;
}

/** The frames of the running code, innermost first. */
function callerFrames(limit: number): string[] {
	const previous = Error.stackTraceLimit;
	Error.stackTraceLimit = limit;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = previous;
	return stack.split("\n").slice(1);
}

/** The innermost `limit` source frames of `frames`, outside this file and the cold-entry store. */
function sourceFrames(frames: readonly string[], limit: number): SourceFrame[] {
	const found: SourceFrame[] = [];
	for (const frame of frames) {
		const at = /packages\/([\w-]+\/src\/[^:)\s]+):(\d+)/.exec(frame);
		if (!at || /\/cold-entr(?:ies|y-store)\.ts$/.test(at[1]!)) continue;
		found.push({ fn: /at (?:async )?([^\s(]+) \(/.exec(frame)?.[1] ?? "<anonymous>", file: at[1]!, line: at[2]! });
		if (found.length === limit) break;
	}
	return found;
}

function callerChain(frames: readonly string[]): string {
	const chain = sourceFrames(frames, 3).map(({ fn, file, line }) => `${fn} ${file}:${line}`);
	return chain.length > 0 ? chain.join(" < ") : "(no source frame)";
}

/** Run `run` with its visits at `seam`'s site, until an inner seam names another. */
function atSeam<T>(seam: Site, run: () => T): T {
	if (!counting()) return run();
	const outer = site;
	site = seam;
	try {
		return run();
	} finally {
		site = outer;
	}
}

function closeWindow(name: string, added: readonly object[], problem: string | undefined): OperationCount {
	const window = windows.get(name);
	windows.delete(name);
	if (!window) {
		return {
			visits: 0,
			coldReads: 0,
			allColdReads: 0,
			bySite: {},
			added: 0,
			diskLines: 0,
			sites: [],
			named: [],
			ms: 0,
			problem: problem ?? `${name} never began`,
		};
	}
	const counted = new Set<object>(added);
	const bySite: Record<string, number> = {};
	for (const [key, seen] of window.bySite) {
		bySite[key.site] = seen.size;
		if (!key.known) for (const entry of seen) counted.add(entry);
	}
	return {
		visits: counted.size + window.diskLines,
		coldReads: window.coldRecords.size,
		allColdReads: window.allColdRecords.size,
		bySite,
		added: added.length,
		diskLines: window.diskLines,
		sites: [...window.samples]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 10)
			.map(([chain, count]) => `~${count * SAMPLE_EVERY} reads: ${chain}`),
		named: NAMED_SITES.flatMap(({ site: name }) => {
			const count = window.namedSamples.get(name);
			return count ? [`${name} ~${count * SAMPLE_EVERY}`] : [];
		}),
		ms: Math.round(performance.now() - window.startedAt),
		...(problem ? { problem } : {}),
	};
}

// ── Instrumentation ─────────────────────────────────────────────────────────

/** The values of the fields made accessors, by holder (an entry or its message). */
const held = new WeakMap<object, Record<PropertyKey, unknown>>();
/** The entry a holder belongs to. */
const ownerOf = new WeakMap<object, object>();
const fieldAccessors = new Map<PropertyKey, { get(this: object): unknown; set(this: object, value: unknown): void }>();

/** The holder whose accessor serves `key` for `target`: `target`, or the object it inherits the field from. */
function holderOf(target: object, key: PropertyKey): object | undefined {
	for (let at: object | null = target; at; at = Object.getPrototypeOf(at)) {
		const values = held.get(at);
		if (values && Object.hasOwn(values, key)) return at;
	}
	return undefined;
}

function fieldAccessor(key: PropertyKey): { get(this: object): unknown; set(this: object, value: unknown): void } {
	let accessor = fieldAccessors.get(key);
	if (!accessor) {
		accessor = {
			get(this: object): unknown {
				const holder = holderOf(this, key);
				if (!holder) return undefined;
				const owner = ownerOf.get(holder);
				if (owner) noteEntry(owner);
				return held.get(holder)![key];
			},
			set(this: object, value: unknown): void {
				const holder = holderOf(this, key);
				if (holder === this) held.get(holder)![key] = value;
				else Object.defineProperty(this, key, { value, writable: true, enumerable: true, configurable: true });
			},
		};
		fieldAccessors.set(key, accessor);
	}
	return accessor;
}

/** Turn each own writable data field of `holder` into an accessor counting `owner`; accessors already there stay. */
function wrapFields(holder: object, owner: object): void {
	let values = held.get(holder);
	if (!values) held.set(holder, (values = Object.create(null) as Record<PropertyKey, unknown>));
	ownerOf.set(holder, owner);
	for (const key of Reflect.ownKeys(holder)) {
		const descriptor = Object.getOwnPropertyDescriptor(holder, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.configurable || !descriptor.writable) continue;
		values[key] = descriptor.value;
		const { get, set } = fieldAccessor(key);
		Object.defineProperty(holder, key, { get, set, enumerable: descriptor.enumerable, configurable: true });
	}
}

function messageOf(entry: object): object | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(entry, "message");
	if (!descriptor) return undefined;
	const value: unknown = "value" in descriptor ? descriptor.value : descriptor.get?.call(entry);
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}

/** The hidden slots that name a cold entry's record (`cold-entries.ts`), found on the first cold entry. */
let coldSlots: { store: symbol; offset: symbol } | undefined;

function coldRecordOf(entry: object): { store: object; offset: number } | undefined {
	if (!coldSlots) {
		const symbols = Object.getOwnPropertySymbols(entry);
		const store = symbols.find(symbol => symbol.description === "omp.coldStore");
		const offset = symbols.find(symbol => symbol.description === "omp.coldOffset");
		if (!store || !offset) return undefined;
		coldSlots = { store, offset };
	}
	const slots = entry as Record<symbol, unknown>;
	const store = slots[coldSlots.store];
	if (typeof store !== "object" || store === null) return undefined;
	const offset = slots[coldSlots.offset];
	return { store, offset: typeof offset === "number" ? offset : 0 };
}

const instrumented = new WeakSet<object>();
const recordEntries = new WeakMap<object, Map<number, object>>();
const storeNumbers = new WeakMap<object, number>();
let storesSeen = 0;
const recordTokens = new Map<string, object>();

function instrumentEntry(entry: object): void {
	wrapFields(entry, entry);
	const message = messageOf(entry);
	if (message) wrapFields(message, entry);
	instrumented.add(entry);
	const record = coldRecordOf(entry);
	if (!record) return;
	let byOffset = recordEntries.get(record.store);
	if (!byOffset) recordEntries.set(record.store, (byOffset = new Map()));
	byOffset.set(record.offset, entry);
}

function noteColdRecord(record: ColdRecord): void {
	if (!counting()) return;
	let store = storeNumbers.get(record.store);
	if (store === undefined) storeNumbers.set(record.store, (store = storesSeen++));
	const key = `${store}:${record.offset}`;
	const at = siteOfRead();
	for (const window of windows.values()) {
		window.allColdRecords.add(key);
		if (!at.known || at.headsOnly) window.coldRecords.add(key);
	}
	let entry = recordEntries.get(record.store)?.get(record.offset);
	if (!entry) {
		entry = recordTokens.get(key);
		if (!entry) recordTokens.set(key, (entry = { record: key }));
	}
	noteEntry(entry, at);
}

const instrumentedLists = new WeakSet<object>();

function instrumentList(list: readonly unknown[]): void {
	const target = list as unknown[];
	for (let index = 0; index < target.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(target, index);
		if (!descriptor || !("value" in descriptor) || !descriptor.configurable) continue;
		const value: unknown = descriptor.value;
		if (typeof value !== "object" || value === null) continue;
		const entry: object = value;
		Object.defineProperty(target, index, {
			get(): unknown {
				noteEntry(entry);
				return entry;
			},
			set(next: unknown): void {
				Object.defineProperty(target, index, { value: next, writable: true, enumerable: true, configurable: true });
			},
			enumerable: true,
			configurable: true,
		});
	}
	instrumentedLists.add(target);
}

const instrumentedMaps = new WeakSet<object>();

function instrumentIdIndex(byId: Map<string, SessionEntry>): void {
	if (instrumentedMaps.has(byId)) return;
	instrumentedMaps.add(byId);
	const own = (name: PropertyKey, value: unknown) =>
		Object.defineProperty(byId, name, { value, writable: true, enumerable: false, configurable: true });
	own("get", function (this: Map<string, SessionEntry>, key: string): SessionEntry | undefined {
		const entry = Map.prototype.get.call(this, key) as SessionEntry | undefined;
		if (entry) noteEntry(entry);
		return entry;
	});
	own("values", function* (this: Map<string, SessionEntry>): Generator<SessionEntry> {
		for (const entry of Map.prototype.values.call(this) as Iterable<SessionEntry>) {
			noteEntry(entry);
			yield entry;
		}
	});
	const pairs = function* (this: Map<string, SessionEntry>): Generator<[string, SessionEntry]> {
		for (const pair of Map.prototype.entries.call(this) as Iterable<[string, SessionEntry]>) {
			noteEntry(pair[1]);
			yield pair;
		}
	};
	own("entries", pairs);
	own(Symbol.iterator, pairs);
	own(
		"forEach",
		function (
			this: Map<string, SessionEntry>,
			visit: (entry: SessionEntry, id: string, map: Map<string, SessionEntry>) => void,
			thisArg?: unknown,
		): void {
			Map.prototype.forEach.call(this, (entry: SessionEntry, id: string, map: Map<string, SessionEntry>) => {
				noteEntry(entry);
				visit.call(thisArg, entry, id, map);
			});
		},
	);
}

/** The manager's entry index, caught as the manager reads its leaf through it. */
function entryIndexOf(manager: SessionManager): SessionEntryIndex {
	const leafId = SessionEntryIndex.prototype.leafId;
	const caught: { index?: SessionEntryIndex } = {};
	SessionEntryIndex.prototype.leafId = function (this: SessionEntryIndex) {
		caught.index = this;
		return leafId.call(this);
	};
	try {
		manager.getLeafId();
	} finally {
		SessionEntryIndex.prototype.leafId = leafId;
	}
	if (!caught.index) throw new Error("The session manager read its leaf through no entry index.");
	return caught.index;
}

function instrumentSession(manager: SessionManager): void {
	quietly(() => {
		const entries = manager.getEntriesView();
		for (const entry of entries) instrumentEntry(entry);
		instrumentList(entries);
		instrumentList(manager.getBranchView());
		instrumentIdIndex(entryIndexOf(manager).entriesById());
	});
}

function addedEntries(manager: SessionManager): object[] {
	return quietly(() => manager.getEntriesView().filter(entry => !instrumented.has(entry)));
}

type Method = (this: unknown, ...args: unknown[]) => unknown;

function replaceMethod(target: object, name: string, wrap: (original: Method) => Method): () => void {
	const methods = target as Record<string, unknown>;
	const original = methods[name];
	if (typeof original !== "function") throw new Error(`No method ${name} to count through`);
	methods[name] = wrap(original as Method);
	return () => {
		methods[name] = original;
	};
}

/** Run `run` with its visits at `at`: a site, or the one of this call of a kept reader. */
function through<T>(at: Site | KeptReader, run: () => T): T {
	if (!("first" in at)) return atSeam(at, run);
	const call = readBefore.has(at) ? at.later : at.first;
	readBefore.add(at);
	return atSeam(call, run);
}

/** A seam on `target[name]`: the visits made inside a call are at `site`'s site, until an inner seam names another. */
function seam(target: object, name: string, at: Site | KeptReader): () => void {
	return replaceMethod(
		target,
		name,
		method =>
			function (this: unknown, ...args: unknown[]): unknown {
				return through(at, () => method.apply(this, args));
			},
	);
}

/**
 * A seam on a module's exported function. Bun's spy takes the place of the binding both the module's importers and the
 * module itself call, so a call from inside the module passes through it too.
 */
function exportSeam(module: object, name: string, at: Site | KeptReader): () => void {
	const exports = module as Record<string, Method>;
	const original = exports[name];
	if (typeof original !== "function") throw new Error(`No export ${name} to count through`);
	const spy = spyOn(exports, name).mockImplementation(function (this: unknown, ...args: unknown[]): unknown {
		return through(at, () => original.apply(this, args));
	});
	return () => spy.mockRestore();
}

/** Whether a `getEntries` call no seam names is the replay's own copy, made by its private `#renderInitialMessages`. */
function replayCopy(): boolean {
	if (site !== undefined || asyncSite.getStore() !== undefined || !counting()) return false;
	return sourceFrames(callerFrames(8), 1)[0]?.fn === "#renderInitialMessages";
}

/** The seams, the cold store's reads and the new branches, installed for the measurements and removed after. */
function installCounting(): () => void {
	const undo = [
		replaceMethod(
			ColdEntryStore.prototype,
			"materialize",
			materialize =>
				function (this: unknown, ...args: unknown[]): unknown {
					noteColdRecord(args[0] as ColdRecord);
					return materialize.apply(this, args);
				},
		),
		replaceMethod(
			ColdEntryStore.prototype,
			"parse",
			parse =>
				function (this: unknown, ...args: unknown[]): unknown {
					noteColdRecord(args[0] as ColdRecord);
					return parse.apply(this, args);
				},
		),
		seam(SessionEntryIndex.prototype, "treePosition", SITES.tree),
		seam(SessionEntryIndex.prototype, "refreshBranchFacts", SITES.factsRebuild),
		exportSeam(coldEntryPolicy, "coldBoundaryUnder", SITES.wholeBoundary),
		exportSeam(coldEntries, "convertColdEntries", SITES.wholeBoundary),
		seam(SessionManager.prototype, "getBranchFromCut", SITES.fromCut),
		seam(SessionManager.prototype, "recoolEntries", SITES.recool),
		seam(AgentSession.prototype, "getContextUsage", SITES.contextUsage),
		seam(SessionManager.prototype, "buildSessionContext", SITES.contextBuild),
		seam(SessionManager.prototype, "buildTranscriptSinceCompaction", SITES.contextBuild),
		seam(SessionEntryIndex.prototype, "pathTo", SITES.pathTo),
		seam(VibeSessionRegistry.prototype, "rehydrate", SITES.vibeRehydrate),
		seam(SessionEntryIndex.prototype, "tree", SITES.pickerTree),
		exportSeam(todo, "getTodoHudVisibility", SITES.todoHud),
		exportSeam(todo, "getLatestTodoSnapshotIdentity", SITES.todoHud),
		exportSeam(treeEntryLabels, "collectToolCalls", SITES.pickerToolCalls),
		exportSeam(treeSelector, "entryTabShows", SITES.pickerTabFilter),
		exportSeam(treeEntryLabels, "entrySearchText", SITES.pickerSearchText),
		exportSeam(treeSelector, "TreeSelector", SITES.pickerBody),
		// The published build's picker has no Branches tab, so the conversation tree this one builds for it counts.
		exportSeam(conversationTree, "sessionConversationTree", UNATTRIBUTED),
		seam(SessionManager.prototype, "getLastModelChangeRole", KEPT_READERS.modelChanges),
		seam(SessionManager.prototype, "getLastModelChange", KEPT_READERS.modelChanges),
		seam(SessionManager.prototype, "getCredentialPins", KEPT_READERS.credentialPins),
		seam(TurnPersistenceIndex.prototype, "sync", KEPT_READERS.storedMessages),
		seam(PromptCacheObservationReader.prototype, "read", KEPT_READERS.promptCache),
		exportSeam(sessionTools, "branchPromptRecords", KEPT_READERS.promptRecords),
		exportSeam(storedSystemPrompt, "journaledPromptDigests", KEPT_READERS.journaledPrompts),
		exportSeam(appendOnlySystemPrompt, "reasoningBoundaries", KEPT_READERS.reasoningBoundaries),
		exportSeam(sessionStats, "activeModelUsages", KEPT_READERS.sideUsage),
		exportSeam(agentSession, "hasEvalActivity", KEPT_READERS.evalHistory),
		exportSeam(todo, "latestTodoPhases", KEPT_READERS.todoList),
		exportSeam(modelMentions, "branchModelMentions", KEPT_READERS.modelMentions),
		exportSeam(branchReferences, "branchReferences", KEPT_READERS.references),
		replaceMethod(
			SessionManager.prototype,
			"getEntries",
			getEntries =>
				function (this: unknown, ...args: unknown[]): unknown {
					const copy = () => getEntries.apply(this, args);
					return replayCopy() ? atSeam(SITES.replayCopies, copy) : copy();
				},
		),
		replaceMethod(
			SessionMaintenance.prototype,
			"checkCompaction",
			checkCompaction =>
				function (this: unknown, ...args: unknown[]): unknown {
					const at = windows.has("first-turn") ? FIRST_CHECK_COMPACTION : SITES.checkCompaction;
					return asyncSite.run(at, () => checkCompaction.apply(this, args));
				},
		),
		replaceMethod(
			SessionEntryIndex.prototype,
			"branchView",
			branchView =>
				function (this: unknown, ...args: unknown[]): unknown {
					const branch = atSeam(SITES.branchView, () => branchView.apply(this, args));
					if (counting() && Array.isArray(branch) && !instrumentedLists.has(branch)) {
						quietly(() => instrumentList(branch));
					}
					return branch;
				},
		),
	];
	return () => {
		for (const restore of undo.reverse()) restore();
	};
}

const SESSION_FILE_READS = [
	"readText",
	"readTextSync",
	"readTextRangeSync",
	"readTextSlices",
	"readStoredSlices",
	"readTextFrom",
	"readChunks",
	"readTextRefreshing",
	"readTextRefreshingCapped",
	"readChunksRefreshing",
	"scanLines",
] as const;

function newlines(value: unknown): number {
	let count = 0;
	if (typeof value === "string") {
		for (let at = value.indexOf("\n"); at >= 0; at = value.indexOf("\n", at + 1)) count++;
	} else if (value instanceof Uint8Array) {
		for (let at = value.indexOf(10); at >= 0; at = value.indexOf(10, at + 1)) count++;
	} else if (Array.isArray(value)) {
		for (const item of value) count += newlines(item);
	} else if (typeof value === "object" && value !== null) {
		const read = value as { text?: unknown; bytes?: unknown };
		count += newlines(read.text) + newlines(read.bytes);
	}
	return count;
}

async function* countedChunks(chunks: AsyncIterable<unknown>): AsyncGenerator<unknown> {
	for await (const chunk of chunks) {
		noteDiskLines(newlines(chunk));
		yield chunk;
	}
}

function countLinesOf(result: unknown): unknown {
	if (result instanceof Promise) {
		return result.then(value => {
			noteDiskLines(newlines(value));
			return value;
		});
	}
	if (typeof result === "object" && result !== null && Symbol.asyncIterator in result) {
		return countedChunks(result as AsyncIterable<unknown>);
	}
	noteDiskLines(newlines(result));
	return result;
}

/** Count each line of `file` that a read through `storage` returns while a window is open. */
function countSessionFileReads(storage: FileSessionStorage, file: string): void {
	const methods = storage as unknown as Record<string, unknown>;
	for (const name of SESSION_FILE_READS) {
		const read = methods[name];
		if (typeof read !== "function") continue;
		Object.defineProperty(storage, name, {
			value(this: unknown, ...args: unknown[]): unknown {
				if (args[0] !== file) return read.apply(this, args);
				const visit = args[1];
				if (name === "scanLines" && typeof visit === "function") {
					args[1] = (line: string): unknown => {
						noteDiskLines(1);
						return visit(line);
					};
					return read.apply(this, args);
				}
				return countLinesOf(read.apply(this, args));
			},
			writable: true,
			enumerable: false,
			configurable: true,
		});
	}
}

/** Run one operation, or one with a window opened inside it, and count what it read. */
async function measureOperation(
	manager: SessionManager,
	names: readonly [Operation, ...Operation[]],
	run: () => Promise<string | undefined>,
): Promise<Partial<Record<Operation, OperationCount>>> {
	instrumentSession(manager);
	openWindow(names[0]);
	let problem: string | undefined;
	try {
		problem = await run();
	} catch (error) {
		problem = error instanceof Error ? (error.stack ?? error.message) : String(error);
	}
	const added = addedEntries(manager);
	const counts: Partial<Record<Operation, OperationCount>> = {};
	for (const name of names) counts[name] = closeWindow(name, added, problem);
	windows.clear();
	return counts;
}

// ── The sessions ────────────────────────────────────────────────────────────

function prose(label: string, length: number): string {
	const text = `${label}: ${"the lexer keeps each token's span and source offset for the parser; ".repeat(Math.ceil(length / 60))}`;
	return text.slice(0, length);
}

function assistant(content: unknown[], stopReason: "stop" | "toolUse", timestamp: number) {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: MODEL,
		usage: {
			input: 1200,
			output: 80,
			cacheRead: 1000,
			cacheWrite: 0,
			totalTokens: 2280,
			cost: { input: 0.0048, output: 0.0016, cacheRead: 0.0002, cacheWrite: 0, total: 0.0066 },
		},
		stopReason,
		timestamp,
	};
}

interface ToolShape {
	readonly name: string;
	args(n: number, file: string): Record<string, unknown>;
	output(n: number): string;
	details(n: number, file: string): unknown;
}

const TOOLS: readonly ToolShape[] = [
	{
		name: "read",
		args: (_n, file) => ({ path: file }),
		output: n => prose(`1:export function scan${n}`, 160),
		details: (n, file) => ({
			kind: "file",
			resolvedPath: file,
			totalLines: 40,
			displayContent: { text: prose(`export function scan${n}`, 400), startLine: 1 },
		}),
	},
	{
		name: "bash",
		args: n => ({ command: `bun test test/parser-${n % 89}.test.ts` }),
		output: n => prose(`bun test v1.4 run ${n}`, 160),
		details: n => ({
			wallTimeMs: 900 + (n % 400),
			timeoutSeconds: 300,
			access: "execute",
			replies: [prose(`report ${n}`, 360)],
		}),
	},
	{
		name: "edit",
		args: (n, file) => ({ path: file, old_string: prose(`old ${n}`, 90), new_string: prose(`new ${n}`, 90) }),
		output: (n: number) => `Updated src/parser/module-${n % 97}.ts`,
		details: (n, file) => ({
			diff: `@@ -${n % 40},3 +${n % 40},3 @@\n-${prose(`old ${n}`, 90)}\n+${prose(`new ${n}`, 90)}\n ${prose(`context ${n}`, 120)}`,
			firstChangedLine: n % 40,
			path: file,
		}),
	},
];

interface Sink {
	message(message: object): string;
	custom(customType: string, data: unknown): string;
	now(): number;
}

/** Appends through the session manager, as the CLI does while it runs. */
class ManagerSink implements Sink {
	constructor(readonly manager: SessionManager) {}
	message(message: object): string {
		return this.manager.appendMessage(message as Parameters<SessionManager["appendMessage"]>[0]);
	}
	custom(customType: string, data: unknown): string {
		return this.manager.appendCustomEntry(customType, data);
	}
	now(): number {
		return Date.now();
	}
}

/** Lines in the session file format, one entry each, a second apart, chained from `leaf`. */
class LineSink implements Sink {
	readonly lines: string[] = [];
	leaf: string;
	count = 0;
	#clock: number;
	readonly #runtime: unknown;

	constructor(leaf: string, runtime: unknown, clock: number) {
		this.leaf = leaf;
		this.#runtime = runtime;
		this.#clock = clock;
	}

	add(type: string, fields: Record<string, unknown>, parentId: string = this.leaf): string {
		const id = (0x10000000 + this.count++).toString(16);
		this.#clock += 1_000;
		const timestamp = new Date(this.#clock).toISOString();
		this.lines.push(`${JSON.stringify({ type, id, parentId, timestamp, runtime: this.#runtime, ...fields })}\n`);
		this.leaf = id;
		return id;
	}

	message(message: object): string {
		return this.add("message", { message });
	}

	custom(customType: string, data: unknown): string {
		return this.add("custom", { customType, data });
	}

	now(): number {
		return this.#clock;
	}
}

/** One round; returns its prompt's id. Reads go to `readPath` when given, else to a module of the round. */
function writeRound(sink: Sink, n: number, readPath?: string): string {
	const tool = readPath ? TOOLS[0]! : TOOLS[n % TOOLS.length]!;
	const file = readPath ?? `src/parser/module-${n % 97}.ts`;
	const callId = `toolu_${n.toString(16).padStart(12, "0")}`;
	const prompt = sink.message({
		role: "user",
		content: [{ type: "text", text: prose(`Request ${n}`, 96) }],
		timestamp: sink.now(),
	});
	sink.message(
		assistant(
			[
				{ type: "text", text: prose(`Plan ${n}`, 80) },
				{ type: "toolCall", id: callId, name: tool.name, arguments: tool.args(n, file) },
			],
			"toolUse",
			sink.now(),
		),
	);
	sink.custom(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: callId,
		toolName: tool.name,
		startedAt: new Date(sink.now()).toISOString(),
	});
	sink.message({
		role: "toolResult",
		toolCallId: callId,
		toolName: tool.name,
		content: [{ type: "text", text: tool.output(n) }],
		details: tool.details(n, file),
		isError: false,
		timestamp: sink.now(),
	});
	sink.message(assistant([{ type: "text", text: prose(`Answer ${n}`, 120) }], "stop", sink.now()));
	return prompt;
}

/** A checkpoint, an exploration, and its rewind: the exploration stays on a side branch. */
function writeRewind(sink: LineSink, n: number): void {
	const goal = "Try an incremental lexer behind a checkpoint";
	const report = prose("The incremental lexer re-scans whole lines; keep the batch lexer", 140);
	sink.message({ role: "user", content: [{ type: "text", text: goal }], timestamp: sink.now() });
	const checkpointCall = `toolu_cp${n.toString(16).padStart(8, "0")}`;
	sink.message(
		assistant(
			[{ type: "toolCall", id: checkpointCall, name: "checkpoint", arguments: { goal } }],
			"toolUse",
			sink.now(),
		),
	);
	const startedAt = new Date(sink.now()).toISOString();
	sink.custom(TOOL_EXECUTION_START_CUSTOM_TYPE, { toolCallId: checkpointCall, toolName: "checkpoint", startedAt });
	const checkpoint = sink.message({
		role: "toolResult",
		toolCallId: checkpointCall,
		toolName: "checkpoint",
		content: [{ type: "text", text: "Checkpoint created" }],
		details: { goal, startedAt },
		isError: false,
		timestamp: sink.now(),
	});
	writeRound(sink, n);
	const rewindCall = `toolu_rw${n.toString(16).padStart(8, "0")}`;
	sink.message(
		assistant([{ type: "toolCall", id: rewindCall, name: "rewind", arguments: { report } }], "toolUse", sink.now()),
	);
	sink.custom(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: rewindCall,
		toolName: "rewind",
		startedAt: new Date(sink.now()).toISOString(),
	});
	sink.message({
		role: "toolResult",
		toolCallId: rewindCall,
		toolName: "rewind",
		content: [{ type: "text", text: "Rewound to the checkpoint" }],
		details: { report, rewound: true },
		isError: false,
		timestamp: sink.now(),
	});
	sink.add("branch_summary", { fromId: checkpoint, summary: report }, checkpoint);
	sink.add("custom_message", {
		customType: REWIND_REPORT_MESSAGE_TYPE,
		content: `rewound\nReport:\n${report}`,
		display: false,
		details: { report, startedAt, rewoundAt: new Date(sink.now()).toISOString() },
	});
}

interface WrittenSession {
	readonly file: string;
	readonly entries: number;
}

interface SessionHead {
	readonly file: string;
	readonly compaction: string;
	readonly runtime: unknown;
	readonly entries: number;
}

/** The head, written through the session manager: rounds and a compaction. */
async function writeHead(dir: string, storage: FileSessionStorage): Promise<SessionHead> {
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendModelChange(`anthropic/${MODEL}`);
	manager.appendThinkingLevelChange("high");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	if (!file) throw new Error("The session manager made no session file.");
	await manager.setSessionName("Lexer rework", "user");
	const sink = new ManagerSink(manager);
	let kept = "";
	for (let n = 0; n < HEAD_ROUNDS; n++) {
		const prompt = writeRound(sink, n);
		if (n === HEAD_ROUNDS - 4) kept = prompt;
	}
	const compaction = manager.appendCompaction(prose("Summary of the first requests", 400), undefined, kept, 40_000);
	const written = manager.getEntry(compaction);
	if (written?.type !== "compaction") throw new Error("The first compaction is not in the session.");
	const head = { file, compaction, runtime: written.runtime, entries: manager.getEntries().length };
	await manager.close();
	return head;
}

/** A session of about `size` entries at a new file under `dir`; the last round reads `notes`. */
async function writeLongSession(dir: string, size: number, notes: string): Promise<WrittenSession> {
	const storage = new FileSessionStorage();
	// The head and its compaction lie days back, so the lines after them, a second apart, stay in the past.
	const start = Date.now() - 3 * 86_400_000;
	setSystemTime(new Date(start));
	const head = await writeHead(dir, storage).finally(() => setSystemTime());

	const sink = new LineSink(head.compaction, head.runtime, start + 60_000);
	const ending = (KEPT_ROUNDS + TAIL_ROUNDS) * ROUND_ENTRIES + 1;
	const middle = size - head.entries - ending;
	const rounds = Math.floor(middle / (ROUND_ENTRIES + 1 / NOTE_EVERY));
	const edited = Math.floor(rounds / 3);
	const rewound = Math.floor((2 * rounds) / 3);
	let n = HEAD_ROUNDS;
	for (let round = 0; sink.count < middle; round++) {
		if (round === edited) {
			const fork = sink.leaf;
			writeRound(sink, n++);
			sink.leaf = fork;
		}
		if (round === rewound) writeRewind(sink, n++);
		writeRound(sink, n++);
		if (round % NOTE_EVERY === NOTE_EVERY - 1) {
			sink.add("custom_message", {
				customType: "ext-note",
				content: prose(`Build status after round ${n}`, 100),
				display: true,
				details: { round: n },
			});
		}
	}
	let firstKept = "";
	for (let round = 0; round < KEPT_ROUNDS; round++) {
		const prompt = writeRound(sink, n++);
		if (round === 0) firstKept = prompt;
	}
	sink.add("compaction", {
		summary: prose("Summary of the lexer rework so far", 600),
		firstKeptEntryId: firstKept,
		tokensBefore: 180_000,
	});
	// The last two rounds read the same file, so the prune committed as the measured turn ends has a stale read to blank.
	for (let round = 0; round < TAIL_ROUNDS; round++)
		writeRound(sink, n++, round >= TAIL_ROUNDS - 2 ? notes : undefined);

	const writer = storage.openWriter(head.file, { flags: "a" });
	for (let at = 0; at < sink.lines.length; at += 4096) await writer.append(sink.lines.slice(at, at + 4096).join(""));
	await writer.close();
	return { file: head.file, entries: head.entries + sink.count };
}

// ── The measurements ────────────────────────────────────────────────────────

interface Probes {
	readonly listLength: number;
	readonly listCopy: number;
	readonly branchLength: number;
	readonly branchCopy: number;
	readonly ids: number;
	readonly idLookups: number;
}

/** Walks that read no field of an entry, each over one of the manager's containers. */
function probe(manager: SessionManager): Probes {
	instrumentSession(manager);
	const { listLength, branchLength, ids } = quietly(() => ({
		listLength: manager.getEntriesView().length,
		branchLength: manager.getBranchView().length,
		ids: manager.getEntriesView().map(entry => entry.id),
	}));
	const visitsOf = (walk: () => void): number => {
		openWindow("probe");
		walk();
		return closeWindow("probe", [], undefined).visits;
	};
	return {
		listLength,
		listCopy: visitsOf(() => void [...manager.getEntriesView()]),
		branchLength,
		branchCopy: visitsOf(() => void [...manager.getBranchView()]),
		ids: ids.length,
		idLookups: visitsOf(() => {
			for (const id of ids) manager.getEntry(id);
		}),
	};
}

interface SizeRun {
	readonly size: number;
	readonly entries: number;
	readonly cold: number;
	readonly writeMs: number;
	readonly openMs: number;
	readonly shapeProblem?: string;
	readonly probes: Probes;
	readonly counts: Partial<Record<Operation, OperationCount>>;
}

async function measure(size: number): Promise<SizeRun> {
	initTheme();
	resetSettingsForTest();
	using tempDir = TempDir.createSync("@omp-entry-visits-");
	const dir = tempDir.path();
	await Settings.init({ inMemory: true, cwd: dir });
	const notes = path.join(dir, "notes.txt");
	await Bun.write(notes, "lexer notes\nkeep the batch lexer\nspans are byte offsets\n");

	let started = performance.now();
	const written = await writeLongSession(dir, size, notes);
	const writeMs = Math.round(performance.now() - started);
	const storage = new FileSessionStorage();
	countSessionFileReads(storage, written.file);
	/** Whether the turn under way has called `read`. No turn is under way yet. */
	let readCalled = true;
	let requests: MessagesRequest[] = [];
	readBefore.clear();
	started = performance.now();
	const opened = await openAgentSession(
		written.file,
		dir,
		storage,
		{ toolNames: ["read"], settings: Settings.isolated({ "compaction.enabled": true, "retry.enabled": false }) },
		turn => {
			// The first request of a turn that offers `read` calls it once; every other request gets text.
			if (!readCalled && requests.at(-1)?.tools?.some(tool => tool.name === "read")) {
				readCalled = true;
				return toolCallAnswer(turn, "read", { path: notes });
			}
			return answer(turn);
		},
	);
	const openMs = Math.round(performance.now() - started);
	requests = opened.requests;
	const { manager, session } = opened;
	const term = createModeTerminal();
	const ui: { mode?: InteractiveMode } = {};
	const counts: Partial<Record<Operation, OperationCount>> = {};
	try {
		const shape = quietly(() => ({
			entries: manager.getEntriesView().length,
			cold: manager.coldStoreStats().coldEntries,
		}));
		const shapeProblem =
			shape.cold < shape.entries / 2
				? `only ${shape.cold} of ${shape.entries} entries are cold after the resume`
				: undefined;
		const probes = probe(manager);

		Object.assign(
			counts,
			await measureOperation(manager, ["render"], async () => {
				const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
				ui.mode = mode;
				await mode.init({ suppressWelcomeIntro: true, clearInitialTerminalHistory: true });
				await mode.renderInitialMessages({ preserveExistingChat: true });
				await Bun.sleep(STARTUP_BACKGROUND_WAIT_MS);
				await term.settle();
				return mode.shell.transcript.length > 0 ? undefined : "the first render drew no transcript block";
			}),
		);
		const mode = ui.mode;
		if (!mode) throw new Error("The interactive mode was not built.");

		/**
		 * One turn that reads the notes, counted under `name`. With `prunes`, it commits a prune as its last reply ends; in
		 * `turn`, the window `turn-end` opens there.
		 */
		const runTurn = (name: "first-turn" | "pruned-turn" | "patched-turn" | "turn", prunes: boolean) =>
			measureOperation(manager, name === "turn" ? ["turn", "turn-end"] : [name], async () => {
				readCalled = false;
				const sent = requests.length;
				const committed = quietly(() => countPruneRecords(manager));
				// The agent's own listeners run as the loop emits; the session's subscribers hear later, after awaits.
				const unsubscribe = session.agent.subscribe(event => {
					if (event.type !== "message_end" || event.message.role !== "assistant") return;
					if (event.message.content.some(block => block.type === "toolCall")) return;
					if (name === "turn") openWindow("turn-end");
					if (prunes) commitStalePrune(session, manager);
				});
				try {
					await session.prompt("Read the notes again and say what changed");
					await session.waitForIdle();
					await term.settle();
				} finally {
					unsubscribe();
				}
				if (requests.length - sent < 2) return `the turn sent ${requests.length - sent} model requests`;
				if (prunes && quietly(() => countPruneRecords(manager)) === committed) {
					return "no prune was committed as the turn ended";
				}
				return undefined;
			});
		Object.assign(counts, await runTurn("first-turn", true));
		Object.assign(counts, await runTurn("pruned-turn", false));
		// What the end of a retried turn does (`TurnRecovery.#writeRecoveryStamps`): it patches the reply it recovered.
		const reply = quietly(() =>
			manager.getBranchView().findLast(entry => entry.type === "message" && entry.message.role === "assistant"),
		);
		if (!reply) throw new Error("The branch holds no reply to patch.");
		await manager.patchEntries([{ entryId: reply.id, message: { continued: true } }]);
		Object.assign(counts, await runTurn("patched-turn", false));
		Object.assign(counts, await runTurn("turn", true));

		Object.assign(
			counts,
			await measureOperation(manager, ["append"], async () => {
				const id = manager.appendMessage({
					role: "user",
					content: "Keep the spans as byte offsets",
					timestamp: Date.now(),
				});
				mode.statusLine.refresh();
				mode.statusLine.facts();
				await term.settle();
				return manager.getLeafId() === id ? undefined : "the appended message is not the leaf";
			}),
		);

		Object.assign(
			counts,
			await measureOperation(manager, ["clear-rebuild"], async () => {
				mode.rebuildChatFromMessages();
				// What Ctrl+L and Alt+L run: the rebuilt chat replayed to the terminal.
				mode.resetDisplayAfterAppearanceRefresh();
				await term.settle();
				return mode.shell.transcript.length > 0 ? undefined : "the rebuild drew no transcript block";
			}),
		);

		Object.assign(
			counts,
			await measureOperation(manager, ["tree-picker"], async () => {
				await mode.showTreeSelector();
				await term.settle();
				const shown = mode.editorAreaDialogOpen();
				// A search on the Branches tab it opens on, then every entry tab, and a search on the last.
				pressKey(mode.shell, "a");
				await term.settle();
				pressKey(mode.shell, "backspace");
				await term.settle();
				for (const tab of ["alt+d", "alt+t", "alt+u", "alt+l", "alt+a"]) {
					pressKey(mode.shell, tab);
					await term.settle();
				}
				pressKey(mode.shell, "a");
				await term.settle();
				return shown ? undefined : "the tree picker did not open";
			}),
		);
		pressKey(mode.shell, "escape");
		pressKey(mode.shell, "escape");
		await term.settle();

		const kept = quietly(() => manager.getBranchView().findLast(entry => entry.type === "message")?.id);
		Object.assign(
			counts,
			await measureOperation(manager, ["compaction"], async () => {
				if (!kept) return "the branch holds no message to keep";
				const compaction = manager.appendCompaction(
					prose("Summary of the notes turn", 300),
					undefined,
					kept,
					200_000,
				);
				return manager.getLeafId() === compaction ? undefined : "the compaction is not the leaf";
			}),
		);

		return {
			size,
			entries: shape.entries,
			cold: shape.cold,
			writeMs,
			openMs,
			...(shapeProblem ? { shapeProblem } : {}),
			probes,
			counts,
		};
	} finally {
		windows.clear();
		ui.mode?.stop();
		await ui.mode?.shell.stop();
		term.dispose();
		await opened.close();
		resetSettingsForTest();
	}
}

/**
 * Commit a prune the way the stale-read pass does at the end of a turn (`#pruneStaleToolResults` and `#commitPrune`
 * in session-maintenance.ts): stale reads blanked by `pruneSupersededToolResults` over the entries from the cut, the
 * prune announced (`notifyPruned`), the prune record appended, then the entries re-cooled. Its work counts as the
 * turn's, as the pass's would. The cache is taken as cold (`idleFlushMs: 0`), so the pass's prompt-cache gate, which
 * the turn's timing decides, cannot hold the prune back.
 */
function commitStalePrune(session: AgentSession, manager: SessionManager): void {
	const result = pruneSupersededToolResults(manager.getBranchFromCut(), session.agent.tokenizer, {
		supersedeKey: readToolSupersedeKey,
		supersedeComplete: isCompleteReadResult,
		protectedTools: [...DEFAULT_PRUNE_CONFIG.protectedTools],
		idleFlushMs: 0,
	});
	if (result.prunedCount === 0) return;
	manager.notifyPruned(result.pruned);
	manager.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, toToolResultPruneData(result.pruned));
	manager.recoolEntries();
}

function countPruneRecords(manager: SessionManager): number {
	let count = 0;
	const entries = manager.getEntriesView();
	for (let index = entries.length - 1; index >= Math.max(0, entries.length - 200); index--) {
		const entry = entries[index]!;
		if (entry.type === "custom" && entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE) count++;
	}
	return count;
}

function describeCount(count: OperationCount | undefined): string {
	if (!count) return "not measured";
	const bySite = Object.entries(count.bySite)
		.map(([name, visited]) => `${name} ${visited}`)
		.join(", ");
	return `${count.visits} visits (${count.added} added, ${count.diskLines} session-file lines), ${count.coldReads} cold bodies outside known sites (${count.allColdReads} in all), by site: ${bySite || "none"}, ${count.ms} ms`;
}

function report(runs: readonly SizeRun[]): string {
	const lines: string[] = [];
	for (const run of runs) {
		lines.push(
			`${run.size} entries: ${run.entries} loaded, ${run.cold} cold; written in ${run.writeMs} ms, resumed in ${run.openMs} ms`,
		);
		for (const operation of OPERATIONS) {
			const count = run.counts[operation];
			lines.push(`  ${operation}: ${describeCount(count)}${count?.problem ? `; problem: ${count.problem}` : ""}`);
			if (count?.named.length) lines.push(`    listed sites (sampled reads): ${count.named.join(", ")}`);
			for (const sampled of count?.sites ?? []) lines.push(`    ${sampled}`);
		}
	}
	return lines.join("\n");
}

/** "bounded", or why not. */
function judge(operation: Operation, small: SizeRun, large: SizeRun): string {
	const problem = small.shapeProblem ?? large.shapeProblem;
	if (problem) return `the sessions are not shaped as the test needs: ${problem}`;
	const [a, b] = [small.counts[operation], large.counts[operation]];
	if (!a || !b) return `${operation} was not measured`;
	if (a.problem || b.problem) return `${operation} did not run as the CLI runs it: ${a.problem ?? b.problem}`;
	const over = MEASURE[operation].filter(metric => b[metric] > a[metric] + SLACK);
	if (over.length === 0) return "bounded";
	const noun: Record<Metric, string> = {
		visits: "entries visited outside the known sites",
		coldReads: "cold bodies read outside the known sites",
	};
	return [
		...over.map(
			metric =>
				`${operation}: ${b[metric]} ${noun[metric]} at ${large.size} entries against ${a[metric]} at ${small.size} (bound ${a[metric] + SLACK})`,
		),
		`  at ${small.size}: ${describeCount(a)}`,
		`  at ${large.size}: ${describeCount(b)}`,
		`  listed sites at ${large.size} (sampled reads): ${b.named.join(", ") || "none"}`,
		"  sampled callers of the reads outside the known sites at the larger size:",
		...b.sites.map(sampled => `    ${sampled}`),
	].join("\n");
}

describe("an operation on a resumed session visits no more entries as the session grows", () => {
	let measured: Promise<readonly [SizeRun, SizeRun]> | undefined;
	let uninstall: (() => void) | undefined;
	const runs = (): Promise<readonly [SizeRun, SizeRun]> => {
		measured ??= (async () => {
			uninstall = installCounting();
			const small = await measure(SMALL);
			const large = await measure(LARGE);
			const known = [
				...Object.values(SITES),
				...Object.values(KEPT_READERS).map(reader => reader.first),
				...FIRST_TURN_WALKS.map(walk => walk.site),
				FIRST_CHECK_COMPACTION,
			].filter(at => at.known);
			console.log(`${report([small, large])}\nknown sites: ${known.map(seamSite => seamSite.site).join(", ")}`);
			return [small, large] as const;
		})();
		return measured;
	};

	afterAll(() => {
		uninstall?.();
	});

	it(
		"sees a walk over the session's entries that reads no field of an entry",
		async () => {
			for (const run of await runs()) {
				expect(run.probes.listCopy).toBe(run.probes.listLength);
				expect(run.probes.branchCopy).toBe(run.probes.branchLength);
				expect(run.probes.idLookups).toBe(run.probes.ids);
			}
		},
		TIMEOUT,
	);

	const promises: Record<Metric, string> = {
		visits: "visits no more entries",
		coldReads: "reads no more cold bodies",
	};
	for (const operation of OPERATIONS) {
		const promise = MEASURE[operation].map(metric => promises[metric]).join(" and ");
		it(
			`${operation} ${promise} at ${LARGE} entries than at ${SMALL}, past a constant`,
			async () => {
				const [small, large] = await runs();
				expect(judge(operation, small, large)).toBe("bounded");
			},
			TIMEOUT,
		);
	}
});
