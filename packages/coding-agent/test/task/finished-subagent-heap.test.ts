/**
 * A session that has run many task subagents keeps no part of a finished subagent's conversation in its heap.
 *
 * The probe (test/fixtures/finished-subagent-heap-probe.ts) runs one root `AgentSession` in a process of its own,
 * against this file's Anthropic Messages stub on 127.0.0.1 (no network): the real provider, request and stream
 * path. Each of the parent's prompts gets one batched `task` call; each subagent runs as a background job (async
 * execution on, as by default), makes {@link BASH_CALLS} `bash` calls that each print {@link PAYLOAD_BYTES} bytes,
 * about 1 MB of conversation, yields, and parks through the idle TTL. Once every subagent so far is finished and
 * parked, no job runs and the settled job rows are evicted, the probe reads `heapStats().heapSize` after forced
 * collections: at {@link BATCHES}[0] finished subagents, then at their sum. The first batch pays every
 * once-per-process cost, so the growth between the two readings over the second batch's size is what the process
 * keeps for each finished subagent.
 *
 * `heapStats().heapSize` from `bun:jsc` is the main thread's JS heap including the text of strings (the bytes of a
 * large string count toward it), which is where a kept conversation lives; the process's resident set also moves
 * with the allocator and is reported only. The probe runs without the JIT (as parked-subagent-heap.test.ts does):
 * with it, compiled code grows by about 270 KB a subagent and hides what is kept. Subagents run on the main
 * thread here: the SDK host has no worker entry.
 *
 * Controls, set through the environment: `OMP_TEST_FINISHED_SUBAGENT_PAYLOAD_BYTES` sets the bytes each bash call
 * prints (default 40,960); `OMP_TEST_FINISHED_SUBAGENT_BASH_CALLS` the calls (default 25);
 * `OMP_TEST_FINISHED_SUBAGENT_SPAWN=0` answers the parent's prompts with text, so no subagent starts, and the
 * growth is divided by the same count; `OMP_TEST_FINISHED_SUBAGENT_BATCHES` the batch sizes (default `20,60`);
 * `OMP_TEST_FINISHED_SUBAGENT_SCENARIO` is `cooldown-peer` (default: the failing row, a peer's two messages reach
 * each finished subagent while the model cools past `retry.maxDelayMs`), `parked` (its control), `live` (the
 * default 7-minute idle TTL, so no subagent parks), `reads`, `messages`, `cooldown`, `cooldown-together`,
 * `cooldown-peer-serial`, `warm`, `warm-ttl`, `compaction`, `compaction-message`, `revived` or `park-rss` (see the
 * probe).
 * Every scenario but `live` also fails when a subagent has not parked at a reading. The cooldown scenarios take a
 * second reading in each batch, before the cooldown ends, once every subagent parked while the IRC bus holds the
 * messages its wake turn's route stop handed back (and the bus's timer for the cooldown's end is armed): the growth
 * between those readings per added subagent has the same bound.
 *
 * The extension rows (`describe("extension modules of finished subagents")`) put a marker extension, whose module
 * scope holds a 1 MiB marker of its own each time the module is evaluated, in the agent dir's `extensions/`, turn
 * extension discovery on, and run the `parked` scenario twice: with each subagent bound to the root's imported
 * extensions (`shared`), and with each isolated in its own checkout (`isolated`, as production's
 * `task.isolation.enabled: true` allows), where the subagent's session discovers and loads its extensions itself. They
 * fail when the markers the process holds grow with the finished subagents, and when the root failed to load an
 * extension the row put there. `OMP_TEST_FINISHED_SUBAGENT_EXTENSIONS` names more extension files to put beside the
 * marker (comma-separated; e.g. pi-envoy's `dist/envoy.js`), each with the `skills/` directory beside it if any. The
 * rows refuse two named files that would take one place there (see {@link extensionCopies}).
 *
 * The isolated rows (`keeps no part of a finished isolated subagent's session in the heap, from …`) run the `parked`
 * scenario with each subagent isolated and no extension, from a clean parent checkout and from one with
 * {@link DIRTY_PARENT_BYTES} of uncommitted change: they fail when a parked isolated subagent's session stays
 * reachable, or the heap grows past the bound per finished subagent.
 *
 * The trim row (`starts no per-call pipe thread …`) runs the `parked` scenario twice, shared and isolated from the
 * dirty parent checkout, names the threads each batch starts and the threads alive once every subagent parked, and
 * trims the native heap after each reading. It fails when either run starts a thread that drains a `git` call's
 * pipes ({@link PIPE_HELPER_THREAD}) or, in its last batch, more than {@link MAX_LAST_BATCH_OTHER_THREADS} threads
 * besides gitoxide's and tokio's; when, with no busy loops, the isolated run's last batch starts more than
 * {@link MAX_ISOLATED_TOKIO_EXCESS} tokio threads over the shared run's; when the isolated run does not end with
 * pi-iso's {@link ISO_POOL_THREADS} pool threads; or when a trim did not run or gave nothing back. It reports how much
 * the trimmed native heap grows per subagent, and does not bound it (see the row). `OMP_TEST_FINISHED_SUBAGENT_BUSY`
 * runs that many busy loops beside both of its probes, for its loaded runs.
 *
 * A probe that loses a spawn (fewer subagents than its prompts asked for, and nothing left to start them) measures
 * nothing: its row logs `UNKNOWN`, and the file's exit status is {@link UNKNOWN_EXIT}, which the test harness reads as
 * UNKNOWN.
 *
 * `OMP_TEST_FINISHED_SUBAGENT_ROWS` picks the rows: `conversation` (the first row), `extensions`, `isolated`, `trim`,
 * or every row (default).
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getExtensionNameFromPath } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { quotePosixArgument } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { ThreadCensus } from "../fixtures/finished-subagent-heap-threads";

const probePath = path.join(import.meta.dir, "../fixtures/finished-subagent-heap-probe.ts");
/** Subagents per prompt: the first batch warms the process; the second's growth is read. Readings at 20 and 80. */
const BATCHES = (Bun.env.OMP_TEST_FINISHED_SUBAGENT_BATCHES ?? "20,60").split(",").map(Number);
/** Bash calls each subagent makes before it yields. */
const BASH_CALLS = Number(Bun.env.OMP_TEST_FINISHED_SUBAGENT_BASH_CALLS ?? 25);
/** Bytes each bash call prints: under the 50 KiB a tool result keeps inline, so the whole text is in the conversation. */
const PAYLOAD_BYTES = Number(Bun.env.OMP_TEST_FINISHED_SUBAGENT_PAYLOAD_BYTES ?? 40 * 1024);
const SPAWN = Bun.env.OMP_TEST_FINISHED_SUBAGENT_SPAWN !== "0";
/** What each batch's subagents go through before the reading; see the probe's `scenario`. */
const SCENARIO = Bun.env.OMP_TEST_FINISHED_SUBAGENT_SCENARIO ?? "cooldown-peer";
const WARMING = SCENARIO === "warm" || SCENARIO === "warm-ttl";
const COMPACTING = SCENARIO === "compaction" || SCENARIO === "compaction-message";
const COOLING = SCENARIO.startsWith("cooldown");
/** In `revived`: how many times each subagent is revived by a message (the probe reads the same variable). */
const REVIVE_CYCLES = Number(Bun.env.OMP_TEST_FINISHED_SUBAGENT_REVIVE_CYCLES ?? 3);
/**
 * Which rows run: `conversation` (the first), `live` (the finished-but-live row), `extensions` (the extension
 * rows), `isolated`, `trim`, or every row (default).
 */
const ROWS = Bun.env.OMP_TEST_FINISHED_SUBAGENT_ROWS ?? "all";
/** Whether {@link ROWS} picks the rows named `rows`. */
const runsRows = (rows: "conversation" | "live" | "extensions" | "isolated" | "trim"): boolean =>
	ROWS === "all" || ROWS === rows;
/** Extension files the extension rows put in the agent dir beside the marker extension; paths from the cwd. */
const EXTRA_EXTENSIONS = (Bun.env.OMP_TEST_FINISHED_SUBAGENT_EXTENSIONS ?? "").split(",").filter(Boolean);
/**
 * The lifecycle's own idle timer parks each subagent this long after it finishes; in `live`, `warm-ttl` and
 * `park-rss`, the default of 7 minutes (`live` reads before it passes, so no subagent parks; `park-rss` parks by
 * hand); in `compaction-message`, long enough that every subagent of a batch is still live when the probe compacts it.
 */
const IDLE_TTL_MS =
	SCENARIO === "live" || SCENARIO === "warm-ttl" || SCENARIO === "park-rss"
		? 420_000
		: SCENARIO === "compaction-message"
			? 120_000
			: 1_000;
/**
 * The stub model's short prompt-cache lifetime in the warming scenarios, in seconds. The warmer refreshes at
 * `min(0.9 x lifetime, lifetime - 10 s)` (`getCacheWarmingDelayMs`): 10 s for 20 s; 270 s for Anthropic's 300 s,
 * which `warm-ttl` uses so a warm request lands inside the 7-minute idle window.
 */
