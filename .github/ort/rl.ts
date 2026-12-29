// rl.ts <tree> <acp|rpc> <off|on|zero>   (CASES=name,... picks cases; default: the short suite)
// Drives the real `omp acp` or `omp --mode rpc` against rl-model.ts (Anthropic Messages, models a, b, c).
//   off:  no retry.rateLimitMaxTotalDelayMs (the default);  zero: the setting written as 0;  on: the case's value.
// Writes rows.json: per case, per turn, the answer the client got and every request the stub saw.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Omp, ompArgv, Run, sleep, TREES } from "./lib";

const [treeName, via, setting] = process.argv.slice(2);
const tree = TREES[treeName];
if (!tree || !["acp", "rpc"].includes(via) || !["off", "on", "zero"].includes(setting)) throw new Error("usage: rl.ts <tree> <acp|rpc> <off|on|zero>");
const run = new Run(`rl-${treeName}-${via}-${setting}`);
const only = (process.env.CASES ?? "").split(/[ ,]+/).filter(Boolean);
const rows: any[] = [];
// ORT_EXT=<path>: every omp loads that extension (`-e`); its commands log to <case dir>/ext.jsonl.
const extArgs = process.env.ORT_EXT ? ["-e", process.env.ORT_EXT] : [];

interface Cfg {
	retries?: number; // retry.maxRetries; undefined: omp's default
	maxDelay?: number; // retry.maxDelayMs; undefined: omp's default
	chain?: string[]; // fallback chain of stub/a
	ttl?: number; // prompt cache lifetime (s)
	total: number; // the setting's value when `on`
	defaults?: boolean; // write no retry value but the chain (omp's defaults)
	globalSetting?: string; // the setting in the program's own config.yml, if not the run's (off|on|zero)
}

