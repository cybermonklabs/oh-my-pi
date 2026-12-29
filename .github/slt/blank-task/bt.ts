// bt.ts <tree-name> <case>...: the real `omp --mode rpc` (CMD_<NAME>: JSON argv; else TREE_<NAME>'s cli.ts via bun)
// against bt-model.ts. Per case: a new HOME, a config with task.batch, task.speculativeLaunch and task.steps as the case
// says, one prompt "BT-CASE:<case>"; the model answers with a batch `task` call streamed in pieces. After the prompt's
// result the program runs SETTLE_MS more (background subagents), then stops. Counted per item: the subagents' model
// requests and aborted requests, and the session files that hold the item's marker (the main session's file, which
// holds the whole call, is left out). Rows are printed and written to $RUNS/bt-<name>-<case>-<i>/row.json.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const [name, ...caseIds] = process.argv.slice(2);
const cmd: string[] = process.env[`CMD_${name.toUpperCase()}`]
	? JSON.parse(process.env[`CMD_${name.toUpperCase()}`]!)
	: ["bun", path.join(process.env[`TREE_${name.toUpperCase()}`]!, "packages/coding-agent/src/cli.ts")];
const RUNS = process.env.RUNS!;
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 15000);
const ROUND = process.env.ROUND ?? "1";

type Item = { name: string; solutionSpace: string; task?: string; steps?: string[] };
type Case = { steps: boolean; items: Item[]; refusedItem?: string; expect: "refused" | "accepted" };
const ctx = "Shared background for this batch: answer each assignment with one word.";
const work = (n: string, steps: boolean): Partial<Item> =>
	steps ? { steps: [`BT-ITEM:${n} first and only step.`] } : { task: `BT-ITEM:${n} answer with one word.` };
const CASES: Record<string, Case> = {
	// task.steps off: Beta leaves `task` (asked for) blank and puts its work into `steps`.
	offRefused: {
		steps: false,
		expect: "refused",
		refusedItem: "Beta",
		items: [
			{ name: "Alpha", solutionSpace: "one way", ...work("Alpha", false) },
			{ name: "Beta", solutionSpace: "one way", task: "", steps: ["BT-ITEM:Beta first and only step."] },
		],
	},
	// task.steps on: Beta leaves `steps` (asked for) empty and puts its work into `task`.
	onRefused: {
		steps: true,
		expect: "refused",
		refusedItem: "Beta",
		items: [
			{ name: "Alpha", solutionSpace: "one way", ...work("Alpha", true) },
			{ name: "Beta", solutionSpace: "one way", task: "BT-ITEM:Beta answer with one word.", steps: [] },
		],
	},
	// Still accepted: the field omp does not ask for is a blank placeholder.
	offAccepted: {
		steps: false,
		expect: "accepted",
		items: [
			{ name: "Alpha", solutionSpace: "one way", ...work("Alpha", false) },
			{ name: "Beta", solutionSpace: "one way", task: "BT-ITEM:Beta answer with one word.", steps: [] },
		],
	},
	onAccepted: {
		steps: true,
		expect: "accepted",
		items: [
			{ name: "Alpha", solutionSpace: "one way", ...work("Alpha", true) },
			{ name: "Beta", solutionSpace: "one way", task: "", steps: ["BT-ITEM:Beta first and only step."] },
		],
	},
	// A correct batch call of three items (only `task`, which every version knows).
	three: {
		steps: false,
		expect: "accepted",
		items: ["Alpha", "Beta", "Gamma"].map(n => ({ name: n, solutionSpace: "one way", ...work(n, false) }) as Item),
	},
	// Both fields filled, task.steps off (published has no `steps`): how each version answers.
	offBoth: {
		steps: false,
		expect: "accepted",
		items: [
			{ name: "Alpha", solutionSpace: "one way", ...work("Alpha", false) },
			{ name: "Beta", solutionSpace: "one way", task: "BT-ITEM:Beta answer with one word.", steps: ["BT-ITEM:Beta step."] },
		],
	},
	// Both fields filled, task.steps on.
	onBoth: {
		steps: true,
		expect: "accepted",
		items: [
			{ name: "Alpha", solutionSpace: "one way", ...work("Alpha", true) },
			{ name: "Beta", solutionSpace: "one way", task: "BT-ITEM:Beta answer with one word.", steps: ["BT-ITEM:Beta step."] },
		],
	},
};

function jsonlFiles(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		let names: string[] = [];
		try {
			names = readdirSync(d);
		} catch {
			return;
		}
		for (const n of names) {
			const full = path.join(d, n);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) walk(full);
			else if (n.endsWith(".jsonl")) out.push(full);
		}
	};
	walk(dir);
	return out;
}

