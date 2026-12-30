/**
 * Child process for test/session/compaction-live-context-release.test.ts. Drives a real `AgentSession`
 * (`createAgentSession` with a file-backed session and a mock model) through turns whose prompt, tool call,
 * tool result, steer, answer and custom note each carry a large body, compacts it with `session.compact()`,
 * and runs one more turn. Before the compaction it takes weak references to what the live context holds for
 * each of those messages: the bodies, the Agent's own message objects, the fragments `convertToLlm` keeps,
 * the steering wrappers `wrapSteeringForModel` keeps, the `convertToLlm` output it keeps for the messages
 * array, the append-only log's entries and the messages of the last request, and the copy of the first turn
 * the date/cwd reminder injector sent. It reads twice: right after `session.compact()` returns, before any
 * further request, and after the next request. Two holders key every message by a short string: the
 * session's persisted-message index and the date/cwd reminder injector; the probe reads which of their keys
 * for the messages' assistant turns and tool results the heap holds before the compaction and at each
 * reading. Between the readings it appends a custom entry, so the next request's persistence builds the index
 * again. It prints one JSON line: which of those values were not held before the compaction; how many of
 * each holder's keys the snapshot before the compaction showed, and which it did not (it shows a live
 * string's text only while no other live string of its length hashes to the same 24 bits, and then only
 * for the first of the two it writes, so a key it does not show is one no reading can call unheld); at
 * each reading, which of the ones for messages before the cut are still reachable or held, and which marks
 * of those messages the heap's strings and byte stores still hold; at the compaction, which of those marks
 * the Agent's messages and the append-only log still hold; after the next request, whether the Agent's
 * tokenizer still had an estimate for them.
 *
 * Each body carries its mark at the start of every {@link MARK_INTERVAL} characters, and each reading reads
 * the characters of every string (across each join of a rope), every property name an object's shape or
 * property table keeps and the bytes of every byte store in the heap for those marks
 * (test/helpers/heap-bytes.ts): a piece of a body as long as an interval and a mark holds a whole mark
 * wherever it was cut, whatever form a program holds it in and whatever made or wrote that form. A reading
 * names each string or store that holds a mark of a message before the cut, and what it could not read; the
 * probe holds two witnesses of its own to the end, part of the first prompt as a string and in a buffer,
 * which every reading must name. A message the request was given a copy of is read on its own, by the
 * identity of that copy, as a holder of one may discard the body and keep the message.
 *
 * With a plant's name as its second argument (compaction-live-context-release-plants.ts), the probe has the
 * plant hold the first prompt in one form from the moment that prompt is made (making it anew just before
 * each reading, for a form something else could change), and checks after the last reading that the plant
 * still held it: a reading that names no form of it read that form as released. The parent runs this with
 * the JIT off and HOME and PI_CODING_AGENT_DIR under a temp dir.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Api, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { type MockResponse, MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	DATE_CWD_REMINDER_CUSTOM_TYPE,
	isDateCwdReminderControl,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import {
	convertMessagesForContextView,
	convertToLlm,
	wrapSteeringForModel,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { isRecord } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type Encoding, type HeapHit, layout, readHeapBytes } from "../helpers/heap-bytes";
import { beforePlantReading, plant, preparePlant, verifyPlant } from "./compaction-live-context-release-plants";

const [root, plantName] = process.argv.slice(2);
if (!root) throw new Error("usage: compaction-live-context-release-probe.ts <root> [plant]");

/** Turns run before the compaction; the cut keeps none of them. */
const TURNS = 4;
/** Turns whose tool call steers the session while it runs. */
const STEERED_TURNS = new Set([1, 2]);
/** Characters in each body: far past what a cold entry keeps in memory. */
const BODY_BYTES = 64 * 1024;
/**
 * Each body carries its mark at the start of every interval of this many characters, so a piece of it as long
 * as an interval and its mark holds a whole mark wherever it was cut. The longest mark is 12 characters.
 */