class Stub {
	proc!: Bun.Subprocess;
	port = 0;
	constructor(public log: string, public toolsDump?: string) {
		writeFileSync(log, "");
	}
	async start() {
		this.proc = Bun.spawn(["bun", path.join(import.meta.dir, "rl-model.ts")], {
			env: { PATH: process.env.PATH!, MODEL_LOG: this.log, ...(this.toolsDump ? { TOOLS_DUMP: this.toolsDump } : {}) },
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

/** Every line of the session files under `dir` that holds `needle`. */
function storedLines(dir: string, needle: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const full = path.join(d, name);
			if (statSync(full).isDirectory()) walk(full);
			else if (name.endsWith(".jsonl")) out.push(...readFileSync(full, "utf8").split("\n").filter(l => l.includes(needle)));
		}
	};
	walk(dir);
	return out;
}

function home(dir: string, port: number, cfg: Cfg, settingOf: string = setting): string {
	const h = path.join(dir, "home");
	const agent = path.join(h, "agent");
	mkdirSync(agent, { recursive: true });
	mkdirSync(path.join(h, "tmp"), { recursive: true });
	const models = ["a", "b", "c"]
		.map(id => `      - id: ${id}\n        name: ${id}\n        contextWindow: 200000\n        maxTokens: 1000\n        reasoning: false\n        promptCache: { short: ${cfg.ttl ?? 300} }\n        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }\n`)
		.join("");
	writeFileSync(path.join(agent, "models.yml"), `providers:\n  stub:\n    baseUrl: http://127.0.0.1:${port}\n    auth: none\n    api: anthropic-messages\n    models:\n${models}`);
	const retry: string[] = [];
	if (!cfg.defaults) {
		if (cfg.retries !== undefined) retry.push(`  maxRetries: ${cfg.retries}`);
		if (cfg.maxDelay !== undefined) retry.push(`  maxDelayMs: ${cfg.maxDelay}`);
	}
	if (settingOf === "on") retry.push(`  rateLimitMaxTotalDelayMs: ${cfg.total}`);
	if (settingOf === "zero") retry.push("  rateLimitMaxTotalDelayMs: 0");
	if (cfg.chain?.length) retry.push(`  fallbackChains:\n    stub/a: [${cfg.chain.map(m => `stub/${m}`).join(", ")}]`);
	writeFileSync(path.join(agent, "config.yml"), `providers:\n  cacheWarming: streaming\n${retry.length ? `retry:\n${retry.join("\n")}\n` : ""}`);
	return h;
}

type Answer = { kind: string; route?: string; stop?: string; code?: string | number; dataCode?: string; retryable?: boolean; httpStatus?: number; retryAtRelS?: number; message?: string; raw?: unknown };

interface Client {
	prompt(text: string, ms?: number, session?: string, settle?: boolean): Promise<Answer>;
	cancel(session?: string): void;
	newSession(): Promise<string>;
	stop(): Promise<void>;
	frames(): any[];
	/** RPC only: sends a command with an id and waits for its `response` frame (undefined after ms). */
	request?(command: object, ms?: number): Promise<any>;
}

function acpAnswer(r: any): Answer {
	if (r.error) {
		const d = r.error.data ?? {};
		const at = typeof d.retryAtMs === "number" ? Math.round((d.retryAtMs - Date.now()) / 100) / 10 : undefined;
		return { kind: "error", code: r.error.code, dataCode: d.code, retryable: d.retryable, httpStatus: d.httpStatus, retryAtRelS: at, message: String(d.message ?? d.details ?? r.error.message ?? "").slice(0, 600), route: d.route, raw: { message: r.error.message, dataKeys: Object.keys(d) } };
	}
	return { kind: r.result?.stopReason === "cancelled" ? "cancelled" : "ok", stop: r.result?.stopReason };
}

async function acpClient(dir: string, h: string): Promise<Client> {
	const ws = path.join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	const omp = new Omp(tree, h, ws, ["--model", "stub/a", ...extArgs], { env: { ORT_EXT_LOG: path.join(dir, "ext.jsonl") } });
	await omp.init();
	let first: string | undefined;
	return {
		async newSession() {
			const id = await omp.newSession(ws);
			first ??= id;
			return id;
		},
		async prompt(text, ms = 120_000, session) {
			return acpAnswer(await omp.prompt(session ?? first!, text, ms));
		},
		cancel(session) {
			omp.cancel(session ?? first!);
		},
		async stop() {
			await omp.stop();
		},
		frames: () => omp.lines.map(l => ({ ...l.msg, _t: l.t })),
		// for resume
		...({ omp } as object),
	} as Client;
}

async function rpcClient(dir: string, h: string, extraArgs: string[] = []): Promise<Client> {
	const ws = path.join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	const proc = Bun.spawn([...ompArgv(tree), "--mode", "rpc", "--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--model", "stub/a", ...extArgs, ...extraArgs], {
		cwd: ws,
		env: { HOME: h, PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: path.join(h, "tmp"), TERM: "dumb", PI_CODING_AGENT_DIR: path.join(h, "agent"), ORT_EXT_LOG: path.join(dir, "ext.jsonl") },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const frames: any[] = [];
	const waiters: [(f: any) => boolean, (f: any) => void][] = [];
	void (async () => {
		const dec = new TextDecoder();
		let buf = "";
		for await (const c of proc.stdout) {
			buf += dec.decode(c, { stream: true });
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				try {
					const f = JSON.parse(line);
					f._t = Date.now();
					frames.push(f);
					for (let k = waiters.length - 1; k >= 0; k--)
						if (waiters[k][0](f)) {
							waiters[k][1](f);
							waiters.splice(k, 1);
						}
				} catch {}
			}
		}
	})();
	let n = 0;
	let r = 0;
	const send = (o: object) => {
		proc.stdin.write(`${JSON.stringify(o)}\n`);
		void proc.stdin.flush();
	};
	return {
		async newSession() {
			return "rpc";
		},
		async prompt(text, ms = 120_000, _session, settle) {
			const id = `p${++n}`;
			// With `settle`, the turn also waits for `session_settled` when `prompt_result` says the session is not
			// done yet (a background subagent still runs), as an ACP prompt does.
			const settled = settle
				? new Promise<any>(res => {
						waiters.push([x => x.type === "session_settled", res]);
						setTimeout(() => res(undefined), ms);
					})
				: undefined;
			send({ id, type: "prompt", message: text });
			const f = await new Promise<any>(res => {
				waiters.push([x => x.type === "prompt_result" && x.id === id, res]);
				setTimeout(() => res(undefined), ms);
			});
			if (settled && f && f.sessionSettled === false) await settled;
			if (!f) return { kind: "no answer" };
			const result = { status: f.status, agentInvoked: f.agentInvoked, sessionSettled: f.sessionSettled };
			if (f.status === "aborted") return { kind: "cancelled", stop: "aborted", raw: result };
			if (f.status !== "error") return { kind: "ok", stop: f.status, raw: result };
			const e = f.error ?? {};
			return { kind: "error", dataCode: e.code, route: e.route, retryable: e.retryable, httpStatus: e.httpStatus, retryAtRelS: typeof e.retryAtMs === "number" ? Math.round((e.retryAtMs - Date.now()) / 100) / 10 : undefined, message: String(e.message ?? "").slice(0, 600), raw: { ...result, keys: Object.keys(e) } };
		},
		cancel() {
			send({ id: `a${++n}`, type: "abort" });
		},
		async request(command, ms = 60_000) {
			const id = `r${++r}`;
			send({ ...command, id });
			return await new Promise<any>(res => {
				waiters.push([x => x.type === "response" && x.id === id, res]);
				setTimeout(() => res(undefined), ms);
			});
		},
		async stop() {
			proc.stdin.end();
			const t = setTimeout(() => proc.kill("SIGKILL"), 15_000);
			await proc.exited;
			clearTimeout(t);
		},
		frames: () => frames,
	};
}

/** The requests the stub saw from `from` to `to` (ms), relative to `from`. */
function window(stub: Stub, from: number, to: number) {
	return stub
		.calls()
		.filter(c => c.t >= from && c.t <= to)
		.map(c => ({ dt: Math.round((c.t - from) / 100) / 10, model: c.model, warm: c.warm, status: c.status, kind: c.kind, stated: c.stated, pid: c.pid, sub: c.sub, hist: c.hist, afterTool: c.afterTool }));
}

/** Waits after each refusal in `reqs` (one session's, non-warm): the gap to its next request. */
function waits(reqs: any[]) {
	const real = reqs.filter(r => !r.warm);
	const gaps: { after: string; stated: number; gapS: number }[] = [];
	for (let i = 0; i + 1 < real.length; i++) {
		if (real[i].status === 429 || real[i].kind === "mid-refuse") gaps.push({ after: real[i].model, stated: real[i].stated, gapS: Math.round((real[i + 1].dt - real[i].dt) * 10) / 10 });
	}
	return { gaps, sumS: Math.round(gaps.reduce((s, g) => s + g.gapS, 0) * 10) / 10 };
}

interface Ctx {
	dir: string;
	stub: Stub;
	h: string;
	client: Client;
	sid: string;
	turns: any[];
	turn(label: string, text: string, opts?: { ms?: number; session?: string; pidOf?: string; cancelAfterMs?: number; settle?: boolean }): Promise<any>;
}

async function withCase(name: string, cfg: Cfg, body: (ctx: Ctx) => Promise<void>, opts: { toolsDump?: boolean; config?: string } = {}) {
	if (only.length && !only.includes(name)) return;
	if (!only.length && (name.startsWith("long-") || name.startsWith("abort-") || name.startsWith("ext-"))) return;
	const dir = run.sub(name);
	const stub = await new Stub(path.join(dir, "model.jsonl"), opts.toolsDump ? path.join(dir, "tools.json") : undefined).start();
	const h = home(dir, stub.port, cfg, cfg.globalSetting ?? setting);
	if (opts.config) writeFileSync(path.join(h, "agent", "config.yml"), `${readFileSync(path.join(h, "agent", "config.yml"), "utf8")}${opts.config}`);
	const client = via === "acp" ? await acpClient(dir, h) : await rpcClient(dir, h);
	const sid = await client.newSession();
	const turns: any[] = [];
	const caseT0 = Date.now();
	const ctx: Ctx = {
		dir,
		stub,
		h,
		client,
		sid,
		turns,
		async turn(label, text, o = {}) {
			const t0 = Date.now();
			const pending = ctx.client.prompt(text, o.ms ?? 120_000, o.session, o.settle);
			if (o.cancelAfterMs !== undefined) {
				await sleep(o.cancelAfterMs);
				ctx.client.cancel(o.session);
			}
			const answer = await pending;
			const t1 = Date.now();
			await sleep(300);
			const pid = /PID:(\w+)/.exec(text)?.[1];
			const all = window(stub, t0, t1 + 250);
			const mine = all.filter(r => r.pid === pid || r.warm);
			const last = mine.filter(r => !r.warm).at(-1);
			// RPC: the session's own retry frames during the turn (auto_retry_start/end), so a wait the session makes is
			// told from one the transport makes.
			const retryEvents =
				via === "rpc"
					? ctx.client
							.frames()
							.filter(f => f._t >= t0 && f._t <= t1 + 250 && /retry/.test(String(f.type)))
							.map(f => ({ type: f.type, dt: Math.round((f._t - t0) / 100) / 10, attempt: f.attempt, delayMs: f.delayMs, success: f.success, finalError: f.finalError }))
					: undefined;
			const row = { label, pid, startS: Math.round((t0 - caseT0) / 100) / 10, tookS: Math.round((t1 - t0) / 100) / 10, answer, requests: all, waits: waits(mine.filter(r => !r.sub)), subWaits: waits(all.filter(r => r.sub)), holds: last?.hist ?? null, retryEvents };
			turns.push(row);
			console.log(`     ${name} ${label}: ${row.tookS} s, ${JSON.stringify({ ...answer, raw: undefined })} | ${all.map(r => `${r.dt}s ${r.sub ? "sub:" : ""}${r.model}${r.warm ? "(warm)" : ""} ${r.status}${r.kind !== "answer" && r.kind !== "refuse" ? ` ${r.kind}` : ""}`).join(" | ")} | waits ${JSON.stringify(row.waits)}`);
			return row;
		},
	};
	try {
		await body(ctx);
	} catch (e) {
		console.log(`     ${name}: DRIVER ERROR ${String(e).slice(0, 400)}`);
		turns.push({ driverError: String(e) });
	} finally {
		await ctx.client.stop().catch(() => {});
		await sleep(500);
		if (name.startsWith("ext-")) {
			// Every frame but the streamed deltas, with its time from the case's start (the turns' `startS` clock).
			const t0 = caseT0;
			const keep = ctx.client.frames().filter(f => f?.type !== "message_update" && f?.params?.update?.sessionUpdate !== "agent_message_chunk");
			writeFileSync(path.join(dir, "frames.jsonl"), keep.map(f => JSON.stringify({ dt: Math.round(((f._t ?? 0) - t0) / 100) / 10, ...f })).join("\n"));
		}
		rows.push({ case: name, via, tree: treeName, setting, cfg, turns, idle: stub.calls().filter(c => c.t > Date.now() - 400).length });
		writeFileSync(path.join(run.dir, "rows.json"), JSON.stringify(rows, null, 1));
		stub.stop();
	}
}

const S = (s: string) => s;

// E1: no chain; a refuses twice with 3 s. The setting (5 s) fits one wait.
await withCase("twice-nochain", { retries: 3, maxDelay: 15000, total: 5000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:2/3"));
	await c.turn("next", S("PID:p3 again"));
});
// E2: chain b, c; a refuses twice with 3 s.
await withCase("twice-chain", { retries: 3, maxDelay: 15000, chain: ["b", "c"], total: 5000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:2/3"));
	await c.turn("next", S("PID:p3 again"));
});
// E3: chain; every model refuses with 3 s, past retry.maxDelayMs (2 s).
await withCase("all-past-max", { retries: 3, maxDelay: 2000, chain: ["b", "c"], total: 3500 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:-1/3,b:-1/3,c:-1/3"));
	await c.turn("next", S("PID:p3 again"));
	await sleep(3500);
	await c.turn("later", S("PID:p4 after the cooling"));
});
// E4: no chain; a refuses every time with 3 s, past retry.maxDelayMs (2 s).
await withCase("one-past-max", { retries: 3, maxDelay: 2000, total: 3500 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:-1/3"));
	await c.turn("next", S("PID:p3 again"));
	await sleep(3500);
	await c.turn("later", S("PID:p4 after the cooling"));
});
// E5: chain; every model refuses with 3 s, within retry.maxDelayMs; the setting fits one wait.
await withCase("long-all-within", { retries: 1, maxDelay: 15000, chain: ["b", "c"], total: 3500 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:-1/3,b:-1/3,c:-1/3"), { ms: 600_000 });
	await c.turn("next", S("PID:p3 again"), { ms: 600_000 });
});
// E6: a tool call between two refusals (3 s each); the setting (5 s) fits one wait, the count restarts after the tool call's answer.
await withCase("tool-between", { retries: 3, maxDelay: 15000, total: 5000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("tool", S("PID:p2 SEQ=r3,t,r3,a"));
	await c.turn("no-tool", S("PID:p3 SEQ=r3,r3,a"));
	await c.turn("next", S("PID:p4 again"));
});
// E7: a refusal in the middle of an answer (3 s); with the setting 5 s it fits, with 2 s (case mid-small) it does not.
await withCase("mid-answer", { retries: 3, maxDelay: 15000, total: 5000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("mid", S("PID:p2 SEQ=m3,a"));
	await c.turn("next", S("PID:p3 again"));
});
await withCase("mid-small", { retries: 3, maxDelay: 15000, total: 2000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("mid", S("PID:p2 SEQ=m3,a"));
	await c.turn("next", S("PID:p3 again"));
});
// E11: the person cancels during a 14 s wait, 3 s in; then the next prompt.
await withCase("cancel-wait", { retries: 3, maxDelay: 15000, total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("cancelled", S("PID:p2 RL=a:1/14"), { cancelAfterMs: 3000 });
	await sleep(1000);
	await c.turn("next", S("PID:p3 RL=a:1/3"));
	await c.turn("after", S("PID:p4 again"));
});
// E12: both limits. (a) retry.maxDelayMs 2 s is the smaller; (b) the setting 5 s is the smaller.
await withCase("both-max-smaller", { retries: 3, maxDelay: 2000, total: 10000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:1/3"));
	await sleep(3500);
	await c.turn("next", S("PID:p3 again"));
});
await withCase("both-total-smaller", { retries: 3, maxDelay: 15000, total: 5000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:3/3"));
	await c.turn("next", S("PID:p3 again"));
});
// E10: two sessions in one program share one cooling model (a cools 14 s); chain b, c. ACP only.
if (via === "acp")
	await withCase("two-sessions", { retries: 3, maxDelay: 15000, chain: ["b", "c"], total: 5000 }, async c => {
		const s1 = c.sid;
		const s2 = await c.client.newSession();
		await c.turn("good-1", S("PID:p1 hello"));
		await c.turn("good-2", S("PID:q1 hello"), { session: s2 });
		const one = c.turn("cool-1", S("PID:p2 COOL=a:14#k1"), { ms: 120_000, session: s1 });
		// 1.5 s, not 1 s: the stub states the cooldown's remainder rounded up, so a gap near 1 s states 13 or 14 s
		// by chance (seen 2026-12-28: line 13 s, port 14 s).
		await sleep(1500);
		const two = c.turn("cool-2", S("PID:q2 second session"), { ms: 120_000, session: s2 });
		await Promise.all([one, two]);
		await c.turn("next-1", S("PID:p3 again"), { session: s1 });
		await c.turn("next-2", S("PID:q3 again"), { session: s2 });
	});
// E8: the session is resumed in a new program while its model cools (a cools 14 s); no chain.
if (via === "acp")
	await withCase("resume-cooling", { retries: 3, maxDelay: 15000, total: 5000 }, async c => {
		await c.turn("good", S("PID:p1 hello"));
		const t0 = Date.now();
		await c.turn("cooling", S("PID:p2 COOL=a:14#k1"), { ms: 120_000 });
		await c.client.stop();
		const ws = path.join(c.dir, "ws");
		const omp2 = new Omp(tree, c.h, ws, ["--model", "stub/a"]);
		await omp2.init();
		const id = c.sid;
		const resumed = await omp2.call("session/resume", { sessionId: id, cwd: ws, mcpServers: [] });
		console.log(`     resume-cooling: resumed ${id} after ${((Date.now() - t0) / 1000).toFixed(1)} s: ${JSON.stringify(resumed.error ?? "ok")}`);
		c.client = {
			newSession: async () => id,
			prompt: async (text, ms = 120_000) => acpAnswer(await omp2.prompt(id, text, ms)),
			cancel: () => omp2.cancel(id),
			stop: () => omp2.stop(),
			frames: () => omp2.lines.map(l => l.msg),
		};
		await c.turn("resumed-cooling", S("PID:p3 after the resume"), { ms: 120_000 });
		const left = 14_000 - (Date.now() - t0) + 1000;
		if (left > 0) await sleep(left);
		await c.turn("after-cooling", S("PID:p4 once it served again"));
	});
// E9: a subagent whose requests are refused twice with 3 s (the task tool's assignment carries the plan).
await withCase(
	"subagent",
	{ retries: 3, maxDelay: 15000, total: 5000 },
	async c => {
		await c.turn("good", S("PID:p1 hello"));
		await c.turn("sub", S(`PID:p2 SUB=s1 SUBRL=a:2/3 ${process.env.SUBARGS ? `SUBARGS=${process.env.SUBARGS}` : ""}`), { ms: 300_000, settle: true });
		await c.turn("next", S("PID:p3 again"));
	},
	{ toolsDump: true },
);
// E9b: the same, but the subagent's stated wait (3 s) is past retry.maxDelayMs (2 s), so the session, not the
// transport, gets the 429 also with the setting off.
await withCase(
	"subagent-past-max",
	{ retries: 3, maxDelay: 2000, total: 5000 },
	async c => {
		await c.turn("good", S("PID:p1 hello"));
		await c.turn("sub", S("PID:p2 SUB=s1 SUBRL=a:1/3"), { ms: 300_000, settle: true });
		await c.turn("next", S("PID:p3 again"));
	},
);
// E9c: the subagent is refused once with 14 s, more than the setting (5 s); the parent itself is never refused.
await withCase(
	"subagent-long-cool",
	{ retries: 3, maxDelay: 15000, total: 5000 },
	async c => {
		await c.turn("good", S("PID:p1 hello"));
		await c.turn("sub", S("PID:p2 SUB=s1 SUBRL=a:1/14"), { ms: 300_000, settle: true });
		await c.turn("next", S("PID:p3 again"), { ms: 120_000 });
		await sleep(15_000);
		await c.turn("later", S("PID:p4 once a serves again"));
	},
);
// E9d: the subagent is refused once with 14 s, past retry.maxDelayMs (2 s); the parent itself is never refused.
// On the line this shows whether another session's cooldown can end the parent's turn today.
await withCase(
	"subagent-cool-past-max",
	{ retries: 3, maxDelay: 2000, total: 5000 },
	async c => {
		await c.turn("good", S("PID:p1 hello"));
		await c.turn("sub", S("PID:p2 SUB=s1 SUBRL=a:1/14"), { ms: 300_000, settle: true });
		await c.turn("next", S("PID:p3 again"), { ms: 120_000 });
		await sleep(15_000);
		await c.turn("later", S("PID:p4 once a serves again"));
	},
);
// The cache warm-up during a 14 s wait (prompt cache 20 s, so a warm-up is due 10 s after the last answer).
await withCase("warm-during-wait", { retries: 3, maxDelay: 15000, total: 30000, ttl: 20 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:1/14"), { ms: 120_000 });
	await c.turn("next", S("PID:p3 again"));
});

// ---- 334bd0c8de76 (second rate-limit round), only by name ----
// R1: retryAtMs when attempts and the setting end together: one retry; a refuses twice with 3 s; the setting 5 s.
await withCase("end-both", { retries: 1, maxDelay: 15000, total: 5000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:2/3"));
	await sleep(3500);
	await c.turn("next", S("PID:p3 again"));
});
// R2: attempts end and the wait would still fit the setting (30 s): no setting end, so no retryAtMs is promised.
await withCase("end-attempts", { retries: 1, maxDelay: 15000, total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:2/3"));
	await sleep(3500);
	await c.turn("next", S("PID:p3 again"));
});
// R3: a session file of an earlier version holds a cooldown. Program 1 (tree WRITER, default "parent"; setting
// WRITER_SETTING, default off; retry.maxDelayMs 2 s) is refused once with 14 s: the session records the cooldown
// and ends. Program 2 (the tree under test; retry.maxDelayMs 15 s; the setting 5 s when on) resumes the session.
if (via === "acp")
	await withCase("old-file-cool", { retries: 3, maxDelay: 15000, total: 5000 }, async c => {
		await c.client.stop();
		const ws = path.join(c.dir, "ws");
		const writerName = process.env.WRITER ?? "parent";
		const writerTree = TREES[writerName];
		if (!writerTree) throw new Error(`no tree ${writerName}`);
		home(c.dir, c.stub.port, { retries: 3, maxDelay: 2000, total: 5000 }, process.env.WRITER_SETTING ?? "off");
		const omp1 = new Omp(writerTree, c.h, ws, ["--model", "stub/a"]);
		await omp1.init();
		const id = await omp1.newSession(ws);
		c.client = {
			newSession: async () => id,
			prompt: async (text, ms = 120_000) => acpAnswer(await omp1.prompt(id, text, ms)),
			cancel: () => omp1.cancel(id),
			stop: () => omp1.stop(),
			frames: () => omp1.lines.map(l => l.msg),
		};
		await c.turn("writer-good", S("PID:p1 hello"));
		const t0 = Date.now();
		await c.turn("writer-refused", S("PID:p2 RL=a:1/14"));
		await omp1.stop();
		const stored = storedLines(path.join(c.h, "agent"), "cooldown");
		console.log(`     old-file-cool: written by ${writerName} (${process.env.WRITER_SETTING ?? "off"}): ${stored.join(" ").slice(0, 600)}`);
		home(c.dir, c.stub.port, { retries: 3, maxDelay: 15000, total: 5000 });
		const omp2 = new Omp(tree, c.h, ws, ["--model", "stub/a"]);
		await omp2.init();
		const resumed = await omp2.call("session/resume", { sessionId: id, cwd: ws, mcpServers: [] });
		console.log(`     old-file-cool: resumed ${id} after ${((Date.now() - t0) / 1000).toFixed(1)} s: ${JSON.stringify(resumed.error ?? "ok")}`);
		c.client = {
			newSession: async () => id,
			prompt: async (text, ms = 120_000) => acpAnswer(await omp2.prompt(id, text, ms)),
			cancel: () => omp2.cancel(id),
			stop: () => omp2.stop(),
			frames: () => omp2.lines.map(l => l.msg),
		};
		await c.turn("resumed", S("PID:p3 after the resume"), { ms: 120_000 });
		const left = 14_000 - (Date.now() - t0) + 1000;
		if (left > 0) await sleep(left);
		await c.turn("after-cooling", S("PID:p4 once a serves again"));
	});
// R4: two sessions of one program with different settings: session B (the program's config.yml: retry.maxDelayMs
// 2 s, never the setting, also in an `on` run) is refused once with 14 s and records the cooldown; session A, whose
// project directory sets retry.maxDelayMs 15 s and, when on, the setting 5 s, then asks the cooling model.
if (via === "acp")
	await withCase("two-cwd", { retries: 3, maxDelay: 2000, total: 5000, globalSetting: "off" }, async c => {
		const wsA = path.join(c.dir, "wsA");
		const wsB = path.join(c.dir, "wsB");
		mkdirSync(path.join(wsA, ".omp"), { recursive: true });
		mkdirSync(wsB, { recursive: true });
		writeFileSync(path.join(wsA, ".omp", "config.yml"), `retry:\n  maxDelayMs: 15000\n${setting === "on" ? "  rateLimitMaxTotalDelayMs: 5000\n" : ""}`);
		const omp = (c.client as any).omp as Omp;
		const a = await omp.newSession(wsA);
		const b = await omp.newSession(wsB);
		await c.turn("a-good", S("PID:p1 hello"), { session: a });
		await c.turn("b-good", S("PID:q1 hello"), { session: b });
		const t0 = Date.now();
		await c.turn("b-refused", S("PID:q2 RL=a:1/14"), { session: b });
		await c.turn("a-asks", S("PID:p2 while a cools"), { ms: 120_000, session: a });
		const left = 14_000 - (Date.now() - t0) + 1000;
		if (left > 0) await sleep(left);
		await c.turn("a-later", S("PID:p3 once a serves again"), { session: a });
		await c.turn("b-later", S("PID:q3 once a serves again"), { session: b });
	});

// Long cases, only by name.
// INFRA-481: omp's default retry values, chain b, c; a and b refuse every time with a short stated wait (1 s).
await withCase("long-481-chain", { defaults: true, chain: ["b", "c"], total: 310000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:-1/1,b:-1/1"), { ms: 3_000_000 });
});
await withCase("long-481-none", { defaults: true, total: 310000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:-1/1"), { ms: 3_000_000 });
});
// The acceptance scenario at true scale: a refuses twice with 301 s; chain b, c; retry.maxRetries 3,
// retry.maxDelayMs 310,000, the setting 310,000; prompt cache 300 s (a warm-up is due at 270 s).
await withCase("long-301", { retries: 3, maxDelay: 310000, chain: ["b", "c"], total: 310000, ttl: 300 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("refused", S("PID:p2 RL=a:2/301"), { ms: 700_000 });
	await c.turn("next", S("PID:p3 again"));
});

// Abort cases, only by name (4ec624dad4a0: a prompt aborted during a wait before a retry answers `aborted`).
// A1: a refuses once stating 14 s, which the setting (30 s) and retry.maxDelayMs fit; the client aborts 3 s in. Then a
// prompt that is refused once and waits as usual, a prompt that fails for real (every try refused; one retry), and a
// plain one.
await withCase("abort-wait", { retries: 1, maxDelay: 15000, total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("aborted", S("PID:p2 RL=a:1/14"), { cancelAfterMs: 3000, ms: 60_000 });
	await sleep(1000);
	await c.turn("next", S("PID:p3 RL=a:1/3"));
	await c.turn("fails", S("PID:p4 RL=a:-1/1"));
	await c.turn("after", S("PID:p5 again"));
});
// A2: the abort comes about when the wait ends: a refuses once stating 5 s, and its next answer takes 3 s (SLOW). The
// client aborts 4.6, 5.0, 5.4 and 6.5 s after it sent the prompt; then a plain prompt.
await withCase("abort-at-end", { retries: 3, maxDelay: 15000, total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	for (const [i, ms] of [4600, 5000, 5400, 6500].entries()) {
		await c.turn(`abort-${ms}`, S(`PID:e${i} RL=a:1/5 SLOW=3000`), { cancelAfterMs: ms, ms: 60_000 });
		await sleep(1000);
	}
	await c.turn("after", S("PID:p9 again"));
});
// A3: server errors, not rate limits: HTTP 529 and HTTP 500, each stating 10 s; the client aborts 3 s in. Then a 529
// stating 3 s that is waited for, and a plain prompt.
await withCase("abort-5xx", { retries: 3, maxDelay: 15000, total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("aborted-529", S("PID:p2 SEQ=x529:10,a"), { cancelAfterMs: 3000, ms: 60_000 });
	await sleep(1000);
	await c.turn("aborted-500", S("PID:p3 SEQ=x500:10,a"), { cancelAfterMs: 3000, ms: 60_000 });
	await sleep(1000);
	await c.turn("waits-529", S("PID:p4 SEQ=x529:3,a"));
	await c.turn("after", S("PID:p5 again"));
});

// Extension commands, only by name, with ORT_EXT naming .github/ort/ext/ort-commands.ts (aaba69ed2a19: an RPC prompt
// sent while an extension's command runs is answered at once). Each case writes every frame, with its time, to
// frames.jsonl.
// X1: a command that never ends (as Legion's start command); prompts sent while it runs.
await withCase("ext-forever", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const cmd = c.turn("cmd", "/ort-forever", { ms: 25_000 });
	await sleep(2000);
	await c.turn("during", S("PID:p2 while the command runs"), { ms: 15_000 });
	await c.turn("during-2", S("PID:p3 again"), { ms: 15_000 });
	await cmd;
});
// X2: a command that ends after 12 s; a prompt sent 2 s in, and one after it ended.
await withCase("ext-wait", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const cmd = c.turn("cmd", "/ort-wait 12", { ms: 25_000 });
	await sleep(2000);
	await c.turn("during", S("PID:p2 while the command runs"), { ms: 20_000 });
	await cmd;
	await c.turn("after", S("PID:p3 after the command"));
});
// X3: a command that sends a user message (a turn of 3 s starts): ends at once / waits for idle / never ends; a prompt
// sent while the last one runs.
await withCase("ext-send", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("cmd-send", "/ort-send s1 SLOW=3000", { ms: 20_000 });
	await sleep(500);
	await c.turn("cmd-send-idle", "/ort-send-idle s3 SLOW=3000", { ms: 20_000 });
	await sleep(500);
	const forever = c.turn("cmd-send-forever", "/ort-send-forever s2 SLOW=3000", { ms: 20_000 });
	await sleep(1000);
	await c.turn("during", S("PID:p4 while the command runs"), { ms: 20_000 });
	await forever;
});
// X4: work that holds the run: a background job (bash, 6 s) and a child agent (refused once stating 5 s, so it runs
// about 5 s), each from a prompt and from a command's send.
await withCase("ext-hold", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("bg-job", S("PID:p2 BG=6"), { ms: 30_000, settle: true });
	await c.turn("child", S("PID:p3 SUB=c1 SUBRL=a:1/5"), { ms: 60_000, settle: true });
	await c.turn("cmd-bg-job", "/ort-send s4 BG=6", { ms: 30_000, settle: true });
	await c.turn("cmd-child", "/ort-send s5 SUB=c2 SUBRL=a:1/5", { ms: 60_000, settle: true });
	await c.turn("after", S("PID:p6 again"));
});
// X6: a command that fails after 3 s; a prompt beside it (waits for session_settled), and one after it.
await withCase("ext-fail", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const cmd = c.turn("cmd", "/ort-fail 3", { ms: 20_000 });
	await sleep(1000);
	await c.turn("during", S("PID:p3 SLOW=1000 beside the failing command"), { ms: 15_000, settle: true });
	await cmd;
	await sleep(500);
	await c.turn("after", S("PID:p4 after the failure"), { settle: true });
});
// X7: two commands at once (6 s and 10 s); a prompt beside both (waits for session_settled), and one after them.
await withCase("ext-two", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const a = c.turn("cmd-6", "/ort-wait 6", { ms: 20_000 });
	await sleep(500);
	const b = c.turn("cmd-10", "/ort-wait 10", { ms: 20_000 });
	await sleep(1000);
	await c.turn("during", S("PID:p4 beside two commands"), { ms: 20_000, settle: true });
	await a;
	await b;
	await c.turn("after", S("PID:p5 after both"), { settle: true });
});
// X8: an abort 1.5 s into a slow prompt (6 s) beside a command that never ends; then a prompt.
await withCase("ext-abort", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const cmd = c.turn("cmd", "/ort-forever", { ms: 25_000 });
	await sleep(1000);
	await c.turn("aborted", S("PID:p3 SLOW=6000 slow beside the command"), { cancelAfterMs: 1500, ms: 15_000 });
	await sleep(1000);
	await c.turn("after", S("PID:p4 after the abort"), { ms: 15_000 });
	await cmd;
});
// X9: a command that compacts (the summary takes 4 s), then never ends; a prompt during the compaction, one after it;
// then the session's messages (RPC).
await withCase("ext-compact", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	await c.turn("good-2", S("PID:p2 more history"));
	const cmd = c.turn("cmd", "/ort-compact SLOW=4000", { ms: 30_000 });
	await sleep(1500);
	await c.turn("beside", S("PID:p4 beside the compaction"), { ms: 20_000 });
	await sleep(500);
	await c.turn("after", S("PID:p5 after the compaction"), { ms: 15_000 });
	await messagesNote(c, "messages");
	await cmd;
});
// X10: a slow prompt (4 s) streams; 1 s in, a command starts a new session, then never ends; then a prompt (in the new
// session); then the session's messages (RPC).
await withCase("ext-new", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const streaming = c.turn("streaming", S("PID:p2 SLOW=4000 streaming"), { ms: 20_000 });
	await sleep(1000);
	const cmd = c.turn("cmd", "/ort-new", { ms: 25_000 });
	await streaming;
	await sleep(1000);
	await c.turn("after", S("PID:p4 in the new session"), { ms: 15_000 });
	await messagesNote(c, "messages");
	await cmd;
});
// X11: commands that send a user message later, then never end. (a) 3 s in, while a slow prompt (5 s, sent 0.5 s in)
// streams: the send is a steer and must reach that turn (a model request with l1). (b) 2 s in, with nothing beside it:
// the send gets a run of its own (agent_start/agent_end). Then a prompt.
await withCase("ext-later", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const cmd = c.turn("cmd-steer", "/ort-send-later 3 l1", { ms: 25_000 });
	await sleep(500);
	await c.turn("during", S("PID:p3 SLOW=5000 beside the command"), { ms: 15_000 });
	await sleep(1000);
	const cmd2 = c.turn("cmd-idle", "/ort-send-later 2 l2", { ms: 12_000 });
	await sleep(4000);
	await c.turn("after", S("PID:p5 after the sent turns"), { ms: 15_000 });
	await cmd;
	await cmd2;
});
// X12: beside a command that never ends: a background job (5 s) and, 7 s later, a child agent (refused once stating
// 4 s); their results must still reach the model (requests in model.jsonl after the job and after the child).
await withCase("ext-hold-beside", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const cmd = c.turn("cmd", "/ort-forever", { ms: 40_000 });
	await sleep(1000);
	const bg = c.turn("bg-job", S("PID:p3 BG=5"), { ms: 15_000 });
	await sleep(7000);
	const child = c.turn("child", S("PID:p4 SUB=c1 SUBRL=a:1/4"), { ms: 15_000 });
	await sleep(8000);
	await bg;
	await child;
	await c.turn("after", S("PID:p5 after"), { ms: 15_000 });
	await cmd;
});
// X13 (RPC): a peer message that arrives during a compaction while a command runs (20 s). A child agent writes
// "PID:pm1 ..." to agent://Main about 4 s after it starts; an RPC compact (summary 6 s) starts 1 s after the child. The
// peer message must reach the main agent's model exactly once (model.jsonl `hist`, and the session's messages).
if (via === "rpc")
	await withCase("ext-peer-compact", { total: 30000 }, async c => {
		await c.turn("good", S("PID:p1 hello"));
		const cmd = c.turn("cmd", "/ort-wait 20", { ms: 40_000 });
		await sleep(1000);
		const spawn = c.turn("spawn", S("PID:p3 SUB=c1 SUBPEER=4"), { ms: 30_000 });
		await sleep(1000);
		const t0 = Date.now();
		const compacted = c.client.request!({ type: "compact", customInstructions: "SLOW=6000" }, 40_000).then(f => ({
			label: "compact",
			note: `took ${Math.round((Date.now() - t0) / 100) / 10} s, success=${f?.success}${f?.error ? `, error=${String(f.error).slice(0, 200)}` : ""}${f ? "" : ", NO RESPONSE"}`,
		}));
		await cmd;
		await spawn;
		await sleep(3000);
		c.turns.push(await compacted);
		await messagesNote(c, "messages");
		await c.turn("after", S("PID:p5 after"), { ms: 15_000 });
	});

