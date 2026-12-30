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
 * Agent's tokenizer still had an estimate for them. Two forms of retention a body carries nothing of are
 * read on their own: a message the request was given a copy of, by the identity of that copy, as a holder
 * of one may discard the body and keep the message; and a body copied out of its string as bytes, which is
 * in no string, read as the buffers of a body's worth of bytes the heap holds beside the probe's own, whose
 * bytes every such reading must show. The parent runs this with the JIT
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
 * The buffer kinds a reading counts: a body copied out of its string, as bytes, is held in one of them, and
 * the heap snapshot gives each its own node whose `self_size` holds its bytes. A node of this many bytes is
 * a body's worth of them.
 */
const BUFFER_KINDS = new Set([
	"ArrayBuffer",
	"Buffer",
	"BigInt64Array",
	"BigUint64Array",
	"DataView",
	"Float32Array",
	"Int16Array",
	"Int32Array",
	"Int8Array",
	"SharedArrayBuffer",
	"Uint16Array",
	"Uint32Array",
	"Uint8Array",
	"Uint8ClampedArray",
]);
/**
 * The kind of the probe's own witness buffer, left out of {@link BUFFER_KINDS}: a reading that does not show
 * the witness saw no buffer at all, and says so rather than reading as a release.
 */
const WITNESS_KIND = "Float64Array";
/** Held to the end: every buffer reading must show it, as it is a body's worth of bytes nothing released. */
const bufferWitness = new Float64Array(BODY_BYTES / Float64Array.BYTES_PER_ELEMENT);

/**
 * Every byte copy a body's worth of bytes could fit in, held weakly from where it was made. A snapshot gives
 * a buffer its kind and its size, never its bytes, so a copy of a body is read as that body's only where the
 * probe can read what the copy holds: a copy the size of something the session held before any body was sent
 * is subtracted by {@link beyondBaseline}, and a copy of part of a body has no body's length
 * ({@link bodySized}). What the probe makes for itself is left out ({@link ownAllocation}).
 */
const byteCopies: Array<WeakRef<ArrayBufferView<ArrayBuffer>>> = [];
/**
 * Every buffer of bytes a body could fit in, held weakly from where it was made. A view is read through
 * the registry above, which sees one only after a maker it watches returns it; a buffer is read here, and
 * a view of any kind over a buffer this registry holds is read by what that buffer holds, whatever made
 * the view. The probe's own witness ({@link bufferBytesWitness}) is written through one such view.
 */
const byteBuffers: Array<WeakRef<ArrayBufferLike>> = [];
/** Set while the probe makes bytes of its own, which are no holder's copy. */
let makingOwnBytes = false;
/** The probe's own copy of the first prompt's bytes, held to the end: every reading must name it. */
let byteCopyWitness: Uint8Array | undefined;
/**
 * Reads a copy's bytes as text. A decoder is given the copy itself: reading a copy's `buffer` makes a buffer
 * object for it, which the reading after this one would then show as a buffer of the session's.
 */
const copyText = new TextDecoder("latin1");

/**
 * `view`'s bytes as text. A decoder takes a view of any kind, but its parameter names the kinds one by one,
 * which a view read as the interface they share is not one of.
 */
function viewText(view: ArrayBufferView<ArrayBuffer>): string {
	return copyText.decode(view as Uint8Array<ArrayBuffer>);
}

/** Runs `make` with the bytes it allocates left out of {@link byteCopies}. */
function ownAllocation<T>(make: () => T): T {
	makingOwnBytes = true;
	try {
		return make();
	} finally {
		makingOwnBytes = false;
	}
}

/**
 * Whether `value` is a view of bytes this probe can read. Every view the makers below return is backed by an
 * `ArrayBuffer`; a shared one is read the same way, and none is made here.
 */
function isByteView(value: unknown): value is ArrayBufferView<ArrayBuffer> {
	return ArrayBuffer.isView(value);
}

function watchBytes(value: unknown): void {
	if (makingOwnBytes || !isByteView(value) || value.byteLength < BODY_BYTES) return;
	byteCopies.push(new WeakRef(value));
}

