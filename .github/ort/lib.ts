// My own driver of the real `omp acp` over stdio. Every program gets a new HOME and a clean environment.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";

export const LIMIT = 4 * 1024 * 1024;
export const TREES: Record<string, string> = {
	branch: "/work/acp-repairs/tester3-acp.ptOI", // 24575b170921 (third round: the ACP repairs)
	acp: "/work/acp-repairs/tester3-acp.ptOI",
	limit: "/work/acp-repairs/tester3-limit.3zBm", // 6b0266566c65 (third round: the transport limit)
	edc: "/work/acp-repairs/tester3-edc.Y9Et", // edc410730964 (second round head, a control)
	merged: "/work/acp-repairs/tree-merged", // the author's merge of both (read only)
	base: "/work/acp-repairs/tester3-base.SC1x", // f428c3e6cc0b
	line: "/work/acp-repairs/tree-line",
	main: "/work/acp-repairs/tree-main",
};
// TREE_<NAME>=<dir> in the environment adds or replaces a tree (the fourth round's trees have random names).
for (const [k, v] of Object.entries(process.env)) if (k.startsWith("TREE_") && v) TREES[k.slice(5).toLowerCase()] = v;

/** The command that starts omp from `tree`: a source tree through bun, or a built `omp` binary (a file) as it is. */
export function ompArgv(tree: string, bunArgs: string[] = []): string[] {
	return statSync(tree).isFile() ? [tree] : ["bun", ...bunArgs, path.join(tree, "packages/coding-agent/src/cli.ts")];
}

export class Run {
	dir: string;
	checks = 0;
	failed = 0;
	constructor(name: string) {
		this.dir = mkdtempSync(path.join(process.env.RUNS ?? "/work/acp-repairs/tester-scratch.E4tZ/runs", `${name}-`));
	}
	sub(name: string): string {
		const full = path.join(this.dir, name);
		mkdirSync(full, { recursive: true });
		return full;
	}
	check(ok: boolean, what: string, detail?: unknown) {
		this.checks++;
		if (!ok) this.failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail === undefined ? "" : `  ${JSON.stringify(detail)?.slice(0, 900)}`}`);
	}
	note(what: string, detail?: unknown) {
		console.log(`     ${what}${detail === undefined ? "" : `  ${JSON.stringify(detail)?.slice(0, 1500)}`}`);
	}
	end(label: string): never {
		if (this.checks === 0) console.log("UNKNOWN: no check ran");
		console.log(`${label}: ${this.checks - this.failed} of ${this.checks} checks pass; ${this.dir}`);
		process.exit(this.failed > 0 || this.checks === 0 ? 1 : 0);
	}
}

export class Model {
	port = 0;
	proc!: Bun.Subprocess;
	log: string;
	constructor(run: Run) {
		this.log = path.join(run.dir, "model.jsonl");
		writeFileSync(this.log, "");
	}
	async start() {
		this.proc = Bun.spawn(["bun", path.join(import.meta.dir, "model.ts")], {
			env: { PATH: process.env.PATH!, MODEL_LOG: this.log },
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
	id: string;
	contextWindow?: number;
}

/** A HOME with an agent directory: a stub provider on the scripted model, and `config` appended to config.yml. */
export function makeHome(run: Run, name: string, port: number, config = "", models: StubModel[] = [{ id: "a" }]): string {
	const h = run.sub(name);
	const agent = path.join(h, "agent");
	mkdirSync(agent, { recursive: true });
	const list = models
		.map(
			m =>
				`      - id: ${m.id}\n        name: Stub ${m.id}\n        contextWindow: ${m.contextWindow ?? 200000}\n        maxTokens: 1000\n        cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }\n`,
		)
		.join("");
	writeFileSync(
		path.join(agent, "models.yml"),
		`providers:\n  stub:\n    baseUrl: http://127.0.0.1:${port}/v1\n    auth: none\n    api: openai-completions\n    models:\n${list}`,
	);
	writeFileSync(path.join(agent, "config.yml"), config.includes("retry:") ? config : `retry:\n  maxRetries: 1\n  baseDelayMs: 50\n${config}`);
	return h;
}

export interface Line {
	bytes: number; // with its newline
	msg: any;
	t?: number; // when it was read (ms since the epoch)
}

