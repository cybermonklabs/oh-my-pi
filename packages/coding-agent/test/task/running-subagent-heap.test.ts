/**
 * A running subagent's memory is bounded by its live context plus bounded caches: the heap an omp process keeps grows
 * per subagent turn by about what the turn adds to the conversation, not by what the turn streamed.
 *
 * The omp CLI runs as a protocol host (`--mode rpc-ui` by default, `OMP_TEST_RUNNING_HEAP_MODE=rpc` as the control)
 * with the SQL session store (PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names one, else a SQLite file), against an
 * Anthropic Messages stub, under `bun --preload` of test/fixtures/running-subagent-heap-hook.ts, which serves the
 * CLI process's own heap readings. One prompt starts {@link SUBAGENTS} task subagents; each takes turns that stream
 * {@link DELTAS} text deltas and call bash. At each of the {@link CHECKPOINTS} every subagent is inside a bash call
 * that waits for the test's release file, so all are running and none is mid-stream when the test reads the heap.
 *
 * Readings: R1 at the first checkpoint; R2 at the second; R2i after {@link IDLE_MS} more with every subagent still
 * waiting in its bash call (the idle control: no turn runs); R3 at the third. Heap per subagent-turn is
 * (R3 - R2i) / (subagents x turns between them). Heap snapshots at R2i and R3 name the classes that grew and the
 * chain of fields that holds them (test/fixtures/heap-snapshot-owners.ts).
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isolateDaemonForSmokeTest } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { quotePosixArgument } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ownerReport, readSnapshot } from "../fixtures/heap-snapshot-owners";

const MODE = Bun.env.OMP_TEST_RUNNING_HEAP_MODE ?? "rpc-ui";
const SUBAGENTS = Number(Bun.env.OMP_TEST_RUNNING_HEAP_SUBAGENTS ?? 8);
/** Bash call numbers at which every subagent waits for the test; the turns between two are one segment. */
const CHECKPOINTS = (Bun.env.OMP_TEST_RUNNING_HEAP_CHECKPOINTS ?? "5,25,45").split(",").map(Number);
const SEGMENT_TURNS = CHECKPOINTS[2]! - CHECKPOINTS[1]!;
/** Bash calls each subagent makes before it yields. */
const TOTAL_CALLS = CHECKPOINTS[CHECKPOINTS.length - 1]! + 2;
/** Text deltas each subagent turn streams, and the bytes of each. */
const DELTAS = Number(Bun.env.OMP_TEST_RUNNING_HEAP_DELTAS ?? 100);
const DELTA_BYTES = Number(Bun.env.OMP_TEST_RUNNING_HEAP_DELTA_BYTES ?? 64);
/** Bytes each bash call prints: past the 50 KiB a bash result keeps inline, as a build or test log is. */
const OUTPUT_BYTES = Number(Bun.env.OMP_TEST_RUNNING_HEAP_OUTPUT_BYTES ?? 256 * 1024);
/** How long every subagent waits in its bash call, no turn running, between R2 and R2i. */
const IDLE_MS = Number(Bun.env.OMP_TEST_RUNNING_HEAP_IDLE_MS ?? 20_000);
/** `set_subagent_subscription` level the client asks for (`off` sends nothing). */
const SUBSCRIPTION = Bun.env.OMP_TEST_RUNNING_HEAP_SUBSCRIPTION ?? "off";
/** Settings merged over the base config.yml, as JSON. */
const CONFIG_OVERLAY = JSON.parse(Bun.env.OMP_TEST_RUNNING_HEAP_CONFIG ?? "{}") as Record<string, unknown>;
const SNAPSHOTS = Bun.env.OMP_TEST_RUNNING_HEAP_SNAPSHOTS !== "0";
/** Snapshot classes whose owners the report lists whatever their growth, comma-separated. */
const FOLLOW = (Bun.env.OMP_TEST_RUNNING_HEAP_FOLLOW ?? "RunTrace").split(",").filter(Boolean);
const POSTGRES_URL = Bun.env.OMP_TEST_SQL_POSTGRES_URL?.trim();
/**
 * Heap a running subagent may add per turn, as a multiple of what the turn adds to the conversation the model is
 * sent (the growth of its request body): the conversation's own objects (the message, its session entry, the
 * persisted row) cost a few times its JSON bytes. With a 256 KiB replay history kept per settled bash result, each call
 * also kept up to 256 KiB of the command's output in its shell trace: 325,035 B per turn against 48,332 B of
 * conversation (6.73x) with 256 KiB of output.
 */
