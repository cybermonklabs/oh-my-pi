/**
 * INFRA-10195: what one omp process keeps over a long run of steady subagent work. It runs only when
 * `OMP_TEST_SOAK_MINUTES` gives its length (60 for the full soak), so the ordinary test run skips it.
 *
 * The omp CLI runs as a protocol host (`--mode rpc-ui`) with the SQL session store (PostgreSQL when
 * `OMP_TEST_SQL_POSTGRES_URL` names one, else a SQLite file), against an Anthropic Messages stub, under
 * `bun --preload` of test/fixtures/soak-heap-hook.ts, which serves the CLI process's own memory readings.
 *
 * `OMP_TEST_SOAK_MODE=load`: the parent keeps {@link AGENTS} task subagents running. Each subagent takes
 * {@link CALLS_MIN} to {@link CALLS_MIN} + {@link CALLS_SPAN} turns, each streaming {@link DELTAS} text deltas and one
 * tool call (bash that sleeps and prints {@link OUTPUT_BYTES}, every fourth a `read`), then yields; every result
 * that reaches the parent starts new subagents until {@link AGENTS} run again. `idle`: the same process with no prompt.
 *
 * The stub answers at once, so the bash call's sleep is what paces a subagent, as a model's latency paces it in the
 * field. A call omp refuses returns at once: under `bashInterceptor` the old `cat` call was refused on every turn,
 * and the subagents ran 4,300 model requests a minute instead of about 500. The process then holds about 200 MiB
 * more heap each minute while that load lasts and frees it within two minutes after it stops (minute 4 869 MiB,
 * drain minute 2 78 MiB): a load the field never makes, not a setting that leaks. So the bash call prints with
 * `sed -n p`, which no default interceptor rule takes, and the row fails when any tool result came back refused.
 * {@link REFUSE_AT}, {@link MODEL_DELAY_MS} and {@link DRAIN_MIN} rebuild those controls.
 *
 * Every minute the test reads RSS, resident memory by mapping class and glibc's totals without a collection; every
 * {@link FULL_EVERY_MIN} minutes (and at minute 1) the smallest heap of forced full collections with the object type
 * counts. Heap snapshots at {@link SNAPSHOT_AT_MIN} and at the end are diffed by class and owner. At the end
 * `/trim` collects, shrinks and calls `malloc_trim(0)`, so memory an allocator only caches shows as returned.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { quotePosixArgument } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ownerReport, readSnapshot } from "../fixtures/heap-snapshot-owners";

const MODE = Bun.env.OMP_TEST_SOAK_MODE ?? "load";
const RPC_MODE = Bun.env.OMP_TEST_SOAK_RPC_MODE ?? "rpc-ui";
const MINUTES = Number(Bun.env.OMP_TEST_SOAK_MINUTES ?? 0);
const AGENTS = Number(Bun.env.OMP_TEST_SOAK_AGENTS ?? 12);
const CALLS_MIN = Number(Bun.env.OMP_TEST_SOAK_CALLS_MIN ?? 20);
const CALLS_SPAN = Number(Bun.env.OMP_TEST_SOAK_CALLS_SPAN ?? 40);
const SLEEP_S = Number(Bun.env.OMP_TEST_SOAK_SLEEP_S ?? 2);
const OUTPUT_BYTES = Number(Bun.env.OMP_TEST_SOAK_OUTPUT_BYTES ?? 16 * 1024);
const DELTAS = Number(Bun.env.OMP_TEST_SOAK_DELTAS ?? 40);
const DELTA_BYTES = 64;
const FULL_EVERY_MIN = Number(Bun.env.OMP_TEST_SOAK_FULL_EVERY_MIN ?? 5);
const SNAPSHOT_AT_MIN = Number(Bun.env.OMP_TEST_SOAK_SNAPSHOT_AT_MIN ?? 10);
const SNAPSHOTS = Bun.env.OMP_TEST_SOAK_SNAPSHOTS !== "0";
/** Bytes the hook keeps per model request: the planted leak a reading must see (0: none). */
const LEAK_BYTES = Number(Bun.env.OMP_TEST_SOAK_LEAK_BYTES ?? 0);
/**
 * The subagent call (1-based) that runs `cat` in place of `sed -n p`, which `bashInterceptor` refuses: one planted
 * refusal per subagent (0: none, and then the row fails on any refusal).
 */
