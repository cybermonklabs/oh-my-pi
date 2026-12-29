// h147seq.ts <tree> <published omp or ""> <commit> <src> <variant green|red|published> <schema big|tiny> <runs> <calls>
// H147 (f0f80cd8e61c), follow-up: does the memory a finished task call leaves behind grow with every call, and is it
// tied to the schema? Real `omp --mode rpc`; per process, <calls> prompts one after another, each answered by the
// scripted model (model.ts, SUB_MODE=yield) with one `task` call carrying the schema as its outputSchema; the subagent
// answers with `yield` and ends, the main turn ends. After each finished turn the driver waits until no agent of the
// session is running, then takes the median of 3 samples of the measuring extension (heap-ext.ts: heap after a full
// collection, and the agents with their status). Two lifetimes of finished subagents per run:
//   kept:   the default `task.agentIdleTtlMs` (420 s): finished subagents stay idle, their sessions live.
//   parked: `task.agentIdleTtlMs: 1000`: the driver waits until every finished subagent is parked before measuring.
// Schemas: big = 2000 properties with 10,000-character descriptions (19.2 MB, as in h147.ts); tiny = one property.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { freshHome, median, ompEnv, sha256, Trees, type Variant } from "./lib";

const [tree, published, commit, src, variantArg, schemaArg, runsArg, callsArg, compactionArg] = process.argv.slice(2);
if (!tree || !commit || !src || !variantArg || !schemaArg) {
	throw new Error("usage: h147seq.ts <tree> <published> <commit> <src> <variant> <big|tiny> <runs> <calls> <compaction on|off>");
}
const variant = variantArg as Variant;
const runs = Number(runsArg ?? 3);
const calls = Number(callsArg ?? 4);
const RUNS = process.env.RUNS ?? "/tmp/runs";
// compaction "off" sets `compaction.enabled: false`: with the default (on), the main session of e02821018319 compacts
// after a call with the big schema (requests without tools and with a 484-character system prompt, run 52449033773).
const compaction = compactionArg === "on" ? "on" : "off";
const dir = path.join(RUNS, `h147seq-${variant}-${schemaArg}-compaction-${compaction}`);
mkdirSync(dir, { recursive: true });
const trees = new Trees(tree, published ?? "", commit, src.split(/\s+/).filter(Boolean), dir);

// ─── the schema ─────────────────────────────────────────────────────────────
let seed = 4711;
const letters = "abcdefghijklmnopqrstuvwxyz";
const word = (len: number) => {
	let s = "";
	for (let i = 0; i < len; i++) {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		s += letters[seed % 26];
	}
	return s;
};
const properties: Record<string, { type: string; description?: string }> = {};
if (schemaArg === "big") {
	for (let i = 0; i < 2000; i++) properties[`p${String(i).padStart(5, "0")}`] = { type: "string", description: word(10_000) };
} else {
	properties.p00000 = { type: "string" };
}
const schemaText = JSON.stringify({ type: "object", properties, additionalProperties: true });
const schemaFile = path.join(dir, "schema.json");
writeFileSync(schemaFile, schemaText);
console.log(`SCHEMA ${schemaArg}: ${Object.keys(properties).length} properties, ${schemaText.length} bytes, sha256 ${sha256(schemaText)}`);

interface AgentInfo {
	id: string;
	status: string;
	kind: string;
}
interface Sample {
	t: number;
	heapSize: number;
	extraMemorySize: number;
	jscCurrent: number;
	vmRssKb?: number;
	agents?: AgentInfo[] | string;
}
interface LogRow {
	t: number;
	n?: number;
	kind: string;
	pid?: string;
	sub?: boolean;
	afterTool?: boolean;
	form?: string;
	tools?: string[];
}
interface CallResult {
	call: number;
	/** When the prompt of this call was sent. */
	sentAt?: number;
	/** The request of the main session that answered the subagent's result (number and pid as the model saw them). */
	deliveryRequest?: { n?: number; pid?: string; t: number };
	endedAt?: number;
	heap?: number;
	extra?: number;
	jsc?: number;
	vmRssKb?: number;
	samples: number;
	subs: string;
	error?: string;
}
interface RunResult {
	lifetime: "kept" | "parked";
	run: number;
	srcSha: string;
	before?: number;
	calls: CallResult[];
	sessionInits: number;
	initsNamingSchema: number;
	error?: string;
	stderrTail?: string;
	/** Every `agent_end` the program printed on stdout, as driver clock times. */
	agentEnds: number[];
}

