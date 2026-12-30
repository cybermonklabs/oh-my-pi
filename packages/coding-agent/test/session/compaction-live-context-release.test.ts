/**
 * After a compaction, the parent's live context keeps nothing for a message before the cut, so none of it
 * grows with the session's age. The probe runs a real session in its own process: turns whose prompt, tool
 * call, tool result, steer, answer and custom note carry large bodies, a real `session.compact()`, then one
 * more request. Before the compaction it takes weak references to the values each holder keeps for those
 * messages (each must still be held then).
 *
 * Right after `session.compact()` returns, before any further request (an idle session after `/compact` may
 * send none for a long time), every one of them must be collected: the Agent's messages, the append-only log
 * (whose entries include the session's own assistant messages, so the probe also reads what it holds), the
 * prompt-cache warmer's armed request, the conversion caches and the date/cwd reminder injector keep nothing
 * for a message before the cut, and no string or byte store of the heap may still hold any part of the body of
 * a prompt, steer, tool result or note. The mock declares a prompt cache lifetime, so the warmer keeps a run armed with the last
 * request while the session is idle, as it does for a real provider. After the next request the same holds,
 * the session entries before the cut hold their bodies only in the cold store, and the Agent's tokenizer
 * keeps no estimate for them.
 *
 * Two holders key every message by a short string, which the probe looks for among the heap's strings: the
 * session's persisted-message index (`sessionMessagePersistenceKey`) and the date/cwd reminder injector
 * (role and timestamp). Neither may keep a key for a message before the cut at the compaction, nor after the
 * next request, whose persistence builds the index again after a custom entry moved the leaf. The probe looks
 * for the keys of assistant turns and tool results, which tell the two apart: a user turn's key is the same
 * string in both, and the session's journal of the reminders placed (part of the transcript) holds the first
 * turn's. The injector's state for that turn shows in the copy of it the injector sent.
 *
 * The date/cwd reminder rides on a first turn of its own, before the observed turns, whose copy with the
 * reminder the probe observes on its own. The heap check covers the assistant's bodies too: the eval state
 * snapshot tells eval activity before the cut from what a cold entry keeps in memory, so no context rebuild
 * reads them back into the cold store's cache of the records it read last.
 *
 * A request's own copies of those messages are not values the live context keeps: a message that carries a
 * local field reaches an api as a copy without it, and a turn with a tool call as fragments of its own, each
 * made for the one request. They are read apart from the holders above, by identity, because a holder that
 * keeps one after its request may discard the body first, leaving the message itself as all there is to see.
 * A body copied out of its string, as bytes or as pieces, is held in no message either. Each body carries its
 * mark every 512 characters, and each reading reads every string (across each join of a rope), every property
 * name an object's shape or property table keeps and every byte store of the heap for those marks, however it
 * was made and whatever view wrote it: a piece of a body of 523 characters or more holds a whole mark. The probe
 * holds a string and a buffer of its own with part of the first prompt in each, which every reading must name,
 * and a reading that could not read a cell says so: either is no release. Each form a program can hold the
 * first prompt in is planted in a probe run of its own, and its readings must name the first prompt; the forms
 * the readings cannot see (a `Blob`'s bytes, a piece too short to hold a whole mark, and a function's source
 * text) have a run each that shows they are not seen. A reading in this process, with the JIT on, shows that
 * cells that die while it reads are not reported unread, and another that a live property table whose shape
 * reads as no table's is reported unread, not counted as died.
 *
 * Compiled code is counted in the heap and can keep objects alive, so the probe runs with the JIT off and has
 * the engine drop the code of functions that stopped running at the next collection.
 */
import * as jsc from "bun:jsc";
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { layout, readHeapBytes } from "../helpers/heap-bytes";

const probePath = path.join(import.meta.dir, "../fixtures/compaction-live-context-release-probe.ts");