const PROMPT_CACHE_SECONDS = SCENARIO === "warm-ttl" ? 300 : 20;
/** The stub model's context window in the compaction scenarios: each 2.3 MB conversation compacts several times. */
const COMPACTION_CONTEXT_WINDOW = 100_000;
const TEST_TIMEOUT_MS = Number(
	Bun.env.OMP_TEST_FINISHED_SUBAGENT_TIMEOUT_MS ?? (SCENARIO === "warm-ttl" ? 3_000_000 : 900_000),
);
/**
 * A fixed process keeps for a finished, parked subagent only plain records: its registry entry (about 1 KB, see
 * parked-subagent-heap.test.ts), its task item and async result in the parent's conversation (a few hundred bytes
 * each) and its session-store index entry. Each subagent's own conversation is {@link BASH_CALLS} x
 * {@link PAYLOAD_BYTES}, 1,000 KiB. The bound is a quarter of that: a process that keeps any whole copy of a
 * finished subagent's conversation, or a quarter of one, fails, and the plain records stay more than ten times
 * below it. The reported field defect is about 8 MB per finished subagent.
 */
const MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT = 256 * 1024;
/**
 * A finished subagent that has not parked yet still holds its own session and conversation, so the figure here is
 * megabytes, not the kilobytes a parked one leaves: two clean runs of the row read 3,540,893 and 3,547,646 B a
 * subagent, 6,753 B apart. What the parent adds on top of that is the tap's window. The same probe with the tap's
 * trim copy removed — a tap that keeps a view of the text it trimmed, so each one holds the window plus one
 * append — read 3,630,947 B a subagent, 86,677 B more, 13 times the clean readings' spread. The bound is halfway
 * between the worse clean reading and that one: a tap that keeps more than half of one trim's excess fails it.
 */
const MAX_HEAP_BYTES_PER_LIVE_FINISHED_SUBAGENT = 3_589_297;
/**
 * The uncommitted change the parent checkout carries in the dirty isolated row. Every isolated run's baseline holds it
 * as diff text, so a process that keeps one baseline per parked subagent grows by about twice the bound per subagent.
 */
const DIRTY_PARENT_BYTES = 512 * 1024;
/**
 * A thread that drains or feeds one `git` call's pipes: rcopy's (`pi-iso-git-stdout`, cut to 15 bytes) and pi-vcs's
 * synchronous runner's (`git-cli-stdout`). In glibc each new thread may get a malloc arena of its own, which keeps what
 * the thread read after it ends; per call, that was a thread or three for every `git` call of every isolated run.
 */
const PIPE_HELPER_THREAD = /^(pi-iso-git-|git-cli-)/;
/**
 * The threads of pi-iso's pool (crates/pi-iso/src/pool.rs), where isolation start, stop and tree walks run: a fixed
 * {@link ISO_POOL_THREADS}, started on first use. On tokio's blocking pool instead, each burst of that work started new
 * threads, which carry the runtime's name like its other threads and end after 10 s idle; the trim row sees that work
 * there by the pool threads' absence.
 */
const ISO_POOL_THREAD = /^pi-iso-pool-/;
const ISO_POOL_THREADS = 4;
/**
 * gitoxide's status workers (`gix::status::index_worktree…` and `gix_status::index…`, cut to 15 bytes), which a status
 * call may start. How many of them the census sees follows the host's CPU count, the load, and how long each lives
 * against the census's 5 ms samples. The caps leave them out.
 */
const GIX_STATUS_THREAD = /^gix(::|_)status::/;
/**
 * tokio's threads: the workers and blocking threads of the natives' runtime, which carry tokio's default name. They
 * start on demand, and how many start grows with load. A thread that a tokio thread starts without naming it takes this
 * name on Linux, so a per-call thread started there hides among them; {@link MAX_ISOLATED_TOKIO_EXCESS} reads it.
 */
const TOKIO_THREAD = /^tokio-rt-worker$/;
/**
 * The most threads, gitoxide's status workers and tokio's aside, that either run of the trim row may start in its last
 * batch. A per-call pipe thread that sets no name carries the name of the thread that started it (`Bun Pool 0` for
 * pi-vcs's calls), which {@link PIPE_HELPER_THREAD} does not match; it still counts here. In runs of correct code
 * (92313548) the isolated run's last batch started 1 to 7 of them idle (ten runs, 20261228T232711Z-92313548-ddd4 to
 * 20261229T000712Z-92313548-0928), 2 to 12 with four busy loops beside the probes (20261228T233754Z-92313548-2b43
 * and three more) and 8 to 10 with twelve (20261229T014007Z-92313548-ab7c, 20261229T021919Z-92313548-f2da,
 * 20261229T021924Z-92313548-9b8a); the shared run's, none. pi-vcs's per-call pipe threads made it 100 idle
 * (20261228T231615Z-eb8ca937-e0bc) and 195 with twelve busy loops (20261229T013948Z-eb8ca937-b6a4), and one per call
 * with its name dropped 62 idle (20261229T020024Z-b6df75d0-6086) and 95 with twelve (20261229T020828Z-b6df75d0-d50a).
 */
const MAX_LAST_BATCH_OTHER_THREADS = 30;
/**
 * The most tokio threads the isolated run's last batch may start over the shared run's, in the same file run (one Job,
 * one load), in a run with no busy loops. A tokio thread that starts a thread per `git` call adds one for each call of
 * that batch: about 55 or more, as one unnamed thread per pi-vcs call showed (62 others idle,
 * 20261229T020024Z-b6df75d0-6086), and the tokio plant 62 idle (20261229T041542Z-69b475e6-7865) and 76 with six busy
 * loops (20261229T054514Z-69b475e6-d55c). Idle runs of correct code started 2 fewer to 5 more (ten runs,
 * 20261229T041619Z-b7f54733-7696 to 20261229T053637Z-b7f54733-853e). With busy loops the row reports the excess and
 * does not bound it: tokio's blocking threads end after 10 s idle and start again on demand, so both runs start more
 * of them the longer a batch takes. With twelve busy loops, in runs of correct code, the isolated run's last batch
 * started 10 to 130 of them against the shared run's 60 to 97, from 51 fewer to 33 more (20261229T041613Z-b7f54733-0017,
 * 20261229T054034Z-b7f54733-f585, 20261229T054442Z-b7f54733-c0d1, 20261229T054506Z-b7f54733-846c,
 * 20261229T054511Z-b7f54733-985a): more than the plant's idle run.
 */
const MAX_ISOLATED_TOKIO_EXCESS = 20;
/** Busy loops beside both probes of the trim row (`OMP_TEST_FINISHED_SUBAGENT_BUSY`), for its loaded runs. */
const BUSY_LOOPS = Number(process.env.OMP_TEST_FINISHED_SUBAGENT_BUSY ?? 0);
/** The exit status that marks this file's run UNKNOWN: a row measured nothing (see {@link reportUnknown}). */
const UNKNOWN_EXIT = 3;
/** The probe's exit status when it lost a spawn (its `LOST_SPAWN_EXIT`). */
const LOST_SPAWN_EXIT = 3;
/** In every prompt of the parent (the probe writes it) and in nothing a subagent sees. */
const PARENT_MARK = "FINISHED-SUBAGENT-HEAP-PARENT";
const SUBAGENT_PATTERN = /finished-subagent-(\d+)/;
/** A subagent's registry id (its task's name, `Sub<n>`), whose number its token carries. */
const SUBAGENT_ID_PATTERN = /Sub(\d+)/;
/** The probe's cooldown messages: the first wakes a turn the route stops, the second reaches the subagent after it. */
const COOLDOWN_MESSAGES = ["A first message", "A second message"];
const MODEL = "stub-model";
/**
 * The marker extension of the extension rows. Each evaluation of its module makes one marker holding a 1 MiB text of
 * its own (16,384 lines of 64 bytes, each with a random part, so no two evaluations share bytes), held by the module
 * scope as an extension's module-level state is. It counts its evaluations, its factory calls (one per session bound)
 * and the cwds its `session_start` handler sees, and keeps a WeakRef to each marker, where the probe reads them.
 */
const MARKER_EXTENSION = [
	"class FinishedSubagentHeapMarker {",
	"\tconstructor(text) {",
	"\t\tthis.text = text;",
	"\t}",
	"}",
	'const key = Symbol.for("omp.test.finished-subagent-heap-marker");',
	"const state = (globalThis[key] ??= { evaluations: 0, bindings: 0, cwds: new Set(), markers: [] });",
	"state.evaluations++;",
	"const marker = new FinishedSubagentHeapMarker(",
	'\tArray.from({ length: 16384 }, (_, line) => [state.evaluations, line, Math.random()].join(":").padEnd(64, ".")).join(""),',
	");",
	"state.markers.push(new WeakRef(marker));",
	"export default function finishedSubagentHeapMarker(pi) {",
	"\tstate.bindings++;",
	'\tpi.on("session_start", (_event, ctx) => {',
	'\t\tif (marker.text.length === 0) throw new Error("the marker is empty");',
	"\t\tstate.cwds.add(ctx.cwd);",
	"\t});",
	"}",
	"",
].join("\n");

/** The marker extension's file name in the agent dir's `extensions/`. */
const MARKER_FILE = "finished-subagent-heap-marker.js";

/** One copy the extension rows make into the agent dir's `extensions/`. */
interface ExtensionCopy {
	/** The file or directory copied, resolved from the cwd. */
	source: string;
	/** The name it takes in `extensions/`. */
	destination: string;
	directory: boolean;
}

/**
 * The copies that put each of `files` in the agent dir's `extensions/` under its own file name, as a user drops one
 * there, each with the `skills/` directory beside it if any: pi-envoy's `dist/envoy.js` fails to load without it, and
 * discovery loads no directory without an index or a manifest.
 *
 * Throws before anything is copied when two sources would take one place: one file name, or a `skills/` directory
 * from two directories (a second copy replaces the first, so a file that fails to load is never put there and the row
 * passes on the other), or one extension name (discovery keys an extension module by the name it derives from the file
 * name and keeps the first, so the other never loads, in a directory of its own too). The marker's file comes first.
 */
