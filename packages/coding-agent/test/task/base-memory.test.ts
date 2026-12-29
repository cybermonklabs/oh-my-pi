/**
 * The base memory of a session that runs task subagents: what the process still holds once each batch of finished
 * subagents has parked and its job rows are gone.
 *
 * The probe (test/fixtures/base-memory-probe.ts, started through test/fixtures/base-memory-entry.ts) runs one root
 * `AgentSession` in a process of its own, against this file's Anthropic Messages stub on 127.0.0.1 (no network): the
 * real provider, request and stream path. Each of the parent's prompts gets one batched `task` call of
 * {@link BATCH_SIZE} subagents; each subagent runs as a background job (async execution on, as by default), makes
 * {@link BASH_CALLS} `bash` calls that each print {@link PAYLOAD_BYTES} bytes, about 1 MB of conversation, yields, and
 * parks through a 1 s idle TTL. After each of the {@link BATCHES} batches, once every subagent is parked and the job
 * rows are evicted, the probe reads the JS heap after forced collections, then `RssAnon` after a full trim of the
 * native heap, then that memory split by holder.
 *
 * - The first row fails when a reading's extra memory (`heapStats().extraMemorySize` from `bun:jsc`: what the heap's
 *   cells own outside it, where the text of the subagents' tool results lives) is above {@link EXTRA_LIMIT}: the
 *   process still holds a batch of finished subagents. It also fails when a reading was taken with a job row still in
 *   the job manager, or when an evicted job row, or an object it owns, was still reachable after the reading's forced
 *   collections (a holder too short-lived for the extra memory to show). Each reading must also cover its own batch: at
 *   least the batch's task rows seen since the previous reading, no job settled whose row was not seen, and an owned
 *   object of every row seen, else the row reports UNKNOWN.
 * - The second row fails when the trimmed `RssAnon` at startup is not under {@link STARTUP_TRIMMED_LIMIT}: the base
 *   the process keeps has risen. A loose outer bound, {@link FIRST_TRIMMED_OUTER_LIMIT}, holds the first reading.
 *   Each trimmed reading must witness that the trim ran, else the row reports UNKNOWN.
 * - The census's two controls keep a first-batch task row, or only its tools tap, 4.2 s past the eviction, and fail
 *   when the probe reads that as cleared.
 *
 * The probe reads Linux's /proc and the glibc trimmer of the natives addon, so the file skips where /proc is absent.
 * Each row's message is the probe's report: every reading, its split by mapping and JS heap, each batch's 1 s timeline,
 * and heap snapshot analyses (see the probe) of what holds the large cells when a reading holds a batch.
 *
 * The probe runs without the JIT (as parked-subagent-heap.test.ts does): with it, compiled code grows by about
 * 270 KB a subagent and hides what is kept. Subagents run on the main thread here: the SDK host has no worker entry.
 */
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { quotePosixArgument } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { TempDir } from "@oh-my-pi/pi-utils";

const probePath = path.join(import.meta.dir, "../fixtures/base-memory-entry.ts");
/** Subagents per prompt. */
const BATCH_SIZE = 20;
/** Prompts: each reading after the first may catch a batch held, and the first reading is the base. */
const BATCHES = 6;
/** Bash calls each subagent makes before it yields. */
const BASH_CALLS = 25;
/** Bytes each bash call prints: under the 50 KiB a tool result keeps inline, so the conversation holds all of it. */
const PAYLOAD_BYTES = 40 * 1024;
/** The lifecycle's own idle timer parks each subagent this long after it finishes. */
const IDLE_TTL_MS = 1_000;
/** Six batches with their readings take about 7 minutes. */
const TEST_TIMEOUT_MS = 900_000;
/**
 * A reading's extra memory above this holds a batch of finished subagents: readings that hold none read 7.8 to 8.4 MB,
 * a reading on the E9 head that held one 15.8 MB.
 */