async function runCase(caseId: string): Promise<Record<string, unknown>> {
	const c = CASES[caseId];
	const dir = path.join(RUNS, `bt-${name}-${caseId}-${ROUND}`);
	const home = path.join(dir, "home");
	const agent = path.join(home, "agent");
	const ws = path.join(dir, "ws");
	mkdirSync(agent, { recursive: true });
	mkdirSync(path.join(home, "tmp"), { recursive: true });
	mkdirSync(ws, { recursive: true });
	const casesFile = path.join(dir, "cases.json");
	writeFileSync(casesFile, JSON.stringify({ [caseId]: { context: ctx, tasks: c.items } }));
	const modelLog = path.join(dir, "model.jsonl");
	writeFileSync(modelLog, "");
	const stub = Bun.spawn(["bun", path.join(import.meta.dir, "bt-model.ts")], {
		env: { PATH: process.env.PATH!, MODEL_LOG: modelLog, CASES_FILE: casesFile, PAUSE_MS: process.env.PAUSE_MS ?? "2500", HOLD_MS: process.env.HOLD_MS ?? "6000" },
		stdout: "pipe",
		stderr: "inherit",
	});
	const reader = (stub.stdout as ReadableStream<Uint8Array>).getReader();
	const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
	reader.releaseLock();
	writeFileSync(
		path.join(agent, "models.yml"),
		`providers:\n  stub:\n    baseUrl: http://127.0.0.1:${port}\n    auth: none\n    api: anthropic-messages\n    models:\n      - id: a\n        name: a\n        contextWindow: 200000\n        maxTokens: 1000\n        reasoning: false\n        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }\n`,
	);
	writeFileSync(
		path.join(agent, "config.yml"),
		`task:\n  batch: true\n  speculativeLaunch: true\n  steps: ${c.steps}\ntools:\n  approvalMode: yolo\nretry:\n  maxRetries: 0\n`,
	);
	const t0 = Date.now();
	const proc = Bun.spawn([...cmd, "--mode", "rpc", "--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--model", "stub/a"], {
		cwd: ws,
		env: { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: path.join(home, "tmp"), TERM: "dumb", PI_CODING_AGENT_DIR: agent },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	let stderr = "";
	void new Response(proc.stderr).text().then(t => (stderr = t));
	const frames: Record<string, unknown>[] = [];
	const { promise: result, resolve: resolveResult } = Promise.withResolvers<Record<string, unknown> | undefined>();
	void (async () => {
		const dec = new TextDecoder();
		let buf = "";
		for await (const chunk of proc.stdout) {
			buf += dec.decode(chunk, { stream: true });
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				try {
					const f = JSON.parse(line) as Record<string, unknown>;
					f._t = Date.now() - t0;
					frames.push(f);
					if (f.type === "prompt_result" && f.id === "p1") resolveResult(f);
				} catch {}
			}
		}
	})();
	await Bun.sleep(1500);
	proc.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: `BT-CASE:${caseId} Start the batch now.` })}\n`);
	void proc.stdin.flush();
	const timer = setTimeout(() => resolveResult(undefined), 180_000);
	const res = await result;
	clearTimeout(timer);
	const resultAt = Date.now() - t0;
	await Bun.sleep(SETTLE_MS);
	proc.kill();
	await proc.exited;
	stub.kill();
	writeFileSync(path.join(dir, "frames.jsonl"), frames.map(f => JSON.stringify(f)).join("\n"));
	writeFileSync(path.join(dir, "stderr.txt"), stderr);
	const events = readFileSync(modelLog, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as Record<string, unknown> & { t: number; kind: string; item?: string });
	const callEnd = events.find(e => e.kind === "main-call-end")?.t;
	const callStart = events.find(e => e.kind === "main-call")?.t;
	const toolResult = events.find(e => e.kind === "main-after-tool")?.toolResult;
	const perItem: Record<string, unknown> = {};
	const files = jsonlFiles(home).map(f => ({ f: path.relative(home, f), text: readFileSync(f, "utf8") }));
	const subFiles = files.filter(x => !x.text.includes("BT-CASE:"));
	for (const it of c.items) {
		const reqs = events.filter(e => e.kind === "sub-request" && e.item === it.name);
		perItem[it.name] = {
			requests: reqs.length,
			aborted: events.filter(e => e.kind === "sub-abort" && e.item === it.name).length,
			answered: events.filter(e => e.kind === "sub-answer" && e.item === it.name).length,
			firstRequestVsCallEndMs: reqs.length && callEnd ? reqs[0].t - callEnd : null,
			firstRequestVsCallStartMs: reqs.length && callStart ? reqs[0].t - callStart : null,
			sessionFiles: subFiles.filter(x => x.text.includes(`BT-ITEM:${it.name}`)).map(x => x.f),
		};
	}
	const row = {
		tree: name,
		case: caseId,
		round: ROUND,
		expect: c.expect,
		refusedItem: c.refusedItem,
		promptResult: res ? { frame: res, atMs: resultAt } : "none in 180 s",
		toolResult,
		callPieces: events.filter(e => e.kind === "main-piece").length,
		mainCalls: events.filter(e => e.kind === "main-call").length,
		perItem,
		sessionFiles: files.map(x => x.f),
		otherRequests: events.filter(e => e.kind === "other" || e.kind === "main-other").length,
		exitCode: proc.exitCode,
	};
	writeFileSync(path.join(dir, "row.json"), JSON.stringify(row, null, 1));
	console.log(`ROW ${JSON.stringify(row)}`);
	return row;
}

for (const id of caseIds) {
	if (!CASES[id]) throw new Error(`unknown case ${id}`);
	await runCase(id);
}