const MB = (n: number | undefined) => (n === undefined ? "?" : (n / 1048576).toFixed(1));
function readLines<T>(file: string): T[] {
	if (!existsSync(file)) return [];
	const rows: T[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;
		try {
			rows.push(JSON.parse(line) as T);
		} catch {}
	}
	return rows;
}
function walkJsonl(d: string, out: string[] = []): string[] {
	if (!existsSync(d)) return out;
	for (const name of readdirSync(d)) {
		const full = path.join(d, name);
		if (statSync(full).isDirectory()) walkJsonl(full, out);
		else if (name.endsWith(".jsonl")) out.push(full);
	}
	return out;
}
const subsOf = (s: Sample | undefined): AgentInfo[] => (s && Array.isArray(s.agents) ? s.agents.filter(a => a.kind === "sub") : []);
const statusText = (s: Sample | undefined): string => {
	if (!s) return "no sample";
	if (typeof s.agents === "string") return s.agents;
	const counts = new Map<string, number>();
	for (const a of subsOf(s)) counts.set(a.status, (counts.get(a.status) ?? 0) + 1);
	return counts.size ? [...counts].map(([k, v]) => `${v} ${k}`).join(", ") : "0 subagents";
};
const sleep = (ms: number) => Bun.sleep(ms);

async function one(lifetime: "kept" | "parked", run: number): Promise<RunResult> {
	const { argv, srcSha } = trees.argv(variant);
	const tag = `${lifetime}-r${run}`;
	const modelLog = path.join(dir, `model-${tag}.jsonl`);
	const heapLog = path.join(dir, `heap-${tag}.jsonl`);
	writeFileSync(modelLog, "");
	writeFileSync(heapLog, "");
	const stub = Bun.spawn([process.execPath, path.join(import.meta.dir, "model.ts")], {
		env: { PATH: "/usr/bin:/bin", MODEL_LOG: modelLog, SCHEMA_FILE: schemaFile, SUB_MODE: "yield" },
		stdout: "pipe",
		stderr: "inherit",
	});
	const reader = (stub.stdout as ReadableStream<Uint8Array>).getReader();
	const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
	reader.releaseLock();
	const h = freshHome(
		path.join(dir, "run"),
		`providers:\n  stub:\n    baseUrl: http://127.0.0.1:${port}\n    auth: none\n    api: anthropic-messages\n    models:\n      - id: a\n        name: a\n        contextWindow: 200000000\n        maxTokens: 1000\n        reasoning: false\n`,
		`task:\n  workerThreads: 0\n  structured: true\n${lifetime === "parked" ? "  agentIdleTtlMs: 1000\n" : ""}${compaction === "off" ? "compaction:\n  enabled: false\n" : ""}`,
	);
	const res: RunResult = { lifetime, run, srcSha, calls: [], sessionInits: 0, initsNamingSchema: 0, agentEnds: [] };
	const proc = Bun.spawn(
		[...argv, "--mode", "rpc", "--no-skills", "--no-rules", "--no-lsp", "--model", "stub/a", "-e", path.join(import.meta.dir, "heap-ext.ts")],
		{ cwd: h.ws, env: ompEnv(h, { HEAP_LOG: heapLog }), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const stderrText = new Response(proc.stderr).text();
	// When each turn of the main session ended (`agent_end` on stdout); kept in the results.
	const endTimes = res.agentEnds;
	const stdoutDone = (async () => {
		const dec = new TextDecoder();
		let buf = "";
		for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
			buf += dec.decode(chunk, { stream: true });
			let nl = buf.indexOf("\n");
			while (nl >= 0) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				nl = buf.indexOf("\n");
				if (!line.includes("agent_end")) continue;
				try {
					const ev = JSON.parse(line) as { type?: string };
					if (ev.type === "agent_end") endTimes.push(Date.now());
				} catch {}
			}
		}
	})();
	try {
		// The probe's first samples: memory before any call.
		const startDeadline = Date.now() + 120_000;
		while (readLines<Sample>(heapLog).length < 2 && Date.now() < startDeadline) await sleep(250);
		res.before = readLines<Sample>(heapLog).at(-1)?.heapSize;
		for (let k = 1; k <= calls; k++) {
			const c: CallResult = { call: k, samples: 0, subs: "" };
			res.calls.push(c);
			const pid = `${variant.slice(0, 1)}${schemaArg}${lifetime}r${run}c${k}`;
			proc.stdin.write(`${JSON.stringify({ id: `p${k}`, type: "prompt", message: `PID:${pid} TASKCALL start the probe` })}\n`);
			void proc.stdin.flush();
			c.sentAt = Date.now();
			// The task tool starts the subagent and returns at once; the subagent answers with `yield` and ends, and its
			// result is delivered to the main session, which answers it in a turn of its own. The call is finished when
			// that delivery turn has ended.
			const rowsFor = () => readLines<LogRow>(modelLog).filter(r => r.pid === pid);
			const deadline = Date.now() + 300_000;
			while (!rowsFor().some(r => r.kind === "sub-yield") && Date.now() < deadline && proc.exitCode === null) await sleep(200);
			const yielded = rowsFor().find(r => r.kind === "sub-yield");
			if (!yielded) {
				c.error = `call ${k}: no subagent yield in 300 s; requests: ${JSON.stringify(rowsFor().map(r => r.kind))}`;
				break;
			}
			// The delivery is the main session's first request with tools after the yield, whatever its pid: a compaction
			// can take the "PID:" text out of what the model sees.
			const delivery = () => readLines<LogRow>(modelLog).find(r => r.kind === "answer" && !r.sub && (r.tools?.length ?? 0) > 0 && r.t > yielded.t);
			const deliveryEnded = () => {
				const d = delivery();
				return d !== undefined && endTimes.some(t => t > d.t);
			};
			const deliveryDeadline = Date.now() + 120_000;
			while (!deliveryEnded() && Date.now() < deliveryDeadline && proc.exitCode === null) await sleep(200);
			const d = delivery();
			if (d) c.deliveryRequest = { n: d.n, pid: d.pid, t: d.t };
			if (!deliveryEnded()) {
				const after = readLines<LogRow>(modelLog).filter(r => r.t > yielded.t);
				c.error = `call ${k}: the subagent's result was not answered by the main session in 120 s (delivery request ${d ? `n=${d.n}` : "none"}, agent_end after it: no); requests after the yield: ${JSON.stringify(after.map(r => `${r.kind}:${r.pid || "-"}:${r.tools?.length ?? 0}`))}`;
				break;
			}
			c.endedAt = Date.now();
			// Settle: no subagent running (and, for "parked", every finished one parked), seen in a sample.
			const want = (s: Sample) => {
				const subs = subsOf(s);
				if (subs.some(a => a.status === "running")) return false;
				return lifetime === "kept" || subs.every(a => a.status === "parked" || a.status === "aborted");
			};
			const settleDeadline = Date.now() + 60_000;
			let settledAt: number | undefined;
			while (Date.now() < settleDeadline) {
				const s = readLines<Sample>(heapLog).filter(x => x.t > c.endedAt!).at(-1);
				if (s && want(s)) {
					settledAt = s.t;
					break;
				}
				await sleep(500);
			}
			if (settledAt === undefined) {
				c.subs = statusText(readLines<Sample>(heapLog).at(-1));
				c.error = `turn ${k}: subagents not settled in 60 s (${c.subs})`;
				break;
			}
			const sampleDeadline = Date.now() + 30_000;
			let taken: Sample[] = [];
			while (Date.now() < sampleDeadline) {
				taken = readLines<Sample>(heapLog).filter(x => x.t > settledAt!);
				if (taken.length >= 3) break;
				await sleep(500);
			}
			taken = taken.slice(0, 3);
			c.samples = taken.length;
			c.heap = median(taken.map(s => s.heapSize));
			c.extra = median(taken.map(s => s.extraMemorySize));
			c.jsc = median(taken.map(s => s.jscCurrent));
			c.vmRssKb = median(taken.map(s => s.vmRssKb ?? 0));
			c.subs = statusText(taken.at(-1));
			if (taken.length < 3) {
				c.error = `turn ${k}: only ${taken.length} samples after settling`;
				break;
			}
		}
	} catch (e) {
		res.error = String(e).slice(0, 400);
	} finally {
		proc.kill("SIGTERM");
		const killer = setTimeout(() => proc.kill("SIGKILL"), 20_000);
		await proc.exited;
		clearTimeout(killer);
		await stdoutDone.catch(() => {});
		stub.kill();
		await stub.exited;
	}
	for (const file of walkJsonl(h.home)) {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (!line.includes('"type":"session_init"') || !line.includes('"spawnSpec"')) continue;
			res.sessionInits++;
			if (line.includes(schemaText)) res.initsNamingSchema++;
		}
	}
	res.stderrTail = (await stderrText).slice(-600);
	console.log(
		`${variant} ${schemaArg} ${lifetime} run ${run}: before ${MB(res.before)} MB; ` +
			res.calls
				.map(c => `after call ${c.call}: heap ${MB(c.heap)} MB, extra ${MB(c.extra)} MB, jsc ${MB(c.jsc)} MB, VmRSS ${MB((c.vmRssKb ?? 0) * 1024)} MB, subagents ${c.subs}${c.error ? `, ERROR ${c.error}` : ""}`)
				.join("; ") +
			`; start records ${res.sessionInits} (naming the schema ${res.initsNamingSchema})${res.error ? `; ERROR ${res.error}` : ""}`,
	);
	if (res.error || res.calls.some(c => c.error)) console.log(`    stderr: ${(res.stderrTail ?? "").replace(/\s+/g, " ")}`);
	// Times in seconds from the first prompt: each call's prompt, its delivery request (number, pid), and every agent_end.
	const t0 = res.calls[0]?.sentAt ?? 0;
	const sec = (t: number | undefined) => (t === undefined ? "?" : ((t - t0) / 1000).toFixed(1));
	console.log(
		`    times (s): ${res.calls.map(c => `call ${c.call} sent ${sec(c.sentAt)}, delivery n=${c.deliveryRequest?.n ?? "-"} pid=${c.deliveryRequest?.pid || "-"} at ${sec(c.deliveryRequest?.t)}, ended ${sec(c.endedAt)}`).join("; ")}; agent_end at ${res.agentEnds.map(sec).join(", ")}`,
	);
	return res;
}