async function extensionCopies(files: readonly string[]): Promise<ExtensionCopy[]> {
	const marker = "the marker extension";
	// The name of a file staged in `extensions/`: an `index.js` takes its directory's name.
	const extensionName = (fileName: string) => getExtensionNameFromPath(path.join("extensions", fileName));
	/** Each file or directory name in `extensions/`, and each extension name discovery derives, by its source. */
	const taken = {
		"file name": new Map([[MARKER_FILE, marker]]),
		"extension name": new Map([[extensionName(MARKER_FILE), marker]]),
	};
	/** Whether `source` is the first to take `name`; throws when another source holds it. */
	const take = (kind: keyof typeof taken, name: string, source: string): boolean => {
		const holder = taken[kind].get(name);
		if (holder === undefined) {
			taken[kind].set(name, source);
			return true;
		}
		if (holder === source) return false;
		throw new Error(
			`OMP_TEST_FINISHED_SUBAGENT_EXTENSIONS: ${holder} and ${source} both take the ${kind} ${JSON.stringify(name)} in the agent dir's extensions/, where the row would measure only one of them. Name one extension of each name; measure the other in another run.`,
		);
	};
	const copies: ExtensionCopy[] = [];
	for (const file of files) {
		const source = path.resolve(file);
		const destination = path.basename(source);
		const first = take("file name", destination, source);
		take("extension name", extensionName(destination), source);
		if (first) copies.push({ source, destination, directory: false });
		const skills = path.join(path.dirname(source), "skills");
		const hasSkills = await fs.stat(skills).then(
			stat => stat.isDirectory(),
			() => false,
		);
		if (hasSkills && take("file name", "skills", skills)) {
			copies.push({ source: skills, destination: "skills", directory: true });
		}
	}
	return copies;
}

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> };
type Message = { role?: string; content?: unknown };
type MessagesRequest = {
	system?: unknown;
	tools?: Array<{ name?: string }>;
	messages?: Message[];
	max_tokens?: number;
};
type RequestKind = "parent" | "sub" | "other";
type ContentBlock = {
	type?: string;
	id?: string;
	name?: string;
	input?: { command?: unknown };
	tool_use_id?: string;
	is_error?: boolean;
	content?: unknown;
	text?: unknown;
};
type ToolResult = { isError: boolean; text: string };

function pad(index: number): string {
	return String(index).padStart(4, "0");
}

/** What bash call `call` of subagent `sub` prints after the payload; no marker is the start of another. */
function bashMarker(sub: number, call: number): string {
	return `finished subagent ${pad(sub)} call ${call} of ${BASH_CALLS}`;
}