const MARK_INTERVAL = 512;
/** How long a release reading polls for every expected value to be collected. */
const RELEASE_DEADLINE_MS = 10_000;
const MARKER = /\[\[([A-Z]+)-(\d+)\]\]/;
const MARKERS = /\[\[([A-Z]+-\d+)\]\]/g;
/** The first prompt, before the observed turns: it carries the date/cwd reminder. */
const WARM_UP = "Warm-up turn.";
/** The name of the mark each of the probe's witnesses carries before its part of the first prompt. */
const WITNESS = "WITNESS";
/** Characters of the first prompt each witness holds after its own mark. */
const WITNESS_PROMPT_BYTES = 2_048;

/**
 * The probe's witnesses, each written with its own mark and the first prompt's first characters and held to
 * the end: a string (one flat string, sharing nothing with the prompt) and a buffer written through a view.
 * Every reading must name both: a reading that names neither read no string or no store at all.
 */
let stringWitness: string | undefined;
const bufferWitness = new DataView(new ArrayBuffer(WITNESS_PROMPT_BYTES + 16));

/**
 * A body: its mark at the start of every {@link MARK_INTERVAL} characters, random hex between (a repeated
 * filler reads as a thinking loop when the model answers with it), as one flat string. The first prompt is
 * written into the witnesses and given to the plant as it is made.
 */
function body(kind: string, turn: number): string {
	const mark = `[[${kind}-${turn}]]`;
	const filler = Buffer.from(crypto.getRandomValues(new Uint8Array(BODY_BYTES / 2))).toString("hex");
	const parts: string[] = [];
	for (let at = 0; at < BODY_BYTES; at += MARK_INTERVAL) {
		parts.push(mark, filler.slice(at + mark.length, at + MARK_INTERVAL));
	}
	const text = Buffer.from(parts.join(""), "latin1").toString("latin1");
	if (kind === "PROMPT" && turn === 0) {
		const witness = `[[${WITNESS}]]${text.slice(0, WITNESS_PROMPT_BYTES)}`;
		stringWitness = Buffer.from(witness, "latin1").toString("latin1");
		for (let at = 0; at < witness.length; at++) bufferWitness.setUint8(at, witness.charCodeAt(at));
		plant(text);
	}
	return text;
}

const OPEN = Buffer.from("[[", "latin1");
const OPEN_WIDE = Buffer.from("[\0[\0", "latin1");
const OPEN_BIG_ENDIAN = Buffer.from("\0[\0[", "latin1");

/** Whether `code` is a character of a mark's name: a capital, a digit or `-`. */
function isNameCode(code: number): boolean {
	return (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39) || code === 0x2d;
}

/**
 * The name of each mark in the first `length` bytes of `bytes`, written one byte a character or two (UTF-16),
 * as `encoding` says: a store of bytes is read one byte a character and as UTF-16 in either byte order. A
 * mark written any other way (compressed, base64, UTF-32) is not found.
 */
function* marksIn(bytes: Buffer, length: number, encoding: Encoding): Iterable<string> {
	const run = bytes.subarray(0, length);
	// Each form: how a mark opens, the bytes of a character, and which of them holds its code.
	const forms: Array<[open: Buffer, width: number, lead: number]> =
		encoding === "latin1"
			? [[OPEN, 1, 0]]
			: encoding === "utf16"
				? [[OPEN_WIDE, 2, 0]]
				: [
						[OPEN, 1, 0],
						[OPEN_WIDE, 2, 0],
						[OPEN_BIG_ENDIAN, 2, 1],
					];
	for (const [open, width, lead] of forms) {
		const code = (at: number): number => (at + width <= length ? run[at + lead]! : -1);
		const narrow = (at: number): boolean => width === 1 || run[at + 1 - lead] === 0;
		for (let at = run.indexOf(open); at >= 0; at = run.indexOf(open, at + 1)) {
			let name = "";
			let end = at + open.length;
			while (name.length < 24 && isNameCode(code(end)) && narrow(end)) {
				name += String.fromCharCode(code(end));
				end += width;
			}
			const closes = code(end) === 0x5d && narrow(end) && code(end + width) === 0x5d && narrow(end + width);
			if (name && closes) yield name;
		}
	}
}

/** The first marker in `value`'s JSON, as `KIND-turn`. */
function markerOf(value: unknown): string | undefined {
	const match = MARKER.exec(JSON.stringify(value) ?? "");
	return match ? `${match[1]}-${match[2]}` : undefined;
}

function markersIn(text: string): Set<string> {
	return new Set(Array.from(text.matchAll(MARKERS), match => match[1]!));
}

