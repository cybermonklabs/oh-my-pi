// h147.ts <tree> <published omp or ""> <commit> <src> <rounds> <schemaMB>
// H147 (f0f80cd8e61c): a subagent's start record (session_init.spawnSpec) held three parsed copies of one output schema.
// Real `omp --mode rpc`, per variant (green, red, published), interleaved over the rounds on one runner: the scripted
// model (model.ts) answers the prompt with one `task` call whose outputSchema is a <schemaMB> MB JSON schema (3,000
// properties per 30 MB, each with a 10,000-character description), then holds the subagent's first request open.
// While it is held (the start record is in memory), the measuring extension (heap-ext.ts) samples the live memory
// after a full collection every 2 s; the driver also reads the process's VmRSS each second. Subagents run on the main
// thread (task.workerThreads: 0), so its heap holds the subagent's session. After the samples the program is
// stopped, and the subagent's session file is read: its session_init line, the size of that line, and whether the
// schema of the tools, the prompt, the wake and the record's own outputSchema are each the schema the call sent.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { freshHome, median, ompEnv, sha256, Trees, type Variant } from "./lib";

const [tree, published, commit, src, roundsArg, mbArg, compactionArg] = process.argv.slice(2);
if (!tree || !commit || !src) throw new Error("usage: h147.ts <tree> <published> <commit> <src> <rounds> <schemaMB> [compaction-off]");
const rounds = Number(roundsArg ?? 3);
const schemaMb = Number(mbArg ?? 30);
// "compaction-off" sets `compaction.enabled: false` (the main session of e02821018319 compacts after a call with this
// schema, run 52449033773); the results go to h147-compaction-off.
const compactionOff = compactionArg === "compaction-off";
const RUNS = process.env.RUNS ?? "/tmp/runs";
const dir = path.join(RUNS, compactionOff ? "h147-compaction-off" : "h147");
mkdirSync(dir, { recursive: true });
const trees = new Trees(tree, published ?? "", commit, src.split(/\s+/).filter(Boolean), dir);

// ─── the schema ─────────────────────────────────────────────────────────────
let seed = 4711;
const letters = "abcdefghijklmnopqrstuvwxyz";
const word = (n: number) => {
	let s = "";
	for (let i = 0; i < n; i++) {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		s += letters[seed % 26];
	}
	return s;
};
const properties: Record<string, { type: string; description: string }> = {};
const count = Math.round(schemaMb * 100);
for (let i = 0; i < count; i++) properties[`p${String(i).padStart(5, "0")}`] = { type: "string", description: word(10_000) };
const schema = { type: "object", properties, additionalProperties: true };
const schemaText = JSON.stringify(schema);
const schemaFile = path.join(dir, "schema.json");
writeFileSync(schemaFile, schemaText);
console.log(`SCHEMA ${count} properties, ${schemaText.length} bytes, sha256 ${sha256(schemaText)}`);
// Measuring nothing is not a pass: these fail the run.
const HELD_SAMPLES = 4;

interface Sample {
	t: number;
	gcMs: number;
	mainThread: boolean;
	heapSize: number;
	extraMemorySize: number;
	objectCount: number;
	jscCurrent: number;
	rss: number;
}
interface LogRow {
	t: number;
	kind: string;
	bodyBytes?: number;
	sysLen?: number;
	form?: string;
	taskKeys?: string[];
	tools?: string[];
}
interface InitCheck {
	file: string;
	lineBytes: number;
	toolsSchemaSame: boolean;
	promptSchemaSame: boolean;
	wakeSchemaSame: boolean;
	topSchemaSame: boolean;
	/** How many times the schema text occurs in the line. */
	schemaCopiesInLine: number;
	/** The line's size with the run's own tag (`r<round><variant>`, which differs in length per variant) replaced by
	 * a fixed marker: the size that must be equal between trees. */
	untaggedBytes: number;
	/** How many times the run tag occurs in the line. */
	tagCount: number;
	processLocal?: unknown;
}
interface RunResult {
	variant: Variant;
	round: number;
	srcSha: string;
	taskForm?: string;
	subAt?: number;
	subBodyBytes?: number;
	before?: Sample;
	held: Sample[];
	rssHeldKb: number[];
	init?: InitCheck;
	inits: number;
	error?: string;
	stderrTail?: string;
}

