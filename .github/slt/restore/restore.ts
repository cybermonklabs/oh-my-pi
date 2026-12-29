// restore.ts <label> <mode>: the real omp, in a terminal, three runs over one session, for 5ea95175e208 ("record every
// relaunched subagent before the first one starts"). Scratch branch of tester SmallLossesTester (INFRA-8609).
//   run 1: a new session ("PARENT-RS"); the scripted model answers with a `task` call that starts N subagents
//          ("SUBTASK:S1".."SUBTASK:SN") and holds each subagent's request open; once all N asked, SIGKILL.
//   run 2: `omp --restore <id>`; SIGKILL at the arrival of the first request of a relaunched subagent (pg-cut: at the
//          moment the second relaunch record leaves omp for the database).
//   run 3: `omp --restore <id>` again; which subagents ask the model (relaunched), by marker.
// mode: file      sessions in JSONL files
//       pg-none   sessions in PostgreSQL (OMP_SESSION_STORAGE=sql) through a TCP proxy that passes everything
//       pg-all    the same, the proxy holds every answer of the database DELAY_ALL_MS during run 2 (a slow database)
//       pg-rec    the same, the proxy holds DELAY_REC_MS, during run 2, each write that carries a
//                 `subagent_reactivation` entry (a slow write of the relaunch records)
//       pg-cut    as pg-rec, and run 2 is killed when the second relaunch record reaches the proxy (held, so it never
//                 reaches the database): the window between the first record and the later ones
//       a suffix -n<k> sets the number of subagents to k
// The proxy logs, in every pg mode, each write that carries a relaunch record (time, connection, how many records).
// env: OMP_CMD (JSON argv prefix of omp), RUNS, ROUNDS (3), N (3), PG_URL (pg modes), DELAY_ALL_MS (250), DELAY_REC_MS (4000),
//      RUN3_WAIT_MS (240000: how long run 3 waits for every subagent)
// a suffix -d<s> waits s seconds between run 2's kill and run 3. Between them the processes still alive that run omp
// and the file locks held under the round are recorded; run 3's parent requests keep their last messages (`tail`), and
// omp's own log files are copied to round-<k>/keep/ (the home itself is not in the artifact).
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { SQL } from "bun";

const [label, modeArg] = process.argv.slice(2);
/** The number of a mode suffix -<k><digits> (-n6, -d30), wherever it stands after the mode. */
const suffix = (k: string) => new RegExp(`-${k}(\\d+)(?=-|$)`).exec(modeArg ?? "")?.[1];
const mode = (modeArg ?? "").replace(/(-[nd]\d+)+$/, "");
if (!label || !["file", "pg-none", "pg-all", "pg-rec", "pg-cut"].includes(mode)) throw new Error("usage: restore.ts <label> <file|pg-none|pg-all|pg-rec|pg-cut>[-n<k>][-d<s>]");
const CMD: string[] = JSON.parse(process.env.OMP_CMD ?? "[]");
if (CMD.length === 0) throw new Error("OMP_CMD not set");
const RUNS = process.env.RUNS ?? "runs";
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const N = Number(suffix("n") ?? process.env.N ?? 3);
const RUN3_DELAY = Number(suffix("d") ?? 0) * 1000;
const RUN3_WAIT = Number(process.env.RUN3_WAIT_MS ?? 240_000);
const PG_URL = process.env.PG_URL ?? "";
const DELAY_ALL = Number(process.env.DELAY_ALL_MS ?? 250);
const DELAY_REC = Number(process.env.DELAY_REC_MS ?? 4000);
const pg = mode.startsWith("pg");
if (pg && !PG_URL) throw new Error("PG_URL not set");
mkdirSync(RUNS, { recursive: true });
const base = mkdtempSync(path.join(RUNS, `restore-${label}-${modeArg}-`));
const sleep = (ms: number) => Bun.sleep(ms);
const now = () => Date.now();
const say = (s: string) => console.log(`[${new Date().toISOString()}] ${s}`);