const REFUSE_AT = Number(Bun.env.OMP_TEST_SOAK_REFUSE_AT ?? 0);
/** Milliseconds the stub waits before it answers a request, as a model's latency (0: it answers at once). */
const MODEL_DELAY_MS = Number(Bun.env.OMP_TEST_SOAK_MODEL_DELAY_MS ?? 0);
/** Heap growth from {@link SNAPSHOT_AT_MIN} to the end above which the row fails, in MiB per minute. */
const MAX_HEAP_MIB_PER_MIN = Number(Bun.env.OMP_TEST_SOAK_MAX_HEAP_MIB_PER_MIN ?? Number.POSITIVE_INFINITY);
const CONFIG_OVERLAY = JSON.parse(Bun.env.OMP_TEST_SOAK_CONFIG ?? "{}") as Record<string, unknown>;
const FOLLOW = (Bun.env.OMP_TEST_SOAK_FOLLOW ?? "").split(",").filter(Boolean);
const POSTGRES_URL = Bun.env.OMP_TEST_SQL_POSTGRES_URL?.trim();
/** Minutes the soak keeps reading after spawning stops: memory a backlog holds drains, memory a leak holds stays. */
const DRAIN_MIN = Number(Bun.env.OMP_TEST_SOAK_DRAIN_MIN ?? 0);
const TEST_TIMEOUT_MS = (MINUTES + DRAIN_MIN + 25) * 60_000;
/** CLI RSS above which the soak stops early and reports, below the test container's 4 GiB. */
const STOP_RSS_MIB = Number(Bun.env.OMP_TEST_SOAK_STOP_RSS_MIB ?? 2_600);
const MIB = 1024 * 1024;

const PARENT_MARK = "SOAK-HEAP-PARENT";
const SUBAGENT_PATTERN = /soak-subagent-(\d+)/;
const MODEL = "stub-model";

const repoRoot = path.resolve(import.meta.dir, "../../../..");
const cliEntry = path.join(repoRoot, "packages/coding-agent/src/cli.ts");
const hookPath = path.join(import.meta.dir, "../fixtures/soak-heap-hook.ts");

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> };
type Message = { role?: string; content?: unknown };
type MessagesRequest = { system?: unknown; tools?: Array<{ name?: string }>; messages?: Message[] };

interface MapClass {
	count: number;
	size: number;
	rss: number;
	anon: number;
}

interface Glibc {
	system: number;
	free: number;
	inUse: number;
	mmap: number;
	arenas: Array<{ nr: number; system: number }>;
}

interface Reading {
	minute: number;
	at: number;
	gc: boolean;
	gcMs: number;
	heapSize: number;
	heapCapacity: number;
	extraMemorySize: number;
	objectCount: number;
	objectTypeCounts?: Record<string, number>;
	rss: number;
	rssAnon: number | null;
	rssFile: number | null;
	classes: Record<string, MapClass>;
	glibc: Glibc | null;
	threads: Record<string, number>;
	fds: number;
	planted: number;
	statuses: Record<string, number>;
	spawned: number;
	finished: number;
	requests: number;
}

function pad(index: number): string {
	return String(index).padStart(5, "0");
}

function systemText(system: unknown): string {
	if (typeof system === "string") return system;
	if (Array.isArray(system)) return system.map(block => (block as { text?: string }).text ?? "").join("\n");
	return "";
}