const results: RunResult[] = [];
for (let run = 1; run <= runs; run++) for (const lifetime of ["kept", "parked"] as const) results.push(await one(lifetime, run));
if (variant !== "published") trees.set("green");

const summary: string[] = [];
let checks = 0;
let failed = 0;
const check = (ok: boolean, what: string) => {
	checks++;
	if (!ok) failed++;
	summary.push(`${ok ? "ok  " : "FAIL"} ${what}`);
};
summary.push(
	`${variant} (${variant === "published" ? "published binary" : `source sha256 ${trees.shas[variant]}`}), schema ${schemaArg} ${schemaText.length} bytes, compaction ${compaction}`,
);
for (const lifetime of ["kept", "parked"] as const) {
	const rs = results.filter(r => r.lifetime === lifetime);
	for (let k = 1; k <= calls; k++) {
		const cs = rs.map(r => r.calls.find(c => c.call === k)).filter((c): c is CallResult => c !== undefined && !c.error && c.heap !== undefined);
		summary.push(
			`${lifetime} after call ${k}: heap ${cs.map(c => MB(c.heap)).join(" / ")} MB (median ${MB(median(cs.map(c => c.heap ?? 0)))}), ` +
				`extra median ${MB(median(cs.map(c => c.extra ?? 0)))} MB, VmRSS median ${MB(median(cs.map(c => (c.vmRssKb ?? 0) * 1024)))} MB; subagents ${[...new Set(cs.map(c => c.subs))].join(" | ")}`,
		);
	}
	summary.push(`${lifetime} before any call: heap median ${MB(median(rs.map(r => r.before ?? 0)))} MB`);
	const complete = rs.filter(r => !r.error && r.calls.length === calls && r.calls.every(c => !c.error));
	check(complete.length === rs.length && rs.length > 0, `${lifetime}: every run finished ${calls} calls and was measured after each (${complete.length} of ${rs.length})`);
	check(
		complete.every(r => r.calls.at(-1)?.subs.includes(`${calls} ${lifetime === "kept" ? "idle" : "parked"}`)),
		`${lifetime}: after the last call the session shows ${calls} ${lifetime === "kept" ? "idle" : "parked"} subagents (${[...new Set(complete.map(r => r.calls.at(-1)?.subs))].join(" | ")})`,
	);
	check(
		complete.every(r => r.initsNamingSchema === calls),
		`${lifetime}: each run's ${calls} start records carry the schema (${complete.map(r => `${r.initsNamingSchema}/${r.sessionInits}`).join(", ")})`,
	);
}
writeFileSync(path.join(dir, "results.json"), JSON.stringify({ variant, schemaBytes: schemaText.length, shas: trees.shas, results }, null, 1));
summary.push(`${checks - failed} of ${checks} checks pass`);
writeFileSync(path.join(dir, "summary.txt"), `${summary.join("\n")}\n`);
console.log(summary.join("\n"));
process.exit(failed > 0 || checks === 0 ? 1 : 0);
