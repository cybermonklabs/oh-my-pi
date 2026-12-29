// h53.ts: e24fc8d4e13d (H53). A main session (stub/main) starts one subagent with the `task` tool. The subagent's
// agent file names a model list that starts with fireworks/kimi-k3-fast; with `task.namedModelFallback: false` the
// subagent is held to that list (`exclusiveRetryFallbackRole`), without it is not. The Fast model answers HTTP 503
// on every request; the Standard model (fireworks/kimi-k3) and stub/mini answer. Per case: every request the
// subagent's models got, in order. Env: OMP_CMD, TREE_LABEL, RUNS, CASES (optional names), ROUNDS (default 2).
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { Checks, makeHome, Rpc, RUNS, sleep, Stub, TREE } from "./lib";

const FAST = "fireworks/kimi-k3-fast";
const STD = "fireworks/kimi-k3";
const MINI = "stub/mini";
const SUB_MODELS = new Set(["kimi-k3-fast", "kimi-k3", "mini"]);
const RETRY = {
	off: "retry:\n  enabled: false\n",
	usage: "retry:\n  maxRetries: 1\n  baseDelayMs: 100\n  fallbackOn: usage-limit\n",
	on: "retry:\n  maxRetries: 1\n  baseDelayMs: 100\n",
} as const;

interface Case {
	name: string;
	list: string[];
	held: boolean;
	retry: keyof typeof RETRY;
	shape: "plain" | "final";
}
const CASES: Case[] = [
	{ name: "off-alone-final", list: [FAST], held: true, retry: "off", shape: "final" },
	{ name: "off-mini-final", list: [FAST, MINI], held: true, retry: "off", shape: "final" },
	{ name: "usage-std-final", list: [FAST, STD], held: true, retry: "usage", shape: "final" },
	{ name: "usage-mini-final", list: [FAST, MINI], held: true, retry: "usage", shape: "final" },
	{ name: "off-mini-plain", list: [FAST, MINI], held: true, retry: "off", shape: "plain" },
	{ name: "usage-std-plain", list: [FAST, STD], held: true, retry: "usage", shape: "plain" },
	// Where the held list names the Standard model and retries are on, the list itself walks to it.
	{ name: "on-std-final", list: [FAST, STD], held: true, retry: "on", shape: "final" },
	{ name: "on-std-plain", list: [FAST, STD], held: true, retry: "on", shape: "plain" },
	// Controls: the same list, not held. The Fast-to-Standard move belongs to such a subagent on every tree.
	{ name: "free-off-final", list: [FAST, MINI], held: false, retry: "off", shape: "final" },
	{ name: "free-off-plain", list: [FAST, MINI], held: false, retry: "off", shape: "plain" },
];

const only = (process.env.CASES ?? "").split(/[ ,]+/).filter(Boolean);
const rounds = Number(process.env.ROUNDS ?? "2");
const out = path.join(RUNS, `h53-${TREE}`);
mkdirSync(out, { recursive: true });
const checks = new Checks(path.join(out, "rows.json"));

/** Consecutive requests of one model and status, counted: "kimi-k3-fast:503x6 mini:200x1". */
function runs(calls: any[]): string {
	const parts: { key: string; count: number }[] = [];
	for (const c of calls) {
		const key = `${c.model}:${c.status}`;
		if (parts.at(-1)?.key === key) parts[parts.length - 1].count++;
		else parts.push({ key, count: 1 });
	}
	return parts.map(p => `${p.key}x${p.count}`).join(" ") || "(none)";
}

for (const c of CASES) {
	if (only.length && !only.includes(c.name)) continue;
	for (let round = 1; round <= rounds; round++) {
		const dir = path.join(out, `${c.name}-${round}`);
		const ws = path.join(dir, "ws");
		mkdirSync(ws, { recursive: true });
		const stub = await new Stub(path.join(dir, "model.jsonl"), { REFUSE: `kimi-k3-fast:${c.shape}` }).start();
		const agentFile = `---\nname: held\ndescription: A test agent with its own model list.\nmodel: ${c.list.join(", ")}\ntools: read\n---\nAnswer with one word.\n`;
		const config = `${c.held ? "task:\n  namedModelFallback: false\n" : ""}${RETRY[c.retry]}`;
		const home = makeHome(dir, stub.port, config, { held: agentFile });
		const pid = `${c.name.replace(/\W/g, "")}${round}`;
		const omp = new Rpc(home, ws, ["--model", "stub/main"], "omp");
		const t0 = Date.now();
		const answer = await omp.prompt(`PID:${pid} SPAWN=held:Held:${pid}s start the subagent`, 300_000);
		const tookS = Math.round((Date.now() - t0) / 100) / 10;
		await sleep(1500);
		const code = await omp.stop();
		omp.dump(path.join(dir, "frames.jsonl"));
		const calls = stub.calls();
		stub.stop();
		const sub = calls.filter(x => SUB_MODELS.has(x.model));
		const parentAfterTool = calls.filter(x => x.model === "main" && x.afterTool).map(x => x.toolResult);
		const row = {
			case: c.name,
			round,
			tree: TREE,
			list: c.list,
			held: c.held,
			retry: c.retry,
			shape: c.shape,
			answer,
			exit: code,
			tookS,
			subRequests: sub.length,
			seq: runs(sub),
			requests: sub.map(x => ({ dt: Math.round((x.t - t0) / 100) / 10, model: x.model, wire: x.wire, status: x.status, kind: x.kind })),
			taskResult: parentAfterTool,
			other: calls.filter(x => x.kind === "other").map(x => `${x.method} ${x.path}`),
		};
		checks.row(row);
		console.log(`     ${c.name} round ${round} (${TREE}): ${row.seq}  [${tookS} s, answer ${answer.kind}/${answer.status}]`);
		// A case that never reached the Fast model enumerated nothing: say so instead of passing.
		checks.check(sub[0]?.model === "kimi-k3-fast" && sub[0]?.status === 503, `${c.name} ${round}: the subagent's first request went to the Fast model and was refused`, sub.slice(0, 2).map(x => `${x.model}:${x.status}`));
	}
}
checks.end(`h53 on ${TREE}`);