/** Text the user or a prompt template wrote: string content and text blocks, never tool results. */
function userTexts(messages: Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") parts.push(message.content);
		else if (Array.isArray(message.content)) {
			for (const block of message.content as Array<{ type?: string; text?: string }>) {
				if (block.type === "text" && block.text) parts.push(block.text);
			}
		}
	}
	return parts.join("\n");
}

/**
 * An Anthropic Messages stub. A parent request (it carries {@link PARENT_MARK} and offers `task`) gets one task call
 * of as many subagents as {@link AGENTS} minus those running, or plain text when all run or spawning has stopped.
 * A subagent request carries its `soak-subagent-<n>` token: each turn streams deltas and one tool call until the
 * subagent's call count, then a yield. It keeps counters, never a request.
 */
class Stub {
	#messageId = 0;
	#toolId = 0;
	spawned = 0;
	spawning = true;
	readonly finished = new Set<number>();
	requests = 0;
	parentRequests = 0;
	otherCalls = 0;
	/** Subagent tool results that came back refused ("Blocked: ..."): each one is a turn with no sleep. */
	refused = 0;
	lastRefusal = "";
	lastParentAt = Date.now();

	constructor(readonly outputPath: string) {}

	get running(): number {
		return this.spawned - this.finished.size;
	}

	callsFor(sub: number): number {
		return CALLS_MIN + ((sub * 7919) % Math.max(1, CALLS_SPAN));
	}

	answer(raw: string): Response {
		this.requests++;
		const request = JSON.parse(raw) as MessagesRequest;
		const messages = request.messages ?? [];
		const tools = (request.tools ?? []).map(tool => tool.name ?? "");
		const texts = userTexts(messages);
		if (texts.includes(PARENT_MARK) && tools.includes("task")) {
			this.parentRequests++;
			this.lastParentAt = Date.now();
			const want = AGENTS - this.running;
			if (this.spawning && want > 0) return this.#stream([this.#taskCall(want)], "tool_use");
			return this.#stream([{ type: "text", text: "Waiting for the subagents." }], "end_turn");
		}
		const match = SUBAGENT_PATTERN.exec(systemText(request.system)) ?? SUBAGENT_PATTERN.exec(texts);
		if (!match || !tools.includes("bash")) {
			this.otherCalls++;
			return this.#stream([{ type: "text", text: "Stub reply." }], "end_turn");
		}
		const sub = Number(match[1]);
		const latest = messages[messages.length - 1];
		if (latest?.role === "user" && Array.isArray(latest.content)) {
			for (const block of latest.content as Array<{ type?: string; is_error?: boolean; content?: unknown }>) {
				if (block.type !== "tool_result") continue;
				const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
				// The stub's calls never fail on their own, so an error result or a refusal text is a refused call.
				if (block.is_error === true || text.includes("Blocked")) {
					this.refused++;
					this.lastRefusal = text.slice(0, 200);
				}
			}
		}
		const done = messages.filter(m => m.role === "assistant").length;
		if (done < this.callsFor(sub)) {
			const call = done + 1;
			const text = Array.from(
				{ length: DELTAS },
				(_, index) =>
					`Subagent ${pad(sub)} turn ${call} part ${index}: `.padEnd(DELTA_BYTES - 1, "streamed words ") + "\n",
			);
			return this.#stream([{ type: "text", text: "" }, this.#toolCall(sub, call, tools)], "tool_use", text);
		}
		this.finished.add(sub);
		const result = `soak subagent ${pad(sub)} done`;
		return tools.includes("yield")
			? this.#stream([{ type: "tool_use", name: "yield", input: { data: result } }], "tool_use")
			: this.#stream([{ type: "text", text: result }], "end_turn");
	}