/** Whether `value` is a buffer of bytes this probe can read; a shared one is read like any other. */
function isByteBuffer(value: unknown): value is ArrayBufferLike {
	return (
		value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
	);
}

function watchBuffer(value: unknown): void {
	if (makingOwnBytes || !isByteBuffer(value) || value.byteLength < BODY_BYTES) return;
	byteBuffers.push(new WeakRef(value));
}

/**
 * Watches the makers a copy of a message's body goes through: `new Uint8Array(...)`, the makers of `Buffer`,
 * `TextEncoder.encode`, and the methods of a view that return another one (`slice`, which copies the bytes,
 * and `subarray`, which keeps the whole buffer alive from a part of it). The constructor is watched through a
 * proxy, so what it makes is an ordinary `Uint8Array` and every `instanceof` reads as it did. Whatever it was
 * made by, what is watched is a view of bytes, of any kind: a reading names it by the bytes it holds. A copy
 * a build makes by a path none of these go through is not seen, which is what the witness below reads: a
 * reading that cannot name the probe's own copy names no copy.
 */
function watchByteCopies(): void {
	globalThis.Uint8Array = new Proxy(Uint8Array, {
		construct(target, args: ConstructorParameters<Uint8ArrayConstructor>, newTarget) {
			const made = Reflect.construct(target, args, newTarget) as Uint8Array;
			watchBytes(made);
			return made;
		},
	});
	// The makers of a buffer itself: what a reading reads is the buffer's own bytes, so a `DataView` or a
	// view of a kind no maker above returns is read by what its buffer holds, whatever made the view. A
	// buffer is taken where it is made, never from a view: reading a view's `buffer` makes a buffer object
	// the reading after it would count.
	globalThis.ArrayBuffer = new Proxy(ArrayBuffer, {
		construct(target, args: ConstructorParameters<ArrayBufferConstructor>, newTarget) {
			const made = Reflect.construct(target, args, newTarget) as ArrayBuffer;
			watchBuffer(made);
			return made;
		},
	});
	if (typeof SharedArrayBuffer !== "undefined") {
		globalThis.SharedArrayBuffer = new Proxy(SharedArrayBuffer, {
			construct(target, args: ConstructorParameters<SharedArrayBufferConstructor>, newTarget) {
				const made = Reflect.construct(target, args, newTarget) as SharedArrayBuffer;
				watchBuffer(made);
				return made;
			},
		});
	}
	const buffered = ArrayBuffer.prototype as unknown as Record<string, unknown>;
	for (const maker of ["slice", "transfer", "transferToFixedLength"] as const) {
		if (!Object.hasOwn(buffered, maker)) continue;
		const make = buffered[maker] as (this: unknown, ...args: never[]) => unknown;
		buffered[maker] = function (this: unknown, ...args: never[]): unknown {
			const made = make.apply(this, args);
			watchBuffer(made);
			return made;
		};
	}
	const encode = TextEncoder.prototype.encode;
	TextEncoder.prototype.encode = function (this: TextEncoder, input?: string) {
		const made = encode.call(this, input);
		watchBytes(made);
		return made;
	} as typeof TextEncoder.prototype.encode;
	for (const maker of ["from", "alloc", "allocUnsafe", "concat"] as const) {
		const make = Buffer[maker] as (...args: never[]) => Buffer;
		(Buffer as unknown as Record<string, unknown>)[maker] = (...args: never[]): Buffer => {
			const made = make.apply(Buffer, args);
			watchBytes(made);
			return made;
		};
	}
	// `Uint8Array.prototype.slice` copies the bytes into a view of its own, which no constructor above sees.
	// Every kind of view has these on the prototype they share, and `Buffer` may hold its own.
	const shared = Object.getPrototypeOf(Uint8Array.prototype) as Record<string, unknown>;
	const buffers = Buffer.prototype as unknown as Record<string, unknown>;
	for (const holder of [shared, buffers]) {
		for (const maker of ["slice", "subarray"] as const) {
			if (!Object.hasOwn(holder, maker)) continue;
			const make = holder[maker] as (this: unknown, ...args: never[]) => unknown;
			holder[maker] = function (this: unknown, ...args: never[]): unknown {
				const made = make.apply(this, args);
				watchBytes(made);
				return made;
			};
		}
	}
}
watchByteCopies();