export class Omp {
	proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	#next = 1;
	#pending = new Map<number, (m: any) => void>();
	lines: Line[] = [];
	unparsed: { bytes: number; head: string }[] = [];
	stderr = "";
	fsWrites: { path: string; bytes: number }[] = [];
	permissions: any[] = [];
	terminals: { id: string; bytes: number; done: Promise<{ output: string; code: number }> }[] = [];
	exited = false;
	constructor(
		public tree: string,
		public home: string,
		public cwd: string,
		args: string[] = [],
		extra: { bunArgs?: string[]; env?: Record<string, string> } = {},
	) {
		const model = args.includes("--model") ? [] : ["--model", "stub/a"];
		this.proc = Bun.spawn(
			[...ompArgv(tree, extra.bunArgs), "acp", "--no-extensions", "--no-skills", "--no-rules", "--no-lsp", ...model, ...args],
			{
				cwd,
				env: {
					HOME: home,
					PATH: "/usr/local/bin:/usr/bin:/bin",
					TMPDIR: path.join(home, "tmp"),
					TERM: "dumb",
					PI_CODING_AGENT_DIR: path.join(home, "agent"),
					...extra.env,
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		mkdirSync(path.join(home, "tmp"), { recursive: true });
		void this.#read();
		void new Response(this.proc.stderr).text().then(t => (this.stderr = t));
	}
	async #read() {
		let chunks: Uint8Array[] = [];
		for await (const chunk of this.proc.stdout as unknown as AsyncIterable<Uint8Array>) {
			let from = 0;
			for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
				chunks.push(chunk.subarray(from, at));
				const line = Buffer.concat(chunks);
				chunks = [];
				from = at + 1;
				this.#line(line, line.byteLength + 1);
			}
			chunks.push(chunk.slice(from));
		}
		const rest = Buffer.concat(chunks);
		if (rest.byteLength > 0) this.#line(rest, rest.byteLength);
		this.exited = true;
		for (const settle of this.#pending.values()) settle({ error: { message: "THE PROGRAM ENDED" } });
	}
	#line(line: Buffer, bytes: number) {
		let msg: any;
		try {
			msg = JSON.parse(line.toString("utf8"));
		} catch {
			this.unparsed.push({ bytes, head: line.subarray(0, 120).toString() });
			return;
		}
		this.lines.push({ bytes, msg, t: Date.now() });
		if (msg.method && msg.id !== undefined) void this.#answer(msg);
		else if (msg.id !== undefined) {
			this.#pending.get(msg.id)?.(msg);
			this.#pending.delete(msg.id);
		}
	}
	async #answer(msg: any) {
		let result: unknown = {};
		try {
			if (msg.method === "session/request_permission") {
				this.permissions.push(msg.params);
				const allow = msg.params.options.find((o: any) => o.kind.startsWith("allow")) ?? msg.params.options[0];
				result = { outcome: { outcome: "selected", optionId: allow.optionId } };
			} else if (msg.method === "fs/write_text_file") {
				this.fsWrites.push({ path: msg.params.path, bytes: Buffer.byteLength(msg.params.content) });
				writeFileSync(msg.params.path, msg.params.content);
			} else if (msg.method === "fs/read_text_file") {
				let text = existsSync(msg.params.path) ? readFileSync(msg.params.path, "utf8") : "";
				if (msg.params.line || msg.params.limit) {
					const all = text.split("\n");
					const from = Math.max(0, (msg.params.line ?? 1) - 1);
					text = all.slice(from, msg.params.limit ? from + msg.params.limit : undefined).join("\n");
				}
				result = { content: text };
			} else if (msg.method === "terminal/create") {
				const p = msg.params;
				const tid = `term${this.terminals.length + 1}`;
				const proc = Bun.spawn([p.command, ...(p.args ?? [])], { cwd: p.cwd ?? this.cwd, stdout: "pipe", stderr: "pipe" });
				const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(([o, e, code]) => ({ output: o + e, code }));
				this.terminals.push({ id: tid, bytes: Buffer.byteLength(JSON.stringify(p)), done });
				result = { terminalId: tid };
			} else if (msg.method === "terminal/output" || msg.method === "terminal/wait_for_exit") {
				const t = this.terminals.find(x => x.id === msg.params.terminalId);
				const r = await t!.done;
				result = msg.method === "terminal/output" ? { output: r.output, truncated: false, exitStatus: { exitCode: r.code, signal: null } } : { exitCode: r.code, signal: null };
			} else if (msg.method === "terminal/release" || msg.method === "terminal/kill") {
				result = {};
			} else {
				this.#send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not served by the test client" } });
				return;
			}
		} catch (error) {
			this.#send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(error) } });
			return;
		}
		this.#send({ jsonrpc: "2.0", id: msg.id, result });
	}
	#send(value: unknown) {
		this.proc.stdin.write(`${JSON.stringify(value)}\n`);
		void this.proc.stdin.flush();
	}
	call(method: string, params: unknown, ms = 180_000): Promise<any> {
		const id = this.#next++;
		const { promise, resolve } = Promise.withResolvers<any>();
		this.#pending.set(id, resolve);
		this.#send({ jsonrpc: "2.0", id, method, params });
		const timer = setTimeout(() => resolve({ error: { message: `NO ANSWER IN ${ms} ms` } }), ms);
		return promise.finally(() => clearTimeout(timer));
	}
	init(caps: Record<string, unknown> = {}) {
		return this.call("initialize", { protocolVersion: 1, clientCapabilities: caps });
	}
	async newSession(cwd = this.cwd, mcpServers: unknown[] = []): Promise<string> {
		const made = await this.call("session/new", { cwd, mcpServers });
		if (made.error) throw new Error(`session/new: ${JSON.stringify(made.error)} stderr: ${this.stderr.slice(-500)}`);
		return made.result.sessionId;
	}
	prompt(sessionId: string, text: string, ms?: number) {
		return this.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, ms);
	}
	/** `session/cancel` is a notification: no answer; the pending `session/prompt` answers `cancelled`. */
	cancel(sessionId: string) {
		this.#send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}
	/** Lines from index `from`: how many, the longest (bytes with newline), and how many are over the limit. */
	stats(from = 0) {
		const lines = this.lines.slice(from);
		let longest: Line | undefined;
		for (const l of lines) if (!longest || l.bytes > longest.bytes) longest = l;
		const overList = lines.filter(l => l.bytes > LIMIT).concat(this.unparsed.filter(u => u.bytes > LIMIT) as any);
		return {
			lines: lines.length,
			longest: longest?.bytes ?? 0,
			longestKind: longest ? (longest.msg.method ?? (longest.msg.error ? "error-response" : "response")) + (longest.msg.params?.update?.sessionUpdate ? `/${longest.msg.params.update.sessionUpdate}` : "") : undefined,
			over: overList.length,
			unparsed: this.unparsed.length,
		};
	}
	updates(from = 0): any[] {
		return this.lines.slice(from).map(l => l.msg.params?.update).filter(Boolean);
	}
	/** Every line the client read: its bytes with the newline, what it was, and the cut list where one was sent. */
	dump(file: string) {
		const rows = this.lines.map(({ bytes, msg }) => {
			const u = msg.params?.update;
			const tc = msg.params?.toolCall;
			return JSON.stringify({
				bytes,
				id: msg.id,
				method: msg.method,
				update: u?.sessionUpdate,
				toolCallId: u?.toolCallId ?? tc?.toolCallId,
				status: u?.status,
				error: msg.error ? { code: msg.error.code, message: String(msg.error.message).slice(0, 200) } : undefined,
				wireTruncated: u?._meta?.["omp/wireTruncated"] ?? tc?._meta?.["omp/wireTruncated"] ?? msg.error?.data?._meta?.["omp/wireTruncated"],
			});
		});
		writeFileSync(file, `${rows.join("\n")}\n${this.unparsed.map(u => JSON.stringify({ unparsed: u })).join("\n")}`);
	}
	async stop(dumpTo?: string) {
		this.proc.stdin.end();
		const timer = setTimeout(() => this.proc.kill("SIGKILL"), 20_000);
		await this.proc.exited;
		clearTimeout(timer);
		if (dumpTo) this.dump(dumpTo);
	}
}

export const sleep = (ms: number) => Bun.sleep(ms);