const EXTRA_LIMIT = 12_000_000;
/**
 * The trimmed `RssAnon` at startup, before any batch. Correct code read 193.3 to 196.1 MB in 23 runs on the test
 * harness's pods (2 CPUs, glibc 2.41, Debian 13); 196.3 MB on GitHub's ubuntu-22.04 runner (4 CPUs, 16 GB, glibc 2.35),
 * the runner ci.yml's test_coding_agent_memory uses for pull requests (run 52543042572, 2026-12-29); and 197.0 MB on a
 * harness pod with the addon's thread pools at 8 workers each (TOKIO_WORKER_THREADS=8, RAYON_NUM_THREADS=8). The
 * runner the job uses for pushes, vmon-large/from=omp-ci (8 vCPU), took no job in 45 minutes, so it is not measured.
 * Each thread costs about 0.22 MB here (12 more pool threads read 2.6 MB more), and 8 CPUs start about 7 more threads
 * than the 8-worker run (JavaScriptCore's heap helpers, one fewer than the CPUs), so that runner should read about
 * 198.5 MB. With `AgentSession` back at 768 private names (the copies of its private-name table its methods make; see
 * agent-session-import-cost.test.ts) it read 215.6 to 218.1 MB in 16 harness runs, more on bigger hosts, and higher on
 * the E9 head (f49d769f). The bound is the largest measured reading plus 10 MB: 8.5 MB over the 8-CPU estimate and
 * 8.6 MB under the lowest regressed reading.
 */
const STARTUP_TRIMMED_LIMIT = 207_000_000;
/**
 * A loose outer bound on the first trimmed reading, after one batch. Correct code read 212.7 to 222.2 MB on harness
 * pods, 222.5 MB on GitHub's ubuntu-22.04 runner, 225.1 MB with the addon's pools at 8 workers, 230.8 MB with a heap
 * snapshot taken in the first batch, and 231.6 MB with 12 MiB of private resident pages added before the trim; the
 * bound is 18 MB above the highest of those. The old base (edb9d6ef) read 210.1 MB in one run.
 */
const FIRST_TRIMMED_OUTER_LIMIT = 250_000_000;
/**
 * How long after the eviction wait an evicted job row, or an object it owns, may stay uncollected (the probe's report
 * names the time: `evicted rows cleared after N ms`). Task rows nothing held were collected in 99 to 484 ms (60
 * readings in 10 runs); with every row's taps and the rows backing foreground tool calls also registered (520 rows a
 * batch), in 84 to 129 ms (18 readings in 3 runs, one on GitHub's ubuntu-22.04 runner). A reference planted on a row
 * of the first batch, which let go 4.2 s after the eviction, kept it to 4,330 ms. The probe reads liveness from
 * FinalizationRegistry callbacks: a version that polled rows with `WeakRef.deref()` kept a row it had found live once
 * alive itself, past this bound in four of five runs.
 */
const ROW_CLEAR_LIMIT_MS = 3_000;
/** Where the probe can run: Linux's /proc, which it reads for `RssAnon`, the mappings and the trim thread. */
const HAS_PROC = existsSync("/proc/self/status") && existsSync("/proc/self/task");
/** In every prompt of the parent (the probe writes it) and in nothing a subagent sees. */
const PARENT_MARK = "BASE-MEMORY-PARENT";
const SUBAGENT_PATTERN = /base-memory-subagent-(\d+)/;
const MODEL = "stub-model";

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> };
type Message = { role?: string; content?: unknown };
type MessagesRequest = { system?: unknown; tools?: Array<{ name?: string }>; messages?: Message[] };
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
	return `base memory subagent ${pad(sub)} call ${call} of ${BASH_CALLS}`;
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

/**
 * An Anthropic Messages stub, from INFRA-3530's subagent-stub.ts by way of subagent-memory.integration.test.ts.
 * Requests are told apart by their text, never by order: the parent's carry {@link PARENT_MARK} in a user text; a
 * subagent's carry its `base-memory-subagent-<n>` token and offer `bash`; anything else (titles, job captions) gets
 * plain text. It keeps the subagents that finished and the problems it found, never a request.
 */