interface ProbeResult {
	preCut: string[];
	observed: Record<string, number>;
	unheldBefore: string[];
	persistedKeyTargets: number;
	dateCwdKeyTargets: number;
	persistedKeysSeenBefore: number;
	dateCwdKeysSeenBefore: number;
	keysUnseenBefore: string[];
	requestCopiesObserved: number;
	reachableAtCompaction: string[];
	requestCopiesAtCompaction: string[];
	agentMessagesAtCompaction: string[];
	appendOnlyLogAtCompaction: string[];
	heapStringsAtCompaction: string[];
	heapBuffersAtCompaction: string[];
	stringWitnessAtCompaction: string[];
	bufferWitnessAtCompaction: string[];
	unreadAtCompaction: string[];
	stringsReadAtCompaction: number;
	storesReadAtCompaction: number;
	persistedKeysAtCompaction: string[];
	dateCwdKeysAtCompaction: string[];
	dateCwdInjectionAtCompaction: boolean;
	reachableAfterNextRequest: string[];
	requestCopiesAfterNextRequest: string[];
	dateCwdInjectionAfterNextRequest: boolean;
	heapStringsAfterNextRequest: string[];
	heapBuffersAfterNextRequest: string[];
	stringWitnessAfterNextRequest: string[];
	bufferWitnessAfterNextRequest: string[];
	unreadAfterNextRequest: string[];
	stringsReadAfterNextRequest: number;
	storesReadAfterNextRequest: number;
	persistedKeysAfterNextRequest: string[];
	dateCwdKeysAfterNextRequest: string[];
	tokenizerChecked: number;
	tokenizerKeptEstimates: number;
	preCutEntriesWhole: string[];
	transcriptMissing: string[];
	layout: string;
	witnessStringLength: number;
	witnessBufferBytes: number;
	plant: string | null;
}

const LIST_FIELDS = [
	"preCut",
	"unheldBefore",
	"keysUnseenBefore",
	"reachableAtCompaction",
	"requestCopiesAtCompaction",
	"agentMessagesAtCompaction",
	"appendOnlyLogAtCompaction",
	"heapStringsAtCompaction",
	"heapBuffersAtCompaction",
	"stringWitnessAtCompaction",
	"bufferWitnessAtCompaction",
	"unreadAtCompaction",
	"persistedKeysAtCompaction",
	"dateCwdKeysAtCompaction",
	"reachableAfterNextRequest",
	"requestCopiesAfterNextRequest",
	"heapStringsAfterNextRequest",
	"heapBuffersAfterNextRequest",
	"stringWitnessAfterNextRequest",
	"bufferWitnessAfterNextRequest",
	"unreadAfterNextRequest",
	"persistedKeysAfterNextRequest",
	"dateCwdKeysAfterNextRequest",
	"preCutEntriesWhole",
	"transcriptMissing",
];

function isProbeResult(value: unknown): value is ProbeResult {
	if (typeof value !== "object" || value === null) return false;
	const fields: Record<string, unknown> = { ...value };
	return (
		LIST_FIELDS.every(key => Array.isArray(fields[key])) &&
		typeof fields.observed === "object" &&
		typeof fields.persistedKeyTargets === "number" &&
		typeof fields.dateCwdKeyTargets === "number" &&
		typeof fields.persistedKeysSeenBefore === "number" &&
		typeof fields.dateCwdKeysSeenBefore === "number" &&
		typeof fields.dateCwdInjectionAfterNextRequest === "boolean" &&
		typeof fields.dateCwdInjectionAtCompaction === "boolean" &&
		typeof fields.tokenizerChecked === "number" &&
		typeof fields.tokenizerKeptEstimates === "number" &&
		typeof fields.requestCopiesObserved === "number" &&
		typeof fields.stringsReadAtCompaction === "number" &&
		typeof fields.storesReadAtCompaction === "number" &&
		typeof fields.stringsReadAfterNextRequest === "number" &&
		typeof fields.storesReadAfterNextRequest === "number" &&
		typeof fields.layout === "string" &&
		typeof fields.witnessStringLength === "number" &&
		typeof fields.witnessBufferBytes === "number"
	);
}

