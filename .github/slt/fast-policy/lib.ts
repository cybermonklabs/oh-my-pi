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

/** The default agent directory under `home`; PI_CODING_AGENT_DIR names it too, so every build reads the same one. */
export const agentDir = (home: string) => path.join(home, ".omp", "agent");

/** The clean environment of every program of a case. */
export const ompEnv = (home: string): Record<string, string> => ({
	HOME: home,
	PATH: "/usr/local/bin:/usr/bin:/bin",
	TMPDIR: path.join(home, "tmp"),
	TERM: "dumb",
	PI_CODING_AGENT_DIR: agentDir(home),
});

/**
 * A HOME with an agent directory: models.yml with the providers `fireworks` and `stub` on the stub (with `anthropic`,
 * also the built-in Anthropic provider's URL), config.yml, and agent files.
 */
export function makeHome(
	dir: string,
	port: number,
	config: string,
	agents: Record<string, string> = {},
	options: { anthropic?: boolean } = {},
): string {
	const h = path.join(dir, "home");
	const agent = agentDir(h);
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
			...(options.anthropic ? ["  anthropic:", `    baseUrl: http://127.0.0.1:${port}/anthropic`, ""] : []),
		].join("\n"),
	);
	writeFileSync(path.join(agent, "config.yml"), `providers:\n  cacheWarming: off\n${config}`);
	for (const [name, text] of Object.entries(agents)) writeFileSync(path.join(agent, "agents", `${name}.md`), text);
	return h;
}

/** `omp auth import <file>` with the case's environment: the stored credentials of every later program. */
export async function importCredentials(home: string, file: string): Promise<{ code: number; output: string }> {
	const proc = Bun.spawn([...OMP_CMD, "auth", "import", file], { cwd: home, env: ompEnv(home), stdout: "pipe", stderr: "pipe" });
	const [o, e, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, output: (o + e).slice(-1500) };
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
				env: ompEnv(home),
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
	/** Frames from index `from` whose JSON holds `needle`. */
	framesWith(needle: string, from = 0): string[] {
		return this.frames
			.slice(from)
			.map(f => JSON.stringify(f))
			.filter(s => s.includes(needle))
			.map(s => s.slice(0, 600));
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

/** The subagent transcripts under `home`: the files whose `session_init` holds a spawn spec. */
export function subagentFiles(home: string): string[] {
	return jsonlFiles(home).filter(f => records(f).some(r => r.type === "session_init" && r.spawnSpec));
}

/** Rewrites each `session_init` line of `file` through `edit`, as a writer of the session store does. */
export function editSpawnSpecs(file: string, edit: (spec: any) => void): number {
	let changed = 0;
	const lines = readFileSync(file, "utf8")
		.split("\n")
		.map(line => {
			if (!line.trim()) return line;
			const r = JSON.parse(line);
			if (r.type !== "session_init" || !r.spawnSpec || typeof r.spawnSpec !== "object") return line;
			edit(r.spawnSpec);
			changed++;
			return JSON.stringify(r);
		});
	writeFileSync(file, lines.join("\n"));
	return changed;
}

/** The workspace roots of a transcript's header. */
export const headerRoots = (file: string): unknown => records(file).find(r => r.type === "session")?.additionalDirectories;

/** `alpha` / `beta` for this lane's extra workspace folders. */
export const shortRoots = (roots: unknown) =>
	Array.isArray(roots) ? roots.map(r => /extra-(alpha|beta)/.exec(String(r))?.[1] ?? String(r)) : roots;

export type SpecState = "healthy" | "damaged" | "missing";

/** Leaves the stored policy part as it is, gives it a shape no spawn writes, or removes it. */
export function damage(file: string, state: SpecState): number {
	if (state === "damaged") return editSpawnSpecs(file, spec => (spec.policy.taskDepth = "x"));
	if (state === "missing") return editSpawnSpecs(file, spec => delete spec.policy);
	return 0;
}