class Stub {
	readonly #payloadPath: string;
	readonly #payload: string;
	#messageId = 0;
	#toolId = 0;
	readonly finished = new Set<number>();
	/** Subagents whose last request lacked the whole result of one of their bash calls, with what was wrong. */
	readonly bashFailed = new Map<number, string>();

	constructor(payloadPath: string, payload: string) {
		this.#payloadPath = payloadPath;
		this.#payload = payload;
	}

	answer(raw: string): Response {
		const inputTokens = Math.ceil(Buffer.byteLength(raw) / 4);
		const request = JSON.parse(raw) as MessagesRequest;
		const messages = request.messages ?? [];
		const tools = (request.tools ?? []).map(tool => tool.name ?? "");
		const texts = userTexts(messages);
		if (texts.includes(PARENT_MARK) && tools.includes("task")) {
			const prompt = messages.findLastIndex(m => m.role === "user" && userTexts([m]).includes(PARENT_MARK));
			const answered = messages.slice(prompt + 1).some(m => m.role === "assistant");
			const set = Number(/ set (\d+):/.exec(userTexts(messages.slice(prompt, prompt + 1)))?.[1]);
			if (!answered && set >= 1 && set <= BATCHES) {
				return this.#stream([this.#taskCall(set)], "tool_use", inputTokens);
			}
			return this.#stream([{ type: "text", text: "Done." }], "end_turn", inputTokens);
		}
		const system = Array.isArray(request.system)
			? request.system.map(part => (typeof part?.text === "string" ? part.text : "")).join("\n")
			: typeof request.system === "string"
				? request.system
				: "";
		const match = SUBAGENT_PATTERN.exec(system) ?? SUBAGENT_PATTERN.exec(texts);
		if (!match || !tools.includes("bash")) {
			return this.#stream([{ type: "text", text: "Stub reply." }], "end_turn", inputTokens);
		}
		const sub = Number(match[1]);
		const calls = messages.filter(m => m.role === "assistant").length;
		if (calls < BASH_CALLS) {
			const command = this.#bashCommand(sub, calls + 1);
			return this.#stream([{ type: "tool_use", name: "bash", input: { command } }], "tool_use", inputTokens);
		}
		const problem = this.#bashProblem(messages, sub);
		if (problem) this.bashFailed.set(sub, problem);
		this.finished.add(sub);
		const done = `base memory subagent ${pad(sub)} done`;
		return tools.includes("yield")
			? this.#stream([{ type: "tool_use", name: "yield", input: { data: done } }], "tool_use", inputTokens)
			: this.#stream([{ type: "text", text: done }], "end_turn", inputTokens);
	}