const secs = (t0: number) => Math.round((Date.now() - t0) / 100) / 10;
const sleepUntil = (t0: number, ms: number) => sleep(Math.max(0, t0 + ms - Date.now()));

/** RPC: get_state as a note row (settled, streaming, goal, session file); returns the state. */
async function stateNote(c: Ctx, label: string): Promise<any> {
	if (!c.client.request) return undefined;
	const f = await c.client.request({ type: "get_state" }, 10_000);
	const s = f?.data;
	const goal = s?.goal ? `${s.goal.goal?.status}/${s.goal.mode ?? "-"}/enabled=${s.goal.enabled}` : "none";
	c.turns.push({
		label,
		note: s ? `isSettled=${s.isSettled} isStreaming=${s.isStreaming} goal=${goal} session=${path.basename(String(s.sessionFile ?? "-"))}` : "NO RESPONSE to get_state",
	});
	return s;
}

/** RPC: a command with an id, as a note row: when its response came and what it said. */
async function requestNote(c: Ctx, label: string, command: object, ms = 20_000): Promise<any> {
	const t0 = Date.now();
	const f = await c.client.request!(command, ms);
	c.turns.push({
		label,
		note: f ? `response after ${secs(t0)} s: success=${f.success}${f.error ? ` error=${String(f.error).slice(0, 200)}` : ""} data=${JSON.stringify(f.data ?? null).slice(0, 160)}` : `NO RESPONSE in ${ms} ms`,
	});
	return f;
}

