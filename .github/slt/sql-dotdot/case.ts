// case.ts <label> <variant> [N]: the real `omp --mode rpc` with sessions in a private SQLite file
// (OMP_SESSION_STORAGE=sql, a DSN file of its own), a scripted model on 127.0.0.1, its own HOME and agent dir.
//   variant none|sib|up (the `..` case):
//     1. omp #1: a new session A; the model calls `task` once: subagent ASub (transcript <A stem>/ASub.jsonl).
//     2. seed.ts writes session B, a copy of A, at a key per variant (see seed.ts): with sib and up it has `..`.
//     3. omp #2 opens B by that key (--resume); the model calls `task`: subagent BSub, which the program stores
//        under B's key as spelled (<B stem>/BSub.jsonl).
//     4. omp #3 resumes A; the model calls `read` on each of READS, one call per request; the results are logged.
//   variant scale (the time of a listing): steps 1 and 4, with N other sessions seeded between them (seed.ts scale);
//     READS is history:// six times.
//   variant upscale: as up, with N other sessions seeded before B; READS is history:// three times, then
//     history://BSub (what a `..` key does to the index of a store that holds other projects' sessions).
// Env: OMP_CMD (JSON argv of the program), SEED_TREE (tree whose SqlSessionStorage seeds), RUNS (output root).
// Output: $RUNS/<label>-<variant>[-N]-<random>/ with rpc-*.jsonl, model.jsonl, keys-*.txt, result.json; a summary
// line per read on stdout.
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const [label, variant, nArg] = process.argv.slice(2);
const cmd = JSON.parse(process.env.OMP_CMD!) as string[];
const scale = variant === "scale";
const upscale = variant === "upscale";
const N = Number(nArg ?? 0);
const READS = scale
	? Array.from({ length: 6 }, () => "history://")
	: upscale
		? ["history://", "history://", "history://", "history://BSub"]
		: ["history://", "history://BSub", "history://ASub", "agent://ASub", "history://"];
const runsRoot = process.env.RUNS!;
mkdirSync(runsRoot, { recursive: true });
const dir = mkdtempSync(path.join(runsRoot, `${label}-${variant}${scale || upscale ? `-${N}` : ""}-`));
const home = path.join(dir, "home");
const agentDir = path.join(home, "agent");
const ws = path.join(dir, "ws");
for (const d of [agentDir, path.join(home, "tmp"), ws]) mkdirSync(d, { recursive: true });
const db = path.join(dir, "sessions.db");
const dsnFile = path.join(dir, "dsn");
writeFileSync(dsnFile, `sqlite://${db}`);
const out: Record<string, unknown> = { label, variant, N: scale || upscale ? N : undefined, cmd: cmd.map(a => path.basename(a)), steps: {} };
const steps = out.steps as Record<string, unknown>;
const save = () => writeFileSync(path.join(dir, "result.json"), JSON.stringify(out, null, 1));
const sleep = (ms: number) => Bun.sleep(ms);

// ---- the scripted model ----
const modelLog = path.join(dir, "model.jsonl");
writeFileSync(modelLog, "");
const stub = Bun.spawn(["bun", path.join(import.meta.dir, "model.ts")], {
	env: { PATH: process.env.PATH!, MODEL_LOG: modelLog, TOOLS_DUMP: path.join(dir, "tools.json") },
	stdout: "pipe",
	stderr: "inherit",
});
const stubReader = stub.stdout.getReader();
const port = Number(new TextDecoder().decode((await stubReader.read()).value).trim());
stubReader.releaseLock();
writeFileSync(
	path.join(agentDir, "models.yml"),
	`providers:\n  stub:\n    baseUrl: http://127.0.0.1:${port}\n    auth: none\n    api: anthropic-messages\n    models:\n      - id: a\n        name: a\n        contextWindow: 200000\n        maxTokens: 1000\n        reasoning: false\n`,
);
writeFileSync(path.join(agentDir, "config.yml"), "providers:\n  cacheWarming: off\n");

interface Frame {
	type?: string;
	id?: string;
	success?: boolean;
	data?: { sessionFile?: string } & Record<string, unknown>;
	error?: unknown;
	_t: number;
	[key: string]: unknown;
}