	/** Fails when the payload cannot be read, so that a short output is a failed call. */
	#bashCommand(sub: number, call: number): string {
		return `cat ${quotePosixArgument(this.#payloadPath)} && echo "${bashMarker(sub, call)}"`;
	}

	#taskCall(set: number): Block {
		const first = (set - 1) * BATCH_SIZE + 1;
		const tasks = [];
		for (let index = first; index < first + BATCH_SIZE; index++) {
			tasks.push({
				name: `Sub${pad(index)}`,
				task: `base-memory-subagent-${pad(index)}: run the payload command ${BASH_CALLS} times with bash, then yield.`,
				solutionSpace: "Only the bash payload command; no edits.",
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
					const text =
						typeof block.content === "string"
							? block.content
							: Array.isArray(block.content)
								? block.content.map(part => (typeof part?.text === "string" ? part.text : "")).join("\n")
								: "";
					results.set(id, [...(results.get(id) ?? []), { isError: block.is_error === true, text }]);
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
					usage: { input_tokens: inputTokens, output_tokens: 0 },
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

/** One of the probe's readings (see its `HeapReading`), with its trimmed `RssAnon`. */
interface Reading {
	subagents: number;
	heapSize: number;
	extraMemorySize: number;
	objectCount: number;
	rss: number;
	Map: number;
	Function: number;
	Promise: number;
	AbortSignal: number;
	typeCounts: Record<string, number>;
	liveSubagentSessions: number;
	jobRows: number;
	rowsClearedMs: number | null;
	liveJobRows: number;
	liveRowIds: string[];
	liveRowIdsAtSettle: string[];
	rowsSeen: number;
	foregroundRowsSeen: number;
	rowsSettled: number;
	rowsWithoutOwned: string[];
	unparked: number;
	rssAnon: number | null;
	/** `RssAnon` after a full trim of the native heap, and the probe's witness that the trim ran. */
	trimmed: {
		rssAnon: number | null;
		trim: { running: number; finished: number; trimmed: number; returned: number } | null;
		trimCompleted: boolean;
		trimInProgress: boolean;
		trimThreadWoke: boolean;
		wakeups: number;
		quietMs: number;
		waitedMs: number;
	};
	snapshot?: Record<string, unknown>;
}

/** The probe's memory split at one point (see its `memorySplit`). */
interface Split {
	rssAnon: number | null;
	smaps?: { total: number; groups: string[] };
	jsc?: { heapSize: number; heapCapacity: number; extraMemorySize: number; objectCount: number };
	threads?: string[];
}

interface ProbeOutput {
	readings: Reading[];
	batchMs: number[];
	startup: Reading;
	phases: Record<string, Split | null>;
	timelines: Array<{ batch: number; samples: string[]; early?: Record<string, unknown> }>;
	/** The census's control, when the run planted one: what it kept, and for how long past the eviction. */
	hold?: { kind: string; label: string; chars: number; heldForMs: number };
}

interface ProbeRun extends ProbeOutput {
	stub: Stub;
}

function isReading(value: unknown): value is Reading {
	if (typeof value !== "object" || value === null) return false;
	const fields: Record<string, unknown> = { ...value };
	return (
		[
			"subagents",
			"heapSize",
			"extraMemorySize",
			"rss",
			"liveSubagentSessions",
			"jobRows",
			"liveJobRows",
			"rowsSeen",
			"foregroundRowsSeen",
			"rowsSettled",
			"unparked",
		].every(key => typeof fields[key] === "number") &&
		Array.isArray(fields.rowsWithoutOwned) &&
		Array.isArray(fields.liveRowIdsAtSettle) &&
		typeof fields.trimmed === "object" &&
		fields.trimmed !== null
	);
}

/** How a probe run differs from the default: fewer batches, and the census's control. */
interface ProbeOptions {
	batches?: number;
	/** Keep one first-batch task row (`row`) or its tools tap (`tap`) 4.2 s past the eviction. */
	hold?: "row" | "tap";
}

/** Runs the probe against a new stub on 127.0.0.1, in a new temporary root. */
async function runProbe(options: ProbeOptions = {}): Promise<ProbeRun> {
	using tempDir = TempDir.createSync("@omp-base-memory-");
	const root = tempDir.path();
	const payloadPath = path.join(root, "payload.txt");
	const line = "the payload line: a fixed text that every bash call prints, about one hundred bytes of it.\n";
	const payload = line.repeat(Math.ceil(PAYLOAD_BYTES / line.length)).slice(0, PAYLOAD_BYTES);
	await Bun.write(payloadPath, payload);
	const stub = new Stub(payloadPath, payload);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname.endsWith("/v1/messages")) {
				return stub.answer(await request.text());
			}
			return Response.json({ data: [], has_more: false });
		},
	});
	try {
		return { stub, ...(await probe(root, server.port!, options)) };
	} finally {
		await server.stop(true);
	}
}