/** The text of a provider message, for the mock to read its request. */
function textOf(message: Context["messages"][number]): string {
	return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

// Every answer reports a cache write, so the cache warmer confirms each request's entry, as it does for a
// real provider's.
const usage = { input: 1_000, output: 10, cacheWrite: 1_000, totalTokens: 2_010 };
let compacting = false;

/**
 * Declares a 5-minute prompt cache lifetime, so the cache warmer keeps a run armed with the last request (its
 * refresh scheduled at 90% of the lifetime) while the session sits idle (`providers.cacheWarming` is `idle` by
 * default), as with a real provider.
 */
class CachingMockModel extends MockModel {
	readonly promptCache = { short: 300 };
}

const mock = new CachingMockModel({
	handler: (context): MockResponse => {
		if (compacting) return { content: ["Summary of the earlier turns."], usage };
		if (!(context.tools ?? []).some(tool => tool.name === "probe")) return { content: ["label"], usage };
		const messages = context.messages;
		const prompt = messages.findLastIndex(
			message => message.role === "user" && textOf(message).includes("[[PROMPT-"),
		);
		if (prompt < 0) return { content: ["Ready."], usage };
		const turn = Number(/\[\[PROMPT-(\d+)\]\]/.exec(textOf(messages[prompt]!))?.[1]);
		if (prompt > messages.findLastIndex(message => message.role === "toolResult")) {
			const call = { turn: `[[CALL-${turn}]]`, payload: body("ARGS", turn) };
			return { content: [{ type: "toolCall", name: "probe", arguments: call }], usage };
		}
		return { content: [body("ANSWER", turn)], usage };
	},
});

/** Lists the mock first, so the compaction summarizes with it. */
class MockFirstModelRegistry extends ModelRegistry {
	override getAvailable(kind?: ModelKind | "all"): Model<Api>[] {
		return [mock, ...super.getAvailable(kind)];
	}
}

let liveSession: AgentSession | undefined;
const probeTool = {
	name: "probe",
	label: "Probe",
	description: "Returns a large result",
	parameters: type({ turn: "string", payload: "string" }),
	loadMode: "essential",
	async execute(_toolCallId: string, params: { turn: string }) {
		const turn = Number(/\d+/.exec(params.turn)?.[0]);
		if (STEERED_TURNS.has(turn)) await liveSession?.steer(body("STEER", turn));
		return { content: [{ type: "text" as const, text: body("RESULT", turn) }] };
	},
} as unknown as CustomTool;

// Under HOME: project discovery walks up from cwd and stops at os.homedir().
const cwd = path.join(root, "home", "work");
await fs.mkdir(cwd, { recursive: true });

registerMockApi("test/compaction-live-context-release-probe");
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("mock", "test-key");
const modelRegistry = new MockFirstModelRegistry(authStorage);
const settings = Settings.isolated({
	// The probe compacts by hand, once, keeping as few recent turns as the cut allows.
	"compaction.enabled": false,
	"compaction.keepRecentTokens": 1,
	"compaction.autoContinue": false,
	"provider.appendOnlyContext": "on",
	"async.enabled": false,
	"retry.enabled": false,
	"todo.enabled": false,
	"todo.reminders": false,
	"advisor.enabled": false,
	"marketplace.autoUpdate": "off",
	modelRoles: { default: "mock/mock-model" },
});
const sessionManager = SessionManager.create(cwd, path.join(root, "sessions"));
const { session } = await createAgentSession({
	cwd,
	authStorage,
	modelRegistry,
	model: mock,
	settings,
	sessionManager,
	toolNames: ["probe"],
	customTools: [probeTool],
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	rules: [],
	enableMCP: false,
	enableLsp: false,
});
liveSession = session;

// The plant is made before the first turn, as a holder of the session would make its store.
await preparePlant(plantName);
// The date/cwd reminder rides on the first user turn: a short one of its own, whose copy with the reminder
// the probe observes apart from the observed turns' values.
await session.prompt(WARM_UP);
await session.waitForIdle();
for (let turn = 0; turn < TURNS; turn++) {
	await session.prompt(body("PROMPT", turn));
	await session.waitForIdle();
	await session.sendCustomMessage({
		customType: "probe-note",
		content: [{ type: "text", text: body("NOTE", turn) }],
		display: false,
	});
}

interface Observed {
	holder: string;
	marker: string;
	ref: WeakRef<object>;
}

const observed: Observed[] = [];
/**
 * The messages of the last request no holder of the session keeps: the copy without local fields a message
 * carrying one reaches an api as (`toProviderContext`), and the fragments a turn with a tool call reaches it
 * as (`convertToLlm`). Each is made for the one request, so none is held when the request is over and none
 * is a value the precondition reads; a holder that keeps one past the cut keeps that message itself, with or
 * without the body it was sent with, which the readings of {@link copiesHeld} find by identity.
 */
const requestCopies: Observed[] = [];

function observe(holder: string, value: object, marker = markerOf(value)): void {
	if (marker) observed.push({ holder, marker, ref: new WeakRef(value) });
}

function observeRequestCopy(value: object): void {
	const marker = markerOf(value);
	if (marker) requestCopies.push({ holder: "request copy", marker, ref: new WeakRef(value) });
}

/** A turn of a provider request as the date/cwd reminder injector keys it (`#keysOf` in date-cwd-reminder.ts). */
interface ProviderTurn {
	role: Message["role"];
	timestamp: number;
	attribution: string | undefined;
	/** Among the earlier turns of its request with the same role, timestamp and attribution. */
	ordinal: number;
}

/**
 * The turns of `messages` the injector keys (the reminder controls are its own). Counted under strings of the
 * probe's own format: the probe keeps no string equal to a key it looks for in the heap.
 */
function providerTurns(messages: readonly Message[]): ProviderTurn[] {
	const counts = new Map<string, number>();
	const turns: ProviderTurn[] = [];
	for (const message of messages) {
		if (isDateCwdReminderControl(message)) continue;
		const attribution = message.role === "user" || message.role === "developer" ? message.attribution : undefined;
		const id = turnId({ role: message.role, timestamp: message.timestamp, attribution });
		const ordinal = counts.get(id) ?? 0;
		counts.set(id, ordinal + 1);
		turns.push({ role: message.role, timestamp: message.timestamp, attribution, ordinal });
	}
	return turns;
}

/** A turn's role, timestamp and attribution in the probe's own format, unlike any key. */
function turnId(turn: Pick<ProviderTurn, "role" | "timestamp" | "attribution">): string {
	return `${turn.timestamp}|${turn.role}|${turn.attribution ?? ""}`;
}

const PERSISTED_INDEX = "persisted-message index";
const DATE_CWD_REMINDER = "date/cwd reminder";

/**
 * The keys the two key holders keep for the assistant turns and tool results among `entryIds` and `turns`,
 * each with a label of the probe's own: the session's persisted-message index keys message entries
 * (`sessionMessagePersistenceKey`), the date/cwd reminder injector the turns of the requests it served
 * (`#keysOf` in date-cwd-reminder.ts). A user turn's key is the same string in both, so it tells neither apart.
 * The session's journal of the reminders placed names the turns it placed them on by the injector's keys, and
 * stays with the transcript, so a key it holds is left out. Built only after a heap snapshot is taken
 * ({@link readHeap}).
 */
function heldKeyTargets(entryIds: Iterable<string>, turns: readonly ProviderTurn[]): Map<string, string> {
	const targets = new Map<string, string>();
	for (const id of entryIds) {
		const entry = sessionManager.getEntry(id);
		if (entry?.type !== "message") continue;
		if (entry.message.role !== "assistant" && entry.message.role !== "toolResult") continue;
		const key = sessionMessagePersistenceKey(entry.message);
		if (key !== undefined) targets.set(key, `${PERSISTED_INDEX} ${entry.message.role} ${id}`);
	}
	const journaled = new Set<unknown>();
	for (const entry of sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== DATE_CWD_REMINDER_CUSTOM_TYPE) continue;
		if (isRecord(entry.data)) for (const value of Object.values(entry.data)) journaled.add(value);
	}
	for (const turn of turns) {
		if (turn.role !== "assistant" && turn.role !== "toolResult") continue;
		const base = `${turn.role}:${turn.timestamp}`;
		const key = turn.ordinal === 0 ? base : `${base}#${turn.ordinal}`;
		if (!journaled.has(key)) targets.set(key, `${DATE_CWD_REMINDER} ${turn.role} ${turn.timestamp}#${turn.ordinal}`);
	}
	return targets;
}

