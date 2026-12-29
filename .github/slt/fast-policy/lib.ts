// lib.ts: the fast-policy lane's driver of the real `omp --mode rpc`. Every program gets its own HOME and agent
// directory, a clean environment and the scripted model of model.ts on 127.0.0.1.
// OMP_CMD (JSON array) is the program: [bun, <tree>/packages/coding-agent/src/cli.ts] or [<published omp>].
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";

export const OMP_CMD: string[] = JSON.parse(process.env.OMP_CMD ?? "[]");
export const TREE = process.env.TREE_LABEL ?? "unknown";
export const RUNS = process.env.RUNS ?? "/tmp/runs";
if (OMP_CMD.length === 0) throw new Error("OMP_CMD is not set");

export const sleep = (ms: number) => Bun.sleep(ms);

export class Checks {
	n = 0;
	failed = 0;
	rows: unknown[] = [];
	constructor(public file: string) {}
	check(ok: boolean, what: string, detail?: unknown) {
		this.n++;
		if (!ok) this.failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail === undefined ? "" : `  ${JSON.stringify(detail)?.slice(0, 1200)}`}`);
	}
	row(value: unknown) {
		this.rows.push(value);
		writeFileSync(this.file, JSON.stringify(this.rows, null, 1));
	}
	end(label: string): never {
		if (this.n === 0) console.log("UNKNOWN: no check ran");
		console.log(`${label}: ${this.n - this.failed} of ${this.n} checks pass`);
		process.exit(this.failed > 0 || this.n === 0 ? 1 : 0);
	}
}

export class Stub {
	proc!: Bun.Subprocess;
	port = 0;
	constructor(
		public log: string,
		public env: Record<string, string> = {},
	) {
		writeFileSync(log, "");
	}
	async start(): Promise<this> {
		this.proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "model.ts")], {
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", MODEL_LOG: this.log, ...this.env },
			stdout: "pipe",
			stderr: "inherit",
		});
		const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
		this.port = Number(new TextDecoder().decode((await reader.read()).value).trim());
		reader.releaseLock();
		return this;
	}
	calls(): any[] {
		return readFileSync(this.log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
	}
	stop() {
		this.proc.kill();
	}
}

export interface StubModel {
	provider: "fireworks" | "stub";
	id: string;
}

/** A HOME with an agent directory: models.yml with the two providers on the stub, config.yml, and agent files. */
export function makeHome(dir: string, port: number, config: string, agents: Record<string, string> = {}): string {
	const h = path.join(dir, "home");
	const agent = path.join(h, "agent");
	mkdirSync(path.join(agent, "agents"), { recursive: true });
	mkdirSync(path.join(h, "tmp"), { recursive: true });
	const row = (id: string) =>
		`      - id: ${id}\n        name: ${id}\n        reasoning: false\n        contextWindow: 200000\n        maxTokens: 1000\n        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }\n`;
	writeFileSync(
		path.join(agent, "models.yml"),
		[
			"providers:",
			"  fireworks:",
			`    baseUrl: http://127.0.0.1:${port}/fw/v1`,
			"    auth: none",
			"    api: openai-completions",
			"    models:",
			row("kimi-k3-fast") + row("kimi-k3"),
			"  stub:",
			`    baseUrl: http://127.0.0.1:${port}/stub/v1`,
			"    auth: none",
			"    api: openai-completions",
			"    models:",
			row("main") + row("mini"),
		].join("\n"),
	);
	writeFileSync(path.join(agent, "config.yml"), `providers:\n  cacheWarming: off\n${config}`);
	for (const [name, text] of Object.entries(agents)) writeFileSync(path.join(agent, "agents", `${name}.md`), text);
	return h;
}

export type Answer = { kind: string; status?: string; sessionSettled?: boolean; error?: unknown };

/** One `omp --mode rpc` process. */
export class Rpc {
	proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	frames: any[] = [];
	#waiters: [(f: any) => boolean, (f: any) => void][] = [];
	#n = 0;
	stderrFile: string;
	constructor(
		public home: string,
		public cwd: string,
		args: string[],
		label: string,
	) {
		this.stderrFile = path.join(path.dirname(home), `${label}.stderr.txt`);
		writeFileSync(this.stderrFile, "");
		this.proc = Bun.spawn(
			[...OMP_CMD, "--mode", "rpc", "--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--no-title", "--no-context-files", ...args],
			{
				cwd,
				env: {
					HOME: home,
					PATH: "/usr/local/bin:/usr/bin:/bin",
					TMPDIR: path.join(home, "tmp"),
					TERM: "dumb",
					PI_CODING_AGENT_DIR: path.join(home, "agent"),
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		void (async () => {
			const dec = new TextDecoder();
			let buf = "";
			for await (const c of this.proc.stdout) {
				buf += dec.decode(c, { stream: true });
				for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 1);
					let f: any;
					try {
						f = JSON.parse(line);
					} catch {
						continue;
					}
					f._t = Date.now();
					this.frames.push(f);
					for (let k = this.#waiters.length - 1; k >= 0; k--)
						if (this.#waiters[k][0](f)) {
							this.#waiters[k][1](f);
							this.#waiters.splice(k, 1);
						}
				}
			}
		})();
		void (async () => {
			const dec = new TextDecoder();
			for await (const c of this.proc.stderr) appendFileSync(this.stderrFile, dec.decode(c));
		})();
	}
	#wait(pred: (f: any) => boolean, ms: number): Promise<any> {
		const hit = this.frames.find(pred);
		if (hit) return Promise.resolve(hit);
		const { promise, resolve } = Promise.withResolvers<any>();
		this.#waiters.push([pred, resolve]);
		setTimeout(() => resolve(undefined), ms);
		return promise;
	}
	send(o: object) {
		this.proc.stdin.write(`${JSON.stringify(o)}\n`);
		void this.proc.stdin.flush();
	}
	/** A prompt; waits for its `prompt_result`, and for `session_settled` when that says the session is not settled. */
	async prompt(text: string, ms = 240_000): Promise<Answer> {
		const id = `p${++this.#n}`;
		const from = this.frames.length;
		this.send({ id, type: "prompt", message: text });
		const f = await this.#wait(x => x.type === "prompt_result" && x.id === id, ms);
		if (!f) return { kind: "no answer" };
		if (f.sessionSettled === false) {
			await this.#wait(x => x.type === "session_settled" && this.frames.indexOf(x) >= from, ms);
		}
		return { kind: f.status === "error" ? "error" : "ok", status: f.status, sessionSettled: f.sessionSettled, error: f.error };
	}
	async stop(): Promise<number | null> {
		this.proc.stdin.end();
		const t = setTimeout(() => this.proc.kill("SIGKILL"), 20_000);
		const code = await this.proc.exited;
		clearTimeout(t);
		return code;
	}
	dump(file: string) {
		writeFileSync(file, this.frames.map(f => JSON.stringify(f).slice(0, 2000)).join("\n"));
	}
}

/** Every `.jsonl` file under `dir`. */
export function jsonlFiles(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		if (!existsSync(d)) return;
		for (const name of readdirSync(d)) {
			const full = path.join(d, name);
			if (statSync(full).isDirectory()) walk(full);
			else if (name.endsWith(".jsonl")) out.push(full);
		}
	};
	walk(dir);
	return out;
}

export const records = (file: string): any[] =>
	readFileSync(file, "utf8")
		.split("\n")
		.filter(l => l.trim())
		.flatMap(l => {
			try {
				return [JSON.parse(l)];
			} catch {
				return [];
			}
		});