/** Runs the probe against the stub on `port`; returns its output. */
async function probe(root: string, port: number, options: ProbeOptions): Promise<ProbeOutput> {
	const batchCount = options.batches ?? BATCHES;
	const home = path.join(root, "home");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(agentDir, { recursive: true });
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
			"        contextWindow: 1000000",
			"        maxTokens: 8192",
			"        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
			"",
		].join("\n"),
	);
	const batches = Array.from({ length: batchCount }, () => BATCH_SIZE).join(",");
	const child = Bun.spawn([process.execPath, probePath, root, modelsPath, batches, String(IDLE_TTL_MS)], {
		cwd: path.join(import.meta.dir, "../../../.."),
		// As parked-subagent-heap.test.ts runs its probe: without the JIT, and with code blocks a function no longer
		// runs dropped early. With the JIT on, the compiled code of functions that ran rises by about 270 KB a subagent
		// between the readings, whatever each subagent's conversation weighs, and hides what is kept.
		env: {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			PI_CODING_AGENT_DIR: agentDir,
			BUN_JSC_useJIT: "0",
			BUN_JSC_useEagerCodeBlockJettisonTiming: "1",
			...(options.hold ? { OMP_BASE_MEMORY_HOLD: options.hold } : {}),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr.slice(-8_000)).toBe(0);
	const output = stdout.trim().split("\n").at(-1) ?? "";
	const result = JSON.parse(output) as Partial<ProbeOutput>;
	if (
		!Array.isArray(result.readings) ||
		result.readings.length !== batchCount ||
		!result.readings.every(isReading) ||
		!isReading(result.startup) ||
		!Array.isArray(result.batchMs) ||
		typeof result.phases !== "object" ||
		result.phases === null ||
		!Array.isArray(result.timelines)
	) {
		throw new Error(`Unexpected probe output: ${output.slice(0, 8_000)}`);
	}
	return result as ProbeOutput;
}

const mb = (bytes: number | null | undefined) => (typeof bytes === "number" ? (bytes / 1e6).toFixed(1) : "-");

/** One line for `reading`: its heap, its trimmed and untrimmed `RssAnon` and a few class counts. */
function readingLine(label: string, reading: Reading): string {
	return (
		`BASE-MEMORY ${label}: extra ${mb(reading.extraMemorySize)} MB, heap ${mb(reading.heapSize)} MB, ` +
		`trimmed RssAnon ${mb(reading.trimmed.rssAnon)} MB (trim done ${reading.trimmed.trimCompleted}, ` +
		`in progress ${reading.trimmed.trimInProgress}, counts ${JSON.stringify(reading.trimmed.trim)}, ` +
		`wake-ups ${reading.trimmed.wakeups}, quiet ${reading.trimmed.quietMs} ms, waited ${reading.trimmed.waitedMs} ms), ` +
		`RssAnon ${mb(reading.rssAnon)} MB, Map ${reading.Map}, AbortSignal ${reading.AbortSignal}, ` +
		`Promise ${reading.Promise}, Function ${reading.Function}, objects ${reading.objectCount}, ` +
		`unparked ${reading.unparked}, jobRows ${reading.jobRows}, evicted rows cleared after ` +
		`${reading.rowsClearedMs ?? "never"} ms (live at the reading: ${reading.liveJobRows}: ${reading.liveRowIds.slice(0, 20).join(" ")}; ` +
		`live 2 s into the reading: ${reading.liveRowIdsAtSettle.slice(0, 20).join(" ")}), rows seen since the previous reading ` +
		`${reading.rowsSeen} (${reading.foregroundRowsSeen} backing foreground calls), jobs settled ${reading.rowsSettled}, ` +
		`rows with no owned object seen ${reading.rowsWithoutOwned.length} ${reading.rowsWithoutOwned.slice(0, 10).join(" ")}`
	);
}

/**
 * One line for a memory split: `RssAnon` as the JS heap's capacity, its extra memory and the native rest, the largest
 * mappings and the most common threads; UNKNOWN when the probe took none.
 */
function splitLine(label: string, split: Split | null | undefined): string {
	if (!split?.jsc || split.rssAnon === null) return `BASE-MEMORY split ${label}: UNKNOWN (none in the probe output)`;
	const rest = split.rssAnon - split.jsc.heapCapacity - split.jsc.extraMemorySize;
	return (
		`BASE-MEMORY split ${label}: RssAnon ${mb(split.rssAnon)} MB = heap capacity ${mb(split.jsc.heapCapacity)} MB ` +
		`(heap ${mb(split.jsc.heapSize)} MB) + extra ${mb(split.jsc.extraMemorySize)} MB + native ${mb(rest)} MB; ` +
		`${split.smaps?.groups.slice(0, 4).join(", ")}; threads ${split.threads?.slice(0, 6).join(", ")}`
	);
}

/** The probe's report: every reading with its split, each batch's timeline, and the snapshot analyses. */
function baseReport(run: ProbeRun): string {
	const lines = [readingLine("startup reading at 0", run.startup), splitLine("at startup", run.phases.startupTrimmed)];
	run.readings.forEach((reading, index) => {
		lines.push(
			`${readingLine(`reading ${index + 1} at ${reading.subagents}`, reading)}; batch ms ${run.batchMs[index]}`,
			splitLine(`at reading ${index + 1}`, run.phases[`reading${index + 1}`]),
		);
	});
	lines.push(`BASE-MEMORY phases: ${JSON.stringify(run.phases)}`);
	for (const timeline of run.timelines) {
		lines.push(`BASE-MEMORY timeline batch ${timeline.batch}: ${timeline.samples.join(" | ")}`);
		if (timeline.early) {
			lines.push(`BASE-MEMORY early snapshot batch ${timeline.batch}: ${JSON.stringify(timeline.early, null, 1)}`);
		}
	}
	// What grew in a reading that holds a batch, against the reading with the least extra memory.
	const calm = run.readings.reduce((low, reading) => (reading.extraMemorySize < low.extraMemorySize ? reading : low));
	run.readings.forEach((reading, index) => {
		if (reading.extraMemorySize <= EXTRA_LIMIT) return;
		const deltas = Object.entries(reading.typeCounts)
			.map(([type, count]) => [type, count - (calm.typeCounts[type] ?? 0)] as const)
			.filter(([, delta]) => delta > 0)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 30);
		lines.push(
			`BASE-MEMORY type deltas at reading ${index + 1} against the reading at ${calm.subagents}: ${deltas.map(([type, delta]) => `${type} +${delta}`).join(", ")}`,
		);
	});
	run.readings.forEach((reading, index) => {
		if (reading.snapshot) {
			lines.push(`BASE-MEMORY snapshot at reading ${index + 1}: ${JSON.stringify(reading.snapshot, null, 1)}`);
		}
	});
	return lines.join("\n");
}