/** The bytes of the probe's own buffer witness: a length of its own, among the bodies and the baseline. */
const WITNESS_BUFFER_BYTES = BODY_BYTES + 777;
/**
 * The probe's own buffer, written through a `DataView` with the first prompt's bytes and held to the end:
 * every buffer reading must name it. Made before any body was sent, so its size is in the baseline and a
 * reading names it by what it holds; written through a view no maker of a copy watches, so a reading that
 * names it read a buffer's own bytes and not the makers a copy went through.
 */
const bufferBytesWitness = new DataView(new ArrayBuffer(WITNESS_BUFFER_BYTES));

/**
 * The bytes of each body by its marker. Each body is padded to a length of its own, so a buffer of a body's
 * bytes names which body it holds, whatever else the heap holds of a near size ({@link bodySized}).
 */
const bodyBytes = new Map<string, number>();
/** Bodies made so far, which gives each one its length. */
let bodiesMade = 0;
/** Between one body's length and the next one's. Wider than the longest marker, so no two lengths meet. */
const BODY_LENGTH_STEP = 16;

/**
 * A body starting with its marker, as one flat string. The filler is random hex: a repeated one reads as a
 * thinking loop when the model answers with it. Its length is unique among the bodies: the pad takes it to
 * one step past the body before it, whatever the marker's own length is.
 */