// X14 (RPC): a goal (goal.continuationModes [rpc]) whose first turn (4 s) ends while a command (/ort-wait 8, sent 1 s
// in) still runs. (a) ext-goal-after: the goal must continue once the command has finished. (b) ext-goal-abort: the host
// aborts 5 s in, before the command ends; the goal must stay stopped. The commit must do as its parent does.
const GOAL_CFG = "goal:\n  continuationModes:\n    - rpc\n";
for (const [name, abort] of [["ext-goal-after", false], ["ext-goal-abort", true]] as const)
	if (via === "rpc")
		await withCase(
			name,
			{ total: 30000 },
			async c => {
				await c.turn("good", S("PID:p1 hello"));
				const t0 = Date.now();
				const created = requestNote(c, "goal-create", { type: "goal", op: "create", objective: "PID:g1 SLOW=4000 a long task" });
				await sleep(1000);
				const cmd = c.turn("cmd", "/ort-wait 8", { ms: 25_000 });
				await created;
				await sleepUntil(t0, 5000);
				if (abort) c.client.cancel();
				await sleep(300);
				await stateNote(c, "state-5s");
				await cmd;
				await sleepUntil(t0, 22_000);
				await stateNote(c, "state-22s");
			},
			{ config: GOAL_CFG },
		);