// ---- the scripted model (Anthropic Messages) ----
interface Req {
	at: number;
	phase: string;
	rel: number;
	n: number;
	kind: string;
	marker?: string;
	afterTool: boolean;
	tools: number;
	path: string;
	stream: boolean;
	msgs: number;
	taskProps?: string[];
	answered: string;
	/** Run 3's parent requests: their last messages, as sent (the end of the JSON, at most 8000 characters). */
	tail?: string;
}
const reqs: Req[] = [];
let phase = "idle";
let phaseStart = now();
let parentAnswered = false;
let onSub: ((r: Req) => void) | undefined;
const modelLog = path.join(base, "model.jsonl");
writeFileSync(modelLog, "");
const enc = new TextEncoder();
const frame = (e: any) => enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
const texts = (m: any): string[] =>
	typeof m?.content === "string"
		? [m.content]
		: Array.isArray(m?.content)
			? m.content.filter((p: any) => p?.type === "text").map((p: any) => String(p.text ?? ""))
			: [];
let nReq = 0;

function taskInputs(taskTool: any): object[] {
	const props = taskTool?.input_schema?.properties ?? {};
	const itemOf = (i: number, itemProps: Record<string, unknown>) => {
		const text = `SUBTASK:S${i} Wait for the next instruction.`;
		return {
			name: `S${i}`,
			agent: "task",
			...("steps" in itemProps && !("task" in itemProps) ? { steps: [text] } : { task: text }),
			solutionSpace: "one fixed step",
		};
	};
	const ids = Array.from({ length: N }, (_, k) => k + 1);
	if ("tasks" in props) {
		const itemProps = props.tasks?.items?.properties ?? { task: {} };
		return [{ ...("i" in props ? { i: "start the subtasks" } : {}), context: "A test of restore.", tasks: ids.map(i => itemOf(i, itemProps)) }];
	}
	return ids.map(i => ({ ...("i" in props ? { i: `start subtask ${i}` } : {}), ...itemOf(i, props) }));
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 255,
	async fetch(req) {
		const url = new URL(req.url);
		if (req.method !== "POST") return new Response("not found", { status: 404 });
		const body: any = await req.json().catch(() => ({}));
		if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
		const no = ++nReq;
		const msgs: any[] = Array.isArray(body.messages) ? body.messages : [];
		const userText = msgs
			.filter(m => m.role === "user")
			.flatMap(texts)
			.join("\n");
		const last = msgs.at(-1);
		const afterTool = Array.isArray(last?.content) && last.content.some((p: any) => p?.type === "tool_result");
		const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
		const warm = typeof body.max_tokens === "number" && body.max_tokens <= 1;
		let kind = "other";
		let marker: string | undefined;
		if (warm) kind = "warm";
		// The parent's first user message is its prompt; a subagent's conversation starts with its own assignment.
		else if (texts(msgs.find(m => m.role === "user")).join("\n").includes("PARENT-RS")) kind = "parent";
		else {
			const m = /SUBTASK:(S\d+)/.exec(userText);
			if (m) {
				kind = "sub";
				marker = m[1];
			}
		}
		const taskTool = tools.find(t => t?.name === "task");
		if (taskTool && !existsSync(path.join(base, "task-schema.json"))) writeFileSync(path.join(base, "task-schema.json"), JSON.stringify(taskTool, null, 1));
		const r: Req = {
			at: now(),
			phase,
			rel: now() - phaseStart,
			n: no,
			kind,
			marker,
			afterTool,
			tools: tools.length,
			path: url.pathname,
			stream: body.stream === true,
			msgs: msgs.length,
			taskProps: taskTool ? Object.keys(taskTool.input_schema?.properties ?? {}) : undefined,
			answered: "",
			tail: kind === "parent" && phase.endsWith("-run3") ? JSON.stringify(msgs.slice(-4)).slice(-8000) : undefined,
		};
		const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
		const start = { type: "message_start", message: { id: `m${no}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } };
		const finish = (events: any[]) => {
			appendFileSync(modelLog, `${JSON.stringify(r)}\n`);
			if (body.stream !== true) {
				const content = events.filter(e => e.type === "content_block_start").map(e => e.content_block);
				return Response.json({ ...start.message, content, stop_reason: r.answered.startsWith("task") ? "tool_use" : "end_turn" });
			}
			return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
		};
		const answer = (text: string) => {
			r.answered = "text";
			return finish([
				start,
				{ type: "content_block_start", index: 0, content_block: { type: "text", text } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 2 } },
				{ type: "message_stop" },
			]);
		};
		reqs.push(r);
		if (kind === "sub" && onSub) onSub(r);
		if (warm || (kind === "other" && tools.length === 0)) return answer("ok");
		if (kind === "parent" && phase.endsWith("-run1") && !afterTool && !parentAnswered && taskTool) {
			parentAnswered = true;
			const inputs = taskInputs(taskTool);
			r.answered = `task x${inputs.length}`;
			const events: any[] = [start];
			inputs.forEach((input, i) => {
				events.push(
					{ type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_${no}_${i}`, name: "task", input: {} } },
					{ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
					{ type: "content_block_stop", index: i },
				);
			});
			events.push({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { ...usage, output_tokens: 5 } }, { type: "message_stop" });
			if (body.stream !== true) {
				appendFileSync(modelLog, `${JSON.stringify(r)}\n`);
				return Response.json({ ...start.message, content: inputs.map((input, i) => ({ type: "tool_use", id: `toolu_${no}_${i}`, name: "task", input })), stop_reason: "tool_use" });
			}
			return finish(events);
		}
		// Every other request is held open: the turn neither ends nor fails while the run lasts.
		r.answered = "held";
		appendFileSync(modelLog, `${JSON.stringify(r)}\n`);
		if (body.stream !== true) return await Promise.withResolvers<Response>().promise;
		let timer: ReturnType<typeof setInterval> | undefined;
		return new Response(
			new ReadableStream({
				start(c) {
					c.enqueue(frame(start));
					timer = setInterval(() => {
						try {
							c.enqueue(frame({ type: "ping" }));
						} catch {
							clearInterval(timer);
						}
					}, 5000);
				},
				cancel() {
					clearInterval(timer);
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);
	},
});
say(`model on 127.0.0.1:${server.port}; mode ${mode}; ${ROUNDS} rounds of ${N} subagents; omp ${JSON.stringify(CMD)}`);

