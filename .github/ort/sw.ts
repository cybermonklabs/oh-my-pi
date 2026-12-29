// sw.ts <name> <slow|stall>: the real `omp --mode rpc` with sessions in PostgreSQL (OMP_SESSION_STORAGE=sql), whose
// connection goes through a TCP proxy in this process. Per switch kind (new: /new, resume: /resume, fork: /fork):
//   A starts, writes a session T ("PID:t1"), starts session S (/new) and has one turn in it ("PID:p1").
//   slow:  the proxy holds each answer of the database DELAY_MS (default 1500) from here on; A has the turn "PID:p2
//          KEEP-<kind>" and, as soon as its prompt_result comes, switches. B, a second omp at the same database with
//          no proxy, then opens S (switch_session) and has the turn "PID:b1 SECOND-<kind>". The proxy passes again; A
//          and B stop. The rows that hold each text are read straight from the database.
//   stall: the proxy passes nothing any more, in either way (a database that never answers); A has the turn "PID:p2
//          STALL-<kind>" and switches. The time to each answer is measured, up to CAP_S (default 120) s each.
// Env: PG_URL (straight to the database), CMD_<NAME> (JSON argv of omp, else TREE_<NAME>'s cli.ts via bun), RUNS.
import { mkdirSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { SQL } from "bun";
import { Run, sleep, TREES } from "./lib";

const [name, scenario] = process.argv.slice(2);
const cmd: string[] | undefined = process.env[`CMD_${name.toUpperCase()}`]
	? JSON.parse(process.env[`CMD_${name.toUpperCase()}`]!)
	: TREES[name]
		? ["bun", path.join(TREES[name], "packages/coding-agent/src/cli.ts")]
		: undefined;
if (!cmd || !["slow", "stall"].includes(scenario)) throw new Error("usage: sw.ts <name> <slow|stall>");
const PG_URL = process.env.PG_URL!;
const DELAY_MS = Number(process.env.DELAY_MS ?? 1500);
const CAP_MS = Number(process.env.CAP_S ?? 120) * 1000;
const run = new Run(`sw-${name}-${scenario}`);
const kinds = (process.env.KINDS ?? (scenario === "slow" ? "new,resume,fork,new-bash,resume-bash,fork-bash" : "new,resume,fork")).split(",");
const rows: any[] = [];

// ---- the proxy: pass, delay (answers of the database held), or stall (nothing passes) ----
type Mode = { kind: "pass" } | { kind: "delay"; ms: number } | { kind: "stall" };
let mode: Mode = { kind: "pass" };
let unstall = Promise.withResolvers<void>();
function setMode(next: Mode) {
	mode = next;
	if (next.kind !== "stall") {
		unstall.resolve();
		unstall = Promise.withResolvers<void>();
	}
}
const pgPort = Number(new URL(PG_URL).port || 5432);
const proxy = net.createServer(client => {
	const upstream = net.connect(pgPort, "127.0.0.1");
	const chains = { up: Promise.resolve(), down: Promise.resolve() };
	const pass = (dir: "up" | "down", to: net.Socket, chunk: Buffer) => {
		chains[dir] = chains[dir].then(async () => {
			while (mode.kind === "stall") await unstall.promise;
			if (dir === "down" && mode.kind === "delay") await sleep(mode.ms);
			if (!to.destroyed) to.write(chunk);
		});
	};
	client.on("data", c => pass("up", upstream, Buffer.from(c)));
	upstream.on("data", c => pass("down", client, Buffer.from(c)));
	client.on("close", () => upstream.destroy());
	upstream.on("close", () => client.destroy());
	client.on("error", () => {});
	upstream.on("error", () => {});
});
await new Promise<void>(res => proxy.listen(0, "127.0.0.1", res));
const proxyPort = (proxy.address() as net.AddressInfo).port;
const viaProxy = (() => {
	const u = new URL(PG_URL);
	u.port = String(proxyPort);
	return u.toString();
})();

// ---- the model stub ----
const stubLog = path.join(run.dir, "model.jsonl");
writeFileSync(stubLog, "");
const stub = Bun.spawn(["bun", path.join(import.meta.dir, "rl-model.ts")], { env: { PATH: process.env.PATH!, MODEL_LOG: stubLog }, stdout: "pipe", stderr: "inherit" });
const stubReader = (stub.stdout as ReadableStream<Uint8Array>).getReader();
const stubPort = Number(new TextDecoder().decode((await stubReader.read()).value).trim());
stubReader.releaseLock();

// ---- one omp in RPC mode ----
class Rpc {
	proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	frames: any[] = [];
	stderr = "";
	#n = 0;
	#waiters: [(f: any) => boolean, (f: any) => void][] = [];
	constructor(
		public label: string,
		home: string,
		ws: string,
		dsnFile: string,
	) {
		this.proc = Bun.spawn([...cmd!, "--mode", "rpc", "--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--model", "stub/a"], {
			cwd: ws,
			env: { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: path.join(home, "tmp"), TERM: "dumb", PI_CODING_AGENT_DIR: path.join(home, "agent"), OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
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
					try {
						const f = JSON.parse(line);
						f._t = Date.now();
						this.frames.push(f);
						for (let k = this.#waiters.length - 1; k >= 0; k--)
							if (this.#waiters[k][0](f)) {
								this.#waiters[k][1](f);
								this.#waiters.splice(k, 1);
							}
					} catch {}
				}
			}
		})();
	}
	wait(pred: (f: any) => boolean, ms: number): Promise<any> {
		return new Promise(res => {
			this.#waiters.push([pred, res]);
			setTimeout(() => res(undefined), ms);
		});
	}
	send(o: Record<string, unknown>): string {
		const id = `${this.label}${++this.#n}`;
		this.proc.stdin.write(`${JSON.stringify({ id, ...o })}\n`);
		void this.proc.stdin.flush();
		return id;
	}
	/** Sends a command; its response frame (undefined after `ms`) and the time it took. */
	async call(o: Record<string, unknown>, ms = CAP_MS): Promise<{ f: any; tookS: number }> {
		const t0 = Date.now();
		const id = this.send(o);
		const f = await this.wait(x => x.type === "response" && x.id === id, ms);
		return { f, tookS: Math.round((Date.now() - t0) / 100) / 10 };
	}
	async prompt(text: string, ms = CAP_MS): Promise<{ f: any; tookS: number }> {
		const t0 = Date.now();
		const id = this.send({ type: "prompt", message: text });
		const f = await this.wait(x => x.type === "prompt_result" && x.id === id, ms);
		return { f, tookS: Math.round((Date.now() - t0) / 100) / 10 };
	}
	async state(): Promise<any> {
		return (await this.call({ type: "get_state" }, 30_000)).f?.data;
	}
	async stop(ms = 20_000) {
		this.proc.stdin.end();
		const t = setTimeout(() => this.proc.kill("SIGKILL"), ms);
		const code = await this.proc.exited;
		clearTimeout(t);
		return code;
	}
	notices(): string[] {
		return this.frames
			.filter(f => /notice|warning|error|persistence|session_changed|open.elsewhere/i.test(f.type ?? "") || f.type === "extension_error")
			.map(f => JSON.stringify(f).slice(0, 400));
	}
}

const brief = (r: { f: any; tookS: number }) => (r.f ? { tookS: r.tookS, type: r.f.type, success: r.f.success, status: r.f.status, data: r.f.data, error: r.f.error } : { tookS: r.tookS, answer: "none" });

/** Every stored row (path) whose text holds `needle`, over every table of the store with a path and a content. */
async function rowsHolding(db: SQL, needles: string[]): Promise<Record<string, string[]>> {
	const tables: { table_name: string }[] = await db`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'content' AND table_name IN (SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'path')`;
	const out: Record<string, string[]> = {};
	for (const needle of needles) {
		const hits = new Set<string>();
		for (const { table_name } of tables) {
			const found: { path: string }[] = await db.unsafe(`SELECT DISTINCT path FROM ${table_name} WHERE position($1 in content) > 0`, [needle]);
			for (const r of found) hits.add(r.path);
		}
		out[needle] = [...hits].sort();
	}
	return out;
}

const db = new SQL(PG_URL);
for (const kind of kinds) {
	const dir = run.sub(`${scenario}-${kind}`);
	const home = path.join(dir, "home");
	const ws = path.join(dir, "ws");
	mkdirSync(path.join(home, "agent"), { recursive: true });
	mkdirSync(path.join(home, "tmp"), { recursive: true });
	mkdirSync(ws, { recursive: true });
	writeFileSync(
		path.join(home, "agent", "models.yml"),
		`providers:\n  stub:\n    baseUrl: http://127.0.0.1:${stubPort}\n    auth: none\n    api: anthropic-messages\n    models:\n      - id: a\n        name: a\n        contextWindow: 200000\n        maxTokens: 1000\n        reasoning: false\n`,
	);
	writeFileSync(path.join(home, "agent", "config.yml"), "providers:\n  cacheWarming: off\n");
	const dsnProxy = path.join(dir, "dsn-proxy");
	const dsnDirect = path.join(dir, "dsn-direct");
	writeFileSync(dsnProxy, viaProxy);
	writeFileSync(dsnDirect, PG_URL);
	setMode({ kind: "pass" });
	const row: any = { name, scenario, kind, steps: {} };
	const A = new Rpc("a", home, ws, dsnProxy);
	let B: Rpc | undefined;
	try {
		row.steps.t1 = brief(await A.prompt("PID:t1 the session T"));
		const T = (await A.state())?.sessionFile;
		row.steps.newS = brief(await A.call({ type: "new_session" }));
		row.steps.p1 = brief(await A.prompt("PID:p1 first turn of S"));
		const st = await A.state();
		const S = st?.sessionFile;
		row.T = T;
		row.S = S;
		const base = kind.replace(/-bash$/, "");
		const withBash = kind.endsWith("-bash");
		const keep = `${scenario === "slow" ? "KEEP" : "STALL"}-${kind}-${name}`;
		const bashMark = `BASH-${kind}-${name}`;
		setMode(scenario === "slow" ? { kind: "delay", ms: DELAY_MS } : { kind: "stall" });
		const tSwitch0 = Date.now();
		row.steps.p2 = brief(await A.prompt(`PID:p2 ${keep}`, scenario === "stall" ? 60_000 : CAP_MS));
		const sw = base === "new" ? { type: "new_session" } : base === "resume" ? { type: "switch_session", sessionPath: T } : { type: "fork" };
		const swId = A.send(sw);
		// `-bash`: a shell command the user started just after the switch (RPC runs `bash` beside other commands);
		// its output is a write that comes while the switch runs.
		const bashP = withBash ? A.call({ type: "bash", command: `sleep 2; echo ${bashMark}` }) : undefined;
		const swF = await A.wait(x => x.type === "response" && x.id === swId, CAP_MS);
		row.steps.switch = swF ? { tookS: Math.round((swF._t - tSwitch0) / 100) / 10, success: swF.success, data: swF.data, error: swF.error } : { answer: `none in ${CAP_MS / 1000} s` };
		row.switchEndedAfterS = Math.round((Date.now() - tSwitch0) / 100) / 10;
		if (bashP) row.steps.bash = brief(await bashP);
		row.afterSwitch = await A.state().catch(() => undefined);
		if (scenario === "slow") {
			B = new Rpc("b", home, ws, dsnDirect);
			row.steps.bOpen = brief(await B.call({ type: "switch_session", sessionPath: S }));
			const bState = await B.state();
			row.bSession = { file: bState?.sessionFile, id: bState?.sessionId };
			row.steps.b1 = brief(await B.prompt(`PID:b1 SECOND-${kind}-${name}`));
			setMode({ kind: "pass" });
			await sleep(5000);
			row.aState = { file: (await A.state().catch(() => undefined))?.sessionFile };
			row.aExit = await A.stop();
			row.bExit = await B.stop();
			row.holding = await rowsHolding(db, [keep, "served by a for p2", bashMark, `SECOND-${kind}-${name}`, "PID:p1 first turn"]);
		} else {
			// Let it go on: does the switch end once the database answers again?
			setMode({ kind: "pass" });
			const late = swF ?? (await A.wait(x => x.type === "response" && x.id === swId, 15_000));
			row.switchAfterPass = late ? { atS: Math.round((late._t - tSwitch0) / 100) / 10, success: late.success, error: late.error } : "none 15 s after the database answered again";
			row.aExit = await A.stop(5000);
			row.holding = await rowsHolding(db, [keep]);
		}
	} catch (e) {
		row.driverError = String(e);
	} finally {
		setMode({ kind: "pass" });
		if (A.proc.exitCode === null) A.proc.kill("SIGKILL");
		if (B && B.proc.exitCode === null) B.proc.kill("SIGKILL");
		row.aNotices = A.notices();
		row.bNotices = B?.notices();
		row.aStderr = A.stderr.slice(-2000);
		row.bStderr = B?.stderr.slice(-2000);
		rows.push(row);
		writeFileSync(path.join(run.dir, "rows.json"), JSON.stringify(rows, null, 1));
		console.log(`     ${scenario}-${kind}: ${JSON.stringify({ S: row.S, T: row.T, steps: row.steps, switchEndedAfterS: row.switchEndedAfterS, bSession: row.bSession, holding: row.holding, driverError: row.driverError }).slice(0, 3000)}`);
	}
}
stub.kill();
proxy.close();
run.check(rows.length > 0, "at least one switch ran", rows.map(r => r.kind));
run.check(rows.every(r => !r.driverError && r.S), "every run reached its switch with a session S", rows.map(r => [r.kind, r.driverError ?? "ok", r.S ?? "no S"]));
run.end(`sw on ${name} (${scenario})`);