// X15: a slow prompt (4 s) streams; 1 s in, a command reloads the session (ctx.reload), then runs 8 s more; a prompt
// beside it, one after it; the state and the messages (RPC).
await withCase("ext-reload", { total: 30000 }, async c => {
	await c.turn("good", S("PID:p1 hello"));
	const first = c.turn("first", S("PID:p2 SLOW=4000 first"), { ms: 20_000 });
	await sleep(1000);
	const cmd = c.turn("cmd", "/ort-reload 8", { ms: 25_000 });
	await first;
	await sleep(500);
	await c.turn("second", S("PID:p4 beside the reload command"), { ms: 15_000 });
	await stateNote(c, "state-during");
	await cmd;
	await sleep(500);
	await c.turn("after", S("PID:p5 after the command"), { ms: 15_000 });
	await stateNote(c, "state-end");
	await messagesNote(c, "messages");
});
// X16 (RPC): a command (8 s) runs; a prompt (2 s) beside it; 3.5 s in, RPC new_session; a prompt in the new session;
// one after the command; the state and the messages.
if (via === "rpc")
	await withCase("ext-newsession", { total: 30000 }, async c => {
		await c.turn("good", S("PID:p1 hello"));
		const cmd = c.turn("cmd", "/ort-wait 8", { ms: 25_000 });
		await sleep(500);
		const beside = c.turn("beside", S("PID:p3 SLOW=2000 beside the command"), { ms: 15_000 });
		await sleep(3000);
		await requestNote(c, "new_session", { type: "new_session" });
		await c.turn("in-new", S("PID:p4 in the new session"), { ms: 15_000 });
		await beside;
		await cmd;
		await sleep(500);
		await c.turn("after", S("PID:p5 after the command"), { ms: 15_000 });
		await stateNote(c, "state-end");
		await messagesNote(c, "messages");
	});