/** The labels of {@link heldKeyTargets}, without building their keys in the caller's frame. */
function heldKeyLabels(entryIds: Iterable<string>, turns: readonly ProviderTurn[]): string[] {
	return [...heldKeyTargets(entryIds, turns).values()];
}

function ofHolder(labels: readonly string[], holder: string): string[] {
	return labels.filter(label => label.startsWith(`${holder} `));
}

/**
 * How many of a holder's keys the snapshot showed. It shows a live string's text only while no other live
 * string of its length hashes to the same 24 bits, and then only for the first of the two it writes: Bun's
 * builder keys its string table on `(hash, length)` and keeps the text first given under that key, with no
 * comparison of the two (`BunV8HeapSnapshotBuilder::addString`, and `StringHasher::maskHash` for the 24
 * bits). So a key the snapshot does not show may still be one a holder keeps, and absence tells nothing
 * while presence tells that something holds it. A run of this loss over live strings of one length measured
 * 1,208 texts dropped of 200,000, and 0 of 200.
 */
function seenOf(labels: readonly string[], holder: string, seen: ReadonlySet<string>): number {
	return ofHolder(labels, holder).filter(label => seen.has(label)).length;
}

/** The provider turns of the last request before the compaction. */
let lastRequestTurns: ProviderTurn[] = [];
/** The copy of the first turn the date/cwd reminder injector sent, its reminder prepended. */
let firstTurnInjection: WeakRef<object> | undefined;