function body(kind: string, turn: number): string {
	const filler = ownAllocation(() => Buffer.from(crypto.getRandomValues(new Uint8Array(BODY_BYTES))).toString("hex"));
	const head = `[[${kind}-${turn}]] ${filler}`;
	const length = BODY_BYTES * 2 + BODY_LENGTH_STEP * (4 + bodiesMade++);
	const text = ownAllocation(() =>
		Buffer.from(`${head}${"0".repeat(length - head.length)}`, "latin1").toString("latin1"),
	);
	bodyBytes.set(`${kind}-${turn}`, Buffer.byteLength(text, "latin1"));
	// The witness of the byte reading: part of the first prompt, the length of what the session held before
	// any body was sent, so a reading names it by what it holds and not by its size.
	if (kind === "PROMPT" && turn === 0) {
		byteCopyWitness = new Uint8Array(ownAllocation(() => Buffer.from(text.slice(0, BODY_BYTES * 2), "latin1")));
		// The buffer witness holds the same prompt, written a byte at a time through a view of a kind no maker
		// of a copy returns: what reads it is the buffer it is written over.
		for (let at = 0; at < WITNESS_BUFFER_BYTES; at++) bufferBytesWitness.setUint8(at, text.charCodeAt(at));
	}
	return text;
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
// The buffers of a body's worth of bytes the session holds before a body was ever sent: a reading names the
// ones beyond these, so a buffer of the product's own (a writer's, a store's) reads as no copy of a body.
await collect(() => true);
const bufferBaseline = readHeap(new Set(), () => new Map<string, string>()).buffers;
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

/** `holder marker` of each observed value whose marker is in `markers` and is still reachable. */
function reachable(markers: ReadonlySet<string>): string[] {
	return observed
		.filter(({ marker, ref }) => markers.has(marker) && ref.deref() !== undefined)
		.map(({ holder, marker }) => `${holder} ${marker}`);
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
 * One heap snapshot: the markers of `markers` that a large string in it contains, the label of each key of
 * `keys` a string in it equals, and the buffers of a body's worth of bytes it holds. `keys` runs after the
 * snapshot, so the strings it builds are not in it.
 *
 * A body copied out of its string, as bytes, is in no string the marker reading can read: it is a buffer,
 * which the snapshot gives a node of its own whose `self_size` holds its bytes. `buffers` is every such node
 * of {@link BUFFER_KINDS} as `kind bytes`, and `witness` the bytes of the probe's own buffer
 * ({@link WITNESS_KIND}, which nothing releases): a reading with no witness read no buffer at all.
 */
function readHeap(
	markers: ReadonlySet<string>,
	keys: () => ReadonlyMap<string, string>,
): { markers: string[]; keys: string[]; buffers: string[]; witness: number } {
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
	const buffers: string[] = [];
	let witness = 0;
	for (let offset = 0; offset < heap.nodes.length; offset += nodeFields.length) {
		const size = heap.nodes[offset + sizeOffset]!;
		const name = heap.strings[heap.nodes[offset + nameOffset]!] ?? "";
		if (typeNames[heap.nodes[offset + typeOffset]!] !== "string") {
			if (size < BODY_BYTES) continue;
			if (name === WITNESS_KIND) witness += size;
			else if (BUFFER_KINDS.has(name)) buffers.push(`${name} ${size}`);
			continue;
		}
		const label = wanted.get(name);
		if (label !== undefined) held.add(label);
		if (size < LARGE_STRING_BYTES) continue;
		for (const marker of markersIn(name)) {
			if (markers.has(marker)) found.add(marker);
		}
	}
	return { markers: [...found].sort(), keys: [...held].sort(), buffers: buffers.sort(), witness };
}

/** The buffers of a reading the session did not already hold before a body was ever sent. */
function beyondBaseline(buffers: readonly string[]): string[] {
	const baseline = [...bufferBaseline];
	// The probe's own witness copy is in every reading by design, and is named by what it holds in the
	// witness reading instead. A reading that lost it names no copy, which that reading says.
	if (byteCopyWitness) baseline.push(`Uint8Array ${byteCopyWitness.byteLength + overhead}`);
	const surplus: string[] = [];
	for (const buffer of buffers) {
		const at = baseline.indexOf(buffer);
		if (at < 0) surplus.push(buffer);
		else baseline.splice(at, 1);
	}
	return surplus;
}

/**
 * The buffers of a reading that hold the bytes of a body before the cut, each named with that body's marker.
 * A body's length is unique to it ({@link bodyBytes}), so a buffer of that length and `overhead`, what the
 * snapshot counts for a buffer beyond its bytes, holds that body's bytes. They are named whatever the
 * baseline holds: an allocation of the same kind and size made before any body, released since, would
 * otherwise stand in for the copy and hide it, as {@link beyondBaseline} subtracts by kind and size alone.
 */
function bodySized(buffers: readonly string[], markers: ReadonlySet<string>, overhead: number): string[] {
	const named: string[] = [];
	for (const buffer of buffers) {
		const bytes = Number(buffer.slice(buffer.lastIndexOf(" ") + 1));
		for (const [marker, length] of bodyBytes) {
			if (!markers.has(marker) || bytes !== length + overhead) continue;
			named.push(`${buffer} ${marker}`);
			break;
		}
	}
	return named;
}

/**
 * The byte copies still held at a reading that hold a body before the cut, each by its kind, its bytes and
 * that body's marker, and whether it is the probe's own witness. Read from the copies themselves: a snapshot
 * names a buffer by its kind and its size alone, which no baseline subtraction and no body's length can tell
 * a copy of part of a body from an allocation the session always makes.
 */
function heldByteCopies(
	markers: ReadonlySet<string>,
): Array<{ kind: string; bytes: number; marker: string; witness: boolean }> {
	const held: Array<{ kind: string; bytes: number; marker: string; witness: boolean }> = [];
	for (const ref of byteCopies) {
		const view = ref.deref();
		if (!view) continue;
		const text = ownAllocation(() => viewText(view));
		for (const marker of markersIn(text)) {
			if (!markers.has(marker)) continue;
			held.push({
				kind: view.constructor.name,
				bytes: view.byteLength,
				marker,
				witness: view === byteCopyWitness,
			});
			break;
		}
	}
	return held;
}

/**
 * The copies of {@link heldByteCopies} the reading's own snapshot holds a buffer for. A `WeakRef` of this
 * engine outlives its target by some collections, so a copy with no buffer of its kind and size in the
 * snapshot is one the collector took and no holder keeps. Each copy takes a buffer of its own: two copies
 * of a size need two of them. The snapshot is read before any copy is, as reading a copy holds it.
 */
function liveCopies(
	copies: ReadonlyArray<{ kind: string; bytes: number; marker: string; witness: boolean }>,
	buffers: readonly string[],
	overhead: number,
): Array<{ kind: string; bytes: number; marker: string; witness: boolean }> {
	const left = [...buffers];
	const live: Array<{ kind: string; bytes: number; marker: string; witness: boolean }> = [];
	for (const copy of copies) {
		const at = left.indexOf(`${copy.kind} ${copy.bytes + overhead}`);
		if (at < 0) continue;
		left.splice(at, 1);
		live.push(copy);
	}
	return live;
}

/** {@link liveCopies} as a buffer reading names them: the snapshot counts `overhead` with the bytes. */
function namedCopies(
	copies: ReadonlyArray<{ kind: string; bytes: number; marker: string; witness: boolean }>,
	overhead: number,
	witness: boolean,
): string[] {
	return copies
		.filter(copy => copy.witness === witness)
		.map(copy => `${copy.kind} ${copy.bytes + overhead} ${copy.marker}`)
		.sort();
}

/**
 * The buffers still held at a reading that hold a body before the cut, each by its kind, its bytes and that
 * body's marker, and whether it is the probe's own witness. Read from the buffer's own bytes: what made the
 * view a holder writes them through, what the snapshot counts for the buffer and what the heap held before
 * any body was sent all say nothing about them.
 */
function heldBuffers(
	markers: ReadonlySet<string>,
): Array<{ kind: string; bytes: number; marker: string; witness: boolean }> {
	const held: Array<{ kind: string; bytes: number; marker: string; witness: boolean }> = [];
	const read = new Set<ArrayBufferLike>();
	for (const ref of byteBuffers) {
		const buffer = ref.deref();
		if (!buffer || read.has(buffer)) continue;
		read.add(buffer);
		const text = ownAllocation(() => viewText(new Uint8Array(buffer as ArrayBuffer)));
		for (const marker of markersIn(text)) {
			if (!markers.has(marker)) continue;
			held.push({
				kind: buffer.constructor.name,
				bytes: buffer.byteLength,
				marker,
				witness: buffer === bufferBytesWitness.buffer,
			});
			break;
		}
	}
	return held;
}

/**
 * What a reading's snapshot counts for a buffer beyond its bytes, read from the probe's own buffer in that
 * reading: its length is its own, so the node of that length and a little more is it. A snapshot gives a
 * shared buffer the same node name as any other, which is what a reading matches a buffer against.
 */
function bufferOverheadOf(buffers: readonly string[]): number | undefined {
	for (const buffer of buffers) {
		if (!buffer.startsWith("ArrayBuffer ")) continue;
		const beyond = Number(buffer.slice("ArrayBuffer ".length)) - WITNESS_BUFFER_BYTES;
		if (beyond >= 0 && beyond <= 1_024) return beyond;
	}
	return undefined;
}

/**
 * The buffers of {@link heldBuffers} the reading's own snapshot holds a node for, as {@link liveCopies}
 * reads a copy: a `WeakRef` of this engine outlives its target by some collections. A reading that cannot
 * place its own witness names every buffer it read, so a reading that lost its footing over-reports rather
 * than reading as a release; its witness list says which it was.
 */
function liveBuffers(
	buffers: ReadonlyArray<{ kind: string; bytes: number; marker: string; witness: boolean }>,
	nodes: readonly string[],
): Array<{ kind: string; bytes: number; marker: string; witness: boolean }> {
	const beyond = bufferOverheadOf(nodes);
	if (beyond === undefined) return [...buffers];
	const left = [...nodes];
	const live: Array<{ kind: string; bytes: number; marker: string; witness: boolean }> = [];
	for (const buffer of buffers) {
		const at = left.indexOf(`ArrayBuffer ${buffer.bytes + beyond}`);
		if (at < 0) continue;
		left.splice(at, 1);
		live.push(buffer);
	}
	return live;
}

/** {@link liveBuffers} as a reading names them: by the bytes the buffer holds, never by its node's size. */
function namedBuffers(
	buffers: ReadonlyArray<{ kind: string; bytes: number; marker: string; witness: boolean }>,
	witness: boolean,
): string[] {
	return buffers
		.filter(buffer => buffer.witness === witness)
		.map(buffer => `${buffer.kind} ${buffer.bytes} ${buffer.marker}`)
		.sort();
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
// reminder's injection. A byte copy is left out: reading one holds it to the end of the task that read it
// (and reads its buffer, which makes a wrapper for it), so a poll on one would hold what it waits for.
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
// What the snapshot counts for a buffer beyond its bytes, read from the probe's own: a buffer of a body's
// bytes is that body's by its length plus this.
const overhead = atCompaction.witness - bufferWitness.byteLength;
const copiesAtCompaction = liveCopies(heldByteCopies(preCut), atCompaction.buffers, overhead);
const buffersAtCompaction = liveBuffers(heldBuffers(preCut), atCompaction.buffers);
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
const copiesAfterNextRequest = liveCopies(heldByteCopies(preCut), afterNextRequest.buffers, overhead);
const buffersAfterNextRequest = liveBuffers(heldBuffers(preCut), afterNextRequest.buffers);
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
		largeBuffersAtCompaction: [
			...new Set([
				...beyondBaseline(atCompaction.buffers),
				...bodySized(atCompaction.buffers, preCut, overhead),
				...namedCopies(copiesAtCompaction, overhead, false),
				...namedBuffers(buffersAtCompaction, false),
			]),
		].sort(),
		byteCopyWitnessAtCompaction: namedCopies(copiesAtCompaction, overhead, true),
		heldBufferWitnessAtCompaction: namedBuffers(buffersAtCompaction, true),
		bufferWitnessAtCompaction: atCompaction.witness,
		persistedKeysAtCompaction: ofHolder(atCompaction.keys, PERSISTED_INDEX),
		dateCwdKeysAtCompaction: ofHolder(atCompaction.keys, DATE_CWD_REMINDER),
		dateCwdInjectionAtCompaction,
		reachableAfterNextRequest,
		requestCopiesAfterNextRequest,
		dateCwdInjectionAfterNextRequest,
		heapStringsAfterNextRequest,
		largeBuffersAfterNextRequest: [
			...new Set([
				...beyondBaseline(afterNextRequest.buffers),
				...bodySized(afterNextRequest.buffers, preCut, overhead),
				...namedCopies(copiesAfterNextRequest, overhead, false),
				...namedBuffers(buffersAfterNextRequest, false),
			]),
		].sort(),
		byteCopyWitnessAfterNextRequest: namedCopies(copiesAfterNextRequest, overhead, true),
		heldBufferWitnessAfterNextRequest: namedBuffers(buffersAfterNextRequest, true),
		bufferWitnessAfterNextRequest: afterNextRequest.witness,
		persistedKeysAfterNextRequest: ofHolder(afterNextRequest.keys, PERSISTED_INDEX),
		dateCwdKeysAfterNextRequest: ofHolder(afterNextRequest.keys, DATE_CWD_REMINDER),
		tokenizerChecked,
		tokenizerKeptEstimates,
		preCutEntriesWhole,
		transcriptMissing,
		bufferWitnessBytes: bufferWitness.byteLength,
		heldBufferWitnessBytes: WITNESS_BUFFER_BYTES,
		bufferBaseline,
		bufferOverhead: overhead,
		bufferBaselineOfBodySize: bodySized(bufferBaseline, preCut, overhead),
		bodyBytes: Object.fromEntries([...bodyBytes].filter(([marker]) => preCut.has(marker))),
	})}\n`,
);