// X17 (RPC): session A has a turn; new_session makes B, which has a turn; in B a command (8 s) runs and a prompt (2 s)
// beside it; 3.5 s in, switch_session back to A by its file; a prompt in A; one after the command; state, messages.
if (via === "rpc")
	await withCase("ext-switch", { total: 30000 }, async c => {
		await c.turn("good", S("PID:p1 in session A"));
		const a = await stateNote(c, "state-A");
		await requestNote(c, "new_session", { type: "new_session" });
		await c.turn("in-B", S("PID:p2 in session B"));
		const cmd = c.turn("cmd", "/ort-wait 8", { ms: 25_000 });
		await sleep(500);
		const beside = c.turn("beside", S("PID:p4 SLOW=2000 beside the command in B"), { ms: 15_000 });
		await sleep(3000);
		await requestNote(c, "switch_session", { type: "switch_session", sessionPath: a?.sessionFile });
		await c.turn("in-A", S("PID:p5 back in session A"), { ms: 15_000 });
		await beside;
		await cmd;
		await sleep(500);
		await c.turn("after", S("PID:p6 after the command"), { ms: 15_000 });
		await stateNote(c, "state-end");
		await messagesNote(c, "messages");
	});

/** RPC: the session's messages, as a note row: their roles (custom messages with their type), how many messages hold
 *  the peer message (PID:pm1) and the summary, and the PIDs in order (one per message that holds it). */