function injectionReachable(): boolean {
	return firstTurnInjection?.deref() !== undefined;
}

/**
 * Takes weak references to what the live context holds for each message, kept out of the main flow's frames
 * so no strong local binding outlives it.
 */
function observeLiveContext(): void {
	const entryMessages = new Set<object>();
	for (const entry of sessionManager.getBranch()) {
		const content =
			entry.type === "message" && "content" in entry.message
				? entry.message.content
				: entry.type === "custom_message"
					? entry.content
					: undefined;
		if (entry.type === "message") entryMessages.add(entry.message);
		if (!Array.isArray(content)) continue;
		observe("body", content);
		for (const block of content) {
			observe("body", block, markerOf(content));
			if (block.type === "toolCall") observe("body", block.arguments);
		}
	}
	const messages = session.agent.state.messages;
	for (const message of messages) {
		if (!entryMessages.has(message)) observe("agent message", message);
		for (const fragment of convertToLlm([message])) {
			if (fragment !== message) observe("convertToLlm fragment", fragment, markerOf(message));
		}
	}
	const wrapped = wrapSteeringForModel(messages);
	wrapped.forEach((wrapper, index) => {
		if (wrapper !== messages[index]) observe("steering wrapper", wrapper);
	});
	const output = convertToLlm(messages);
	for (const marker of markersIn(JSON.stringify(output))) observe("convertToLlm output array", output, marker);
	const sessionHeld = new Set<object>(messages);
	for (const fragment of session.agent.appendOnlyContext?.log.toMessages() ?? []) {
		sessionHeld.add(fragment);
		if (!entryMessages.has(fragment)) observe("append-only log entry", fragment);
	}
	const lastRequest = mock.calls.at(-1)?.context.messages ?? [];
	lastRequestTurns = providerTurns(lastRequest);
	// Once its request is done, only the injector keeps this copy.
	const injected = lastRequest.find(message => message.role === "user" && textOf(message).includes(WARM_UP));
	if (injected && !entryMessages.has(injected)) {
		sessionHeld.add(injected);
		firstTurnInjection = new WeakRef(injected);
	}
	// Only a value of the request that a holder of the session keeps is one the precondition reads: its message
	// list, the entries, the append-only log, the reminder injector's copy. A message that carries a local field
	// reaches an api as a copy without it (`toProviderContext`), and a turn with a tool call as fragments of its
	// own (`convertToLlm`); both are made for the one request and kept by nothing once it is over. What such a
	// copy keeps alive while it lives is the body it shares, which the `body` holder observes; the copy itself is
	// observed apart, as a holder of it past the cut keeps that message whether or not it still has the body.
	for (const fragment of lastRequest) {
		if (entryMessages.has(fragment)) continue;
		if (sessionHeld.has(fragment)) observe("last request message", fragment);
		else observeRequestCopy(fragment);
	}
	// The mock's own record of the requests is the probe's, not the session's.
	mock.reset();
}