// ---- the database proxy (pg modes) ----
type ProxyMode = "pass" | "all" | "rec";
let proxyMode: ProxyMode = "pass";
/** Relaunch records seen leaving omp in the current phase, and the hook pg-cut kills run 2 from. */
let recordsSeen = 0;
let onRecord: ((total: number) => void) | undefined;
const proxyLog = path.join(base, "proxy.jsonl");
writeFileSync(proxyLog, "");
let proxyPort = 0;
let viaProxy = "";
if (pg) {
	const pgUrl = new URL(PG_URL);
	const pgPort = Number(pgUrl.port || 5432);
	let conns = 0;
	const proxy = net.createServer(client => {
		const id = ++conns;
		const upstream = net.connect(pgPort, "127.0.0.1");
		const chains = { up: Promise.resolve(), down: Promise.resolve() };
		let tail = "";
		const pass = (dir: "up" | "down", to: net.Socket, chunk: Buffer) => {
			let wait = 0;
			if (dir === "down" && proxyMode === "all") wait = DELAY_ALL;
			if (dir === "up") {
				const s = tail + chunk.toString("latin1");
				tail = s.slice(-48);
				const count = chunk.toString("latin1").match(/subagent_reactivation/g)?.length ?? (s.includes("subagent_reactivation") ? 1 : 0);
				if (count > 0) {
					if (proxyMode === "rec") wait = DELAY_REC;
					recordsSeen += count;
					appendFileSync(proxyLog, `${JSON.stringify({ at: now(), phase, rel: now() - phaseStart, conn: id, held: wait, bytes: chunk.length, records: count, total: recordsSeen })}\n`);
					onRecord?.(recordsSeen);
				}
			}
			chains[dir] = chains[dir].then(async () => {
				if (wait) await sleep(wait);
				if (!to.destroyed) to.write(chunk);
				else if (wait) appendFileSync(proxyLog, `${JSON.stringify({ at: now(), phase, conn: id, dropped: chunk.length, note: "peer gone before the held write was passed" })}\n`);
			});
		};
		client.on("data", c => pass("up", upstream, Buffer.from(c)));
		upstream.on("data", c => pass("down", client, Buffer.from(c)));
		client.on("close", () => upstream.destroy());
		upstream.on("close", () => client.destroy());
		client.on("error", () => {});
		upstream.on("error", () => {});
	});
	const listening = Promise.withResolvers<void>();
	proxy.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	proxyPort = (proxy.address() as net.AddressInfo).port;
	const u = new URL(PG_URL);
	u.port = String(proxyPort);
	viaProxy = u.toString();
	say(`database proxy on 127.0.0.1:${proxyPort}`);
}
const db = pg ? new SQL(PG_URL) : undefined;