	#toolCall(sub: number, call: number, tools: string[]): Block {
		if (call % 4 === 3 && tools.includes("read")) {
			return { type: "tool_use", name: "read", input: { path: this.outputPath } };
		}
		const print = call === REFUSE_AT ? "cat" : "sed -n p";
		const command = `sleep ${SLEEP_S} && ${print} ${quotePosixArgument(this.outputPath)} && echo "soak subagent ${pad(sub)} call ${call}"`;
		return { type: "tool_use", name: "bash", input: { command } };
	}

	#taskCall(count: number): Block {
		const tasks = Array.from({ length: count }, () => {
			const n = ++this.spawned;
			return {
				name: `Soak${pad(n)}`,
				task: `soak-subagent-${pad(n)}: run the command each turn, then yield.`,
				solutionSpace: "Only the given commands; no edits.",
			};
		});
		return { type: "tool_use", name: "task", input: { context: "A memory soak.", tasks } };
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
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		const current = out[key];
		out[key] =
			value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object"
				? mergeConfig(current as Record<string, unknown>, value as Record<string, unknown>)
				: value;
	}
	return out;
}

/** Least-squares slope of y on x and its standard error (NaN under three points). */
function slope(points: Array<[number, number]>): { b: number; se: number } {
	const n = points.length;
	if (n < 3) return { b: Number.NaN, se: Number.NaN };
	const mx = points.reduce((sum, [x]) => sum + x, 0) / n;
	const my = points.reduce((sum, [, y]) => sum + y, 0) / n;
	let sxx = 0;
	let sxy = 0;
	for (const [x, y] of points) {
		sxx += (x - mx) ** 2;
		sxy += (x - mx) * (y - my);
	}
	const b = sxy / sxx;
	const a = my - b * mx;
	const ss = points.reduce((sum, [x, y]) => sum + (y - a - b * x) ** 2, 0);
	return { b, se: Math.sqrt(ss / (n - 2) / sxx) };
}

function fmtSlope(points: Array<[number, number]>, scale = MIB): string {
	const { b, se } = slope(points);
	return `${(b / scale).toFixed(3)} ± ${(se / scale).toFixed(3)}`;
}

function typeGrowth(before: Reading, after: Reading): string {
	const a = after.objectTypeCounts ?? {};
	const b = before.objectTypeCounts ?? {};
	return Object.keys({ ...a, ...b })
		.map(name => [name, (a[name] ?? 0) - (b[name] ?? 0)] as const)
		.filter(([, grown]) => grown !== 0)
		.sort((x, y) => y[1] - x[1])
		.slice(0, 30)
		.map(([name, grown]) => `${name} ${grown > 0 ? "+" : ""}${grown}`)
		.join(", ");
}

const anonOf = (reading: Reading, cls: string): number => reading.classes[cls]?.anon ?? 0;
const mib = (bytes: number | null | undefined): string => (bytes == null ? "-" : (bytes / MIB).toFixed(1));

