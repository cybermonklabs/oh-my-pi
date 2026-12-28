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
 * growth is divided by the same count; `OMP_TEST_FINISHED_SUBAGENT_SCENARIO` is `parked` (default), `live` (the
 * default 7-minute idle TTL, so no subagent parks), `reads` or `messages` (see the probe).
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { quotePosixArgument } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { TempDir } from "@oh-my-pi/pi-utils";

const probePath = path.join(import.meta.dir, "../fixtures/finished-subagent-heap-probe.ts");
/** Subagents per prompt: the first batch warms the process; the second's growth is read. Readings at 20 and 80. */
const BATCHES = [20, 60] as const;
/** Bash calls each subagent makes before it yields. */
const BASH_CALLS = Number(Bun.env.OMP_TEST_FINISHED_SUBAGENT_BASH_CALLS ?? 25);
/** Bytes each bash call prints: under the 50 KiB a tool result keeps inline, so the whole text is in the conversation. */
const PAYLOAD_BYTES = Number(Bun.env.OMP_TEST_FINISHED_SUBAGENT_PAYLOAD_BYTES ?? 40 * 1024);
const SPAWN = Bun.env.OMP_TEST_FINISHED_SUBAGENT_SPAWN !== "0";
/** What each batch's subagents go through before the reading; see the probe's `scenario`. */
const SCENARIO = Bun.env.OMP_TEST_FINISHED_SUBAGENT_SCENARIO ?? "parked";
/**
 * The lifecycle's own idle timer parks each subagent this long after it finishes; in `live`, the default of 7
 * minutes, which outlasts the test, so no subagent parks.
 */
const IDLE_TTL_MS = SCENARIO === "live" ? 420_000 : 1_000;
/**
 * A fixed process keeps for a finished, parked subagent only plain records: its registry entry (about 1 KB, see
 * parked-subagent-heap.test.ts), its task item and async result in the parent's conversation (a few hundred bytes
 * each) and its session-store index entry. Each subagent's own conversation is {@link BASH_CALLS} x
 * {@link PAYLOAD_BYTES}, 1,000 KiB. The bound is a quarter of that: a process that keeps any whole copy of a
 * finished subagent's conversation, or a quarter of one, fails, and the plain records stay more than ten times
 * below it. The reported field defect is about 8 MB per finished subagent.
 */
const MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT = 256 * 1024;
/** In every prompt of the parent (the probe writes it) and in nothing a subagent sees. */
const PARENT_MARK = "FINISHED-SUBAGENT-HEAP-PARENT";
const SUBAGENT_PATTERN = /finished-subagent-(\d+)/;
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
 * plain text. It keeps counters and the problems it found, never a request.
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
			const promptText = userTexts(messages.slice(prompt, prompt + 1));
			const [, kind, set, idList] = / (set|reads|messages) (\d+): (.*)/.exec(promptText) ?? [];
			if (!answered && SPAWN && kind === "set" && Number(set) >= 1 && Number(set) <= BATCHES.length) {
				this.taskCalls.push(Number(set));
				return this.#stream([this.#taskCall(Number(set))], "tool_use", inputTokens);
			}
			if (!answered && (kind === "reads" || kind === "messages")) {
				const ids = (idList ?? "").trim().split(",").filter(Boolean);
				const call = (name: string, input: Record<string, unknown>): Block => ({ type: "tool_use", name, input });
				const calls =
					kind === "reads"
						? ids.flatMap(id => [
								call("read", { path: `history://${id}` }),
								call("read", { path: `agent://${id}` }),
							])
						: ids.map(id => call("write", { path: `agent://${id}`, content: "One more turn: yield again." }));
				if (kind === "reads") this.reads += calls.length;
				else this.messages += calls.length;
				return this.#stream(calls, "tool_use", inputTokens);
			}
			return this.#stream([{ type: "text", text: "Done." }], "end_turn", inputTokens);
		}

		const match = SUBAGENT_PATTERN.exec(systemText(request.system)) ?? SUBAGENT_PATTERN.exec(texts);
		if (!match || !tools.includes("bash")) {
			this.otherCalls++;
			return this.#stream([{ type: "text", text: "Stub reply." }], "end_turn", inputTokens);
		}
		const sub = Number(match[1]);
		this.started.add(sub);
		const calls = messages.filter(m => m.role === "assistant").length;
		if (calls < BASH_CALLS) {
			const command = this.#bashCommand(sub, calls + 1);
			return this.#stream([{ type: "tool_use", name: "bash", input: { command } }], "tool_use", inputTokens);
		}
		const problem = this.#bashProblem(messages, sub);
		if (problem) this.bashFailed.set(sub, problem);
		if (this.finished.has(sub)) this.revived.add(sub);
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