const MAX_HEAP_PER_TURN_FACTOR = Number(Bun.env.OMP_TEST_RUNNING_HEAP_MAX_FACTOR ?? 4);
/**
 * The retainer chain of a settled bash result's shell trace history (`details.trace.history`): the report states the
 * bytes the CLI process holds under it at R2i and R3.
 */
const TRACE_HISTORY_CHAIN = "Object.history < Object.trace < Object.details";
const TEST_TIMEOUT_MS = 900_000;
const ARRIVAL_DEADLINE_MS = 300_000;

const PARENT_MARK = "RUNNING-SUBAGENT-HEAP-PARENT";
const SUBAGENT_PATTERN = /running-subagent-(\d+)/;
const MODEL = "stub-model";

const repoRoot = path.resolve(import.meta.dir, "../../../..");
const cliEntry = path.join(repoRoot, "packages/coding-agent/src/cli.ts");
const hookPath = path.join(import.meta.dir, "../fixtures/running-subagent-heap-hook.ts");

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> };
type Message = { role?: string; content?: unknown };
type MessagesRequest = { system?: unknown; tools?: Array<{ name?: string }>; messages?: Message[] };

/** One kind of work the hook watches: operations started since the CLI started, and those in flight by label. */
interface WorkReport {
	started: number;
	inFlight: number;
	open: string[];
}

interface Reading {
	heapSize: number;
	extraMemorySize: number;
	objectCount: number;
	objectTypeCounts: Record<string, number>;
	rss: number;
	rssAnon: number | null;
	statuses: Record<string, number>;
	/** The CLI's fetches (its model requests) and `Bun.SQL` operations (its session store) the hook watches. */
	work: Record<"fetch" | "sql", WorkReport>;
	/** Whether the CLI settled before the reading, after how long, and what it waited on; absent under the control. */
	settled?: boolean;
	settleMs?: number;
	waitedOn?: string[];
}

function workLine(reading: Reading): string {
	return Object.entries(reading.work)
		.map(([kind, work]) => `${kind} ${work.inFlight} in flight of ${work.started} started`)
		.join(", ");
}

function pad(index: number): string {
	return String(index).padStart(4, "0");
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
			for (const block of message.content as Array<{ type?: string; text?: unknown }>) {
				if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
			}
		}
	}
	return parts.join("\n");
}

/**
 * An Anthropic Messages stub. The parent's requests carry {@link PARENT_MARK}; its first gets one task call of
 * {@link SUBAGENTS} subagents, the rest plain text. A subagent's carry its `running-subagent-<n>` token and offer
 * `bash`: each turn streams {@link DELTAS} text deltas and one bash call, and at a checkpoint the call waits for the
 * test's release file. Anything else gets plain text. It keeps counters, never a request.
 */
class Stub {
	#messageId = 0;
	#toolId = 0;
	readonly finished = new Set<number>();
	readonly taskCalls: number[] = [];
	otherCalls = 0;
	/** Request body bytes of each subagent's request at each bash call number: its conversation's size. */
	readonly requestBytes = new Map<string, number>();

	constructor(
		readonly outputPath: string,
		readonly arrivedDir: string,
		readonly releaseDir: string,
	) {}