class Rpc {
	proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	frames: Frame[] = [];
	stderr = "";
	#n = 0;
	#waiters: [(f: Frame) => boolean, (f: Frame | undefined) => void][] = [];
	constructor(
		public name: string,
		extra: string[],
	) {
		const argv = [...cmd, "--mode", "rpc", "--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--model", "stub/a", ...extra];
		this.proc = Bun.spawn(argv, {
			cwd: ws,
			env: {
				HOME: home,
				PATH: "/usr/local/bin:/usr/bin:/bin",
				TMPDIR: path.join(home, "tmp"),
				TERM: "dumb",
				PI_CODING_AGENT_DIR: agentDir,
				OMP_SESSION_STORAGE: "sql",
				OMP_SESSION_SQL_DSN_FILE: dsnFile,
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		void new Response(this.proc.stderr).text().then(t => (this.stderr = t));
		void (async () => {
			const dec = new TextDecoder();
			let buf = "";
			for await (const c of this.proc.stdout) {
				buf += dec.decode(c, { stream: true });
				for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 1);
					let f: Frame;
					try {
						f = { ...(JSON.parse(line) as object), _t: Date.now() };
					} catch {
						continue;
					}
					this.frames.push(f);
					for (let k = this.#waiters.length - 1; k >= 0; k--) {
						if (this.#waiters[k][0](f)) {
							this.#waiters[k][1](f);
							this.#waiters.splice(k, 1);
						}
					}
				}
			}
		})();
	}
	wait(pred: (f: Frame) => boolean, ms: number): Promise<Frame | undefined> {
		const { promise, resolve } = Promise.withResolvers<Frame | undefined>();
		this.#waiters.push([pred, resolve]);
		setTimeout(() => resolve(undefined), ms);
		return promise;
	}
	send(o: Record<string, unknown>): string {
		const id = `${this.name}-${++this.#n}`;
		this.proc.stdin.write(`${JSON.stringify({ id, ...o })}\n`);
		void this.proc.stdin.flush();
		return id;
	}
	async call(o: Record<string, unknown>, ms = 60_000): Promise<Frame | undefined> {
		const id = this.send(o);
		return this.wait(f => f.type === "response" && f.id === id, ms);
	}
	async prompt(text: string, ms = 300_000): Promise<{ frame?: Frame; tookMs: number }> {
		const t0 = Date.now();
		const id = this.send({ type: "prompt", message: text });
		const frame = await this.wait(f => f.type === "prompt_result" && f.id === id, ms);
		return { frame, tookMs: Date.now() - t0 };
	}
	async sessionFile(): Promise<string | undefined> {
		return (await this.call({ type: "get_state" }, 30_000))?.data?.sessionFile;
	}
	async stop(ms = 30_000): Promise<number | null> {
		this.proc.stdin.end();
		const t = setTimeout(() => this.proc.kill("SIGKILL"), ms);
		const code = await this.proc.exited;
		clearTimeout(t);
		writeFileSync(path.join(dir, `rpc-${this.name}.jsonl`), this.frames.map(f => JSON.stringify(f)).join("\n"));
		writeFileSync(path.join(dir, `stderr-${this.name}.txt`), this.stderr);
		return code;
	}
}

/** Every stored path, read straight from the database file (read-only); null while the file cannot be read. */
function storedKeys(): string[] | null {
	try {
		const sqlite = new Database(db, { readonly: true });
		try {
			return (sqlite.query("SELECT path FROM omp_session_files ORDER BY path").all() as { path: string }[]).map(r => r.path);
		} finally {
			sqlite.close();
		}
	} catch {
		return null;
	}
}

interface ModelLine {
	t: number;
	kind: string;
	pid: string;
	input?: { path?: string };
	resultsInTurn: number;
	turnResults?: { isError: boolean; chars: number; rows: number; text: string }[];
}
const modelLines = (): ModelLine[] =>
	readFileSync(modelLog, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as ModelLine);

/** Waits until the model served the subagent `<name>T` and its transcript key is stored, then a little more. */
async function waitForSubagent(name: string, ms = 120_000): Promise<{ served: boolean; key?: string }> {
	const until = Date.now() + ms;
	for (;;) {
		const served = modelLines().some(l => l.pid === `${name}T` && l.kind === "answer");
		const key = storedKeys()?.find(k => k.endsWith(`/${name}.jsonl`));
		if (served && key) {
			await sleep(4000);
			return { served, key };
		}
		if (Date.now() > until) return { served, key };
		await sleep(500);
	}
}

const brief = (f: Frame | undefined) => (f ? { type: f.type, success: f.success, error: f.error } : "no answer");

/** The `read` tool executions omp reported (start and end frames, at any nesting), once per call, in order. */
function readExecutions(frames: Frame[]): { url?: string; ms?: number; isError?: boolean }[] {
	const starts = new Map<string, { t: number; url?: string }>();
	const done = new Map<string, { url?: string; ms?: number; isError?: boolean }>();
	const visit = (o: unknown, t: number): void => {
		if (!o || typeof o !== "object") return;
		const r = o as Record<string, unknown>;
		const id = String(r.toolCallId);
		if (r.type === "tool_execution_start" && r.toolName === "read") {
			if (!starts.has(id)) starts.set(id, { t, url: (r.args as { path?: string } | undefined)?.path });
			return;
		}
		if (r.type === "tool_execution_end" && r.toolName === "read") {
			const s = starts.get(id);
			if (!done.has(id)) done.set(id, { url: s?.url, ms: s ? t - s.t : undefined, isError: r.isError === true });
			return;
		}
		for (const v of Object.values(r)) if (v && typeof v === "object") visit(v, t);
	};
	for (const f of frames) visit(f, f._t);
	return [...done.values()];
}

let exitCode = 0;
try {
	// 1. session A with subagent ASub
	const one = new Rpc("p1", []);
	steps.p1Prompt = brief((await one.prompt("PID:a1 SUB=ASub start one subagent")).frame);
	steps.p1Sub = await waitForSubagent("ASub");
	const A = await one.sessionFile();
	steps.p1Exit = await one.stop();
	out.A = A;
	if (!A) throw new Error("omp #1 named no session file");
	writeFileSync(path.join(dir, "keys-1.txt"), (storedKeys() ?? ["UNREADABLE"]).join("\n"));

	// 2. seed: other sessions (scale, upscale), then B (every variant but scale)
	const seedEnv = { PATH: process.env.PATH!, HOME: home, SEED_TREE: process.env.SEED_TREE! };
	const runSeed = (args: string[]): string => {
		const seed = Bun.spawnSync(["bun", path.join(import.meta.dir, "seed.ts"), ...args], { env: seedEnv, stdout: "pipe", stderr: "pipe" });
		const text = seed.stdout.toString();
		steps[`seed-${args[0]}`] = { exit: seed.exitCode, out: text.trim().slice(0, 2000), err: seed.stderr.toString().slice(-2000) };
		if (seed.exitCode !== 0) throw new Error(`seed ${args[0]} failed`);
		return text;
	};
	if (scale || upscale) runSeed(["scale", db, A, String(N)]);

	if (!scale) {
		const B = /^KEY (.+)$/m.exec(runSeed(["dotdot", db, A, upscale ? "up" : variant]))?.[1];
		out.B = B;
		if (!B) throw new Error("seed named no key");
		// 3. omp #2 opens B by its stored key; its subagent BSub
		const two = new Rpc("p2", ["--resume", B]);
		out.p2SessionFileAtStart = await two.sessionFile();
		steps.p2Prompt = brief((await two.prompt("PID:b1 SUB=BSub start one subagent")).frame);
		steps.p2Sub = await waitForSubagent("BSub");
		out.p2SessionFile = await two.sessionFile();
		steps.p2Exit = await two.stop();
	}
	const keys = storedKeys() ?? [];
	writeFileSync(path.join(dir, "keys-2.txt"), keys.join("\n"));
	out.keyCount = keys.length;
	out.keysWithDotDot = keys.filter(k => k.split("/").includes(".."));

	// 4. omp #3 resumes A and reads
	const three = new Rpc("p3", ["--resume", A]);
	out.p3SessionFileAtStart = await three.sessionFile();
	const p3 = await three.prompt(`PID:a2 READS=${READS.join("|")} read them`);
	steps.p3Prompt = { ...brief(p3.frame), tookMs: p3.tookMs };
	await sleep(1000);
	const execs = readExecutions(three.frames);
	steps.p3Exit = await three.stop();

	// The read results as the model received them: the turn's last request carries every tool result of the turn.
	const lines = modelLines().filter(l => l.pid === "a2");
	const calls = lines.filter(l => l.kind === "tool:read");
	const last = lines.reduce<ModelLine | undefined>((a, l) => (!a || l.resultsInTurn >= a.resultsInTurn ? l : a), undefined);
	const reads: Record<string, unknown>[] = calls.map((call, k) => {
		const result = last?.turnResults?.[k];
		const next = lines.find(l => l.resultsInTurn === k + 1);
		const text = result?.text ?? "";
		const rows = text
			.split("\n")
			.map(line => /^(?:\d+:)?\| ([^|]+?) \| ([^|]+?) \|/.exec(line))
			.filter((m): m is RegExpExecArray => m !== null && m[1] !== "id")
			.map(m => `${m[1]}:${m[2]}`);
		return {
			url: call.input?.path,
			got: result ? (result.isError ? "ERROR" : "OK") : "NO RESULT",
			scopeError: /SessionIndexScopeError|has not loaded/.test(text),
			rowCount: result?.rows,
			chars: result?.chars,
			rows: rows.slice(0, 40),
			ms: execs[k]?.ms,
			execUrl: execs[k]?.url,
			execError: execs[k]?.isError,
			modelGapMs: next ? next.t - call.t : undefined,
			text: text.slice(0, 4000),
		};
	});
	out.reads = reads;
	for (const r of reads) {
		console.log(
			`READ ${label} ${variant}${scale || upscale ? `-${N}` : ""} ${r.url}: ${r.got}${r.scopeError ? " (SessionIndexScopeError)" : ""} ms=${r.ms ?? "?"} gap=${r.modelGapMs ?? "?"} chars=${r.chars ?? "?"} rows(${r.rowCount ?? "?"})=${JSON.stringify(r.rows)} first=${JSON.stringify(String(r.text).split("\n").slice(0, 2).join(" / ").slice(0, 300))}`,
		);
	}
	if (reads.length !== READS.length) {
		console.log(`UNKNOWN ${label} ${variant}: ${reads.length} of ${READS.length} reads seen`);
		exitCode = 2;
	}
} catch (e) {
	out.driverError = String(e);
	console.log(`DRIVER ERROR ${label} ${variant}: ${String(e)}`);
	exitCode = 3;
} finally {
	stub.kill();
	save();
	console.log(`STEPS ${label} ${variant}: ${JSON.stringify({ A: out.A, B: out.B, p2: out.p2SessionFile, keyCount: out.keyCount, dotdot: out.keysWithDotDot, steps }).slice(0, 4000)}`);
}
process.exit(exitCode);