/** Runs the probe in `root`, with the plant `plant` if given, and returns what it printed. */
async function runProbe(root: string, plant?: string): Promise<{ output: string; json: unknown }> {
	const child = Bun.spawn([process.execPath, probePath, root, ...(plant === undefined ? [] : [plant])], {
		cwd: path.join(import.meta.dir, "../../../.."),
		env: {
			...process.env,
			HOME: path.join(root, "home"),
			USERPROFILE: path.join(root, "home"),
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
			BUN_JSC_useJIT: "0",
			BUN_JSC_useEagerCodeBlockJettisonTiming: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const output = stdout.trim();
	return { output, json: JSON.parse(output) };
}

async function probe(root: string): Promise<{ output: string; result: ProbeResult }> {
	const { output, json } = await runProbe(root);
	if (!isProbeResult(json)) throw new Error(`Unexpected probe output: ${output}`);
	return { output, result: json };
}

let probed: Promise<{ output: string; result: ProbeResult }> | undefined;

/**
 * The probe's one run, which every case reads: its reading after the next request follows the one at the
 * compaction in the same session. No reading says anything unless the cut moved past every observed turn,
 * each holder kept values for those turns before it did, the probe was given copies of messages before the
 * cut to follow by identity, each reading of the heap's strings and stores read all of them and named the
 * probe's own string and buffer, and the heap snapshot showed all but a couple of each holder's keys: a key it cannot show is one this precondition does not read as
 * unheld. The readings after the cut still look for every key, and what they find is held.
 */
function probeOnce(): Promise<{ output: string; result: ProbeResult }> {
	probed ??= (async () => {
		using tempDir = TempDir.createSync("@omp-compaction-live-context-release-");
		const run = await probe(tempDir.path());
		const { output, result } = run;
		expect(result.preCut, output).toEqual(
			expect.arrayContaining(["PROMPT-0", "ARGS-0", "RESULT-0", "STEER-1", "ANSWER-0", "NOTE-0", "PROMPT-3"]),
		);
		for (const holder of [
			"body",
			"agent message",
			"convertToLlm fragment",
			"steering wrapper",
			"convertToLlm output array",
			"append-only log entry",
			"last request message",
		]) {
			expect(result.observed[holder] ?? 0, `${holder}: ${output}`).toBeGreaterThan(0);
		}
		expect(result.unheldBefore, output).toEqual([]);
		expect(result.persistedKeyTargets, output).toBeGreaterThan(0);
		expect(result.dateCwdKeyTargets, output).toBeGreaterThan(0);
		// Each holder's keys must be ones the snapshot can show, which is what the readings read: it shows a
		// live string's text only while no other live string of its length hashes to the same 24 bits, and
		// then only the first of the two it writes (the probe's comment on `seenOf`), so a key it misses is
		// one the precondition cannot read as unheld. It misses about one key in 11,500, so a holder's dozen
		// loses exactly two in about 5e-7 of runs, and either holder loses three or more in about 3e-10:
		// more than two means the holder keys its turns under other strings, or keys none, which is a
		// change in the product.
		const unseenAllowed = 2;
		const persistedUnseen = result.persistedKeyTargets - result.persistedKeysSeenBefore;
		const dateCwdUnseen = result.dateCwdKeyTargets - result.dateCwdKeysSeenBefore;
		expect(result.persistedKeysSeenBefore, output).toBeGreaterThan(0);
		expect(result.dateCwdKeysSeenBefore, output).toBeGreaterThan(0);
		expect(persistedUnseen, output).toBeLessThanOrEqual(unseenAllowed);
		expect(dateCwdUnseen, output).toBeLessThanOrEqual(unseenAllowed);
		// A reading over no copy is blind rather than clean: the copies of the request are what a holder of a
		// message without its body keeps.
		expect(result.requestCopiesObserved, output).toBeGreaterThan(0);
		// A reading of the heap's strings and stores that could not measure where their fields are, or could not
		// read one of them, read nothing as released. The probe holds part of the first prompt in a string and in
		// a buffer of its own to the end: a reading that does not name both read no string or no store at all.
		expect(result.layout, output).toBe("measured");
		for (const reading of ["AtCompaction", "AfterNextRequest"] as const) {
			expect(result[`unread${reading}`], output).toEqual([]);
			expect(result[`stringsRead${reading}`], output).toBeGreaterThan(0);
			expect(result[`storesRead${reading}`], output).toBeGreaterThan(0);
			expect(result[`stringWitness${reading}`], output).toEqual([`string ${result.witnessStringLength} PROMPT-0`]);
			// A store is named by the first of its cells the snapshot lists: its buffer's or its view's.
			expect(
				result[`bufferWitness${reading}`].map(entry => entry.slice(entry.indexOf(" ") + 1)),
				output,
			).toEqual([`${result.witnessBufferBytes} PROMPT-0`]);
		}
		return run;
	})();
	return probed;
}

// If this regresses, a session left idle after `/compact` (or after a compaction that ended a run) keeps the
// prompts, tool calls and results, steers and notes the compaction summarized in memory until its next request,
// which may not come for a long time: through the append-only log, the cache warmer's armed request, the
// Agent's messages, a conversion cache or the date/cwd reminder injector; and the persisted-message index and
// the injector keep a key for each of them. A holder of one of those messages keeps it whether or not it still
// carries its body, and a copy of a body as bytes is in no string, so both are read on their own.
it("keeps nothing of the messages before a compaction's cut at the compaction, before any further request", async () => {
	const { output, result } = await probeOnce();

	expect(result.reachableAtCompaction, output).toEqual([]);
	expect(result.requestCopiesAtCompaction, output).toEqual([]);
	expect(result.dateCwdInjectionAtCompaction, output).toBe(false);
	expect(result.agentMessagesAtCompaction, output).toEqual([]);
	expect(result.appendOnlyLogAtCompaction, output).toEqual([]);
	expect(result.heapStringsAtCompaction, output).toEqual([]);
	expect(result.heapBuffersAtCompaction, output).toEqual([]);
	expect(result.persistedKeysAtCompaction, output).toEqual([]);
	expect(result.dateCwdKeysAtCompaction, output).toEqual([]);
}, 300_000);

// If this regresses, a long session's memory grows with every compaction and is never given back: the
// prompts, tool calls and results, steers and notes the compaction summarized stay in memory through a cache,
// the request mirror, a queue's side table or the tokenizer, although their entries moved them to the store.
it("keeps nothing of the messages before a compaction's cut once the next request ran", async () => {
	const { output, result } = await probeOnce();

	expect(result.reachableAfterNextRequest, output).toEqual([]);
	expect(result.requestCopiesAfterNextRequest, output).toEqual([]);
	expect(result.heapStringsAfterNextRequest, output).toEqual([]);
	expect(result.heapBuffersAfterNextRequest, output).toEqual([]);
	expect(result.dateCwdKeysAfterNextRequest, output).toEqual([]);
	expect(result.tokenizerChecked, output).toBeGreaterThan(0);
	expect(result.tokenizerKeptEstimates, output).toBe(0);
	// The entries stay as the transcript, their bodies in the store.
	expect(result.preCutEntriesWhole, output).toEqual([]);
	expect(result.transcriptMissing, output).toEqual([]);
}, 300_000);

// If this regresses, every lookup after a compaction (each persisted message, a new custom entry or label moving
// the leaf first) builds the persisted-message index from the whole branch again, so a long session keeps a key
// for every message its compactions summarized; or the date/cwd reminder injector keeps the turns a compaction cut
// for as long as the session runs, its copy of them sent with their reminders and a key for each.
it("builds the persisted-message index again from the cut on after a compaction", async () => {
	const { output, result } = await probeOnce();

	expect(result.persistedKeysAfterNextRequest, output).toEqual([]);
	// The injector's state after the rebuild: no key of a cut turn (also read once the next request ran), and not
	// the copy of the cut first turn it sent.
	expect(result.dateCwdKeysAfterNextRequest, output).toEqual([]);
	expect(result.dateCwdInjectionAfterNextRequest, output).toBe(false);
}, 300_000);

/** Where a plant holds the first prompt: the reading of that form must name it, or none may for a limit. */
type PlantForm = "store" | "string" | "limit";

/**
 * Each form a program can hold the first prompt in, planted in a probe run of its own
 * (compaction-live-context-release-plants.ts), and the reading that must see it: the stores' for bytes, the
 * strings' for characters (a rope's joins and property names among them). A limit is a form no reading sees,
 * which the probe names: a `Blob`'s bytes, held by no string or store cell, a copy of part of a body too short
 * to hold a whole mark, and a function's source text, which the heap snapshot does not show. A plant is checked
 * by the reading of its own form, so a plant that kept the prompt's string by mistake does not pass as one
 * that holds its bytes.
 */
const PLANTS: Array<{ plant: string; form: PlantForm }> = [
	...[
		"ctl-dv",
		"ctl-u8new",
		"u16",
		"dvu8",
		"rs",
		"modload",
		"chunk",
		"decoy",
		"resized16",
		"split",
		"native",
		"utf16",
		"utf16be",
		"grown",
		"tracking",
		"window",
		"u8prop",
	].map(plant => ({ plant, form: "store" as const })),
	...["ctl-strwhole", "strchunk", "shared", "piece", "rope", "atomkey", "dictkey"].map(plant => ({
		plant,
		form: "string" as const,
	})),
	{ plant: "blob", form: "limit" },
	{ plant: "sub-floor", form: "limit" },
	{ plant: "fnsrc", form: "limit" },
];
/** Probe runs with a plant at once: each holds a session and reads its whole heap. */
const PLANT_RUNS_AT_ONCE = 2;
/**
 * The lists a reading names what it found a body's marks in, by reading and by form; a field a probe lacks
 * is no list. The `largeBuffers` lists are the byte readings of the probe before this one.
 */
const READING_LISTS = {
	atCompaction: {
		store: ["heapBuffersAtCompaction", "largeBuffersAtCompaction"],
		string: ["heapStringsAtCompaction"],
	},
	afterNextRequest: {
		store: ["heapBuffersAfterNextRequest", "largeBuffersAfterNextRequest"],
		string: ["heapStringsAfterNextRequest"],
	},
} as const;

interface PlantRun {
	output: string;
	json: Record<string, unknown>;
}

let plantRunsRunning = 0;
const plantRunsWaiting: Array<() => void> = [];
const plantRuns = new Map<string, Promise<PlantRun>>();

async function runPlant(plant: string): Promise<PlantRun> {
	if (plantRunsRunning >= PLANT_RUNS_AT_ONCE) await new Promise<void>(resolve => plantRunsWaiting.push(resolve));
	plantRunsRunning++;
	try {
		using tempDir = TempDir.createSync("@omp-compaction-live-context-release-plant-");
		const { output, json } = await runProbe(tempDir.path(), plant);
		if (typeof json !== "object" || json === null) throw new Error(`Unexpected probe output: ${output}`);
		return { output, json: { ...json } };
	} finally {
		plantRunsRunning--;
		plantRunsWaiting.shift()?.();
	}
}

/** The run of `plant`; the first call starts every plant's run, as many at once as {@link PLANT_RUNS_AT_ONCE}. */
function plantRun(plant: string): Promise<PlantRun> {
	if (plantRuns.size === 0) {
		for (const { plant: name } of PLANTS) {
			const run = runPlant(name);
			// A run whose row has not started yet is awaited there: its failure is that row's.
			run.catch(() => {});
			plantRuns.set(name, run);
		}
	}
	const run = plantRuns.get(plant);
	if (!run) throw new Error(`No run for the plant ${plant}`);
	return run;
}

/** The entries of a reading's lists that name the first prompt, by its marker. */
function namingFirstPrompt(json: Record<string, unknown>, lists: readonly string[]): string[] {
	return lists.flatMap(list => {
		const entries = json[list];
		if (!Array.isArray(entries)) return [];
		return entries.filter(entry => typeof entry === "string" && entry.split(/[ ,]/).includes("PROMPT-0"));
	});
}

// If this regresses, a release reading reads as clean while a finished turn's prompt is still held, in a form
// it cannot see: a view of another kind or with a named property, a buffer made natively or during a module
// load or resized, pieces shorter than a size it reads, a substring that keeps the whole prompt alive, a mark
// across a rope's join, UTF-16 with its high byte first, an object's property key. Each plant holds the first
// prompt from the moment it is made to the end of the run, and the probe checks after its last reading that
// it still did: both readings of the plant's form must name it, and both must have read every cell. A limit is a
// form the probe names as one it cannot see: its run shows no reading sees it, while the plant held the prompt
// to the end.
it.each(PLANTS)(
	"names the first prompt at both readings while a plant holds it, or names the plant a limit (plant: $plant)",
	async ({ plant, form }) => {
		const { output, json } = await plantRun(plant);
		expect(json.plant, output).toBe(`${plant} verified`);
		expect(json.preCut, output).toEqual(expect.arrayContaining(["PROMPT-0"]));
		for (const lists of Object.values(READING_LISTS)) {
			if (form === "limit") expect(namingFirstPrompt(json, [...lists.store, ...lists.string]), output).toEqual([]);
			else expect(namingFirstPrompt(json, lists[form]), output).not.toEqual([]);
		}
		// A reading that could not read a cell, or the reader's own rope, shape name or property table key, read
		// nothing there as released.
		expect([json.unreadAtCompaction, json.unreadAfterNextRequest], output).toEqual([[], []]);
	},
	600_000,
);

/** Strings each round of the reading below makes, each with a mark of its own kind. */
const DYING_STRINGS = 20_000;
/** Rounds of each arm of the reading below. */
const DYING_ROUNDS = 5;
const DYING_MARK = Buffer.from(["[", "[", "DYING", "]", "]"].join(""), "latin1");

/**
 * One reading of the heap, in this process (the JIT on), over {@link DYING_STRINGS} strings made just before
 * it: held to its end, or let go at the first string's characters it reads, with the collector run and as many
 * strings again made then, which take the cells the collector freed.
 */
function dyingReading(arm: "held" | "dying"): { unread: string[]; marked: number; died: number } {
	const holder: { strings?: string[] } = {};
	const make = (): void => {
		const strings: string[] = [];
		for (let index = 0; index < DYING_STRINGS; index++) {
			strings.push(
				Buffer.from(`${DYING_MARK} ${index} ${"z".repeat(40 + (index % 50))}`, "latin1").toString("latin1"),
			);
		}
		holder.strings = strings;
	};
	make();
	const made: string[] = [];
	const reading = readHeapBytes((bytes, length, encoding) => {
		if (arm === "dying" && holder.strings) {
			holder.strings = undefined;
			Bun.gc(true);
			Bun.gc(true);
			for (let index = 0; index < 2 * DYING_STRINGS; index++) {
				made.push(Buffer.from(`made ${index}`, "latin1").toString("latin1"));
			}
		}
		return encoding === "latin1" && bytes.subarray(0, length).includes(DYING_MARK) ? ["DYING"] : [];
	});
	return {
		unread: reading.unread,
		marked: reading.strings.filter(hit => hit.found.includes("DYING")).length,
		died: reading.died,
	};
}

// If this regresses, a reading with the JIT on reports cells it could not read (a false red) when cells the
// snapshot listed die before the reading reaches them: the reading allocates, the collector runs and frees
// them, and a freed cell's fields hold what the collector wrote there. In the held arm the reading names every
// string it made, the same cells the dying arm lets die; in the dying arm cells die while it reads, and none
// may be reported unread.
it("reads the heap while cells the snapshot listed die, and reports none of them unread", () => {
	expect(layout).not.toBeTypeOf("string");
	const rounds: Array<{ round: number; arm: string; unread: string[]; marked?: boolean; died?: boolean }> = [];
	for (let round = 0; round < DYING_ROUNDS; round++) {
		const held = dyingReading("held");
		rounds.push({ round, arm: "held", unread: held.unread, marked: held.marked >= DYING_STRINGS });
		const dying = dyingReading("dying");
		rounds.push({ round, arm: "dying", unread: dying.unread, died: dying.died > 0 });
	}
	expect(rounds).toEqual(
		rounds.map(({ round, arm }) =>
			arm === "held" ? { round, arm, unread: [], marked: true } : { round, arm, unread: [], died: true },
		),
	);
}, 600_000);

const TABLE_MARK = ["<", "table", "live", ">"].join(":");
// Bun's type declarations for `bun:jsc` leave `describe` out, though the module exports it.
const { describe: describeCell } = jsc as unknown as { describe(value: unknown): string };

/** A dictionary, held by the caller, whose property table keeps a key with {@link TABLE_MARK} in it. */
function markedDictionary(): Record<string, number> {
	const dictionary: Record<string, number> = {};
	dictionary[Buffer.from(`${"m".repeat(266)}${TABLE_MARK}${"z".repeat(305)}`).toString()] = 37;
	// Deleting most of many keys makes the object a dictionary, whose shape keeps its table.
	for (let index = 0; index < 320; index++) dictionary[`table-tail-${index}`] = index;
	for (let index = 0; index < 319; index++) delete dictionary[`table-tail-${index}`];
	return dictionary;
}

/** The address of `dictionary`'s property table: the pointer its shape keeps to a cell with a table's shape. */
function tableOf(dictionary: object): number {
	if (typeof layout === "string") throw new Error(layout);
	const match = /Structure (0x[0-9a-f]+)/.exec(describeCell(dictionary));
	if (!match) throw new Error("The dictionary's description names no shape");
	const shape = Number(match[1]);
	const mem = fs.openSync("/proc/self/mem", "r");
	try {
		const pointer = Buffer.alloc(8);
		const fields = Buffer.alloc(8);
		const tables: number[] = [];
		for (let offset = 8; offset < 192; offset += 8) {
			fs.readSync(mem, pointer, 0, 8, shape + offset);
			const address = Number(pointer.readBigUInt64LE());
			if (address < 0x10000 || address >= 2 ** 48 || address % 8 !== 0) continue;
			try {
				if (fs.readSync(mem, fields, 0, 8, address) !== 8) continue;
			} catch {
				continue;
			}
			if (fields.readUInt32LE(0) === layout.tableStructure) tables.push(address);
		}
		if (tables.length !== 1) throw new Error(`The dictionary's shape points at ${tables.length} tables`);
		return tables[0]!;
	} finally {
		fs.closeSync(mem);
	}
}

// If this regresses, a live property table whose first 4 bytes read as neither a table's shape nor the cleared
// shape of a freed cell is counted as died, and the keys it holds read as released with nothing reported. The
// engine gives no live table another shape, so the reading simulates one by changing the shape it reads from the
// table's cell. The control reads the same table as it is.
for (const arm of ["as it is (control)", "with another shape"] as const) {
	it(`reads a live dictionary's table ${arm}, or reports it unread`, () => {
		const dictionary = markedDictionary();
		const table = tableOf(dictionary);
		const realRead = fs.readSync;
		let changed = 0;
		// Each read the reading makes is `readSync(fd, buffer, offset, length, position)`.
		const spy = vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
			const count = Reflect.apply(realRead, fs, args) as number;
			const [, into, , , position] = args;
			if (arm !== "as it is (control)" && position === table && Buffer.isBuffer(into) && count >= 16) {
				into.writeUInt32LE((into.readUInt32LE(0) ^ 0x10000) >>> 0, 0);
				changed++;
			}
			return count;
		}) as typeof fs.readSync);
		let reading: ReturnType<typeof readHeapBytes>;
		try {
			reading = readHeapBytes((bytes, length, encoding) =>
				encoding !== "either" &&
				bytes.toString(encoding === "utf16" ? "utf16le" : "latin1", 0, length).includes(TABLE_MARK)
					? ["TABLE"]
					: [],
			);
		} finally {
			spy.mockRestore();
		}
		if (typeof layout === "string") throw new Error(layout);
		const control = arm === "as it is (control)";
		expect({
			held: Object.entries(dictionary).find(([key]) => key.includes(TABLE_MARK))?.[1],
			// The first reading and the one after the second snapshot.
			changed,
			named: reading.strings.some(hit => hit.kind === "property name" && hit.found.includes("TABLE")),
			unread: reading.unread,
		}).toEqual({
			held: 37,
			changed: control ? 0 : 2,
			named: control,
			unread: control ? [] : [`PropertyTable shape ${((layout.tableStructure ^ 0x10000) >>> 0).toString(16)}`],
		});
	}, 600_000);
}