let shared: Promise<ProbeRun> | undefined;

describe("base memory of a shared-subagent session", () => {
	it.skipIf(!HAS_PROC)(
		"keeps no batch of finished, parked subagents in the heap's extra memory at its reading",
		async () => {
			const run = await (shared ??= runProbe());
			const report = baseReport(run);
			console.log(report);
			expect(run.stub.finished.size, report).toBe(BATCHES * BATCH_SIZE);
			expect(
				[...run.stub.bashFailed].map(([sub, problem]) => `${sub}: ${problem}`),
				report,
			).toEqual([]);
			expect(
				run.readings.map(reading => reading.unparked),
				report,
			).toEqual(run.readings.map(() => 0));
			expect(
				run.readings.map(reading => reading.jobRows),
				`UNKNOWN: a reading was taken with job rows still in the job manager\n${report}`,
			).toEqual(run.readings.map(() => 0));
			// What each reading's liveness check covers, counted for that reading alone: at least the batch's own task
			// rows, every job that settled since the previous reading, and an object of every row it saw.
			expect(
				run.readings.map(reading => reading.rowsSeen >= BATCH_SIZE),
				`UNKNOWN: a reading saw fewer new job rows than its batch's ${BATCH_SIZE} task rows\n${report}`,
			).toEqual(run.readings.map(() => true));
			expect(
				run.readings.map(reading => reading.rowsSettled <= reading.rowsSeen),
				`UNKNOWN: jobs settled whose rows the probe never saw\n${report}`,
			).toEqual(run.readings.map(() => true));
			expect(
				run.readings.flatMap(reading => reading.rowsWithoutOwned),
				`UNKNOWN: rows the probe saw no owned object of (their output taps are outside the census)\n${report}`,
			).toEqual([]);
			expect(
				run.readings.map(reading => reading.rowsClearedMs !== null && reading.rowsClearedMs <= ROW_CLEAR_LIMIT_MS),
				`an evicted job row was still uncollected ${ROW_CLEAR_LIMIT_MS} ms into the reading's forced collections\n${report}`,
			).toEqual(run.readings.map(() => true));
			const extras = run.readings.map(reading => reading.extraMemorySize);
			expect(
				extras.every(extra => extra > 0),
				`UNKNOWN: no extra memory read\n${report}`,
			).toBe(true);
			const held = extras.flatMap((extra, index) =>
				extra > EXTRA_LIMIT ? [`reading ${index + 1}: ${extra} B`] : [],
			);
			expect(held, report).toEqual([]);
		},
		TEST_TIMEOUT_MS,
	);

	it.skipIf(!HAS_PROC)(
		"keeps the startup base under its bound, and the first reading under a loose outer bound",
		async () => {
			const run = await (shared ??= runProbe());
			const first = run.readings[0]!;
			const report = baseReport(run);
			for (const [label, reading] of [
				["startup", run.startup],
				["the first reading", first],
			] as const) {
				expect(reading.trimmed.trimCompleted, `UNKNOWN: no witness that the trim ran at ${label}\n${report}`).toBe(
					true,
				);
				expect(typeof reading.trimmed.rssAnon, `UNKNOWN: no trimmed RssAnon at ${label}\n${report}`).toBe("number");
			}
			expect(run.startup.trimmed.rssAnon!, report).toBeLessThan(STARTUP_TRIMMED_LIMIT);
			expect(first.trimmed.rssAnon!, report).toBeLessThan(FIRST_TRIMMED_OUTER_LIMIT);
		},
		TEST_TIMEOUT_MS,
	);
});