async function messagesNote(c: Ctx, label: string) {
	if (!c.client.request) return;
	const f = await c.client.request({ type: "get_messages" }, 10_000);
	const messages: any[] = f?.data?.messages ?? [];
	writeFileSync(path.join(c.dir, `${label}.json`), JSON.stringify(f ?? null, null, 1));
	const holding = (re: RegExp) => messages.filter(m => re.test(JSON.stringify(m))).length;
	const pids = messages.flatMap(m => [...new Set([...JSON.stringify(m).matchAll(/PID:(\w+)/g)].map(x => x[1]))]);
	c.turns.push({
		label,
		note: f ? `${messages.length} messages [${messages.map(m => (m.role === "custom" ? `custom:${m.customType}` : (m.role ?? m.type))).join(",")}], holding PID:pm1: ${holding(/PID:pm1\b/)}, holding the summary: ${holding(/summary of the conversation/)}, PIDs ${pids.join(" ")}` : "NO RESPONSE to get_messages",
	});
}
// X5: the terminal (interactive mode in a pseudo-terminal, tui.py; ORT_PY names a python with pyte): the screen while a
// plain turn runs and after it (the control: "Working" shows and goes), while /ort-wait 8 runs and after it, while
// /ort-forever runs, while a slow prompt sent then streams and after its answer, and a prompt after that. The
// first-launch setup wizard is off twice over (OMP_SKIP_SETUP=1 and startup.setupWizard: false; both versions read
// both), so typed text reaches the composer; a start screen with a dialog fails the run.
if (via === "rpc" && process.env.ORT_EXT)
	await withCase("ext-tui", { total: 30000 }, async c => {
		const out = path.join(c.dir, "tui.jsonl");
		const ws = path.join(c.dir, "tui-ws");
		mkdirSync(ws, { recursive: true });
		const cfgFile = path.join(c.h, "agent", "config.yml");
		writeFileSync(cfgFile, `${readFileSync(cfgFile, "utf8")}startup:\n  setupWizard: false\n`);
		const script = [
			"sleep:12", "snap:start",
			"type:PID:t1 SLOW=4000 hello", "sleep:0.3", "enter", "sleep:1.5", "snap:turn-1.5s", "until:for t1:10", "sleep:1.5", "snap:turn-ended",
			"type:/ort-wait 8", "sleep:0.5", "snap:typed-cmd", "enter", "sleep:1.5", "snap:cmd-1.5s", "sleep:3", "snap:cmd-4.5s", "sleep:6", "snap:cmd-ended-10s",
			"type:/ort-forever", "sleep:0.5", "enter", "sleep:2", "snap:forever-2s",
			"type:PID:t2 SLOW=4000 during the command", "sleep:0.3", "enter", "sleep:1.5", "snap:during-1.5s", "until:for t2:12", "sleep:1.5", "snap:during-answered",
			"sleep:4", "snap:during-answered+4s",
			"type:PID:t3 after the answer", "sleep:0.3", "enter", "until:for t3:10", "sleep:1.5", "snap:after",
		].join("|");
		const proc = Bun.spawn(
			[process.env.ORT_PY ?? "python3", path.join(import.meta.dir, "tui.py"), out, script, "--", ...ompArgv(tree), "--no-skills", "--no-rules", "--no-lsp", "--no-extensions", ...extArgs, "--model", "stub/a"],
			{
				cwd: ws,
				env: { HOME: c.h, PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: path.join(c.h, "tmp"), TERM: "xterm-256color", PI_CODING_AGENT_DIR: path.join(c.h, "agent"), ORT_EXT_LOG: path.join(c.dir, "ext-tui.jsonl"), OMP_SKIP_SETUP: "1" },
				stdout: "inherit",
				stderr: "inherit",
			},
		);
		await proc.exited;
		const snaps = readFileSync(out, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
		for (const s of snaps) console.log(`     ext-tui ${s.label} @${s.t}s: Working=${/Working/.test(s.screen)} | ${s.screen.split("\n").filter((x: string) => x.trim()).slice(-6).join(" / ").slice(0, 400)}`);
		c.turns.push({ label: "tui", snaps: snaps.map(s => ({ t: s.t, label: s.label, ended: s.ended, working: /Working/.test(s.screen), screen: s.screen })) });
		const start = snaps.find(s => s.label === "start");
		run.check(!!start && !/Select provider to log|Type to search/.test(start.screen), "ext-tui: the start screen holds no dialog (setup wizard, login)", start?.screen.split("\n").filter((x: string) => x.trim()).slice(-8));
		const t1 = snaps.find(s => s.label.startsWith("until for t1"));
		run.check(!!t1 && t1.label.endsWith("found"), "ext-tui: the plain turn's answer reached the screen (the typed text reached the composer)", t1?.label);
	});

const bad = rows.filter(r => r.turns.some((t: any) => t.driverError || t.answer?.kind === "no answer")).map(r => r.case);
run.check(rows.length > 0, "at least one case ran", rows.map(r => r.case));
run.check(bad.length === 0, "every turn got an answer frame (no driver error, no timeout)", bad);
run.end(`rl on ${treeName} (${via}, setting ${setting})`);