// ---- omp in a terminal ----
class Omp {
	proc: Bun.Subprocess;
	terminal: any;
	bytes = 0;
	startedAt = now();
	constructor(args: string[], env: Record<string, string>, cwd: string, public log: string) {
		writeFileSync(log, "");
		const dec = new TextDecoder();
		this.terminal = new (Bun as any).Terminal({
			cols: 160,
			rows: 50,
			data: (_t: unknown, d: Uint8Array) => {
				this.bytes += d.length;
				if (this.bytes < 4 * 1024 * 1024) appendFileSync(log, dec.decode(d, { stream: true }));
			},
			exit() {},
		});
		this.proc = Bun.spawn([...CMD, ...args], { cwd, env, terminal: this.terminal } as any);
	}
	killNow(sig: "SIGKILL" | "SIGTERM" = "SIGKILL") {
		try {
			this.proc.kill(sig);
		} catch {}
	}
	async end(): Promise<number | null> {
		if (this.proc.exitCode === null && this.proc.signalCode === null) {
			this.killNow("SIGTERM");
			const t = setTimeout(() => this.killNow("SIGKILL"), 10_000);
			await this.proc.exited;
			clearTimeout(t);
		}
		await this.proc.exited;
		try {
			this.terminal.close();
		} catch {}
		return this.proc.exitCode;
	}
	async killed(): Promise<void> {
		this.killNow("SIGKILL");
		await this.proc.exited;
		try {
			this.terminal.close();
		} catch {}
	}
}

async function until(pred: () => boolean, ms: number, step = 50): Promise<boolean> {
	const end = now() + ms;
	while (now() < end) {
		if (pred()) return true;
		await sleep(step);
	}
	return pred();
}

const subsIn = (p: string) => reqs.filter(r => r.phase === p && r.kind === "sub");
const markersIn = (p: string) => [...new Set(subsIn(p).map(r => r.marker!))].sort();

/** Every file under `dir` (recursively) with a name ending in `suffix`. */
function filesUnder(dir: string, pred: (name: string) => boolean): string[] {
	const out: string[] = [];
	if (!existsSync(dir)) return out;
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const full = path.join(d, name);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) walk(full);
			else if (pred(name)) out.push(full);
		}
	};
	walk(dir);
	return out;
}