/**
 * The census's controls: one batch with a reference kept 4.2 s past the eviction to one task row, or to that row's
 * tools tap with its output in it and nothing else of the row. Each must read as not cleared within
 * {@link ROW_CLEAR_LIMIT_MS}, with the kept object named among what was live; a census that registered rows alone read
 * the kept tap as cleared after 116 ms.
 */
describe("the base-memory probe's census of evicted rows", () => {
	for (const hold of ["tap", "row"] as const) {
		it.skipIf(!HAS_PROC)(
			`reads ${hold === "tap" ? "a task row's tools tap" : "a task row"} kept past the eviction as not cleared`,
			async () => {
				const run = await runProbe({ batches: 1, hold });
				const report = `${baseReport(run)}\nBASE-MEMORY hold: ${JSON.stringify(run.hold)}`;
				const reading = run.readings[0]!;
				expect(run.hold, `UNKNOWN: the probe planted no hold\n${report}`).toBeDefined();
				expect(run.hold!.chars, `UNKNOWN: the kept row's tools tap held no output\n${report}`).toBeGreaterThan(0);
				expect(run.hold!.heldForMs, `UNKNOWN: the hold ended inside the bound\n${report}`).toBeGreaterThan(
					ROW_CLEAR_LIMIT_MS,
				);
				expect(reading.liveRowIdsAtSettle, report).toContain(run.hold!.label);
				expect(reading.rowsClearedMs === null || reading.rowsClearedMs > ROW_CLEAR_LIMIT_MS, report).toBe(true);
			},
			TEST_TIMEOUT_MS,
		);
	}
});