/** `holder marker` of each observed value whose marker is in `markers` and is still reachable. */
function reachable(markers: ReadonlySet<string>): string[] {
	return observed
		.filter(({ marker, ref }) => markers.has(marker) && ref.deref() !== undefined)
		.map(({ holder, marker }) => `${holder} ${marker}`);
}

/**
 * The marker of each message of the last request, copied for it alone, that something still keeps: by its
 * identity, so a holder that keeps the message and discards its body is one of these and holds no body.
 */
function copiesHeld(markers: ReadonlySet<string>): string[] {
	const held = requestCopies.filter(({ marker, ref }) => markers.has(marker) && ref.deref() !== undefined);
	return [...new Set(held.map(({ marker }) => marker))].sort();
}

/**
 * Full collections, each from a fresh event-loop turn (a `WeakRef` keeps its target alive until the task that
 * made or read it ends), until `released` holds or {@link RELEASE_DEADLINE_MS} passes.
 */
async function collect(released: () => boolean): Promise<void> {
	const deadline = Date.now() + RELEASE_DEADLINE_MS;
	for (;;) {
		for (let round = 0; round < 4; round++) {
			await Bun.sleep(0);
			Bun.gc(true);
		}
		if (released() || Date.now() >= deadline) return;
		await Bun.sleep(100);
	}
}

interface V8HeapSnapshot {
	snapshot: { meta: { node_fields: string[]; node_types: Array<string | string[]> } };
	nodes: number[];
	strings: string[];
}

/**
 * The label of each key of `keys` a string of one heap snapshot equals. `keys` runs after the snapshot, so the
 * strings it builds are not in it.
 */
function readKeys(keys: () => ReadonlyMap<string, string>): string[] {
	const heap = JSON.parse(Bun.generateHeapSnapshot("v8")) as V8HeapSnapshot;
	const wanted = keys();
	const { node_fields: nodeFields, node_types: nodeTypes } = heap.snapshot.meta;
	const typeOffset = nodeFields.indexOf("type");
	const nameOffset = nodeFields.indexOf("name");
	const typeNames = nodeTypes[typeOffset];
	if (typeOffset < 0 || nameOffset < 0 || !Array.isArray(typeNames)) {
		throw new Error("Unexpected V8 heap snapshot schema");
	}
	const held = new Set<string>();
	for (let offset = 0; offset < heap.nodes.length; offset += nodeFields.length) {
		if (typeNames[heap.nodes[offset + typeOffset]!] !== "string") continue;
		const label = wanted.get(heap.strings[heap.nodes[offset + nameOffset]!] ?? "");
		if (label !== undefined) held.add(label);
	}
	return [...held].sort();
}

/** One reading of every string and byte store of the heap for the marks of `markers`. */
interface ByteReading {
	/** `string length marks` of each string holding a mark of `markers`, the probe's witness left out. */
	strings: string[];
	/** `kind bytes marks` of each byte store holding a mark of `markers`, the probe's witness left out. */
	buffers: string[];
	/** The probe's own witnesses, named as the lists above name what they find. */
	stringWitness: string[];
	bufferWitness: string[];
	/** What the reading could not read: a reading that could not read everything names it here. */
	unread: string[];
	stringsRead: number;
	storesRead: number;
}

function readBytes(markers: ReadonlySet<string>): ByteReading {
	beforePlantReading();
	const reading = readHeapBytes(marksIn);
	const named = (hits: readonly HeapHit[], witness: boolean): string[] =>
		hits
			.filter(hit => hit.found.includes(WITNESS) === witness)
			.flatMap(hit => {
				const held = hit.found.filter(marker => markers.has(marker));
				return held.length > 0 ? [`${hit.kind} ${hit.length} ${held.join(",")}`] : [];
			})
			.sort();
	return {
		strings: named(reading.strings, false),
		buffers: named(reading.stores, false),
		stringWitness: named(reading.strings, true),
		bufferWitness: named(reading.stores, true),
		unread: reading.unread,
		stringsRead: reading.stringsRead,
		storesRead: reading.storesRead,
	};
}