/** The text of the main session `uuid` as stored: its JSONL file, or its rows in the database (head and parts). */
async function storedSession(home: string, uuid: string): Promise<{ where: string; text: string } | undefined> {
	if (!pg) {
		const f = filesUnder(path.join(home, ".omp", "agent"), n => n.endsWith(`_${uuid}.jsonl`) || n === `${uuid}.jsonl`);
		if (f.length === 0) return undefined;
		return { where: path.relative(home, f[0]!), text: readFileSync(f[0]!, "utf8") };
	}
	const tables: { table_name: string }[] = await db!`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'content' AND table_name IN (SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'path')`;
	let text = "";
	const where: string[] = [];
	for (const { table_name } of tables) {
		const cols: { column_name: string }[] = await db!`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table_name}`;
		const hasOffset = cols.some(c => c.column_name === "start_offset");
		const rows: { path: string; content: unknown }[] = await db!.unsafe(
			`SELECT path, content FROM ${table_name} WHERE position($1 in path) > 0 AND path NOT LIKE $2 ${hasOffset ? "ORDER BY start_offset" : ""}`,
			[`_${uuid}.jsonl`, `%_${uuid}/%`],
		);
		for (const row of rows) {
			if (typeof row.content !== "string") continue;
			where.push(`${table_name}:${row.path}`);
			text += `${row.content}\n`;
		}
	}
	if (!text) return undefined;
	return { where: [...new Set(where)].join(", "), text };
}

/** The session's activations and relaunch records, in the order of their times. */
function recordsOf(text: string): { activations: string[]; records: { id: string; at: string }[] } {
	const activations: string[] = [];
	const records: { id: string; at: string }[] = [];
	const seen = new Set<string>();
	for (const line of text.split("\n")) {
		if (!line.includes("session_activation") && !line.includes("subagent_reactivation")) continue;
		let e: any;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (e?.type !== "custom" || seen.has(e.id)) continue;
		seen.add(e.id);
		if (e.customType === "session_activation") activations.push(e.timestamp);
		if (e.customType === "subagent_reactivation") records.push({ id: String(e.data), at: e.timestamp });
	}
	activations.sort();
	records.sort((a, b) => a.at.localeCompare(b.at));
	return { activations, records };
}

/** Lines of omp's own logs under `home` that name a restore decision. */
function restoreLogLines(home: string): string[] {
	const out: string[] = [];
	for (const f of filesUnder(home, n => n.endsWith(".log") || n.endsWith(".jsonl") || n.endsWith(".ndjson"))) {
		if (f.includes(`${path.sep}sessions${path.sep}`)) continue;
		let text: string;
		try {
			text = readFileSync(f, "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (/Restored interrupted subagents|not active in the session's last run|Interrupted subagent|Previous session activation/.test(line)) out.push(line.slice(0, 400));
		}
	}
	return out;
}

/** Processes alive now that run the program under test (not this script), as `ps` lists them; first line: how many it saw. */
function ompProcesses(): string[] {
	const res = Bun.spawnSync(["ps", "-eo", "pid,ppid,pgid,sid,stat,etimes,args"]);
	const lines = res.stdout.toString().split("\n").filter(Boolean);
	if (res.exitCode !== 0 || lines.length < 2) return [`UNKNOWN: ps exit ${res.exitCode}, ${lines.length} lines`];
	const prog = CMD.at(-1)!;
	const ours = lines.filter(l => l.includes(prog) && !l.includes("restore.ts")).map(l => l.trim().slice(0, 300));
	return [`processes seen: ${lines.length - 1}`, ...ours];
}

/** File locks held now, as `lslocks` lists them, under `dir` or in a path naming omp; first line: how many it saw. */
function heldLocks(dir: string): string[] {
	const res = Bun.spawnSync(["lslocks", "-n", "-o", "PID,COMMAND,TYPE,MODE,PATH"]);
	const lines = res.stdout.toString().split("\n").filter(Boolean);
	if (res.exitCode !== 0) return [`UNKNOWN: lslocks exit ${res.exitCode}: ${res.stderr.toString().slice(0, 200)}`];
	const ours = lines.filter(l => l.includes(dir) || /omp|owners/.test(l)).map(l => l.trim().replace(/\s+/g, " ").slice(0, 300));
	return [`locks seen: ${lines.length}`, ...ours];
}

/** Every file under `home` up to 5 MB (omp's logs, the session files, the lease sidecars), copied flat into `keep`. */
function keepFiles(home: string, keep: string): void {
	mkdirSync(keep, { recursive: true });
	for (const f of filesUnder(home, () => true)) {
		try {
			if (statSync(f).size > 5 * 1024 * 1024) continue;
			const name = path.relative(home, f).split(path.sep).join("__").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\./, "_");
			writeFileSync(path.join(keep, name), readFileSync(f));
		} catch {}
	}
}