interface Reading {
	subagents: number;
	heapSize: number;
	rss: number;
	liveSubagentSessions: number;
	jobRows: number;
	minSubagentTranscriptBytes: number;
}

function isReading(value: unknown): value is Reading {
	if (typeof value !== "object" || value === null) return false;
	const fields: Record<string, unknown> = { ...value };
	return ["subagents", "heapSize", "rss", "liveSubagentSessions", "jobRows", "minSubagentTranscriptBytes"].every(
		key => typeof fields[key] === "number",
	);
}

/** Runs the probe against `stub` on `port`; returns its JSON line and its readings. */
async function probe(root: string, port: number): Promise<{ output: string; readings: Reading[] }> {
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
	const child = Bun.spawn(
		[process.execPath, probePath, root, modelsPath, BATCHES.join(","), String(IDLE_TTL_MS), SPAWN ? "1" : "0"],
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
	expect(exitCode, stderr.slice(-8_000)).toBe(0);
	const output = stdout.trim().split("\n").at(-1) ?? "";
	const result: unknown = JSON.parse(output);
	if (typeof result !== "object" || result === null || !("readings" in result)) {
		throw new Error(`Unexpected probe output: ${output}`);
	}
	const { readings } = result;
	if (!Array.isArray(readings) || readings.length !== BATCHES.length || !readings.every(isReading)) {
		throw new Error(`Unexpected probe output: ${output}`);
	}
	return { output, readings };
}

// If this regresses, a long session's memory grows with every subagent it has run, by about the size of each one's
// conversation, and is never given back: a busy session fills its pod's memory.
it("keeps no part of a finished subagent's conversation in the heap", async () => {
	using tempDir = TempDir.createSync("@omp-finished-subagent-heap-");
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
			if (request.method === "POST" && new URL(request.url).pathname.endsWith("/v1/messages")) {
				return stub.answer(await request.text());
			}
			return Response.json({ data: [], has_more: false });
		},
	});
	try {
		const { output, readings } = await probe(root, server.port!);
		const [first, last] = [readings[0]!, readings[readings.length - 1]!];
		const added = BATCHES[BATCHES.length - 1]!;
		const perSubagent = (last.heapSize - first.heapSize) / added;
		const rssPerSubagent = (last.rss - first.rss) / added;
		const total = SPAWN ? BATCHES.reduce((sum, size) => sum + size, 0) : 0;
		const report = [
			`finished-subagent-heap: ${Math.round(perSubagent)} B of heap per finished subagent between ${first.subagents} and ${last.subagents} (bound ${MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT}); RSS ${Math.round(rssPerSubagent)} B per subagent`,
			`payload ${PAYLOAD_BYTES} B x ${BASH_CALLS} bash calls per subagent; spawn ${SPAWN}; scenario ${SCENARIO}; stub: task calls ${JSON.stringify(stub.taskCalls)}, started ${stub.started.size}, finished ${stub.finished.size}, revived ${stub.revived.size}, reads ${stub.reads}, messages ${stub.messages}, other calls ${stub.otherCalls}`,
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
		expect(stub.taskCalls, report).toEqual(SPAWN ? BATCHES.map((_, index) => index + 1) : []);
		expect(last.subagents, report).toBe(total);
		expect(stub.reads, report).toBe(SCENARIO === "reads" ? 2 * total : 0);
		expect(stub.messages, report).toBe(SCENARIO === "messages" ? total : 0);
		// In `cooldown` the wake turns end on a route stop and send nothing, so no finished subagent asks again.
		expect(stub.revived.size, report).toBe(SCENARIO === "messages" ? total : 0);
		expect(perSubagent, report).toBeLessThan(MAX_HEAP_BYTES_PER_FINISHED_SUBAGENT);
	} finally {
		await server.stop(true);
	}
}, 900_000);