	answer(raw: string): Response {
		const request = JSON.parse(raw) as MessagesRequest;
		const messages = request.messages ?? [];
		const tools = (request.tools ?? []).map(tool => tool.name ?? "");
		const texts = userTexts(messages);
		if (texts.includes(PARENT_MARK) && tools.includes("task")) {
			const prompt = messages.findLastIndex(m => m.role === "user" && userTexts([m]).includes(PARENT_MARK));
			const answered = messages.slice(prompt + 1).some(m => m.role === "assistant");
			if (!answered && this.taskCalls.length === 0) {
				this.taskCalls.push(SUBAGENTS);
				return this.#stream([this.#taskCall()], "tool_use");
			}
			return this.#stream([{ type: "text", text: "Done." }], "end_turn");
		}
		const match = SUBAGENT_PATTERN.exec(systemText(request.system)) ?? SUBAGENT_PATTERN.exec(texts);
		if (!match || !tools.includes("bash")) {
			this.otherCalls++;
			return this.#stream([{ type: "text", text: "Stub reply." }], "end_turn");
		}
		const sub = Number(match[1]);
		const done = messages.filter(m => m.role === "assistant").length;
		this.requestBytes.set(`${sub}:${done + 1}`, Buffer.byteLength(raw));
		if (done < TOTAL_CALLS) {
			const call = done + 1;
			const text = Array.from(
				{ length: DELTAS },
				(_, index) =>
					`Subagent ${pad(sub)} turn ${call} part ${index}: `.padEnd(DELTA_BYTES - 1, "streamed words ") + "\n",
			);
			return this.#stream([{ type: "text", text: "" }, this.#bashCall(sub, call)], "tool_use", text);
		}
		this.finished.add(sub);
		const result = `running subagent ${pad(sub)} done`;
		return tools.includes("yield")
			? this.#stream([{ type: "tool_use", name: "yield", input: { data: result } }], "tool_use")
			: this.#stream([{ type: "text", text: result }], "end_turn");
	}

	#bashCall(sub: number, call: number): Block {
		const print = `cat ${quotePosixArgument(this.outputPath)} && echo "running subagent ${pad(sub)} call ${call}"`;
		if (!CHECKPOINTS.includes(call)) return { type: "tool_use", name: "bash", input: { command: print } };
		const arrived = quotePosixArgument(path.join(this.arrivedDir, `${call}-${sub}`));
		const release = quotePosixArgument(path.join(this.releaseDir, String(call)));
		return {
			type: "tool_use",
			name: "bash",
			input: {
				command: `touch ${arrived} && while [ ! -e ${release} ]; do sleep 0.1; done && ${print}`,
				timeout: 0,
			},
		};
	}

	#taskCall(): Block {
		const tasks = Array.from({ length: SUBAGENTS }, (_, index) => ({
			name: `Sub${pad(index + 1)}`,
			task: `running-subagent-${pad(index + 1)}: run the bash command each turn, then yield.`,
			solutionSpace: "Only the bash command; no edits.",
		}));
		return { type: "tool_use", name: "task", input: { context: "A memory measurement.", tasks } };
	}

	/** Streams `blocks`; the first text block's text arrives as the `deltas`, one event each. */
	#stream(blocks: Block[], stopReason: "end_turn" | "tool_use", deltas?: string[]): Response {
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
					usage: { input_tokens: 100, output_tokens: 0 },
				},
			},
		];
		blocks.forEach((block, index) => {
			if (block.type === "text") {
				events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
				for (const text of deltas && index === 0 ? deltas : [block.text]) {
					events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
				}
			} else {
				events.push({
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: `toolu_stub_${++this.#toolId}`, name: block.name, input: {} },
				});
				const json = JSON.stringify(block.input);
				for (let offset = 0; offset < json.length; offset += 40) {
					events.push({
						type: "content_block_delta",
						index,
						delta: { type: "input_json_delta", partial_json: json.slice(offset, offset + 40) },
					});
				}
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

function mergeConfig(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		const current = merged[key];
		merged[key] =
			value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object"
				? mergeConfig(current as Record<string, unknown>, value as Record<string, unknown>)
				: value;
	}
	return merged;
}

/**
 * Polls `done`: what it waits for happens in the CLI process (a file a bash call writes, a stub request it sends),
 * which fake timers here cannot reach.
 */
async function waitFor(what: string, deadlineMs: number, done: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + deadlineMs;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`${what} did not happen within ${deadlineMs} ms`);
		await Bun.sleep(100);
	}
}

function typeGrowth(before: Reading, after: Reading, per: number): string {
	const keys = new Set([...Object.keys(before.objectTypeCounts), ...Object.keys(after.objectTypeCounts)]);
	return [...keys]
		.map(key => ({ key, delta: (after.objectTypeCounts[key] ?? 0) - (before.objectTypeCounts[key] ?? 0) }))
		.sort((a, b) => b.delta - a.delta)
		.slice(0, 15)
		.map(row => `${row.key} +${row.delta} (${(row.delta / per).toFixed(1)})`)
		.join(", ");
}