// ---- the rounds ----
const COMMON = ["--model", "stub/a", "--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--no-title", "--no-prewalk"];
const rows: any[] = [];
for (let round = 1; round <= ROUNDS; round++) {
	const dir = path.join(base, `round-${round}`);
	const home = path.join(dir, "home");
	const agent = path.join(home, ".omp", "agent");
	const ws = path.join(dir, "ws");
	for (const d of [agent, ws, path.join(home, "tmp")]) mkdirSync(d, { recursive: true });
	writeFileSync(
		path.join(agent, "models.yml"),
		`providers:\n  stub:\n    baseUrl: http://127.0.0.1:${server.port}\n    auth: none\n    api: anthropic-messages\n    models:\n      - id: a\n        name: a\n        contextWindow: 200000\n        maxTokens: 1000\n        reasoning: false\n`,
	);
	writeFileSync(
		path.join(agent, "config.yml"),
		JSON.stringify({
			modelRoles: { default: "stub/a" },
			retry: { enabled: false },
			compaction: { enabled: false },
			providers: { cacheWarming: "off" },
			startup: { showSplash: false, setupWizard: false, changelogMode: "hidden", checkUpdate: false },
			marketplace: { autoUpdate: "off" },
			telemetry: { otlpExportEnabled: false },
		}),
	);
	const env: Record<string, string> = {
		HOME: home,
		USERPROFILE: home,
		PATH: "/usr/local/bin:/usr/bin:/bin",
		TMPDIR: path.join(home, "tmp"),
		TERM: "xterm-256color",
		LANG: "C.UTF-8",
		PI_CODING_AGENT_DIR: agent,
		OMP_TUI_NATIVE: "0",
		PI_TUI_NATIVE: "0",
		OMP_LOG_LEVEL: "debug",
	};
	if (process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH) env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;
	if (pg) {
		const dsn = path.join(dir, "dsn");
		writeFileSync(dsn, viaProxy, { mode: 0o600 });
		env.OMP_SESSION_STORAGE = "sql";
		env.OMP_SESSION_SQL_DSN_FILE = dsn;
	}
	const uuid = crypto.randomUUID();
	const row: any = { round, uuid, run1: {}, run2: {}, run3: {} };
	parentAnswered = false;
	onSub = undefined;
	proxyMode = "pass";
	try {
		// run 1
		phase = `r${round}-run1`;
		phaseStart = now();
		const a = new Omp(["--session-id", uuid, ...COMMON, "PARENT-RS start the subtasks"], env, ws, path.join(dir, "run1.pty.log"));
		const all1 = await until(() => markersIn(phase).length >= N || a.proc.exitCode !== null, 180_000);
		row.run1.parentRequests = reqs.filter(r => r.phase === phase && r.kind === "parent").map(r => ({ rel: r.rel, answered: r.answered, taskProps: r.taskProps }));
		row.run1.subs = markersIn(phase);
		row.run1.firstSubRel = subsIn(phase)[0]?.rel;
		row.run1.others = reqs.filter(r => r.phase === phase && r.kind === "other").map(r => ({ rel: r.rel, tools: r.tools, answered: r.answered }));
		if (all1) await sleep(pg ? 3000 : 2000);
		await a.killed();
		row.run1.exit = a.proc.signalCode ?? a.proc.exitCode;
		if (row.run1.subs.length < N) throw new Error(`run 1: ${row.run1.subs.length} of ${N} subagents asked the model`);
		const after1 = await storedSession(home, uuid);
		row.run1.stored = after1 ? { where: after1.where, ...recordsOf(after1.text) } : "session not found in the store";

		// run 2
		phase = `r${round}-run2`;
		phaseStart = now();
		proxyMode = mode === "pg-all" ? "all" : mode === "pg-rec" || mode === "pg-cut" ? "rec" : "pass";
		recordsSeen = 0;
		let b: Omp | undefined;
		let killedAt: number | undefined;
		const cut = () => {
			if (killedAt !== undefined) return;
			killedAt = now();
			b?.killNow("SIGKILL");
		};
		if (mode === "pg-cut") onRecord = total => total >= 2 && cut();
		else onSub = r => r.phase === phase && cut();
		b = new Omp(["--restore", uuid, ...COMMON], env, ws, path.join(dir, "run2.pty.log"));
		const got2 = await until(() => killedAt !== undefined || b!.proc.exitCode !== null || b!.proc.signalCode !== null, 240_000);
		onSub = undefined;
		onRecord = undefined;
		await b.killed();
		proxyMode = "pass";
		row.run2.killedBy = mode === "pg-cut" ? "the second relaunch record reaching the proxy" : "the first request of a relaunched subagent";
		row.run2.killedAtRel = killedAt === undefined ? undefined : killedAt - phaseStart;
		row.run2.subsBeforeKill = subsIn(phase).map(r => ({ marker: r.marker, rel: r.rel }));
		row.run2.parentRequests = reqs.filter(r => r.phase === phase && r.kind === "parent").map(r => r.rel);
		row.run2.exit = b.proc.signalCode ?? b.proc.exitCode;
		row.run2.recordWrites = readFileSync(proxyLog, "utf8")
			.split("\n")
			.filter(Boolean)
			.map(l => JSON.parse(l))
			.filter(e => e.phase === phase);
		const lastWrite = row.run2.recordWrites.filter((e: { records?: number }) => e.records).at(-1);
		const firstSub = subsIn(phase)[0];
		// Positive: the first relaunched subagent asked the model after the last record write was passed to the database.
		if (lastWrite && firstSub) row.run2.firstSubAfterLastRecordPassedMs = firstSub.rel - (lastWrite.rel + lastWrite.held);
		if (!got2 || killedAt === undefined) throw new Error(`run 2: never killed (${row.run2.killedBy} did not happen)`);
		await sleep(500);
		const after2 = await storedSession(home, uuid);
		if (after2) {
			const rec = recordsOf(after2.text);
			const lastAct = rec.activations.at(-1) ?? "";
			row.run2.stored = { where: after2.where, activations: rec.activations, records: rec.records };
			row.run2.recordsOfRun2 = rec.records.filter(x => x.at >= lastAct).map(x => x.id);
		} else row.run2.stored = "session not found in the store";
		// What could still hold the subagents' journals when run 3 starts: omp processes alive and the locks they hold.
		row.run2.survivors = ompProcesses();
		row.run2.locks = heldLocks(dir);
		keepFiles(home, path.join(dir, "keep", "after-run2"));
		if (RUN3_DELAY > 0) {
			await sleep(RUN3_DELAY);
			row.run2.survivorsAfterDelay = ompProcesses();
			row.run2.locksAfterDelay = heldLocks(dir);
		}
		row.run2.run3StartsAfterKillMs = now() - killedAt;

		// run 3
		phase = `r${round}-run3`;
		phaseStart = now();
		const c = new Omp(["--restore", uuid, ...COMMON], env, ws, path.join(dir, "run3.pty.log"));
		await until(() => markersIn(phase).length >= N || c.proc.exitCode !== null, RUN3_WAIT);
		const first3 = subsIn(phase)[0];
		if (first3 && markersIn(phase).length < N) await until(() => markersIn(phase).length >= N, 30_000);
		await sleep(2000);
		// The control for the lock probe: run 3's own omp, alive here, holds leases the probe must list.
		row.run3.locksWhileRunning = heldLocks(dir);
		row.run3.processesWhileRunning = ompProcesses();
		row.run3.exit = await c.end();
		row.run3.relaunched = markersIn(phase);
		row.run3.subs = subsIn(phase).map(r => ({ marker: r.marker, rel: r.rel }));
		row.run3.parentRequests = reqs.filter(r => r.phase === phase && r.kind === "parent").map(r => r.rel);
		const after3 = await storedSession(home, uuid);
		if (after3) {
			const rec = recordsOf(after3.text);
			const lastAct = rec.activations.at(-1) ?? "";
			row.run3.activations = rec.activations.length;
			row.run3.recordsOfRun3 = rec.records.filter(x => x.at >= lastAct).map(x => x.id);
		}
		row.logLines = restoreLogLines(home).slice(-30);
		keepFiles(home, path.join(dir, "keep", "after-run3"));
		row.verdict = `${row.run3.relaunched.length}/${N}`;
	} catch (e) {
		row.error = String(e);
		row.verdict = "UNKNOWN";
		row.logLines = restoreLogLines(home).slice(-30);
		keepFiles(home, path.join(dir, "keep", "on-error"));
	}
	rows.push(row);
	writeFileSync(path.join(base, "rows.json"), JSON.stringify(rows, null, 1));
	say(`ROUND ${round} between run 2 and run 3: omp processes ${JSON.stringify(row.run2.survivors ?? "?")}; locks ${JSON.stringify(row.run2.locks ?? "?")}; after the delay: ${JSON.stringify(row.run2.survivorsAfterDelay ?? "-")} ${JSON.stringify(row.run2.locksAfterDelay ?? "-")}; run 3 starts ${row.run2.run3StartsAfterKillMs ?? "?"} ms after the kill; run 3's own locks (control) ${JSON.stringify(row.run3.locksWhileRunning ?? "?")}`);
	say(
		`ROUND ${round}: ${row.verdict} relaunched in run 3 ${JSON.stringify(row.run3.relaunched ?? [])}; run 1 subagents ${JSON.stringify(row.run1.subs ?? [])}; run 2 killed at ${row.run2.killedAtRel ?? "-"} ms after start (${row.run2.killedBy ?? "-"}), subagent requests before the kill ${JSON.stringify(row.run2.subsBeforeKill ?? [])}, record writes seen ${JSON.stringify((row.run2.recordWrites ?? []).map((e: { rel: number; records: number; held: number }) => `${e.rel}ms:${e.records}rec${e.held ? `/held${e.held}` : ""}`))}, first subagent request ${row.run2.firstSubAfterLastRecordPassedMs ?? "-"} ms after the last record write passed, records stored ${JSON.stringify(row.run2.recordsOfRun2 ?? "?")}; run 3 records ${JSON.stringify(row.run3.recordsOfRun3 ?? "?")}${row.error ? `; ERROR ${row.error}` : ""}`,
	);
	console.log(`     detail ${JSON.stringify(row).slice(0, 6000)}`);
}
const verdicts = rows.map(r => r.verdict);
say(`SUMMARY ${label} ${modeArg}: run 3 relaunched per round: ${verdicts.join(", ")}; run 2 records stored per round: ${rows.map(r => (Array.isArray(r.run2.recordsOfRun2) ? r.run2.recordsOfRun2.length : "?")).join(", ")}${verdicts.every(v => v === "UNKNOWN") ? " (UNKNOWN: no round completed)" : ""}`);
server.stop(true);
process.exit(0);
