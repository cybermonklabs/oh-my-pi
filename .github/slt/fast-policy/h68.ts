// h68.ts: a24892b4eedd (H68), the workspace folders. Program 1 (a main session on stub/main with `--add-dir <alpha>`)
// starts one subagent (agent file `plain`, stub/mini) with the `task` tool and ends. Its stored spawn spec is then left
// as it is (healthy), or its policy part gets a shape no spawn writes (damaged: taskDepth "x"), or loses its policy
// part (missing). Program 2 opens the same main session (`--session-id`) with `--add-dir <beta>` and messages the
// parked subagent (`write agent://<id>`), which revives it cold; the message asks it to start one subagent of its own
// (Inner), whose system prompt is built new. Read: the workspace roots in the system prompt of each request of the
// subagent and of Inner, and the roots in the subagent's session file header before and after.
// Env: OMP_CMD, TREE_LABEL, RUNS, CASES (optional names), ROUNDS (default 2).
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { Checks, damage, headerRoots, makeHome, records, Rpc, RUNS, shortRoots, sleep, type SpecState, Stub, subagentFiles, TREE } from "./lib";

const STATES: SpecState[] = ["healthy", "damaged", "missing"];
const only = (process.env.CASES ?? "").split(/[ ,]+/).filter(Boolean);
const rounds = Number(process.env.ROUNDS ?? "2");
const out = path.join(RUNS, `h68-${TREE}`);
mkdirSync(out, { recursive: true });
const checks = new Checks(path.join(out, "rows.json"));
const AGENT = "---\nname: plain\ndescription: A test agent.\nmodel: stub/mini\ntools: read, task\nspawns: plain\n---\nAnswer with one word.\n";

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
		const home = makeHome(dir, stub.port, "task:\n  maxRecursionDepth: 2\n", { plain: AGENT });
		const sid = crypto.randomUUID();
		const pid = tag;
		const row: Record<string, unknown> = { case: state, round, tree: TREE };

		const p1 = new Rpc(home, ws, ["--model", "stub/main", "--session-id", sid, "--add-dir", alpha], "p1");
		row.p1Answer = await p1.prompt(`PID:${pid} SPAWN=plain:Kept:${pid}s start the subagent`, 240_000);
		for (let i = 0; i < 60 && !stub.calls().some(c => c.pid === `${pid}s` && c.status === 200); i++) await sleep(1000);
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
			additionalDirectories: shortRoots(policy.additionalDirectories),
			credentialSourceSessionId: policy.credentialSourceSessionId === undefined ? "absent" : "present",
			taskDepth: policy.taskDepth,
			spawns: policy.spawns,
		};
		row.initSpawns = init.spawns;
		row.headerBefore = shortRoots(headerRoots(file));
		const agentId: string = init.spawnSpec.identity?.agentId ?? path.basename(file, ".jsonl");
		row.agentId = agentId;
		row.edited = damage(file, state);

		const t2 = Date.now();
		const p2 = new Rpc(home, ws, ["--model", "stub/main", "--session-id", sid, "--add-dir", beta], "p2");
		row.p2Answer = await p2.prompt(`PID:${pid}p MSG=${agentId}:${pid}r:plain message the subagent`, 240_000);
		// The message is delivered in the background: wait for the revived subagent, then for Inner, to reach the stub.
		const seen = (p: string) => stub.calls().some(c => c.pid === p && c.status === 200);
		for (let i = 0; i < 120 && !seen(`${pid}r`); i++) await sleep(1000);
		for (let i = 0; i < 60 && seen(`${pid}r`) && !seen(`${pid}ri`); i++) await sleep(1000);
		await sleep(3000);
		row.p2Exit = await p2.stop();
		p2.dump(path.join(dir, "p2-frames.jsonl"));
		const calls = stub.calls();
		stub.stop();

		const p1Sub = calls.filter(c => c.t < t2 && c.pid === `${pid}s` && c.model === "mini");
		const revived = calls.filter(c => c.t >= t2 && c.pid === `${pid}r`);
		const inner = calls.filter(c => c.t >= t2 && c.pid === `${pid}ri`);
		row.p1SubSysRoots = p1Sub.map(c => shortRoots(c.sysRoots));
		row.revivedRequests = revived.map(c => ({ model: c.model, status: c.status, kind: c.kind, sysRoots: shortRoots(c.sysRoots), toolResult: c.toolResult }));
		row.innerRequests = inner.map(c => ({ model: c.model, status: c.status, sysRoots: shortRoots(c.sysRoots), sysSection: c.sysSection }));
		row.parentWriteResult = calls.filter(c => c.t >= t2 && c.model === "main" && c.afterTool).map(c => c.toolResult);
		row.headerAfter = shortRoots(headerRoots(file));
		checks.row(row);
		console.log(
			`     ${state} round ${round} (${TREE}): stored policy roots ${JSON.stringify(shortRoots(policy?.additionalDirectories))}, header before ${JSON.stringify(row.headerBefore)}, after ${JSON.stringify(row.headerAfter)}; system-prompt roots: revived ${JSON.stringify(revived.map(c => shortRoots(c.sysRoots)))}, Inner ${JSON.stringify(inner.map(c => shortRoots(c.sysRoots)))}; revived did ${JSON.stringify(revived.map(c => c.kind))}`,
		);
		checks.check(p1Sub.length > 0, `${state} ${round}: program 1's subagent reached the model`, p1Sub.length);
		// A revive that never reached the model shows nothing: say so instead of passing.
		checks.check(revived.length > 0, `${state} ${round}: the revived subagent reached the model`, { revived: revived.length, write: row.parentWriteResult });
		checks.check(inner.length > 0, `${state} ${round}: the revived subagent's own subagent reached the model`, { inner: inner.length, revivedToolResults: revived.map(c => c.toolResult) });
	}
}
checks.end(`h68 on ${TREE}`);