it.skipIf(MINUTES <= 0)(
	`soak (${MODE}): an omp process keeps a bounded heap over ${MINUTES} minutes of steady subagent work`,
	async () => {
		using tempDir = TempDir.createSync("@omp-soak-heap-");
		const root = tempDir.path();
		const home = path.join(root, "home");
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "work");
		const hookDir = path.join(root, "hook");
		for (const dir of [home, agentDir, cwd, hookDir]) await fs.mkdir(dir, { recursive: true });
		const outputPath = path.join(root, "output.txt");
		const line = "the output line: a fixed text that every bash call prints, about one hundred bytes of it.\n";
		await Bun.write(outputPath, line.repeat(Math.ceil(OUTPUT_BYTES / line.length)).slice(0, OUTPUT_BYTES));
		const stub = new Stub(outputPath);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 0,
			async fetch(request) {
				const url = new URL(request.url);
				if (request.method === "POST" && url.pathname.endsWith("/v1/messages")) {
					const body = await request.text();
					// Real time on purpose: the soak measures memory against wall-clock load, as the minute readings do.
					if (MODEL_DELAY_MS > 0) await Bun.sleep(MODEL_DELAY_MS);
					return stub.answer(body);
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
				task: { maxConcurrency: 64 },
				async: { enabled: true },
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

		const client = new RpcClient({
			cwd,
			provider: "stub",
			model: MODEL,
			command: args => [
				process.execPath,
				"--preload",
				hookPath,
				cliEntry,
				...args.map((arg, index) => (index > 0 && args[index - 1] === "--mode" ? RPC_MODE : arg)),
			],
			env: {
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				OMP_SESSION_STORAGE: "sql",
				OMP_SESSION_SQL_DSN_FILE: dsnFile,
				OMP_TEST_SOAK_HOOK_DIR: hookDir,
				OMP_TEST_SOAK_LEAK_BYTES: String(LEAK_BYTES),
				// The field process runs with two glibc arenas: the main thread's and one for every other thread.
				MALLOC_ARENA_MAX: Bun.env.OMP_TEST_SOAK_MALLOC_ARENA_MAX ?? "2",
				NO_COLOR: "1",
			},
		});
		const readings: Reading[] = [];
		/** Readings after spawning stopped ({@link DRAIN_MIN}), minute 1000 + n. */
		const drained: Reading[] = [];
		const snapshotFiles: string[] = [];
		let trim: Record<string, unknown> | undefined;
		let refills = 0;
		try {
			await client.start();
			const port = Number(await Bun.file(path.join(hookDir, "port")).text());
			const read = async (minute: number, gc: boolean): Promise<Reading> => {
				const reading = (await (await fetch(`http://127.0.0.1:${port}/heap?gc=${gc ? 1 : 0}`)).json()) as Reading;
				const row: Reading = {
					...reading,
					minute,
					spawned: stub.spawned,
					finished: stub.finished.size,
					requests: stub.requests,
				};
				readings.push(row);
				console.log(
					`m${minute} gc=${gc ? 1 : 0}: heap ${mib(row.heapSize)} extra ${mib(row.extraMemorySize)} objects ${row.objectCount} rssAnon ${mib(row.rssAnon)} gib_low ${mib(anonOf(row, "gib_low"))} brk ${mib(anonOf(row, "brk"))} anon_7f ${mib(anonOf(row, "anon_7f"))} anon_low ${mib(anonOf(row, "anon_low"))} glibc inUse ${mib(row.glibc?.inUse)} free ${mib(row.glibc?.free)} | statuses ${JSON.stringify(row.statuses)} spawned ${row.spawned} finished ${row.finished} requests ${row.requests} refused ${stub.refused} other ${stub.otherCalls} planted ${row.planted}`,
				);
				return row;
			};
			const snapshot = async (name: string): Promise<void> => {
				if (!SNAPSHOTS) return;
				const file = path.join(root, `${name}.heapsnapshot`);
				const answer = await (
					await fetch(`http://127.0.0.1:${port}/snapshot?file=${encodeURIComponent(file)}`)
				).json();
				console.log(`snapshot ${name}: ${JSON.stringify(answer)}`);
				snapshotFiles.push(file);
			};
			const t0 = Date.now();
			if (MODE === "load") await client.prompt(`${PARENT_MARK}: keep the subagents running.`);
			// Real time on purpose: the soak measures what another process keeps as wall time passes under load, and
			// that process's timers and allocator are not this one's to fake.
			for (let minute = 1; minute <= MINUTES; minute++) {
				await Bun.sleep(Math.max(0, t0 + minute * 60_000 - Date.now()));
				const full = minute === 1 || minute % FULL_EVERY_MIN === 0 || minute === MINUTES;
				const row = await read(minute, full);
				if (row.rss / MIB > STOP_RSS_MIB) {
					console.log(`stopped at minute ${minute}: CLI RSS ${mib(row.rss)} MiB passed ${STOP_RSS_MIB} MiB`);
					break;
				}
				if (minute === SNAPSHOT_AT_MIN) await snapshot(`m${minute}`);
				// A parent turn can end while subagents still run; their results start it again. When none comes for
				// 90 s and fewer than AGENTS run, a follow-up prompt asks it to start more.
				if (MODE === "load" && stub.running < AGENTS && Date.now() - stub.lastParentAt > 90_000) {
					refills++;
					await client
						.prompt(`${PARENT_MARK}: start more subagents.`, undefined, "followUp")
						.catch(error => console.log(`refill prompt failed: ${error}`));
				}
			}
			stub.spawning = false;
			const loadReadings = readings.length;
			const drainStart = Date.now();
			for (let minute = 1; minute <= DRAIN_MIN; minute++) {
				await Bun.sleep(Math.max(0, drainStart + minute * 60_000 - Date.now()));
				await read(1000 + minute, true);
			}
			drained.push(...readings.splice(loadReadings));
			await snapshot("end");
			trim = (await (await fetch(`http://127.0.0.1:${port}/trim`)).json()) as Record<string, unknown>;
		} finally {
			await client.stop();
			await server.stop(true);
		}

		const full = readings.filter(r => r.gc);
		const from = SNAPSHOT_AT_MIN;
		const late = readings.filter(r => r.minute >= from);
		const lateFull = full.filter(r => r.minute >= from);
		const series = (rows: Reading[], value: (r: Reading) => number | null | undefined): Array<[number, number]> =>
			rows.flatMap(r => {
				const v = value(r);
				return v == null || Number.isNaN(v) ? [] : [[r.minute, v] as [number, number]];
			});
		const first = readings[0]!;
		const last = readings[readings.length - 1]!;
		const anchor = lateFull[0] ?? full[0]!;
		const finishedLate = last.finished - (late[0]?.finished ?? 0);
		const requestsLate = last.requests - (late[0]?.requests ?? 0);
		const minutesLate = last.minute - (late[0]?.minute ?? 0);
		const meanRunning = late.reduce((sum, r) => sum + (r.statuses.running ?? 0), 0) / Math.max(1, late.length);
		const heapSlope = slope(series(lateFull, r => r.heapSize));
		const classNames = [...new Set(readings.flatMap(r => Object.keys(r.classes)))].sort();
		const lines = [
			`soak-heap: mode ${MODE}, rpc ${RPC_MODE}, store ${POSTGRES_URL ? "postgres" : "sqlite"}, ${MINUTES} min, ${AGENTS} agents, calls ${CALLS_MIN}+${CALLS_SPAN}, sleep ${SLEEP_S}s, output ${OUTPUT_BYTES} B, ${DELTAS} deltas, leak ${LEAK_BYTES} B/request, refuse at call ${REFUSE_AT}, overlay ${JSON.stringify(CONFIG_OVERLAY)}`,
			`stub: spawned ${stub.spawned}, finished ${stub.finished.size}, requests ${stub.requests} (parent ${stub.parentRequests}, other ${stub.otherCalls}), refused tool results ${stub.refused}${stub.lastRefusal ? ` (last: ${JSON.stringify(stub.lastRefusal)})` : ""}, refill prompts ${refills}`,
			`window m${from}-m${last.minute}: ${finishedLate} finished (${(finishedLate / Math.max(1, minutesLate)).toFixed(2)}/min), ${requestsLate} requests (${(requestsLate / Math.max(1, minutesLate)).toFixed(1)}/min), mean running ${meanRunning.toFixed(1)}`,
			`slopes m${from}-m${last.minute} (MiB/min ± se): heap ${fmtSlope(series(lateFull, r => r.heapSize))} (post-GC, n=${lateFull.length}), extra ${fmtSlope(series(lateFull, r => r.extraMemorySize))}, rssAnon ${fmtSlope(series(late, r => r.rssAnon))}, rss ${fmtSlope(series(late, r => r.rss))}, glibc inUse ${fmtSlope(series(late, r => r.glibc?.inUse))}, glibc system ${fmtSlope(series(late, r => r.glibc?.system))}, objects/min ${fmtSlope(
				series(lateFull, r => r.objectCount),
				1,
			)}`,
			`class anon slopes m${from}-m${last.minute} (MiB/min ± se): ${classNames.map(cls => `${cls} ${fmtSlope(series(late, r => anonOf(r, cls)))}`).join(", ")}`,
			`per running agent: heap ${(heapSlope.b / MIB / Math.max(1, meanRunning)).toFixed(4)} MiB/min, rssAnon ${(slope(series(late, r => r.rssAnon)).b / MIB / Math.max(1, meanRunning)).toFixed(4)} MiB/min`,
			`threads m${first.minute} ${JSON.stringify(first.threads)} -> m${last.minute} ${JSON.stringify(last.threads)}; fds ${first.fds} -> ${last.fds}`,
			`glibc arenas m${first.minute} ${JSON.stringify(first.glibc?.arenas)} -> m${last.minute} ${JSON.stringify(last.glibc?.arenas)}`,
			`object types m${anchor.minute}->m${full[full.length - 1]!.minute}: ${typeGrowth(anchor, full[full.length - 1]!)}`,
			`object types m${full[0]!.minute}->m${anchor.minute}: ${typeGrowth(full[0]!, anchor)}`,
		];
		if (LEAK_BYTES > 0) {
			const expected = (LEAK_BYTES * requestsLate) / Math.max(1, minutesLate);
			lines.push(
				`planted leak: ${last.planted} arrays kept; expected ${(expected / MIB).toFixed(3)} MiB/min from ${LEAK_BYTES} B x requests, heap slope ${(heapSlope.b / MIB).toFixed(3)} MiB/min`,
			);
		}
		for (const row of drained) {
			lines.push(
				`drain m+${row.minute - 1000}: heap ${mib(row.heapSize)} objects ${row.objectCount} rssAnon ${mib(row.rssAnon)} statuses ${JSON.stringify(row.statuses)} finished ${row.finished}`,
			);
		}
		if (trim) lines.push(`trim: ${JSON.stringify(trim)}`);
		if (snapshotFiles.length === 2) {
			const before = await readSnapshot(snapshotFiles[0]!);
			const after = await readSnapshot(snapshotFiles[1]!);
			lines.push(...ownerReport(before, after, Math.max(1, minutesLate), "minute", FOLLOW));
		}
		const report = lines.join("\n");
		console.log(report);
		console.log(`SOAK-JSON ${JSON.stringify(readings.map(({ objectTypeCounts: _counts, ...rest }) => rest))}`);
		// A refused call skips the sleep that paces a subagent, so the load is no longer the one this row describes;
		// a planted refusal (REFUSE_AT) must show.
		if (MODE === "load" && REFUSE_AT === 0) expect(stub.refused, report).toBe(0);
		if (MODE === "load" && REFUSE_AT > 0) expect(stub.refused, report).toBeGreaterThan(0);
		expect(readings.length, report).toBe(MINUTES);
		if (MODE === "load") expect(stub.finished.size, report).toBeGreaterThan(0);
		if (LEAK_BYTES > 0) {
			const expected = (LEAK_BYTES * requestsLate) / Math.max(1, minutesLate);
			expect(heapSlope.b, report).toBeGreaterThan(0.7 * expected);
		}
		// Fewer than two full readings from SNAPSHOT_AT_MIN on give no slope: say so, not NaN against the bound.
		const unknown = `UNKNOWN: ${lateFull.length} full readings from minute ${from} (SNAPSHOT_AT_MIN)`;
		expect(lateFull.length, unknown).toBeGreaterThan(1);
		expect(heapSlope.b / MIB, report).toBeLessThan(MAX_HEAP_MIB_PER_MIN);
	},
	TEST_TIMEOUT_MS,
);
