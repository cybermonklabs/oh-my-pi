/**
 * Child process for test/session/compaction-live-context-release.test.ts. Drives a real `AgentSession`
 * (`createAgentSession` with a file-backed session and a mock model) through turns whose prompt, tool call,
 * tool result, steer, answer and custom note each carry a large body, compacts it with `session.compact()`,
 * and runs one more turn. Before the compaction it takes weak references to what the live context holds for
 * each of those messages: the bodies, the Agent's own message objects, the fragments `convertToLlm` keeps,
 * the steering wrappers `wrapSteeringForModel` keeps, the `convertToLlm` output it keeps for the messages
 * array, the append-only log's entries, the messages of the last request (both the copies `stream` hands the
 * provider route and the mock's own copies of them), and the copy of the first turn the date/cwd reminder
 * injector sent. It reads twice: right after `session.compact()` returns, before any
 * further request, and after the next request. Two holders key every message by a short string: the
 * session's persisted-message index and the date/cwd reminder injector; the probe reads which of their keys
 * for the messages' assistant turns and tool results the heap holds before the compaction and at each
 * reading. Between the readings it appends a custom entry, so the next request's persistence builds the index
 * again. It prints one JSON line: which of those values were not held before the compaction; how many of
 * each holder's keys the snapshot before the compaction showed, and which it did not (it shows a live
 * string's text only while no other live string of its length hashes to the same 24 bits, and then only
 * for the first of the two it writes, so a key it does not show is one no reading can call unheld); at
 * each reading, which of the ones for messages before the cut are still reachable or held and which
 * markers of those messages the heap's large strings still hold; at the compaction, which of those
 * markers the Agent's messages and the append-only log still hold; after the next request, whether the
 * Agent's tokenizer still had an estimate for them. The parent runs this with the JIT
 * off and HOME and PI_CODING_AGENT_DIR under a temp dir.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Api, Context, Message, Model, ProviderContext } from "@oh-my-pi/pi-ai";
import { getCustomApi, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { MOCK_API, type MockResponse, MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	DATE_CWD_REMINDER_CUSTOM_TYPE,
	DateCwdReminderInjector,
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

const [root] = process.argv.slice(2);
if (!root) throw new Error("usage: compaction-live-context-release-probe.ts <root>");

/** Turns run before the compaction; the cut keeps none of them. */
const TURNS = 4;
/** Turns whose tool call steers the session while it runs. */
const STEERED_TURNS = new Set([1, 2]);
/** Bytes of random filler in each body: far past what a cold entry keeps in memory. */
const BODY_BYTES = 32 * 1024;
/** A heap string this large is a body or a copy of one. */
const LARGE_STRING_BYTES = BODY_BYTES;
/** How long a release reading polls for every expected value to be collected. */
const RELEASE_DEADLINE_MS = 10_000;
const MARKER = /\[\[([A-Z]+)-(\d+)\]\]/;
const MARKERS = /\[\[([A-Z]+-\d+)\]\]/g;
/** The first prompt, before the observed turns: it carries the date/cwd reminder. */
const WARM_UP = "Warm-up turn.";

/**
 * A body starting with its marker, as one flat string. The filler is random hex: a repeated one reads as a
 * thinking loop when the model answers with it.
 */