it(
	"keeps a running subagent's heap growth per turn to what the turn adds to its conversation",
	async () => {
		using tempDir = TempDir.createSync("@omp-running-subagent-heap-");
		const root = tempDir.path();
		const home = path.join(root, "home");
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "work");
		const hookDir = path.join(root, "hook");
		const arrivedDir = path.join(root, "arrived");
		const releaseDir = path.join(root, "release");
		for (const dir of [home, agentDir, cwd, hookDir, arrivedDir, releaseDir])
			await fs.mkdir(dir, { recursive: true });
		const outputPath = path.join(root, "output.txt");
		const line = "the output line: a fixed text that every bash call prints, about one hundred bytes of it.\n";
		await Bun.write(outputPath, line.repeat(Math.ceil(OUTPUT_BYTES / line.length)).slice(0, OUTPUT_BYTES));
		const stub = new Stub(outputPath, arrivedDir, releaseDir);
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
		const dsnFile = path.join(root, "dsn");
		await Bun.write(dsnFile, POSTGRES_URL || `sqlite://${path.join(root, "sessions.db")}`);
		await Bun.write(
			path.join(agentDir, "models.yml"),
			[
				"providers:",
				"  stub:",
				`    baseUrl: http://127.0.0.1:${server.port}`,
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
		const config = mergeConfig(
			{
				modelRoles: { default: `stub/${MODEL}`, task: `stub/${MODEL}`, smol: `stub/${MODEL}` },
				task: { agentIdleTtlMs: 600_000, maxConcurrency: 64 },
				retry: { enabled: false },
				providers: { cacheWarming: "off" },
				todo: { enabled: false, reminders: false },
				advisor: { enabled: false },
				marketplace: { autoUpdate: "off" },
				startup: { checkUpdate: false },
				bash: { autoBackground: { enabled: false } },
			},
			CONFIG_OVERLAY,
		);
		// JSON is YAML.
		await Bun.write(path.join(agentDir, "config.yml"), `${JSON.stringify(config, null, 2)}\n`);

		// The CLI inherits a private daemon dir, so the daemon it starts is shut down at the end, not left running.
		const stopDaemon = await isolateDaemonForSmokeTest();
		const client = new RpcClient({
			cwd,
			provider: "stub",
			model: MODEL,
			// `--mode rpc` is RpcClient's; the builder swaps the mode under test in.
			command: args => [
				process.execPath,
				"--preload",
				hookPath,
				cliEntry,
				...args.map((arg, index) => (index > 0 && args[index - 1] === "--mode" ? MODE : arg)),
			],
			env: {
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				OMP_SESSION_STORAGE: "sql",
				OMP_SESSION_SQL_DSN_FILE: dsnFile,
				OMP_TEST_HEAP_HOOK_DIR: hookDir,
				// `0` is the control: readings that do not wait for work in flight to end.
				OMP_TEST_HEAP_HOOK_SETTLE: Bun.env.OMP_TEST_RUNNING_HEAP_SETTLE ?? "1",
				NO_COLOR: "1",
				// JIT on by default: without it the CLI's start passes RpcClient's 30 s ready deadline. The readings
				// compare turns well after the first ones, when the compiled code no longer grows per turn.
				...(Bun.env.OMP_TEST_RUNNING_HEAP_JIT === "0"
					? { BUN_JSC_useJIT: "0", BUN_JSC_useEagerCodeBlockJettisonTiming: "1" }
					: {}),
			},
		});
		const snapshotFiles: string[] = [];
		let readings: Record<string, Reading> = {};
		let report = "";
		try {
			await client.start();
			const port = Number(await Bun.file(path.join(hookDir, "port")).text());
			const heap = async (): Promise<Reading> => {
				const reading = (await (await fetch(`http://127.0.0.1:${port}/heap`)).json()) as Reading;
				// A reading taken while work is in flight counts that work as heap a turn kept.
				if (reading.settled === false) {
					const open = Object.entries(reading.work).map(([kind, work]) => `${kind} ${JSON.stringify(work.open)}`);
					throw new Error(
						`The CLI did not go quiet within ${reading.settleMs} ms, so its heap reading is not settled: ${workLine(reading)} (${open.join(", ")}); it waited on ${reading.waitedOn?.join("; ")}`,
					);
				}
				const waited = reading.settleMs === undefined ? "none (control)" : `${reading.settleMs} ms`;
				console.log(`heap reading: settle wait ${waited}; ${workLine(reading)}`);
				return reading;
			};
			const snapshot = async (name: string): Promise<void> => {
				if (!SNAPSHOTS) return;
				const file = path.join(root, `${name}.heapsnapshot`);
				await fetch(`http://127.0.0.1:${port}/snapshot?file=${encodeURIComponent(file)}`);
				snapshotFiles.push(file);
			};
			if (SUBSCRIPTION !== "off") await client.setSubagentSubscription(SUBSCRIPTION as "progress" | "events");
			await client.prompt(`${PARENT_MARK}: start the subagents.`);
			const arrivedAt = async (call: number): Promise<boolean> =>
				(await fs.readdir(arrivedDir)).filter(name => name.startsWith(`${call}-`)).length === SUBAGENTS;
			const release = (call: number) => Bun.write(path.join(releaseDir, String(call)), "");

			await waitFor(`all subagents at call ${CHECKPOINTS[0]}`, ARRIVAL_DEADLINE_MS, () =>
				arrivedAt(CHECKPOINTS[0]!),
			);
			readings.r1 = await heap();
			await release(CHECKPOINTS[0]!);
			await waitFor(`all subagents at call ${CHECKPOINTS[1]}`, ARRIVAL_DEADLINE_MS, () =>
				arrivedAt(CHECKPOINTS[1]!),
			);
			readings.r2 = await heap();
			// Real time on purpose: the idle control measures what the CLI process keeps while time passes and no
			// turn runs, and its timers are not this process's to fake.
			await Bun.sleep(IDLE_MS);
			readings.r2i = await heap();
			await snapshot("r2i");
			await release(CHECKPOINTS[1]!);
			await waitFor(`all subagents at call ${CHECKPOINTS[2]}`, ARRIVAL_DEADLINE_MS, () =>
				arrivedAt(CHECKPOINTS[2]!),
			);
			readings.r3 = await heap();
			await snapshot("r3");
			await release(CHECKPOINTS[2]!);
			await waitFor("every subagent to yield", ARRIVAL_DEADLINE_MS, async () => stub.finished.size === SUBAGENTS);
		} finally {
			await client.stop();
			await server.stop(true);
			await stopDaemon();
		}

		const { r1, r2, r2i, r3 } = readings as Record<"r1" | "r2" | "r2i" | "r3", Reading>;
		const turns = SUBAGENTS * SEGMENT_TURNS;
		const perTurn = (r3.heapSize - r2i.heapSize) / turns;
		const perTurnFirst = (r2.heapSize - r1.heapSize) / turns;
		const anon = (reading: Reading) => reading.rssAnon ?? Number.NaN;
		const contextPerTurn: number[] = [];
		for (let sub = 1; sub <= SUBAGENTS; sub++) {
			const a = stub.requestBytes.get(`${sub}:${CHECKPOINTS[1]}`);
			const b = stub.requestBytes.get(`${sub}:${CHECKPOINTS[2]}`);
			if (a !== undefined && b !== undefined) contextPerTurn.push((b - a) / SEGMENT_TURNS);
		}
		const contextBytes = contextPerTurn.length
			? Math.round(contextPerTurn.reduce((sum, value) => sum + value, 0) / contextPerTurn.length)
			: Number.NaN;
		const startedPerTurn = (kind: "fetch" | "sql") => (r3.work[kind].started - r2i.work[kind].started) / turns;
		const settleWaits = Object.entries(readings)
			.map(([name, reading]) => `${name} ${reading.settleMs ?? "none"}`)
			.join(", ");
		const lines = [
			`running-subagent-heap: mode ${MODE}, store ${POSTGRES_URL ? "postgres" : "sqlite"}, ${SUBAGENTS} subagents, checkpoints ${CHECKPOINTS.join(",")}, ${DELTAS} deltas x ${DELTA_BYTES} B + ${OUTPUT_BYTES} B output per turn, subscription ${SUBSCRIPTION}, overlay ${JSON.stringify(CONFIG_OVERLAY)}`,
			`heap per subagent-turn: ${Math.round(perTurn)} B (R2i->R3), ${Math.round(perTurnFirst)} B (R1->R2); bound ${MAX_HEAP_PER_TURN_FACTOR} x ${contextBytes} B, the conversation JSON per turn (${(perTurn / contextBytes).toFixed(2)}x)`,
			`idle control: ${r2i.heapSize - r2.heapSize} B heap over ${IDLE_MS} ms with no turn (${Math.round(((r2i.heapSize - r2.heapSize) / IDLE_MS) * 60_000)} B/min)`,
			`RssAnon per subagent-turn: ${Math.round((anon(r3) - anon(r2i)) / turns)} B (R2i->R3), ${Math.round((anon(r2) - anon(r1)) / turns)} B (R1->R2); idle ${anon(r2i) - anon(r2)} B`,
			`readings (heapSize, extra, objects, rssAnon, statuses): ${Object.entries(readings)
				.map(
					([name, r]) =>
						`${name} ${r.heapSize} ${r.extraMemorySize} ${r.objectCount} ${r.rssAnon} ${JSON.stringify(r.statuses)}`,
				)
				.join("; ")}`,
			`object types R2i->R3 (per subagent-turn): ${typeGrowth(r2i, r3, turns)}`,
			`object types R1->R2: ${typeGrowth(r1, r2, turns)}`,
			`object types R2->R2i (idle): ${typeGrowth(r2, r2i, 1)}`,
			`stub: task calls ${JSON.stringify(stub.taskCalls)}, finished ${stub.finished.size}, other calls ${stub.otherCalls}`,
			`idle bound: ${SUBAGENTS} x ${MAX_HEAP_PER_TURN_FACTOR} x ${contextBytes} B, one turn's allowance per subagent`,
			`watched work started per subagent-turn (R2i->R3): fetch ${startedPerTurn("fetch").toFixed(2)}, sql ${startedPerTurn("sql").toFixed(2)}; settle waits (ms) ${settleWaits}`,
		];
		if (snapshotFiles.length === 2) {
			const before = await readSnapshot(snapshotFiles[0]!);
			const after = await readSnapshot(snapshotFiles[1]!);
			const historyBefore = before.heldUnder(TRACE_HISTORY_CHAIN);
			const historyAfter = after.heldUnder(TRACE_HISTORY_CHAIN);
			// At R3 each subagent waits in call CHECKPOINTS[2]: the calls before it have settled results.
			const settledAtR3 = SUBAGENTS * (CHECKPOINTS[2]! - 1);
			lines.push(
				`bash trace history held (${TRACE_HISTORY_CHAIN}): R2i ${historyBefore.size} B in ${historyBefore.count} nodes, R3 ${historyAfter.size} B in ${historyAfter.count} nodes; ${Math.round(historyAfter.size / settledAtR3)} B per settled bash result at R3 (${settledAtR3}), ${Math.round((historyAfter.size - historyBefore.size) / turns)} B per subagent-turn (R2i->R3)`,
			);
			lines.push(...ownerReport(before, after, turns, "subagent-turn", FOLLOW));
		}
		report = lines.join("\n");
		console.log(report);
		expect(stub.finished.size, report).toBe(SUBAGENTS);
		for (const reading of [r1, r2, r2i, r3]) expect(reading.statuses.running, report).toBe(SUBAGENTS);
		expect(contextPerTurn.length, report).toBe(SUBAGENTS);
		// Idle control: with every subagent waiting and no turn running, the heap grows by less than one turn's
		// allowance per subagent, so the per-turn figure counts what turns keep, not what time keeps.
		expect(r2i.heapSize - r2.heapSize, `idle control\n${report}`).toBeLessThan(
			SUBAGENTS * MAX_HEAP_PER_TURN_FACTOR * contextBytes,
		);
		expect(perTurn, report).toBeLessThan(MAX_HEAP_PER_TURN_FACTOR * contextBytes);
		// The settle waits on the work the hook watches, which covers the turns only if their model requests and session
		// store operations go through it: each subagent-turn sends one model request.
		expect(startedPerTurn("fetch"), report).toBeGreaterThanOrEqual(1);
		expect(startedPerTurn("sql"), report).toBeGreaterThan(0);
		readings = {};
	},
	TEST_TIMEOUT_MS,
);
