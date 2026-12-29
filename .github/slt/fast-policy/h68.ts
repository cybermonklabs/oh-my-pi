// h68.ts: a24892b4eedd (H68). Program 1 (a main session on stub/main with `--add-dir <alpha>`) starts one subagent
// (agent file `plain`, stub/mini) with the `task` tool and ends. Its stored spawn spec is then left as it is (healthy),
// or its policy part gets a shape no spawn writes (damaged: taskDepth "x"), or loses its policy part (missing).
// Program 2 opens the same main session (`--session-id`) with `--add-dir <beta>` and messages the parked subagent
// (`write agent://<id>`), which revives it cold. Read: the workspace roots in the system prompt of each request the
// subagent sends, and the roots in its session file's header before and after. Env: OMP_CMD, TREE_LABEL, RUNS,
// CASES (optional names), ROUNDS (default 2).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Checks, jsonlFiles, makeHome, records, Rpc, RUNS, sleep, Stub, TREE } from "./lib";

type State = "healthy" | "damaged" | "missing";
const STATES: State[] = ["healthy", "damaged", "missing"];
const only = (process.env.CASES ?? "").split(/[ ,]+/).filter(Boolean);
const rounds = Number(process.env.ROUNDS ?? "2");
const out = path.join(RUNS, `h68-${TREE}`);
mkdirSync(out, { recursive: true });
const checks = new Checks(path.join(out, "rows.json"));

/** The subagent's transcript: the one file whose `session_init` holds a spawn spec. */
function subagentFiles(home: string): string[] {
	return jsonlFiles(path.join(home, "agent")).filter(f => records(f).some(r => r.type === "session_init" && r.spawnSpec));
}

/** Rewrites each `session_init` line of `file` through `edit`, as a writer of the session store does. */
function editSpawnSpecs(file: string, edit: (spec: any) => void): number {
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

const headerRoots = (file: string) => {
	const h = records(file).find(r => r.type === "session");
	return { additionalDirectories: h?.additionalDirectories, keys: h ? Object.keys(h) : [] };
};
const short = (roots: unknown) => (Array.isArray(roots) ? roots.map(r => /extra-(alpha|beta)/.exec(String(r))?.[1] ?? String(r)) : roots);

for (const state of STATES) {
	if (only.length && !only.includes(state)) continue;
	for (let round = 1; round <= rounds; round++) {
		const dir = path.join(out, `${state}-${round}`);
		const ws = path.join(dir, "ws");
		const tag = `${state}${round}`;
		const alpha = path.join(dir, `extra-alpha-${tag}`);
		const beta = path.join(dir, `extra-beta-${tag}`);
		for (const d of [ws, alpha, beta]) mkdirSync(d, { recursive: true });
		const stub = await new Stub(path.join(dir, "model.jsonl"), { BODY_DIR: path.join(dir, "bodies") }).start();
		const agentFile = "---\nname: plain\ndescription: A test agent.\nmodel: stub/mini\ntools: read\n---\nAnswer with one word.\n";
		const home = makeHome(dir, stub.port, "", { plain: agentFile });
		const sid = crypto.randomUUID();
		const pid = `${state}${round}`;
		const row: Record<string, unknown> = { case: state, round, tree: TREE };

		const p1 = new Rpc(home, ws, ["--model", "stub/main", "--session-id", sid, "--add-dir", alpha], "p1");
		row.p1Answer = await p1.prompt(`PID:${pid} SPAWN=plain:Kept:${pid}s start the subagent`, 240_000);
		await sleep(2000);
		row.p1Exit = await p1.stop();
		p1.dump(path.join(dir, "p1-frames.jsonl"));

		const files = subagentFiles(home);
		row.subagentFiles = files.map(f => path.relative(dir, f));
		const file = files[0];
		if (files.length !== 1 || !file) {
			checks.check(false, `${state} ${round}: program 1 left exactly one subagent transcript with a spawn spec`, row.subagentFiles);
			checks.row(row);
			stub.stop();
			continue;
		}
		const init = records(file).find(r => r.type === "session_init" && r.spawnSpec);
		const policy = init.spawnSpec.policy;
		row.storedPolicy = policy && {
			keys: Object.keys(policy),
			additionalDirectories: short(policy.additionalDirectories),
			credentialSourceSessionId: policy.credentialSourceSessionId === undefined ? "absent" : "present",
			taskDepth: policy.taskDepth,
		};
		row.headerBefore = short(headerRoots(file).additionalDirectories);
		const agentId: string = init.spawnSpec.identity?.agentId ?? path.basename(file, ".jsonl");
		row.agentId = agentId;
		if (state === "damaged") row.edited = editSpawnSpecs(file, spec => (spec.policy.taskDepth = "x"));
		if (state === "missing") row.edited = editSpawnSpecs(file, spec => delete spec.policy);

		const t2 = Date.now();
		const p2 = new Rpc(home, ws, ["--model", "stub/main", "--session-id", sid, "--add-dir", beta], "p2");
		row.p2Answer = await p2.prompt(`PID:${pid}p MSG=${agentId}:${pid}r message the subagent`, 240_000);
		// The message is delivered in the background: wait for the revived subagent's answer to reach the stub.
		for (let i = 0; i < 120 && !stub.calls().some(c => c.pid === `${pid}r` && c.status === 200); i++) await sleep(1000);
		await sleep(3000);
		row.p2Exit = await p2.stop();
		p2.dump(path.join(dir, "p2-frames.jsonl"));
		const calls = stub.calls();
		stub.stop();

		const p1Sub = calls.filter(c => c.t < t2 && c.pid === `${pid}s` && c.model === "mini");
		const revived = calls.filter(c => c.t >= t2 && c.pid === `${pid}r`);
		row.p1SubSysRoots = p1Sub.map(c => short(c.sysRoots));
		row.revivedRequests = revived.map(c => ({ model: c.model, status: c.status, sysRoots: short(c.sysRoots), sysSection: c.sysSection }));
		row.parentWriteResult = calls.filter(c => c.t >= t2 && c.model === "main" && c.afterTool).map(c => c.toolResult);
		row.headerAfter = short(headerRoots(file).additionalDirectories);
		checks.row(row);
		console.log(
			`     ${state} round ${round} (${TREE}): stored policy roots ${JSON.stringify(row.storedPolicy && (row.storedPolicy as any).additionalDirectories)}, header before ${JSON.stringify(row.headerBefore)}; revived system-prompt roots ${JSON.stringify(revived.map(c => short(c.sysRoots)))}; header after ${JSON.stringify(row.headerAfter)}`,
		);
		checks.check(p1Sub.length > 0, `${state} ${round}: program 1's subagent reached the model`, p1Sub.length);
		// A revive that never reached the model shows nothing: say so instead of passing.
		checks.check(revived.length > 0, `${state} ${round}: the revived subagent reached the model`, { revived: revived.length, write: row.parentWriteResult });
	}
}
checks.end(`h68 on ${TREE}`);