observeLiveContext();
const everyMarker = new Set(observed.map(({ marker }) => marker));
await collect(() => false);
const unheldBefore = observed
	.filter(({ ref }) => ref.deref() === undefined)
	.map(({ holder, marker }) => `${holder} ${marker}`);
if (!injectionReachable()) unheldBefore.push("date/cwd reminder injection");
// The keys each holder kept before the compaction that the snapshot showed, by label. A target it did not
// show is one no reading can judge ({@link seenOf}).
const keysHeldBefore = new Set(
	readKeys(() =>
		heldKeyTargets(
			sessionManager.getBranch().map(entry => entry.id),
			lastRequestTurns,
		),
	),
);

compacting = true;
await session.compact();
compacting = false;
// The mock's record of the compaction's own request is the probe's, not the session's.
mock.reset();

const fromCut = sessionManager.getBranchFromCut();
const fromCutIds = new Set(fromCut.map(entry => entry.id));
const preCutIds = new Set(
	sessionManager
		.getBranch()
		.filter(entry => !fromCutIds.has(entry.id))
		.map(entry => entry.id),
);
const kept = markersIn(
	JSON.stringify(fromCut.filter(entry => entry.type === "message" || entry.type === "custom_message")),
);
const preCut = new Set([...everyMarker].filter(marker => !kept.has(marker)));
// The turns of the last request before the compaction that the compacted history no longer holds.
const liveTurns = new Set(
	providerTurns(convertMessagesForContextView(session.agent.state.messages).map(({ message }) => message)).map(turnId),
);
const preCutTurns = lastRequestTurns.filter(turn => !liveTurns.has(turnId(turn)));

// Every value of a message before the cut released: the live ones, the copies a request was sent as, and the
// reminder's injection.
const released = (): boolean =>
	reachable(preCut).length === 0 && copiesHeld(preCut).length === 0 && !injectionReachable();

// At the compaction itself, before any further request: an idle session after `/compact` may send none for a
// long time. The heap's bytes are read first, before the probe makes anything of its own to read the rest.
await collect(released);
const bytesAtCompaction = readBytes(preCut);
const reachableAtCompaction = reachable(preCut);
const requestCopiesAtCompaction = copiesHeld(preCut);
const dateCwdInjectionAtCompaction = injectionReachable();
const agentMessagesAtCompaction = [...markersIn(JSON.stringify(session.agent.state.messages))]
	.filter(marker => preCut.has(marker))
	.sort();
// The log's entries include the session's own assistant messages, which their entries keep: read what it holds.
const appendOnlyLogAtCompaction = [
	...markersIn(JSON.stringify(session.agent.appendOnlyContext?.log.toMessages() ?? [])),
]
	.filter(marker => preCut.has(marker))
	.sort();
const keysAtCompaction = readKeys(() => heldKeyTargets(preCutIds, preCutTurns));

// A non-message entry moves the leaf, so the next request's persistence builds the persisted-message index
// again rather than reading the one it had.
sessionManager.appendCustomEntry("compaction-live-context-release-probe");

await session.prompt(body("PROMPT", TURNS));
await session.waitForIdle();
mock.reset();
await collect(released);
const bytesAfterNextRequest = readBytes(preCut);
const reachableAfterNextRequest = reachable(preCut);
const requestCopiesAfterNextRequest = copiesHeld(preCut);
const dateCwdInjectionAfterNextRequest = injectionReachable();
const keysAfterNextRequest = readKeys(() => heldKeyTargets(preCutIds, preCutTurns));
const plantVerified = await verifyPlant(plantName);

const preCutEntries = sessionManager
	.getBranch()
	.filter(entry => preCutIds.has(entry.id) && (entry.type === "message" || entry.type === "custom_message"));
// A body-carrying entry left whole holds its body; reading a whole entry reads no store.
const preCutEntriesWhole = preCutEntries
	.filter(entry => !isColdEntry(entry) && markerOf(entry) !== undefined)
	.map(entry => entry.id);