const MB = (n: number | undefined) => (n === undefined ? "?" : (n / 1048576).toFixed(1));
/** The JSON lines of a log another process appends to; a line still being written is skipped. */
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

interface StoredSpec {
	tools?: { outputSchema?: unknown };
	prompt?: { outputSchema?: unknown };
	wake?: { outputSchema?: unknown };
	processLocal?: unknown;
}

/** The subagents' session_init records under `home`; each is also written to `<dumpPrefix>-<i>.json` with every copy of
 * the schema text replaced by "<SCHEMA>", so two trees' records can be compared field by field. `tag` is the run's own
 * tag, which the task text carries. */
function readInits(home: string, dumpPrefix: string, tag: string): InitCheck[] {
	const found: InitCheck[] = [];
	for (const file of walkJsonl(home)) {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (!line.includes('"type":"session_init"') || !line.includes('"spawnSpec"')) continue;
			const init = JSON.parse(line) as { outputSchema?: unknown; spawnSpec?: StoredSpec };
			const spec = init.spawnSpec ?? {};
			const same = (v: unknown) => v !== undefined && JSON.stringify(v) === schemaText;
			const pieces = line.split(schemaText);
			writeFileSync(`${dumpPrefix}-${found.length}.json`, pieces.join('"<SCHEMA>"'));
			found.push({
				file: path.relative(home, file),
				lineBytes: Buffer.byteLength(line),
				toolsSchemaSame: same(spec.tools?.outputSchema),
				promptSchemaSame: same(spec.prompt?.outputSchema),
				wakeSchemaSame: same(spec.wake?.outputSchema),
				topSchemaSame: same(init.outputSchema),
				schemaCopiesInLine: pieces.length - 1,
				untaggedBytes: Buffer.byteLength(line.split(tag).join("<RUN>")),
				tagCount: line.split(tag).length - 1,
				processLocal: spec.processLocal,
			});
		}
	}
	return found;
}