function body(kind: string, turn: number): string {
	const filler = Buffer.from(crypto.getRandomValues(new Uint8Array(BODY_BYTES))).toString("hex");
	return Buffer.from(`[[${kind}-${turn}]] ${filler}`, "latin1").toString("latin1");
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

/**
 * The copy of the first turn the date/cwd reminder injector last returned, its reminder prepended, read from the
 * injector's own output. A request is given a copy of every message (`toProviderContext`), so the message the mock
 * records for that turn is the request's own, not the one the injector keeps and sends again.
 */
let injectorFirstTurn: WeakRef<object> | undefined;
const injectorTransform = DateCwdReminderInjector.prototype.transform;
DateCwdReminderInjector.prototype.transform = function (
	this: DateCwdReminderInjector,
	context: Context,
	date: string,
	cwd: string,
): Context {
	const transformed = injectorTransform.call(this, context, date, cwd);
	const given = new Set<object>(context.messages);
	const injected = transformed.messages.find(
		message => !given.has(message) && message.role === "user" && textOf(message).includes(WARM_UP),
	);
	if (injected) injectorFirstTurn = new WeakRef(injected);
	return transformed;
};

const PROBE_API_SOURCE = "test/compaction-live-context-release-probe";
/**
 * The copies of each request's messages that `stream` and `streamSimple` hand the registered route (`sent`, which
 * `toProviderContext` builds new for the request), keyed by the context the mock records for that request. The
 * registered route projects them again before the mock reads them (`providerRequestContext`), so the mock's record
 * holds copies of its own: a holder on the way to the route that keeps `sent` past the request keeps none of the
 * mock's, and only these show it. Recorded as the request is made, while each still has its body, by weak
 * reference only.
 */
const sentCopiesOf = new WeakMap<object, RequestCopy[]>();
registerMockApi(PROBE_API_SOURCE);
const mockRoute = getCustomApi(MOCK_API);
if (!mockRoute) throw new Error("registerMockApi registered no route");
registerCustomApi(
	MOCK_API,
	(model, context, options) => {
		const copies = sentCopies(context);
		const calls = mock.calls.length;
		const stream = mockRoute.streamSimple(model, context, options);
		const call = mock.calls.length > calls ? mock.calls.at(-1) : undefined;
		if (call) sentCopiesOf.set(call.context, copies);
		return stream;
	},
	PROBE_API_SOURCE,
);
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
 * The objects of each request before the compaction, from the warm-up's on, that no holder of the session keeps:
 * each message built new from its role's provider fields that every message reaches an api as
 * (`toProviderContext`), its content array and its blocks, and the fragments a turn with a tool call reaches it as
 * (`convertToLlm`). The route gets one such copy (`sent`, from `stream` or `streamSimple`) and the mock reads a
 * second it projects from that one; both are followed, for every request and not only the last, as a holder may
 * keep an earlier request's copy. Each is made for the one request, so none is held when the request is over and
 * none is a value the precondition reads; a holder that keeps one past the cut keeps that message itself, with or
 * without the body it was sent with, which the readings of {@link copiesHeld} find by identity. Each is followed
 * whether or not it carries a marker: a message with no body (the warm-up turn and its answer) and one whose body
 * a holder removed are still that turn's, so each copy is named by its marker when it has one and by its provider
 * turn otherwise, and a reading judges it by its turn.
 */
const requestCopies: RequestCopy[] = [];

interface RequestCopy {
	/**
	 * `sent ` for the route's copy, then the copy's marker when it carries one, else its provider turn in the
	 * probe's own format; then its part.
	 */
	label: string;
	marker: string | undefined;
	/** The provider turn of the message the copy belongs to ({@link turnId}), as the cut's turns are read. */
	turn: string | undefined;
	/** Whether the copy belongs to the warm-up turn's user message, which carries no marker. */
	warmUp: boolean;
	/** Whether the copy is the message itself rather than its content array or a block of it. */
	message: boolean;
	/** Whether the copy is the one `stream` or `streamSimple` handed the route, rather than the mock's. */
	sent: boolean;
	ref: WeakRef<object>;
}

function observe(holder: string, value: object, marker = markerOf(value)): void {
	if (marker) observed.push({ holder, marker, ref: new WeakRef(value) });
}

/**
 * Follows a request's copy of `message` and the content array and blocks built with it into `into`, by identity:
 * with no marker as with one. A turn the injector does not key (a reminder control, its own) has no turn, and only
 * its marker can place it before the cut.
 */
function observeRequestCopy(
	into: RequestCopy[],
	message: Context["messages"][number],
	turn: ProviderTurn | undefined,
	sent: boolean,
): void {
	const marker = markerOf(message);
	const id = turn ? turnId(turn) : undefined;
	const named = marker ?? (turn ? `unmarked ${id}#${turn.ordinal}` : "unmarked reminder control");
	const label = sent ? `sent ${named}` : named;
	const warmUp = message.role === "user" && textOf(message).includes(WARM_UP);
	const follow = (value: object, part: string | undefined): void => {
		into.push({
			label: part ? `${label} ${part}` : label,
			marker,
			turn: id,
			warmUp,
			message: part === undefined,
			sent,
			ref: new WeakRef(value),
		});
	};
	follow(message, undefined);
	if (!Array.isArray(message.content)) return;
	follow(message.content, "content");
	message.content.forEach((block: unknown, index: number) => {
		if (typeof block === "object" && block !== null) follow(block, `block ${index}`);
	});
}

/** The copies of the messages of `context`, as the route got it, each with its provider turn. */
function sentCopies(context: ProviderContext): RequestCopy[] {
	// Read only: a provider message has the fields of its role's message that the probe reads.
	const messages = context.messages as unknown as readonly Message[];
	const turnOf = new Map<object, ProviderTurn>(providerTurnsOf(messages).map(({ message, turn }) => [message, turn]));
	const copies: RequestCopy[] = [];
	for (const message of messages) observeRequestCopy(copies, message, turnOf.get(message), true);
	return copies;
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
 * The turns of `messages` the injector keys (the reminder controls are its own), each with its message. Counted
 * under strings of the probe's own format: the probe keeps no string equal to a key it looks for in the heap.
 */
function providerTurnsOf(messages: readonly Message[]): Array<{ message: Message; turn: ProviderTurn }> {
	const counts = new Map<string, number>();
	const turns: Array<{ message: Message; turn: ProviderTurn }> = [];
	for (const message of messages) {
		if (isDateCwdReminderControl(message)) continue;
		const attribution = message.role === "user" || message.role === "developer" ? message.attribution : undefined;
		const id = turnId({ role: message.role, timestamp: message.timestamp, attribution });
		const ordinal = counts.get(id) ?? 0;
		counts.set(id, ordinal + 1);
		turns.push({ message, turn: { role: message.role, timestamp: message.timestamp, attribution, ordinal } });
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
/** The injector's copy of the first turn, its reminder prepended, as the reading before the compaction found it. */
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
	const lastCall = mock.calls.at(-1);
	const lastRequest = lastCall?.context.messages ?? [];
	lastRequestTurns = providerTurnsOf(lastRequest).map(({ turn }) => turn);
	// Once its request is done, only the injector keeps this copy: the request had a copy of it of its own.
	const injected = injectorFirstTurn?.deref();
	if (injected && !entryMessages.has(injected)) {
		sessionHeld.add(injected);
		firstTurnInjection = new WeakRef(injected);
	}
	// Only a value of the request that a holder of the session keeps is one the precondition reads: its message
	// list, the entries, the append-only log, the reminder injector's copy. Every message reaches an api as a copy
	// built new from its role's provider fields (`toProviderContext`), and a turn with a tool call as fragments of
	// its own (`convertToLlm`); both are made for the one request and kept by nothing once it is over. What such a
	// copy keeps alive while it lives is the body it shares, which the `body` holder observes; the copy itself is
	// observed apart, with or without a marker, as a holder of it past the cut keeps that message whether or not it
	// still has the body. Every request the mock recorded before the compaction is read, the warm-up's first: each
	// built copies of its own, and a holder may keep one of an earlier request as well as one of the last. A value
	// the session keeps is observed once, as the last request has it.
	for (const call of mock.calls) {
		const last = call === lastCall;
		const request = call.context.messages;
		const turnOf = new Map<object, ProviderTurn>(
			providerTurnsOf(request).map(({ message, turn }) => [message, turn]),
		);
		for (const fragment of request) {
			if (entryMessages.has(fragment)) continue;
			if (sessionHeld.has(fragment)) {
				if (last) observe("last request message", fragment);
			} else observeRequestCopy(requestCopies, fragment, turnOf.get(fragment), false);
		}
		// The copies the route got for the same request (`sent`), followed as it was made, are read as the mock's are.
		for (const copy of sentCopiesOf.get(call.context) ?? []) {
			const message = copy.message ? copy.ref.deref() : undefined;
			if (message && entryMessages.has(message)) continue;
			if (message && sessionHeld.has(message)) {
				if (last) observe("last request message", message, copy.marker);
			} else requestCopies.push(copy);
		}
	}
	// The mock's own record of the requests is the probe's, not the session's.
	mock.reset();
}

/** Whether `copy` is of a message before the cut: by its marker when it carries one, else by its provider turn. */
function isCutCopy(copy: RequestCopy, markers: ReadonlySet<string>, turns: ReadonlySet<string>): boolean {
	return (copy.marker !== undefined && markers.has(copy.marker)) || (copy.turn !== undefined && turns.has(copy.turn));
}

/**
 * The label of each object of a request before the compaction, built for it alone, of a message before the cut
 * that something still keeps: by its identity, so a holder that keeps the message and discards its body is one of
 * these and holds no body, and a message that never carried a marker is read as one that did.
 */
function copiesHeld(markers: ReadonlySet<string>, turns: ReadonlySet<string>): string[] {
	const held = requestCopies.filter(copy => isCutCopy(copy, markers, turns) && copy.ref.deref() !== undefined);
	return [...new Set(held.map(({ label }) => label))].sort();
}

/** `holder marker` of each observed value whose marker is in `markers` and is still reachable. */
function reachable(markers: ReadonlySet<string>): string[] {
	return observed
		.filter(({ marker, ref }) => markers.has(marker) && ref.deref() !== undefined)
		.map(({ holder, marker }) => `${holder} ${marker}`);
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
 * One heap snapshot: the markers of `markers` that a large string in it contains, and the label of each key of
 * `keys` a string in it equals. `keys` runs after the snapshot, so the strings it builds are not in it.
 */
function readHeap(
	markers: ReadonlySet<string>,
	keys: () => ReadonlyMap<string, string>,
): { markers: string[]; keys: string[] } {
	const heap = JSON.parse(Bun.generateHeapSnapshot("v8")) as V8HeapSnapshot;
	const wanted = keys();
	const { node_fields: nodeFields, node_types: nodeTypes } = heap.snapshot.meta;
	const typeOffset = nodeFields.indexOf("type");
	const nameOffset = nodeFields.indexOf("name");
	const sizeOffset = nodeFields.indexOf("self_size");
	const typeNames = nodeTypes[typeOffset];
	if (typeOffset < 0 || nameOffset < 0 || sizeOffset < 0 || !Array.isArray(typeNames)) {
		throw new Error("Unexpected V8 heap snapshot schema");
	}
	const found = new Set<string>();
	const held = new Set<string>();
	for (let offset = 0; offset < heap.nodes.length; offset += nodeFields.length) {
		if (typeNames[heap.nodes[offset + typeOffset]!] !== "string") continue;
		const text = heap.strings[heap.nodes[offset + nameOffset]!] ?? "";
		const label = wanted.get(text);
		if (label !== undefined) held.add(label);
		if (heap.nodes[offset + sizeOffset]! < LARGE_STRING_BYTES) continue;
		for (const marker of markersIn(text)) {
			if (markers.has(marker)) found.add(marker);
		}
	}
	return { markers: [...found].sort(), keys: [...held].sort() };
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
	readHeap(new Set(), () =>
		heldKeyTargets(
			sessionManager.getBranch().map(entry => entry.id),
			lastRequestTurns,
		),
	).keys,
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
	providerTurnsOf(convertMessagesForContextView(session.agent.state.messages).map(({ message }) => message)).map(
		({ turn }) => turnId(turn),
	),
);
const preCutTurns = lastRequestTurns.filter(turn => !liveTurns.has(turnId(turn)));
// The same turns, as a request copy names the turn it belongs to.
const preCutTurnIds = new Set(preCutTurns.map(turnId));

// Every value of a message before the cut released: the live ones, the copies a request was sent as, and the
// reminder's injection.
const released = (): boolean =>
	reachable(preCut).length === 0 && copiesHeld(preCut, preCutTurnIds).length === 0 && !injectionReachable();

// At the compaction itself, before any further request: an idle session after `/compact` may send none for a
// long time.
await collect(released);
const reachableAtCompaction = reachable(preCut);
const requestCopiesAtCompaction = copiesHeld(preCut, preCutTurnIds);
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
const atCompaction = readHeap(preCut, () => heldKeyTargets(preCutIds, preCutTurns));
const heapStringsAtCompaction = atCompaction.markers;

// A non-message entry moves the leaf, so the next request's persistence builds the persisted-message index
// again rather than reading the one it had.
sessionManager.appendCustomEntry("compaction-live-context-release-probe");

await session.prompt(body("PROMPT", TURNS));
await session.waitForIdle();
mock.reset();
await collect(released);
const reachableAfterNextRequest = reachable(preCut);
const requestCopiesAfterNextRequest = copiesHeld(preCut, preCutTurnIds);
const dateCwdInjectionAfterNextRequest = injectionReachable();
const afterNextRequest = readHeap(preCut, () => heldKeyTargets(preCutIds, preCutTurns));
const heapStringsAfterNextRequest = afterNextRequest.markers;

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
// The request's own copies of the messages before the cut that the readings followed, marked or not, the
// route's and the mock's.
const cutRequestMessages = requestCopies.filter(copy => copy.message && isCutCopy(copy, preCut, preCutTurnIds));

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
		requestCopiesObserved: cutRequestMessages.length,
		unmarkedRequestCopiesObserved: cutRequestMessages.filter(({ marker }) => marker === undefined).length,
		sentRequestCopiesObserved: cutRequestMessages.filter(({ sent }) => sent).length,
		warmUpRequestCopyObserved: cutRequestMessages.some(({ warmUp }) => warmUp),
		reachableAtCompaction,
		requestCopiesAtCompaction,
		agentMessagesAtCompaction,
		appendOnlyLogAtCompaction,
		heapStringsAtCompaction,
		persistedKeysAtCompaction: ofHolder(atCompaction.keys, PERSISTED_INDEX),
		dateCwdKeysAtCompaction: ofHolder(atCompaction.keys, DATE_CWD_REMINDER),
		dateCwdInjectionAtCompaction,
		reachableAfterNextRequest,
		requestCopiesAfterNextRequest,
		dateCwdInjectionAfterNextRequest,
		heapStringsAfterNextRequest,
		persistedKeysAfterNextRequest: ofHolder(afterNextRequest.keys, PERSISTED_INDEX),
		dateCwdKeysAfterNextRequest: ofHolder(afterNextRequest.keys, DATE_CWD_REMINDER),
		tokenizerChecked,
		tokenizerKeptEstimates,
		preCutEntriesWhole,
		transcriptMissing,
	})}\n`,
);