function systemText(system: unknown): string {
	if (typeof system === "string") return system;
	if (!Array.isArray(system)) return "";
	return system.map(part => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

/** Text the user or a prompt template wrote: string content and text blocks, never tool results. */
function userTexts(messages: Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") parts.push(message.content);
		else if (Array.isArray(message.content)) {
			for (const block of message.content as ContentBlock[]) {
				if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
			}
		}
	}
	return parts.join("\n");
}

function toolResult(block: ContentBlock): ToolResult {
	const content = block.content;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.map(part => (typeof part?.text === "string" ? part.text : "")).join("\n")
				: "";
	return { isError: block.is_error === true, text };
}

/**
 * An Anthropic Messages stub, from INFRA-3530's subagent-stub.ts by way of subagent-memory.integration.test.ts.
 * Requests are told apart by their text, never by order: the parent's carry {@link PARENT_MARK} in a user text; a
 * subagent's carry its `finished-subagent-<n>` token and offer `bash`; anything else (titles, job captions) gets
 * plain text. A warm request (`max_tokens: 1`) gets one short text first, whoever sent it; a summary request (the
 * compaction system prompt) gets a summary that keeps the subagent's token. It keeps counters and the problems it
 * found, never a request.
 */
class Stub {
	readonly #payloadPath: string;
	readonly #payload: string;
	#messageId = 0;
	#toolId = 0;
	readonly taskCalls: number[] = [];
	readonly started = new Set<number>();
	readonly finished = new Set<number>();
	/** Subagents whose last request lacked the whole result of one of their bash calls, with what was wrong. */
	readonly bashFailed = new Map<number, string>();
	otherCalls = 0;
	/** `read` calls the parent made of `history://<id>` and `agent://<id>`, and `write agent://<id>` messages. */
	reads = 0;
	messages = 0;
	/** Subagents that asked for a turn after they had finished: revived by a message. */
	readonly revived = new Set<number>();
	/** Requests of finished subagents: one per turn a message revived. */
	reviveRequests = 0;
	/** Warm requests (`max_tokens: 1`), by who sent them. */
	readonly warms: Record<RequestKind, number> = { parent: 0, sub: 0, other: 0 };
	/** Summary requests, by subagent. */
	readonly summaries = new Map<number, number>();
	/** Bash calls handed to each subagent, in the compaction scenarios (its context then loses the earlier ones). */
	readonly #served = new Map<number, number>();
	/** Until when (epoch ms, the probe's control call) every request is counted in {@link coolingRequests}. */
	coolingUntil = 0;
	coolingWindows = 0;
	readonly coolingRequests: Record<RequestKind, number> = { parent: 0, sub: 0, other: 0 };
	/** How long each summary request is held before its answer (the probe's control call). */
	holdSummaryMs = 0;
	/** The scenario compacts: summary requests come, and a subagent's conversation loses its earlier bash results. */
	readonly #compacting: boolean;
	/** Each task of the parent's task calls asks `isolated: true`. */
	readonly #isolated: boolean;
	/**
	 * For each subagent, per {@link COOLDOWN_MESSAGES} message: how many of its requests answer it (hold it in their
	 * input after the conversation's last answer).
	 */
	readonly cooldownAnswers = new Map<number, number[]>();
	/** For each subagent, per {@link COOLDOWN_MESSAGES} message: the most copies of it one of its requests holds. */
	readonly cooldownCopies = new Map<number, number[]>();

	constructor(payloadPath: string, payload: string, options: { compacting: boolean; isolated: boolean }) {
		this.#payloadPath = payloadPath;
		this.#payload = payload;
		this.#compacting = options.compacting;
		this.#isolated = options.isolated;
	}

	/** The probe's control call: `coolingUntil=<epoch ms>`, `holdSummaryMs=<n>`. */
	control(params: URLSearchParams): void {
		const coolingUntil = params.get("coolingUntil");
		if (coolingUntil !== null) {
			this.coolingWindows++;
			this.coolingUntil = Number(coolingUntil);
		}
		const hold = params.get("holdSummaryMs");
		if (hold !== null) this.holdSummaryMs = Number(hold);
	}

	async answer(raw: string): Promise<Response> {
		const inputTokens = Math.ceil(Buffer.byteLength(raw) / 4);
		const request = JSON.parse(raw) as MessagesRequest;
		const messages = request.messages ?? [];
		const tools = (request.tools ?? []).map(tool => tool.name ?? "");
		const texts = userTexts(messages);
		const system = systemText(request.system);
		const isParent = texts.includes(PARENT_MARK) && tools.includes("task");
		// After a compaction a subagent's token may be only in its summary; a summary request holds it in the
		// conversation it sends.
		const match = isParent
			? null
			: (SUBAGENT_PATTERN.exec(system) ??
				SUBAGENT_PATTERN.exec(texts) ??
				(this.#compacting ? SUBAGENT_PATTERN.exec(raw) : null));
		const kind: RequestKind = isParent ? "parent" : match ? "sub" : "other";
		if (Date.now() < this.coolingUntil) this.coolingRequests[kind]++;

		if (request.max_tokens === 1) {
			this.warms[kind]++;
			return this.#stream([{ type: "text", text: "Warm." }], "end_turn", inputTokens);
		}
		if (this.#compacting && system.startsWith("Summarize user")) {
			const sub = match ? Number(match[1]) : 0;
			this.summaries.set(sub, (this.summaries.get(sub) ?? 0) + 1);
			// A real delay on purpose: the compaction runs in the probe's process, which fake timers here cannot
			// reach, and the probe's messages must land while the compaction waits for this answer.
			if (this.holdSummaryMs > 0) await Bun.sleep(this.holdSummaryMs);
			const summary =
				`## Goal\nfinished-subagent-${pad(sub)}: run the payload command ${BASH_CALLS} times with bash, ` +
				`then yield.\n\n## Progress\nThe payload command ran; its output was the fixed payload each time.`;
			return this.#stream([{ type: "text", text: summary }], "end_turn", inputTokens);
		}

		if (isParent) {
			const prompt = messages.findLastIndex(m => m.role === "user" && userTexts([m]).includes(PARENT_MARK));
			const answered = messages.slice(prompt + 1).some(m => m.role === "assistant");
			const promptText = userTexts(messages.slice(prompt, prompt + 1));
			const [, promptKind, set, idList] = / (set|reads|messages) (\d+): (.*)/.exec(promptText) ?? [];
			if (!answered && SPAWN && promptKind === "set" && Number(set) >= 1 && Number(set) <= BATCHES.length) {
				this.taskCalls.push(Number(set));
				return this.#stream([this.#taskCall(Number(set))], "tool_use", inputTokens);
			}
			if (!answered && (promptKind === "reads" || promptKind === "messages")) {
				const ids = (idList ?? "").trim().split(",").filter(Boolean);
				const call = (name: string, input: Record<string, unknown>): Block => ({ type: "tool_use", name, input });
				const calls =
					promptKind === "reads"
						? ids.flatMap(id => [
								call("read", { path: `history://${id}` }),
								call("read", { path: `agent://${id}` }),
							])
						: ids.map(id => call("write", { path: `agent://${id}`, content: "One more turn: yield again." }));
				if (promptKind === "reads") this.reads += calls.length;
				else this.messages += calls.length;
				return this.#stream(calls, "tool_use", inputTokens);
			}
			return this.#stream([{ type: "text", text: "Done." }], "end_turn", inputTokens);
		}

		if (!match || !tools.includes("bash")) {
			this.otherCalls++;
			return this.#stream([{ type: "text", text: "Stub reply." }], "end_turn", inputTokens);
		}
		const sub = Number(match[1]);
		this.started.add(sub);
		if (COOLDOWN_MESSAGES.some(body => texts.includes(body))) {
			const answered = userTexts(messages.slice(messages.findLastIndex(m => m.role === "assistant") + 1));
			const answers = this.cooldownAnswers.get(sub) ?? COOLDOWN_MESSAGES.map(() => 0);
			const copies = this.cooldownCopies.get(sub) ?? COOLDOWN_MESSAGES.map(() => 0);
			COOLDOWN_MESSAGES.forEach((body, index) => {
				if (answered.includes(body)) answers[index] = (answers[index] ?? 0) + 1;
				copies[index] = Math.max(copies[index] ?? 0, texts.split(body).length - 1);
			});
			this.cooldownAnswers.set(sub, answers);
			this.cooldownCopies.set(sub, copies);
		}
		const calls = this.#compacting
			? (this.#served.get(sub) ?? 0)
			: messages.filter(m => m.role === "assistant").length;
		if (calls < BASH_CALLS) {
			if (this.#compacting) this.#served.set(sub, calls + 1);
			const command = this.#bashCommand(sub, calls + 1);
			return this.#stream([{ type: "tool_use", name: "bash", input: { command } }], "tool_use", inputTokens);
		}
		// A compacted conversation no longer holds every bash result; the served count stands for it.
		const problem = this.#compacting ? undefined : this.#bashProblem(messages, sub);
		if (problem) this.bashFailed.set(sub, problem);
		if (this.finished.has(sub)) {
			this.revived.add(sub);
			this.reviveRequests++;
		}
		this.finished.add(sub);
		const done = `finished subagent ${pad(sub)} done`;
		return tools.includes("yield")
			? this.#stream([{ type: "tool_use", name: "yield", input: { data: done } }], "tool_use", inputTokens)
			: this.#stream([{ type: "text", text: done }], "end_turn", inputTokens);
	}

	/** Fails when the payload cannot be read, so that a short output is a failed call. */
	#bashCommand(sub: number, call: number): string {
		return `cat ${quotePosixArgument(this.#payloadPath)} && echo "${bashMarker(sub, call)}"`;
	}

	#taskCall(set: number): Block {
		const first = BATCHES.slice(0, set - 1).reduce((sum, size) => sum + size, 0) + 1;
		const tasks = [];
		for (let index = first; index < first + BATCHES[set - 1]!; index++) {
			tasks.push({
				name: `Sub${pad(index)}`,
				task: `finished-subagent-${pad(index)}: run the payload command ${BASH_CALLS} times with bash, then yield.`,
				solutionSpace: "Only the bash payload command; no edits.",
				...(this.#isolated ? { isolated: true } : {}),
			});
		}
		return {
			type: "tool_use",
			name: "task",
			input: { context: "A memory measurement; each task runs one command repeatedly.", tasks },
		};
	}

	/**
	 * Why a subagent's last request does not hold, for each of its {@link BASH_CALLS} bash calls, exactly one result,
	 * matched to the call by its id, that is no error and holds the payload followed by the call's marker; undefined
	 * when it does.
	 */
	#bashProblem(messages: Message[], sub: number): string | undefined {
		const expected = new Map<string, number>();
		for (let call = 1; call <= BASH_CALLS; call++) expected.set(this.#bashCommand(sub, call), call);
		const calls = new Map<string, number>();
		const results = new Map<string, ToolResult[]>();
		for (const message of messages) {
			if (!Array.isArray(message.content)) continue;
			for (const block of message.content as ContentBlock[]) {
				if (message.role === "assistant" && block?.type === "tool_use" && block.name === "bash") {
					const call = expected.get(String(block.input?.command));
					if (call === undefined) return `a bash call the stub did not make: ${String(block.input?.command)}`;
					calls.set(String(block.id), call);
				} else if (message.role === "user" && block?.type === "tool_result") {
					const id = String(block.tool_use_id);
					results.set(id, [...(results.get(id) ?? []), toolResult(block)]);
				}
			}
		}
		if (calls.size !== BASH_CALLS || new Set(calls.values()).size !== BASH_CALLS) {
			return `${calls.size} bash calls (${new Set(calls.values()).size} distinct), not ${BASH_CALLS}`;
		}
		for (const [id, call] of calls) {
			const found = results.get(id) ?? [];
			if (found.length !== 1) return `bash call ${call} has ${found.length} results, not one`;
			const [result] = found;
			if (result.isError) return `bash call ${call} failed: ${result.text.slice(0, 200)}`;
			if (!result.text.includes(`${this.#payload}${bashMarker(sub, call)}`)) {
				return (
					`bash call ${call}'s result (${Buffer.byteLength(result.text)} bytes) lacks the ${PAYLOAD_BYTES}-byte ` +
					`payload followed by "${bashMarker(sub, call)}": ${result.text.slice(-200)}`
				);
			}
		}
		return undefined;
	}

	#stream(blocks: Block[], stopReason: "end_turn" | "tool_use", inputTokens: number): Response {
		const events: Array<Record<string, unknown>> = [
			{
				type: "message_start",
				message: {
					id: `msg_stub_${++this.#messageId}`,
					type: "message",
					role: "assistant",
					model: MODEL,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					// In the warming scenarios every prompt reads the cache, so each warm refresh is a hit and the
					// warmer goes on refreshing, as it does against a provider that keeps the entry.
					usage: WARMING
						? {
								input_tokens: 1,
								cache_read_input_tokens: inputTokens,
								cache_creation_input_tokens: 0,
								output_tokens: 0,
							}
						: { input_tokens: inputTokens, output_tokens: 0 },
				},
			},
		];
		blocks.forEach((block, index) => {
			if (block.type === "text") {
				events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
				events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
			} else {
				events.push({
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: `toolu_stub_${++this.#toolId}`, name: block.name, input: {} },
				});
				events.push({
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
				});
			}
			events.push({ type: "content_block_stop", index });
		});
		events.push({
			type: "message_delta",
			delta: { stop_reason: stopReason, stop_sequence: null },
			usage: { output_tokens: 20 },
		});
		events.push({ type: "message_stop" });
		const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
	}
}

interface Reading {
	subagents: number;
	heapSize: number;
	rss: number;
	liveSubagentSessions: number;
	jobRows: number;
	minSubagentTranscriptBytes: number;
	unparked: number;
	unparkedEarly?: number;
	rssAnon: number | null;
	parkRss?: { live: MemoryPoint; parkedBeforeCollection: MemoryPoint };
	/**
	 * With {@link ProbeRow.trim}: `RssAnon` after a full trim of the native heap, and the natives trimmer's `malloc_trim`
	 * calls that returned meanwhile and those that gave memory back (null when the addon cannot count them: UNKNOWN).
	 */
	trimmed?: { rssAnon: number | null; trims: number | null; releasing: number | null };
	/** The marker extension's counts (see the probe's `marker`); null when the row put no extension in the agent dir. */
	marker: { live: number; evaluations: number; bindings: number; cwds: number } | null;
	/**
	 * In the cooldown scenarios: the batch's reading while the IRC bus holds what its wake turns' route stops handed
	 * back, every subagent parked (the probe's `heldHeap`): `heldFor` of the messaged subagents held, `msLeft` before the
	 * cooldown's end.
	 */
	held?: { subagents: number; heapSize: number; liveSubagentSessions: number; heldFor: number; msLeft: number };
}

interface MemoryPoint {
	heapSize: number;
	rssAnon: number | null;
}

function isReading(value: unknown): value is Reading {
	if (typeof value !== "object" || value === null) return false;
	const fields: Record<string, unknown> = { ...value };
	return [
		"subagents",
		"heapSize",
		"rss",
		"liveSubagentSessions",
		"jobRows",
		"minSubagentTranscriptBytes",
		"unparked",
	].every(key => typeof fields[key] === "number");
}

/** One probe run: its scenario, and what the stub, the models.yml and the agent dir give it. */
interface ProbeRow {
	scenario: string;
	idleTtlMs: number;
	warming: boolean;
	compacting: boolean;
	/** Every subagent runs isolated. */
	isolated: boolean;
	/** The agent dir holds the marker extension and {@link EXTRA_EXTENSIONS}, and the probe turns discovery on. */
	extensions: boolean;
	/** With {@link isolated}, the bytes of uncommitted change the parent checkout carries (none by default). */
	dirtyBytes?: number;
	/** Each reading is also taken after a full trim of the native heap (`trimmed`). */
	trim?: boolean;
	/** A worker thread of the probe names the threads each batch starts (`batchThreadCensus`). */
	census?: boolean;
}

interface ProbeRun {
	stub: Stub;
	output: string;
	readings: Reading[];
	/** Each batch's wall time in ms, from the parent's prompt to every subagent of it finished. */
	batchMs: number[];
	/** The threads each batch started (sampled; -1 when none could be listed: UNKNOWN). */
	batchThreadStarts: number[];
	/** With {@link ProbeRow.census}: the threads each batch started, by name; otherwise empty. */
	batchThreadCensus: ThreadCensus[];
	/** The threads alive after the last reading, by name; null when none could be listed (UNKNOWN). */
	liveThreadNames: Record<string, number> | null;
	/**
	 * After the last reading, every subagent parked: the markers a heap snapshot holds (null when its layout is
	 * UNKNOWN) and the markers the WeakRefs still reach; null when the row loads no extension.
	 */
	finalMarkers: { snapshot: number | null; live: number } | null;
	/** In the peer cooldown scenarios: the subagents the batch's first one messaged, which each owe both its
	 * messages an answer (the probe's `messagedTo`); empty in the others. */
	messagedTo: string[];
}

/**
 * Why each row that measured nothing did not: once every row ran, a non-empty list sets the exit status to
 * {@link UNKNOWN_EXIT}, so a file whose rows all passed still reads UNKNOWN.
 */
const unknownRows: string[] = [];

/** Logs that a row measured nothing and why; the row then returns without a verdict. */
function reportUnknown(why: string): void {
	console.log(`UNKNOWN: ${why}`);
	unknownRows.push(why);
}

afterAll(() => {
	if (unknownRows.length === 0) return;
	console.log(`UNKNOWN: ${unknownRows.length} row(s) measured nothing:\n${unknownRows.join("\n")}`);
	process.exitCode = UNKNOWN_EXIT;
});

/**
 * Runs the probe for `row` against a new stub on 127.0.0.1, in a new temporary root. When the probe lost a spawn,
 * reports the row UNKNOWN ({@link reportUnknown}) and returns undefined.
 */
async function runProbe(row: ProbeRow): Promise<ProbeRun | undefined> {
	using tempDir = TempDir.createSync("@omp-finished-subagent-heap-");
	const root = tempDir.path();
	const payloadPath = path.join(root, "payload.txt");
	const line = "the payload line: a fixed text that every bash call prints, about one hundred bytes of it.\n";
	const payload = line.repeat(Math.ceil(PAYLOAD_BYTES / line.length)).slice(0, PAYLOAD_BYTES);
	await Bun.write(payloadPath, payload);
	const stub = new Stub(payloadPath, payload, { compacting: row.compacting, isolated: row.isolated });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname.endsWith("/v1/messages")) {
				return stub.answer(await request.text());
			}
			if (url.pathname.endsWith("/control")) {
				stub.control(url.searchParams);
				return Response.json({ ok: true });
			}
			return Response.json({ data: [], has_more: false });
		},
	});
	try {
		const run = await probe(root, server.port!, row);
		if ("lostSpawn" in run) {
			reportUnknown(
				`a spawn was lost: the ${row.isolated ? "isolated" : "shared"} ${row.scenario} probe saw ${run.lostSpawn.started} of the ${run.lostSpawn.expected} subagents its prompts asked for, and nothing left running for ${run.lostSpawn.quietMs} ms; stub: task calls ${JSON.stringify(stub.taskCalls)}, started ${stub.started.size}, finished ${stub.finished.size}; probe: ${JSON.stringify(run.lostSpawn)}`,
			);
			return undefined;
		}
		return { stub, ...run };
	} finally {
		await server.stop(true);
	}
}