async function one(variant: Variant, round: number): Promise<RunResult> {
	const { argv, srcSha } = trees.argv(variant);
	const base = path.join(dir, "run");
	const modelLog = path.join(dir, compactionOff ? `model-${variant}-r${round}.jsonl` : "model.jsonl");
	writeFileSync(modelLog, "");
	const stub = Bun.spawn([process.execPath, path.join(import.meta.dir, "model.ts")], {
		env: { PATH: "/usr/bin:/bin", MODEL_LOG: modelLog, SCHEMA_FILE: schemaFile },
		stdout: "pipe",
		stderr: "inherit",
	});
	const reader = (stub.stdout as ReadableStream<Uint8Array>).getReader();
	const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
	reader.releaseLock();
	const h = freshHome(
		base,
		`providers:\n  stub:\n    baseUrl: http://127.0.0.1:${port}\n    auth: none\n    api: anthropic-messages\n    models:\n      - id: a\n        name: a\n        contextWindow: 200000000\n        maxTokens: 1000\n        reasoning: false\n`,
		`task:\n  workerThreads: 0\n  structured: true\n${compactionOff ? "compaction:\n  enabled: false\n" : ""}`,
	);
	const heapLog = path.join(dir, compactionOff ? `heap-${variant}-r${round}.jsonl` : "heap.jsonl");
	writeFileSync(heapLog, "");
	const res: RunResult = { variant, round, srcSha, held: [], rssHeldKb: [], inits: 0 };
	const proc = Bun.spawn(
		[...argv, "--mode", "rpc", "--no-skills", "--no-rules", "--no-lsp", "--model", "stub/a", "-e", path.join(import.meta.dir, "heap-ext.ts")],
		{ cwd: h.ws, env: ompEnv(h, { HEAP_LOG: heapLog }), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const stderrText = new Response(proc.stderr).text();
	void new Response(proc.stdout).text();
	const rss: { t: number; kb: number }[] = [];
	const rssTimer = setInterval(() => {
		try {
			const kb = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${proc.pid}/status`, "utf8"))?.[1];
			if (kb) rss.push({ t: Date.now(), kb: Number(kb) });
		} catch {}
	}, 1000);
	try {
		proc.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: `PID:r${round}${variant} TASKCALL start the probe` })}\n`);
		void proc.stdin.flush();
		const deadline = Date.now() + 300_000;
		let rows: LogRow[] = [];
		while (Date.now() < deadline) {
			rows = readLines<LogRow>(modelLog);
			if (rows.some(r => r.kind === "sub-held") || proc.exitCode !== null) break;
			await Bun.sleep(500);
		}
		const call = rows.find(r => r.kind === "task-call");
		const sub = rows.find(r => r.kind === "sub-held");
		res.taskForm = call?.form;
		if (!sub) throw new Error(`no subagent request in 300 s; requests: ${JSON.stringify(rows.map(r => r.kind))}`);
		res.subAt = sub.t;
		res.subBodyBytes = sub.bodyBytes;
		const heldFrom = sub.t + 3000;
		while (Date.now() < sub.t + 60_000) {
			if (readLines<Sample>(heapLog).filter(s => s.t >= heldFrom).length >= HELD_SAMPLES) break;
			await Bun.sleep(500);
		}
		const samples = readLines<Sample>(heapLog);
		res.before = samples.filter(s => call && s.t < call.t).at(-1);
		res.held = samples.filter(s => s.t >= heldFrom);
		res.rssHeldKb = rss.filter(r => r.t >= heldFrom).map(r => r.kb);
		if (res.held.length < HELD_SAMPLES) throw new Error(`only ${res.held.length} heap samples while held (${samples.length} in all)`);
	} catch (e) {
		res.error = String(e).slice(0, 400);
	} finally {
		clearInterval(rssTimer);
		proc.kill("SIGTERM");
		const killer = setTimeout(() => proc.kill("SIGKILL"), 20_000);
		await proc.exited;
		clearTimeout(killer);
		stub.kill();
		await stub.exited;
	}
	const inits = readInits(h.home, path.join(dir, `init-${variant}-r${round}`), `PID:r${round}${variant}`);
	res.inits = inits.length;
	res.init = inits[0];
	res.stderrTail = (await stderrText).slice(-600);
	const med = (k: "extraMemorySize" | "heapSize" | "jscCurrent" | "rss") => median(res.held.map(s => s[k]));
	console.log(
		`${variant} round ${round}: form ${res.taskForm}, sub body ${MB(res.subBodyBytes)} MB, held samples ${res.held.length} (main thread ${res.held.every(s => s.mainThread)}), ` +
			`extra ${MB(med("extraMemorySize"))} MB, heap ${MB(med("heapSize"))} MB, jsc current ${MB(med("jscCurrent"))} MB, rss ${MB(med("rss"))} MB, ` +
			`driver VmRSS ${MB((median(res.rssHeldKb) ?? 0) * 1024)} MB; before task: extra ${MB(res.before?.extraMemorySize)} MB, jsc ${MB(res.before?.jscCurrent)} MB; ` +
			`session_init lines ${res.inits}: ${res.init ? JSON.stringify(res.init) : "none"}${res.error ? `; ERROR ${res.error}` : ""}`,
	);
	if (res.error) console.log(`    stderr: ${res.stderrTail.replace(/\s+/g, " ")}`);
	return res;
}

const results: RunResult[] = [];
for (const variant of trees.variants()) await one(variant, 0); // unmeasured: bun's transpiled-source cache
for (let round = 1; round <= rounds; round++) for (const variant of trees.variants()) results.push(await one(variant, round));
trees.set("green");

const summary: string[] = [];
let checks = 0;
let failed = 0;
const check = (ok: boolean, what: string) => {
	checks++;
	if (!ok) failed++;
	summary.push(`${ok ? "ok  " : "FAIL"} ${what}`);
};
const by = (v: Variant) => results.filter(r => r.variant === v && !r.error);
const medOf = (v: Variant, k: "extraMemorySize" | "jscCurrent" | "heapSize") => median(by(v).map(r => median(r.held.map(s => s[k])) ?? 0));
for (const v of trees.variants()) {
	const rs = results.filter(r => r.variant === v);
	summary.push(
		`${v}: measured ${by(v).length} of ${rs.length}; per run jsc current (MB) ${by(v)
			.map(r => MB(median(r.held.map(s => s.jscCurrent))))
			.join(" / ")}; extra (MB) ${by(v)
			.map(r => MB(median(r.held.map(s => s.extraMemorySize))))
			.join(" / ")}; heap (MB) ${by(v)
			.map(r => MB(median(r.held.map(s => s.heapSize))))
			.join(" / ")}; VmRSS (MB) ${by(v)
			.map(r => MB((median(r.rssHeldKb) ?? 0) * 1024))
			.join(" / ")}; session_init line bytes ${[...new Set(rs.map(r => r.init?.lineBytes))].join(",")}, without the run tag ${[...new Set(rs.map(r => r.init?.untaggedBytes))].join(",")}, run tag count ${[...new Set(rs.map(r => r.init?.tagCount))].join(",")}`,
	);
}
for (const v of ["green", "red"] as const) {
	const rs = results.filter(r => r.variant === v);
	check(by(v).length === rs.length && rs.length > 0, `${v}: every run measured while the subagent was held (${by(v).length} of ${rs.length})`);
	check(
		rs.every(r => r.init?.toolsSchemaSame && r.init.promptSchemaSame && r.init.wakeSchemaSame && r.init.topSchemaSame),
		`${v}: the stored record names the sent schema for tools, prompt, wake and outputSchema (${rs.filter(r => r.init?.toolsSchemaSame && r.init.promptSchemaSame && r.init.wakeSchemaSame && r.init.topSchemaSame).length} of ${rs.length})`,
	);
}
// The run tag (PID:r<round><variant>) is the only text that differs by design; "red" is two characters shorter than
// "green", so the sizes are compared with the tag replaced by one marker.
const ofTrees = results.filter(r => r.variant !== "published");
const lineSizes = new Set(ofTrees.map(r => r.init?.untaggedBytes));
const tagCounts = new Set(ofTrees.map(r => r.init?.tagCount));
check(
	lineSizes.size === 1 && !lineSizes.has(undefined) && tagCounts.size === 1 && !tagCounts.has(0),
	`green and red write session_init lines of one size without the run tag (${[...lineSizes].join(",")}; tag count ${[...tagCounts].join(",")})`,
);
const gExtra = medOf("green", "jscCurrent");
const rExtra = medOf("red", "jscCurrent");
summary.push(
	`median jsc current while held: green ${MB(gExtra)} MB, red ${MB(rExtra)} MB${trees.published ? `, published ${MB(medOf("published", "jscCurrent"))} MB` : ""}; ` +
		`one schema text is ${MB(schemaText.length)} MB`,
);
summary.push(
	`median heap after a full collection while held: ${trees
		.variants()
		.map(v => `${v} ${MB(medOf(v, "heapSize"))} MB`)
		.join(", ")}; red minus green ${MB((medOf("red", "heapSize") ?? 0) - (medOf("green", "heapSize") ?? 0))} MB`,
);
writeFileSync(path.join(dir, "results.json"), JSON.stringify({ trees: trees.shas, schemaBytes: schemaText.length, results }, null, 1));
summary.push(`${checks - failed} of ${checks} checks pass`);
writeFileSync(path.join(dir, "summary.txt"), `${summary.join("\n")}\n`);
console.log(summary.join("\n"));
process.exit(failed > 0 || checks === 0 ? 1 : 0);