// A message whose estimate the tokenizer forgot is counted from its body again, which a cold entry reads back
// from the store. Assistant entries are left out: the store may still hold their records.
let tokenizerChecked = 0;
let tokenizerKeptEstimates = 0;
for (const entry of preCutEntries) {
	if (entry.type !== "message" || entry.message.role === "assistant" || !isColdEntry(entry)) continue;
	const reads = sessionManager.coldStoreStats().materializations;
	session.agent.tokenizer.countMessage(entry.message);
	tokenizerChecked++;
	if (sessionManager.coldStoreStats().materializations === reads) tokenizerKeptEstimates++;
}
const transcript = JSON.stringify(sessionManager.getEntries());
const transcriptMissing = [...preCut].filter(marker => !transcript.includes(`[[${marker}]]`)).sort();
// Which of the keys a reading looks for the snapshot before the compaction showed: a key it did not show
// is one that reading cannot call unheld. Every reading still looks for them all.
const preCutKeys = heldKeyLabels(preCutIds, preCutTurns);
const keysUnseenBefore = preCutKeys.filter(label => !keysHeldBefore.has(label)).sort();

liveSession = undefined;
await session.dispose();
authStorage.close();

process.stdout.write(
	`${JSON.stringify({
		preCut: [...preCut].sort(),
		observed: Object.fromEntries(
			[...new Set(observed.map(({ holder }) => holder))].map(holder => [
				holder,
				observed.filter(entry => entry.holder === holder && preCut.has(entry.marker)).length,
			]),
		),
		unheldBefore,
		persistedKeyTargets: ofHolder(preCutKeys, PERSISTED_INDEX).length,
		dateCwdKeyTargets: ofHolder(preCutKeys, DATE_CWD_REMINDER).length,
		persistedKeysSeenBefore: seenOf(preCutKeys, PERSISTED_INDEX, keysHeldBefore),
		dateCwdKeysSeenBefore: seenOf(preCutKeys, DATE_CWD_REMINDER, keysHeldBefore),
		keysUnseenBefore,
		requestCopiesObserved: requestCopies.filter(({ marker }) => preCut.has(marker)).length,
		reachableAtCompaction,
		requestCopiesAtCompaction,
		agentMessagesAtCompaction,
		appendOnlyLogAtCompaction,
		heapStringsAtCompaction: bytesAtCompaction.strings,
		heapBuffersAtCompaction: bytesAtCompaction.buffers,
		stringWitnessAtCompaction: bytesAtCompaction.stringWitness,
		bufferWitnessAtCompaction: bytesAtCompaction.bufferWitness,
		unreadAtCompaction: bytesAtCompaction.unread,
		stringsReadAtCompaction: bytesAtCompaction.stringsRead,
		storesReadAtCompaction: bytesAtCompaction.storesRead,
		persistedKeysAtCompaction: ofHolder(keysAtCompaction, PERSISTED_INDEX),
		dateCwdKeysAtCompaction: ofHolder(keysAtCompaction, DATE_CWD_REMINDER),
		dateCwdInjectionAtCompaction,
		reachableAfterNextRequest,
		requestCopiesAfterNextRequest,
		dateCwdInjectionAfterNextRequest,
		heapStringsAfterNextRequest: bytesAfterNextRequest.strings,
		heapBuffersAfterNextRequest: bytesAfterNextRequest.buffers,
		stringWitnessAfterNextRequest: bytesAfterNextRequest.stringWitness,
		bufferWitnessAfterNextRequest: bytesAfterNextRequest.bufferWitness,
		unreadAfterNextRequest: bytesAfterNextRequest.unread,
		stringsReadAfterNextRequest: bytesAfterNextRequest.stringsRead,
		storesReadAfterNextRequest: bytesAfterNextRequest.storesRead,
		persistedKeysAfterNextRequest: ofHolder(keysAfterNextRequest, PERSISTED_INDEX),
		dateCwdKeysAfterNextRequest: ofHolder(keysAfterNextRequest, DATE_CWD_REMINDER),
		tokenizerChecked,
		tokenizerKeptEstimates,
		preCutEntriesWhole,
		transcriptMissing,
		layout: typeof layout === "string" ? layout : "measured",
		witnessStringLength: stringWitness?.length ?? 0,
		witnessBufferBytes: bufferWitness.byteLength,
		plant: plantVerified ?? null,
	})}\n`,
);