/** What a probe that lost a spawn printed (its `exitLostSpawn`). */
interface LostSpawn {
	expected: number;
	started: number;
	/** The subagents the prompts asked for that never started. */
	missing: string[];
	/** The jobs that did not complete, or belong to a missing subagent. */
	jobs: unknown[];
	/** How long the probe saw nothing left running before it called the spawn lost. */
	quietMs: number;
}

/**
 * Runs the probe for `row` against the stub on `port`; returns its JSON line, its readings, its final markers and its
 * `messagedTo`, or what it printed when it lost a spawn.
 */
async function probe(
	root: string,
	port: number,
	row: ProbeRow,
): Promise<Omit<ProbeRun, "stub"> | { lostSpawn: LostSpawn }> {
	const home = path.join(root, "home");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	if (row.extensions) {
		// User extensions, found by discovery as production finds its plugins.
		const copies = await extensionCopies(EXTRA_EXTENSIONS);
		const extensionsDir = path.join(agentDir, "extensions");
		await fs.mkdir(extensionsDir, { recursive: true });
		await Bun.write(path.join(extensionsDir, MARKER_FILE), MARKER_EXTENSION);
		for (const { source, destination, directory } of copies) {
			const target = path.join(extensionsDir, destination);
			await (directory ? fs.cp(source, target, { recursive: true }) : fs.copyFile(source, target));
		}
	}
	const modelsPath = path.join(agentDir, "models.yml");
	await Bun.write(
		modelsPath,
		[
			"providers:",
			"  stub:",
			`    baseUrl: http://127.0.0.1:${port}`,
			"    apiKey: placeholder-not-a-credential",
			"    api: anthropic-messages",
			"    auth: apiKey",
			"    disableStrictTools: true",
			"    models:",
			`      - id: ${MODEL}`,
			"        name: Stub",
			"        reasoning: false",
			"        input: [text]",
			`        contextWindow: ${row.compacting ? COMPACTION_CONTEXT_WINDOW : 1_000_000}`,
			"        maxTokens: 8192",
			// The warmer refreshes only a model with a cache lifetime, and only when the expected saving clears
			// $0.05: with 15% odds of a next request while idle, the write price must outweigh the read price.
			row.warming
				? "        cost: {input: 3, output: 15, cacheRead: 30, cacheWrite: 3750}"
				: "        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
			...(row.warming ? [`        promptCache: {short: ${PROMPT_CACHE_SECONDS}}`] : []),
			"",
		].join("\n"),
	);
	const child = Bun.spawn(
		[process.execPath, probePath, root, modelsPath, BATCHES.join(","), String(row.idleTtlMs), SPAWN ? "1" : "0"],
		{
			cwd: path.join(import.meta.dir, "../../../.."),
			// As parked-subagent-heap.test.ts runs its probe: without the JIT, and with code blocks a function no
			// longer runs dropped early. With the JIT on, the compiled code of functions that ran rises by about
			// 270 KB a subagent between the readings (INFRA-3530's heap-diff.ts counts it as code blocks only
			// other code blocks hold), whatever each subagent's conversation weighs, and hides what is kept.
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				OMP_TEST_FINISHED_SUBAGENT_SCENARIO: row.scenario,
				OMP_TEST_FINISHED_SUBAGENT_ISOLATED: row.isolated ? "1" : "0",
				OMP_TEST_FINISHED_SUBAGENT_DIRTY_BYTES: String(row.dirtyBytes ?? 0),
				OMP_TEST_FINISHED_SUBAGENT_DISCOVERY: row.extensions ? "1" : "0",
				OMP_TEST_FINISHED_SUBAGENT_TRIM: row.trim ? "1" : "0",
				OMP_TEST_FINISHED_SUBAGENT_CENSUS: row.census ? "1" : "0",
				BUN_JSC_useJIT: "0",
				BUN_JSC_useEagerCodeBlockJettisonTiming: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const output = stdout.trim().split("\n").at(-1) ?? "";
	if (exitCode === LOST_SPAWN_EXIT) {
		const lost: unknown = JSON.parse(output);
		if (typeof lost !== "object" || lost === null || !("lostSpawn" in lost)) {
			throw new Error(`Unexpected probe output: ${output}\n${stderr.slice(-8_000)}`);
		}
		return lost as { lostSpawn: LostSpawn };
	}
	expect(exitCode, stderr.slice(-8_000)).toBe(0);
	const result: unknown = JSON.parse(output);
	if (typeof result !== "object" || result === null || !("readings" in result) || !("finalMarkers" in result)) {
		throw new Error(`Unexpected probe output: ${output}`);
	}
	const { readings, finalMarkers, batchMs, batchThreadStarts, batchThreadCensus, liveThreadNames } = result as {
		readings: unknown;
		finalMarkers: ProbeRun["finalMarkers"];
		batchMs?: unknown;
		batchThreadStarts?: unknown;
		batchThreadCensus?: unknown;
		liveThreadNames?: unknown;
	};
	if (!Array.isArray(readings) || readings.length !== BATCHES.length || !readings.every(isReading)) {
		throw new Error(`Unexpected probe output: ${output}`);
	}
	if (!Array.isArray(batchMs) || !batchMs.every(ms => typeof ms === "number")) {
		throw new Error(`Unexpected probe output: ${output}`);
	}
	if (!Array.isArray(batchThreadStarts) || !batchThreadStarts.every(count => typeof count === "number")) {
		throw new Error(`Unexpected probe output: ${output}`);
	}
	if (
		!Array.isArray(batchThreadCensus) ||
		!batchThreadCensus.every(census => typeof census?.listed === "boolean" && typeof census.names === "object") ||
		(liveThreadNames !== null && typeof liveThreadNames !== "object")
	) {
		throw new Error(`Unexpected probe output: ${output}`);
	}
	const messagedTo = "messagedTo" in result ? result.messagedTo : undefined;
	if (!Array.isArray(messagedTo) || !messagedTo.every(id => typeof id === "string")) {
		throw new Error(`Unexpected probe output: ${output}`);
	}
	return {
		output,
		readings,
		batchMs,
		batchThreadStarts,
		batchThreadCensus: batchThreadCensus as ThreadCensus[],
		liveThreadNames: liveThreadNames as Record<string, number> | null,
		finalMarkers,
		messagedTo,
	};
}

/**
 * The subagents a row added between its first and its last reading, which its per-subagent figures divide by: every
 * batch after the first. Without spawns (`OMP_TEST_FINISHED_SUBAGENT_SPAWN=0`) no reading counts any subagent, and the
 * figures divide by the sizes of those batches.
 */
function addedBetween(first: Reading, last: Reading): number {
	return SPAWN ? last.subagents - first.subagents : BATCHES.slice(1).reduce((sum, size) => sum + size, 0);
}

/** `RssAnon` growth per added subagent between two readings, or UNKNOWN when either reading has none. */
function rssAnonPerSubagent(first: Reading, last: Reading, added: number): string {
	return first.rssAnon === null || last.rssAnon === null
		? "UNKNOWN (no RssAnon in /proc/self/status)"
		: `${Math.round((last.rssAnon - first.rssAnon) / added)} B per subagent`;
}

// If this regresses, a long session's memory grows with every subagent it has run, by about the size of each one's
// conversation, and is never given back: a busy session fills its pod's memory.
it.skipIf(!runsRows("conversation"))(
	"keeps no part of a finished subagent's conversation in the heap",
	async () => {
		const run = await runProbe({
			scenario: SCENARIO,
			idleTtlMs: IDLE_TTL_MS,
			warming: WARMING,
			compacting: COMPACTING,
			isolated: false,
			extensions: false,
		});
		if (!run) return;
		const { stub, output, readings, messagedTo } = run;
		const [first, last] = [readings[0]!, readings[readings.length - 1]!];
		const added = addedBetween(first, last);
		const lastBatch = BATCHES[BATCHES.length - 1]!;
		const perSubagent = (last.heapSize - first.heapSize) / added;
		const rssPerSubagent = (last.rss - first.rss) / added;
		const total = SPAWN ? BATCHES.reduce((sum, size) => sum + size, 0) : 0;
		const anon = (point: { rssAnon: number | null }) => point.rssAnon ?? Number.NaN;
		const parked = last.parkRss;
		// The cooldown scenarios' held readings, every subagent parked while the bus holds what the batch's route stops
		// handed back; none in the other scenarios.
		const heldPerSubagent = first.held && last.held ? (last.held.heapSize - first.held.heapSize) / added : undefined;
		const heldLine =
			heldPerSubagent === undefined
				? COOLING
					? "UNKNOWN (the probe took no held reading)"
					: "none (not a cooldown scenario)"
				: `${Math.round(heldPerSubagent)} B per subagent between ${first.held!.subagents} and ${last.held!.subagents} (bound ${MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT}); readings ${JSON.stringify(readings.map(reading => reading.held ?? null))}`;
		const report = [
			`finished-subagent-heap: ${Math.round(perSubagent)} B of heap per finished subagent between ${first.subagents} and ${last.subagents} (bound ${MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT}); RSS ${Math.round(rssPerSubagent)} B per subagent; unparked ${readings.map(reading => reading.unparked).join(",")}${readings.some(reading => reading.unparkedEarly !== undefined) ? ` (early ${readings.map(reading => reading.unparkedEarly).join(",")})` : ""}`,
			`payload ${PAYLOAD_BYTES} B x ${BASH_CALLS} bash calls per subagent; spawn ${SPAWN}; scenario ${SCENARIO}; stub: task calls ${JSON.stringify(stub.taskCalls)}, started ${stub.started.size}, finished ${stub.finished.size}, revived ${stub.revived.size}, revive requests ${stub.reviveRequests}, reads ${stub.reads}, messages ${stub.messages}, other calls ${stub.otherCalls}, warms ${JSON.stringify(stub.warms)}, summaries ${[...stub.summaries.values()].reduce((sum, count) => sum + count, 0)} over ${stub.summaries.size} subagents, cooling windows ${stub.coolingWindows}, requests while cooling ${JSON.stringify(stub.coolingRequests)}, answers to cooldown messages ${JSON.stringify([...stub.cooldownAnswers])}, most copies of them in a request ${JSON.stringify([...stub.cooldownCopies])}`,
			`RssAnon ${rssAnonPerSubagent(first, last, added)}`,
			`while the bus holds the stops' messages: ${heldLine}`,
			...(parked
				? [
						`park-rss, last batch of ${lastBatch}: live ${parked.live.heapSize} B heap, ${parked.live.rssAnon} B RssAnon; parked before collection ${parked.parkedBeforeCollection.heapSize} B, ${parked.parkedBeforeCollection.rssAnon} B; parked after collection ${last.heapSize} B, ${last.rssAnon} B; parking freed ${Math.round((parked.live.heapSize - last.heapSize) / lastBatch)} B heap and ${Math.round((anon(parked.live) - anon(last)) / lastBatch)} B RssAnon per subagent`,
					]
				: []),
			`probe: ${output}`,
		].join("\n");
		console.log(report);
		// The run did what the measurement assumes: every subagent ran all its calls, its last request carried the
		// whole payload of each (so its conversation held all of it), it finished, and it parked.
		expect(
			[...stub.bashFailed].map(([sub, problem]) => `${sub}: ${problem}`),
			report,
		).toEqual([]);
		expect(stub.finished.size, report).toBe(total);
		// The figures divide by every subagent the readings span, not by the last batch alone.
		expect(added, report).toBe(BATCHES.slice(1).reduce((sum, size) => sum + size, 0));
		expect(stub.taskCalls, report).toEqual(SPAWN ? BATCHES.map((_, index) => index + 1) : []);
		expect(last.subagents, report).toBe(total);
		expect(stub.reads, report).toBe(SCENARIO === "reads" ? 2 * total : 0);
		expect(stub.messages, report).toBe(SCENARIO === "messages" ? total : 0);
		// Each message revives its subagent for one turn; a cooldown's wake turns end on a route stop and send
		// nothing, though a record they left may wake one once the cooldown ends.
		const revivals = { messages: total, "compaction-message": total, revived: total * REVIVE_CYCLES };
		if (!COOLING) {
			expect(stub.reviveRequests, report).toBe(revivals[SCENARIO as keyof typeof revivals] ?? 0);
		}
		// Subagents never warm (`cacheWarming: false` at spawn); the parent warmed at least once a batch.
		if (WARMING) expect([stub.warms.parent >= BATCHES.length, stub.warms.sub], report).toEqual([true, 0]);
		// Every subagent's conversation compacted at least once.
		if (COMPACTING) expect(stub.summaries.size, report).toBe(total);
		// The cooldown held: no request landed while the model cooled, once a batch.
		if (COOLING) expect([stub.coolingWindows, stub.coolingRequests.sub], report).toEqual([BATCHES.length, 0]);
		// A peer's two messages to a subagent whose wake turn the route stopped are each answered once, after the
		// cooldown ends. Each is in the transcript before the stop hands it back to the bus (the stopped turn's input,
		// or one still queued that the hand-back records), and its delivery after the end records it again; the
		// model reads one copy: no request holds either twice.
		if (SCENARIO === "cooldown-peer" || SCENARIO === "cooldown-peer-serial") {
			const subs = messagedTo.map(id => Number(SUBAGENT_ID_PATTERN.exec(id)?.[1]));
			expect(subs.length, report).toBe(total - BATCHES.length);
			expect(
				subs.map(sub => stub.cooldownAnswers.get(sub)),
				report,
			).toEqual(subs.map(() => [1, 1]));
			expect(
				subs.filter(sub => stub.cooldownCopies.get(sub)?.some(copies => copies > 1)),
				report,
			).toEqual([]);
		}
		if (SCENARIO !== "live") {
			expect(
				readings.map(reading => reading.unparked),
				report,
			).toEqual(readings.map(() => 0));
		}
		// While the bus holds a parked subagent's messages until its route's cooldown ends (up to an hour), what it
		// holds (the messages, and a timer for that end) keeps no part of the subagent's session or conversation either.
		if (COOLING) {
			expect(heldPerSubagent, report).toBeNumber();
			expect(heldPerSubagent!, report).toBeLessThan(MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT);
		}
		expect(perSubagent, report).toBeLessThan(MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT);
	},
	TEST_TIMEOUT_MS,
);

// If this regresses, a session that has run subagents and has not parked them yet (every one inside its 7-minute
// idle window, which a busy session renews) keeps, for each of them, not the window of its tool text but every
// character the tools wrote — the parent's own copy, beside the subagent's live conversation.
it.skipIf(!runsRows("live"))(
	"keeps only the window of a finished subagent's tool text while that subagent is still live",
	async () => {
		const run = await runProbe({
			scenario: "live",
			idleTtlMs: 420_000,
			warming: false,
			compacting: false,
			isolated: false,
			extensions: false,
		});
		if (!run) return;
		const { stub, output, readings } = run;
		const [first, last] = [readings[0]!, readings[readings.length - 1]!];
		const added = addedBetween(first, last);
		const perSubagent = (last.heapSize - first.heapSize) / added;
		const total = SPAWN ? BATCHES.reduce((sum, size) => sum + size, 0) : 0;
		const report = [
			`finished-subagent-heap, finished subagents still live: ${Math.round(perSubagent)} B of heap per finished subagent between ${first.subagents} and ${last.subagents} (bound ${MAX_HEAP_BYTES_PER_LIVE_FINISHED_SUBAGENT}); RssAnon ${rssAnonPerSubagent(first, last, added)}; unparked ${readings.map(reading => reading.unparked).join(",")}; subagent sessions still reachable ${readings.map(reading => reading.liveSubagentSessions).join(",")}`,
			`payload ${PAYLOAD_BYTES} B x ${BASH_CALLS} bash calls per subagent; stub: task calls ${JSON.stringify(stub.taskCalls)}, started ${stub.started.size}, finished ${stub.finished.size}, other calls ${stub.otherCalls}`,
			`probe: ${output}`,
		].join("\n");
		console.log(report);
		expect(
			[...stub.bashFailed].map(([sub, problem]) => `${sub}: ${problem}`),
			report,
		).toEqual([]);
		expect(stub.finished.size, report).toBe(total);
		expect(added, report).toBe(BATCHES.slice(1).reduce((sum, size) => sum + size, 0));
		expect(last.subagents, report).toBe(total);
		// The reading must be taken with the subagents live: one that parked gave its tool text back, and the
		// row would then measure the parked case the rows above already measure.
		expect(
			readings.map(reading => reading.unparked),
			report,
		).toEqual(readings.map(reading => reading.subagents));
		expect(perSubagent, report).toBeLessThan(MAX_HEAP_BYTES_PER_LIVE_FINISHED_SUBAGENT);
	},
	TEST_TIMEOUT_MS,
);

// If this regresses, every isolated subagent a session runs evaluates each of its extension modules again (pi-envoy's
// bundle is 3.6 MB), and the process keeps every copy for the rest of its life.
describe.skipIf(!runsRows("extensions"))("extension modules of finished subagents", () => {
	it.each([
		{ name: "shared", isolated: false },
		{ name: "isolated", isolated: true },
	])(
		"a process keeps no extension module of a finished $name subagent",
		async ({ isolated }) => {
			const run = await runProbe({
				scenario: "parked",
				idleTtlMs: 1_000,
				warming: false,
				compacting: false,
				isolated,
				extensions: true,
			});
			if (!run) return;
			const { stub, output, readings, finalMarkers } = run;
			const [first, last] = [readings[0]!, readings[readings.length - 1]!];
			const added = addedBetween(first, last);
			const perSubagent = (last.heapSize - first.heapSize) / added;
			const total = SPAWN ? BATCHES.reduce((sum, size) => sum + size, 0) : 0;
			const counts = (field: "live" | "evaluations" | "bindings" | "cwds") =>
				readings.map(reading => reading.marker?.[field] ?? "UNKNOWN").join(",");
			const report = [
				`finished-subagent-heap, extension modules, ${isolated ? "isolated" : "shared"} subagents (extensions: the marker${EXTRA_EXTENSIONS.map(file => `, ${path.basename(file)}`).join("")}): ${Math.round(perSubagent)} B of heap per finished subagent between ${first.subagents} and ${last.subagents} (bound ${MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT}); RssAnon ${rssAnonPerSubagent(first, last, added)}; unparked ${readings.map(reading => reading.unparked).join(",")}`,
				`marker extension at ${readings.map(reading => reading.subagents).join(" and ")} subagents: markers held ${counts("live")} (heap snapshot at the end: ${finalMarkers?.snapshot ?? "UNKNOWN"}), module evaluations ${counts("evaluations")}, factory calls ${counts("bindings")}, session_start cwds ${counts("cwds")}`,
				`stub: task calls ${JSON.stringify(stub.taskCalls)}, started ${stub.started.size}, finished ${stub.finished.size}, other calls ${stub.otherCalls}`,
				`probe: ${output}`,
			].join("\n");
			console.log(report);
			expect(
				[...stub.bashFailed].map(([sub, problem]) => `${sub}: ${problem}`),
				report,
			).toEqual([]);
			expect(stub.finished.size, report).toBe(total);
			// The figures divide by every subagent the readings span, not by the last batch alone.
			expect(added, report).toBe(BATCHES.slice(1).reduce((sum, size) => sum + size, 0));
			expect(
				readings.map(reading => reading.unparked),
				report,
			).toEqual(readings.map(() => 0));
			// The root loaded each extension the row put in the agent dir, and so did every subagent's session, each
			// isolated one in its own checkout: one whose factory threw there measures nothing of it.
			const named = [MARKER_FILE, ...EXTRA_EXTENSIONS.map(file => path.basename(file))];
			const { rootExtensions, subagentExtensions } = JSON.parse(output) as {
				rootExtensions: { loaded: string[]; failed: string[] };
				subagentExtensions: string[][];
			};
			expect(rootExtensions, report).toEqual({ loaded: expect.arrayContaining(named), failed: [] });
			if (subagentExtensions.length < total) {
				throw new Error(
					`UNKNOWN: the probe saw ${subagentExtensions.length} of ${total} subagent sessions\n${report}`,
				);
			}
			expect(
				subagentExtensions.flatMap((loaded, index) =>
					named.filter(name => !loaded.includes(name)).map(name => `subagent session ${index}: no ${name}`),
				),
				report,
			).toEqual([]);
			// The instruments see the extension: the root loaded it, every subagent's session bound it, each isolated
			// one in its own checkout, and the heap snapshot finds the markers the WeakRefs reach.
			const markers = readings.map(reading => reading.marker);
			if (markers.some(marker => marker === null || marker.live < 1)) {
				throw new Error(`UNKNOWN: the probe read no marker extension at a reading\n${report}`);
			}
			expect(last.marker!.bindings, report).toBeGreaterThanOrEqual(total + 1);
			if (isolated) expect(last.marker!.cwds, report).toBeGreaterThanOrEqual(total);
			else expect(last.marker!.cwds, report).toBeLessThanOrEqual(1);
			expect(finalMarkers?.snapshot, report).toBe(finalMarkers?.live);
			// The row: the markers the process holds once every subagent parked do not grow with the subagents.
			expect(
				markers.map(marker => marker!.live),
				report,
			).toEqual(markers.map(() => first.marker!.live));
			expect(perSubagent, report).toBeLessThan(MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT);
		},
		TEST_TIMEOUT_MS,
	);
});

// If this regresses, every isolated subagent a session runs (production sets `task.isolation.enabled: true`) stays in
// memory after it parks, with its whole session (about 1 MB a subagent here) or with its copy of the parent checkout's
// uncommitted change (as much as the checkout carries), and is never given back.
describe.skipIf(!runsRows("isolated"))("isolated subagents", () => {
	it.each([
		{ parent: "a clean parent checkout", dirtyBytes: 0 },
		{ parent: "a parent checkout with uncommitted change", dirtyBytes: DIRTY_PARENT_BYTES },
	])(
		"keeps no part of a finished isolated subagent's session in the heap, from $parent",
		async ({ dirtyBytes }) => {
			const run = await runProbe({
				scenario: "parked",
				idleTtlMs: 1_000,
				warming: false,
				compacting: false,
				isolated: true,
				extensions: false,
				dirtyBytes,
			});
			if (!run) return;
			const { stub, output, readings } = run;
			const [first, last] = [readings[0]!, readings[readings.length - 1]!];
			const added = addedBetween(first, last);
			const perSubagent = (last.heapSize - first.heapSize) / added;
			const total = SPAWN ? BATCHES.reduce((sum, size) => sum + size, 0) : 0;
			const report = [
				`finished-subagent-heap, isolated subagents, no extension, ${dirtyBytes} B of uncommitted change in the parent checkout: ${Math.round(perSubagent)} B of heap per finished subagent between ${first.subagents} and ${last.subagents} (bound ${MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT}); RssAnon ${rssAnonPerSubagent(first, last, added)}; subagent sessions still reachable ${readings.map(reading => reading.liveSubagentSessions).join(",")}; unparked ${readings.map(reading => reading.unparked).join(",")}`,
				`stub: task calls ${JSON.stringify(stub.taskCalls)}, started ${stub.started.size}, finished ${stub.finished.size}, other calls ${stub.otherCalls}`,
				`probe: ${output}`,
			].join("\n");
			console.log(report);
			expect(
				[...stub.bashFailed].map(([sub, problem]) => `${sub}: ${problem}`),
				report,
			).toEqual([]);
			expect(stub.finished.size, report).toBe(total);
			// The figures divide by every subagent the readings span, not by the last batch alone.
			expect(added, report).toBe(BATCHES.slice(1).reduce((sum, size) => sum + size, 0));
			expect(last.subagents, report).toBe(total);
			expect(
				readings.map(reading => reading.unparked),
				report,
			).toEqual(readings.map(() => 0));
			// The row: once every subagent parked, no parked subagent's session is reachable, and the heap does not
			// grow with the subagents.
			expect(
				readings.map(reading => reading.liveSubagentSessions),
				report,
			).toEqual(readings.map(() => 0));
			expect(perSubagent, report).toBeLessThan(MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT);
		},
		TEST_TIMEOUT_MS,
	);
});

/**
 * `RssAnon` growth per added subagent between the first and the last reading after their full trims, for the report;
 * UNKNOWN when either has no trimmed `RssAnon`.
 */
function trimmedGrowthPerSubagent(readings: readonly Reading[]): string {
	const [first, last] = [readings[0]!, readings[readings.length - 1]!];
	const [from, to] = [first.trimmed?.rssAnon, last.trimmed?.rssAnon];
	if (typeof from !== "number" || typeof to !== "number") return "UNKNOWN (no trimmed RssAnon)";
	return `${Math.round((to - from) / addedBetween(first, last))} B`;
}

/** Threads by name, as `name x count`, the most numerous first. */
function listNames(names: Record<string, number> | null): string {
	if (names === null) return "UNKNOWN (not listed)";
	return Object.entries(names)
		.sort(([, a], [, b]) => b - a)
		.map(([name, count]) => `${name} x${count}`)
		.join(", ");
}

/** The threads of `names` whose name matches `pattern`, as `name x count`. */
function matching(names: Record<string, number>, pattern: RegExp): string[] {
	return Object.entries(names)
		.filter(([name]) => pattern.test(name))
		.map(([name, count]) => `${name} x${count}`);
}

/** How many threads of `names` have a name that matches `pattern`. */
function countMatching(names: Record<string, number>, pattern: RegExp): number {
	return Object.entries(names)
		.filter(([name]) => pattern.test(name))
		.reduce((sum, [, count]) => sum + count, 0);
}

/**
 * The threads `run`'s last batch started: tokio's ({@link TOKIO_THREAD}), and the others besides gitoxide's status
 * workers (see {@link MAX_LAST_BATCH_OTHER_THREADS}); null when that batch's threads were not listed.
 */
function lastBatchThreads(run: ProbeRun): { others: number; tokio: number } | null {
	const census = run.batchThreadCensus.at(-1);
	if (census === undefined || !census.listed) return null;
	const tokio = countMatching(census.names, TOKIO_THREAD);
	return { others: census.started - countMatching(census.names, GIX_STATUS_THREAD) - tokio, tokio };
}

// If this regresses, each isolated subagent a session runs leaves native memory that a full trim of the native heap
// does not give back. In glibc each new thread may get a malloc arena of its own, which keeps what the thread read
// after it ends: per-call threads that drained a `git` call's pipes left that memory, and so did isolation work on
// tokio's blocking pool. So the row checks the threads and the trims, not the memory:
// - no thread named as a pipe helper, during a batch or at the end;
// - in each run's last batch, at most MAX_LAST_BATCH_OTHER_THREADS threads besides gitoxide's and tokio's, which also
//   counts a pipe helper that sets no name and was started from a thread that is not tokio's;
// - in a run with no busy loops, in the isolated run's last batch, at most MAX_ISOLATED_TOKIO_EXCESS tokio threads over
//   the shared run's, which counts a pipe helper that sets no name and was started from a tokio thread. The shared run
//   sets this bound, so a shared run whose tokio threads spike loosens it: the isolated run may then hide that many
//   per-call threads more. A loaded run reports the excess only (see MAX_ISOLATED_TOKIO_EXCESS);
// - pi-iso's pool threads alive at the end of the isolated run;
// - each reading's trim ran, and glibc reported memory given back. The witness trusts glibc's return value: a trim
//   that reports a release it did not make passes.
// A census that could not list a batch's threads, or listed no thread start in the last batch of a run, reads UNKNOWN,
// and so does a loaded run whose busy loops did not all last until both probes finished.
// The trimmed growth per subagent is reported, not asserted. Memory a process keeps passes the row: a resident 72 MiB
// buffer did. A bound on it cannot hold on this base either: in runs of correct code (92313548), shared and isolated
// alike, the trimmed `RssAnon` jumps by 34 to 47 MB between two readings (shared: 20261228T235717Z-92313548-777e;
// isolated: 20261228T233914Z-92313548-f6b3), from code under this branch that the row does not cover.
describe.skipIf(!runsRows("trim"))("native memory of isolated subagents", () => {
	it(
		`starts no per-call pipe thread, runs isolation on pi-iso's ${ISO_POOL_THREADS} pool threads, and trims the native heap`,
		async () => {
			const parked = {
				scenario: "parked",
				idleTtlMs: 1_000,
				warming: false,
				compacting: false,
				extensions: false,
				trim: true,
				census: true,
			};
			// A loaded run's busy loops compete for the Job's CPUs during both probes.
			const busy = Array.from({ length: BUSY_LOOPS }, () =>
				Bun.spawn(["sh", "-c", "while :; do :; done"], { stdout: "ignore", stderr: "ignore" }),
			);
			let shared: ProbeRun | undefined;
			let isolated: ProbeRun | undefined;
			let busyEnded = 0;
			try {
				shared = await runProbe({ ...parked, isolated: false });
				if (shared) isolated = await runProbe({ ...parked, isolated: true, dirtyBytes: DIRTY_PARENT_BYTES });
			} finally {
				busyEnded = busy.filter(loop => loop.exitCode !== null || loop.signalCode !== null).length;
				for (const loop of busy) loop.kill();
			}
			if (!shared || !isolated) return;
			const runs = { shared, isolated };
			const lastBatch = { shared: lastBatchThreads(shared), isolated: lastBatchThreads(isolated) };
			const describeRun = (name: keyof typeof runs, run: ProbeRun) =>
				[
					`${name}: threads each batch started, by name: ${run.batchThreadCensus.map((census, index) => `batch ${index + 1}, ${census.listed ? `${census.started} threads` : "UNKNOWN (not listed)"}: ${listNames(census.names)}`).join("; ")}`,
					`${name}: threads alive once every subagent parked, by name: ${listNames(run.liveThreadNames)}`,
					`${name}: threads the last batch started besides gitoxide's and tokio's: ${lastBatch[name]?.others ?? "UNKNOWN (not listed)"} (at most ${MAX_LAST_BATCH_OTHER_THREADS}); tokio's: ${lastBatch[name]?.tokio ?? "UNKNOWN (not listed)"}`,
					`${name}: malloc_trim calls/those that gave memory back at each reading ${run.readings.map(reading => `${reading.trimmed?.trims}/${reading.trimmed?.releasing}`).join(",")}; trimmed RssAnon ${run.readings.map(reading => reading.trimmed?.rssAnon).join(",")} at ${run.readings.map(reading => reading.subagents).join(",")} subagents, ${trimmedGrowthPerSubagent(run.readings)} a subagent (reported only); batch ms ${run.batchMs.join(",")}; thread starts ${run.batchThreadStarts.join(",")}; unparked ${run.readings.map(reading => reading.unparked).join(",")}`,
					`${name} probe: ${run.output}`,
				].join("\n");
			const report = [
				`finished-subagent-heap, trim: shared subagents, and isolated from ${DIRTY_PARENT_BYTES} B of uncommitted change; busy loops ${BUSY_LOOPS}, ${busyEnded} of them ended before both probes finished`,
				describeRun("shared", shared),
				describeRun("isolated", isolated),
			].join("\n");
			console.log(report);
			const total = SPAWN ? BATCHES.reduce((sum, size) => sum + size, 0) : 0;
			for (const run of [shared, isolated]) {
				expect(run.stub.finished.size, report).toBe(total);
				expect(
					run.readings.map(reading => reading.unparked),
					report,
				).toEqual(run.readings.map(() => 0));
			}
			// A loaded run whose load ended early measured an idle run under a loaded run's name.
			if (busyEnded > 0) {
				reportUnknown(`${busyEnded} of ${BUSY_LOOPS} busy loops ended before both probes finished\n${report}`);
				return;
			}
			// The census: every thread list could be read, and each run saw threads start in its last batch, which the
			// caps read. Each batch starts a thread or more (tokio's workers, pi-iso's pool), so a last batch whose
			// census saw none saw nothing.
			const censusBlind = Object.entries(runs).flatMap(([name, run]) => [
				...(run.batchThreadCensus.length !== BATCHES.length || run.batchThreadCensus.some(census => !census.listed)
					? [`${name}: a batch's threads were not listed`]
					: []),
				...(run.liveThreadNames === null ? [`${name}: the threads at the end were not listed`] : []),
				...(run.batchThreadCensus.at(-1)?.started === 0
					? [`${name}: the census saw no thread start in the last batch`]
					: []),
			]);
			if (censusBlind.length > 0) {
				reportUnknown(`the trim row's thread census saw nothing: ${censusBlind.join("; ")}\n${report}`);
				return;
			}
			// The row. No thread drained a `git` call's pipes, during a batch or after it.
			expect(
				Object.entries(runs).flatMap(([name, run]) => [
					...run.batchThreadCensus.flatMap((census, index) =>
						matching(census.names, PIPE_HELPER_THREAD).map(thread => `${name}, batch ${index + 1}: ${thread}`),
					),
					...matching(run.liveThreadNames!, PIPE_HELPER_THREAD).map(thread => `${name}, at the end: ${thread}`),
				]),
				report,
			).toEqual([]);
			// Nor did a pipe thread that set no name: it carries its creator's name, and shows in the count of threads
			// besides gitoxide's and tokio's that the last batch started, or, when its creator is a tokio thread and no
			// busy loop ran, in the isolated run's tokio threads over the shared run's.
			expect(
				Object.entries(lastBatch)
					.map(([name, threads]) => ({ name, others: threads!.others }))
					.filter(({ others }) => others > MAX_LAST_BATCH_OTHER_THREADS),
				report,
			).toEqual([]);
			if (BUSY_LOOPS === 0) {
				expect(lastBatch.isolated!.tokio - lastBatch.shared!.tokio, report).toBeLessThanOrEqual(
					MAX_ISOLATED_TOKIO_EXCESS,
				);
			}
			// Isolation ran on pi-iso's pool.
			expect(countMatching(isolated.liveThreadNames!, ISO_POOL_THREAD), report).toBe(ISO_POOL_THREADS);
			// The trim witness: the addon counts its trims.
			const uncounted = Object.entries(runs).flatMap(([name, run]) =>
				run.readings
					.filter(
						reading =>
							typeof reading.trimmed?.trims !== "number" || typeof reading.trimmed?.releasing !== "number",
					)
					.map(reading => `${name}, at ${reading.subagents} subagents`),
			);
			if (uncounted.length > 0) {
				reportUnknown(`the natives addon counted no trim: ${uncounted.join("; ")}\n${report}`);
				return;
			}
			// Each reading's trim ran, and glibc reported memory given back.
			expect(
				Object.entries(runs).flatMap(([name, run]) =>
					run.readings
						.filter(reading => !(reading.trimmed!.trims! >= 1 && reading.trimmed!.releasing! >= 1))
						.map(reading => `${name}, at ${reading.subagents} subagents: ${JSON.stringify(reading.trimmed)}`),
				),
				report,
			).toEqual([]);
		},
		2 * TEST_TIMEOUT_MS,
	);
});
