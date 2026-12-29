// slow.ts <tree> <on|off>: the Claude subscription slow lane with the real `omp acp` against slow-model.ts, which
// must answer as api.anthropic.com (the runner maps the name to 127.0.0.1 and trusts CA for it).
// Env: CA (PEM of the stub's issuer), CERT, KEY (the stub's), TREE_<NAME>, RUNS, CASES (optional names).
//   on:  retry.rateLimitMaxTotalDelayMs 310,000;  off: no such setting.
// Each case is one prompt in a new program with its own subscription token, so each has its own lane.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Omp, Run, sleep, TREES } from "./lib";

const [treeName, setting] = process.argv.slice(2);
const tree = TREES[treeName];
if (!tree || !["on", "off"].includes(setting)) throw new Error("usage: slow.ts <tree> <on|off>");
const run = new Run(`slow-${treeName}-${setting}`);
const only = (process.env.CASES ?? "").split(/[ ,]+/).filter(Boolean);
const rows: any[] = [];

const log = path.join(run.dir, "model.jsonl");
writeFileSync(log, "");
const stub = Bun.spawn(["bun", path.join(import.meta.dir, "slow-model.ts")], {
	env: { PATH: process.env.PATH!, MODEL_LOG: log, CERT: process.env.CERT!, KEY: process.env.KEY!, PORT: process.env.STUB_PORT ?? "443" },
	stdout: "pipe",
	stderr: "inherit",
});
const reader = (stub.stdout as ReadableStream<Uint8Array>).getReader();
console.log(`     stub on port ${new TextDecoder().decode((await reader.read()).value).trim()}`);
reader.releaseLock();
const calls = (): any[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
// The name api.anthropic.com must reach this stub, over TLS that the CA makes trusted (NODE_EXTRA_CA_CERTS).
{
	let status: unknown;
	try {
		status = (await fetch("https://api.anthropic.com/ort-preflight", { tls: { rejectUnauthorized: true, serverName: "api.anthropic.com" } } as RequestInit)).status;
	} catch (e) {
		status = String(e);
	}
	const seen = calls().some(c => c.path === "/ort-preflight");
	run.check(status === 404 && seen, "api.anthropic.com reaches the stub with a trusted certificate", { status, seen });
}

async function slowCase(name: string, plan: string) {
	if (only.length && !only.includes(name)) return;
	const dir = run.sub(name);
	const h = path.join(dir, "home");
	const ws = path.join(dir, "ws");
	mkdirSync(path.join(h, "agent"), { recursive: true });
	mkdirSync(ws, { recursive: true });
	const retry = ["  maxDelayMs: 600000", ...(setting === "on" ? ["  rateLimitMaxTotalDelayMs: 310000"] : [])];
	writeFileSync(path.join(h, "agent", "config.yml"), `providers:\n  cacheWarming: off\n  anthropic:\n    slowMode: auto\nretry:\n${retry.join("\n")}\n`);
	const omp = new Omp(tree, h, ws, ["--model", "anthropic/claude-sonnet-4-5"], {
		env: { NODE_EXTRA_CA_CERTS: process.env.CA!, ANTHROPIC_OAUTH_TOKEN: `sk-ant-oat01-ort-${name}-${treeName}-${setting}` },
	});
	const pid = `${name.replace(/\W/g, "")}`;
	let answer: any;
	const t0 = Date.now();
	try {
		await omp.init();
		const sid = await omp.newSession(ws);
		const r = await omp.prompt(sid, `PID:${pid} SLOW=${plan} answer`, 400_000);
		answer = r.error ? { kind: "error", code: r.error.code, data: r.error.data } : { kind: "ok", stop: r.result?.stopReason };
	} catch (e) {
		answer = { kind: "driver error", error: String(e) };
	}
	const t1 = Date.now();
	await sleep(300);
	const notices = omp.lines
		.map(l => l.msg)
		.filter(m => m.method === "session/update")
		.map(m => m.params?.update)
		.filter(u => u && u.sessionUpdate !== "agent_message_chunk" && u.sessionUpdate !== "available_commands_update")
		.map(u => JSON.stringify(u).slice(0, 300));
	await omp.stop().catch(() => {});
	const mine = calls().filter(c => c.pid === pid);
	const others = calls().filter(c => c.t >= t0 && c.t <= t1 && c.pid !== pid);
	const gaps = mine.slice(1).map((c, i) => ({ after: mine[i].kind, stated: mine[i].stated, gapS: Math.round((c.t - mine[i].t) / 100) / 10 }));
	const row = { case: name, tree: treeName, setting, plan, tookS: Math.round((t1 - t0) / 100) / 10, answer, requests: mine.map(c => ({ dt: Math.round((c.t - t0) / 100) / 10, slow: c.slow, status: c.status, kind: c.kind, stated: c.stated })), gaps, others: others.map(c => ({ path: c.path, status: c.status, model: c.model })), notices, stderrTail: omp.stderr.slice(-1500) };
	rows.push(row);
	writeFileSync(path.join(run.dir, "rows.json"), JSON.stringify(rows, null, 1));
	console.log(`     ${name} (${plan}): ${row.tookS} s, ${JSON.stringify(answer).slice(0, 400)} | ${row.requests.map(r => `${r.dt}s ${r.slow ? "slow " : ""}${r.status} ${r.kind}${r.stated !== undefined ? ` stated ${r.stated}` : ""}`).join(" | ")} | gaps ${JSON.stringify(gaps)}`);
}

await slowCase("stated-5", "5");
await slowCase("stated-40", "40");
await slowCase("stated-8-then-none", "8,null");

stub.kill();
const bad = rows.filter(r => r.answer?.kind === "driver error" || r.requests.length < 2).map(r => r.case);
run.check(rows.length > 0, "at least one case ran", rows.map(r => r.case));
run.check(bad.length === 0, "every case reached the slow lane and got an answer frame", bad);
run.end(`slow on ${treeName} (setting ${setting})`);
