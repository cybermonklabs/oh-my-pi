// h68acct.ts: a24892b4eedd (H68), the account. The program's store holds two Anthropic OAuth accounts (acc1, acc2;
// `omp auth import`), and the built-in Anthropic provider's URL is the stub's. Program 1 (a main session on
// anthropic/claude-sonnet-4-5) starts one subagent (agent file `acct`, the same model) and ends. Its stored spawn
// spec is then left as it is (healthy), or its policy part gets a shape no spawn writes (damaged), or loses it
// (missing). Program 2 opens the same main session, pins the account program 1's main session did not use
// (`/session pin <n>`), and messages the parked subagent (`write agent://<id>`), which revives it cold. Read: the
// account of each request (the stub names the OAuth token). Env: OMP_CMD, TREE_LABEL, RUNS, CASES, ROUNDS (default 2).
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Checks, damage, importCredentials, makeHome, records, Rpc, RUNS, sleep, type SpecState, Stub, subagentFiles, TREE } from "./lib";

const STATES: SpecState[] = ["healthy", "damaged", "missing"];
const MODEL = "anthropic/claude-sonnet-4-5";
const only = (process.env.CASES ?? "").split(/[ ,]+/).filter(Boolean);
const rounds = Number(process.env.ROUNDS ?? "2");
const out = path.join(RUNS, `h68acct-${TREE}`);
mkdirSync(out, { recursive: true });
const checks = new Checks(path.join(out, "rows.json"));
const AGENT = `---\nname: acct\ndescription: A test agent.\nmodel: ${MODEL}\ntools: read\n---\nAnswer with one word.\n`;
const accountsOf = (calls: any[]) => [...new Set(calls.map(c => c.account))];

for (const state of STATES) {
	if (only.length && !only.includes(state)) continue;
	for (let round = 1; round <= rounds; round++) {
		const dir = path.join(out, `${state}-${round}`);
		const ws = path.join(dir, "ws");
		mkdirSync(ws, { recursive: true });
		const stub = await new Stub(path.join(dir, "model.jsonl")).start();
		const home = makeHome(dir, stub.port, "", { acct: AGENT }, { anthropic: true });
		const expires = Date.now() + 7 * 86_400_000;
		const credential = (n: number) => ({
			provider: "anthropic",
			credential: {
				type: "oauth",
				access: `sk-ant-oat01-acc${n}-${crypto.randomUUID()}`,
				refresh: `sk-ant-ort01-acc${n}-${crypto.randomUUID()}`,
				expires,
				email: `acc${n}@example.test`,
				accountId: `00000000-0000-4000-8000-00000000000${n}`,
			},
		});
		const credsFile = path.join(dir, "home", "tmp", "creds.json");
		writeFileSync(credsFile, JSON.stringify({ version: 1, credentials: [credential(1), credential(2)] }));
		const sid = crypto.randomUUID();
		const pid = `a${state}${round}`;
		const row: Record<string, unknown> = { case: state, round, tree: TREE };
		const imported = await importCredentials(path.join(dir, "home"), credsFile);
		writeFileSync(credsFile, "{}");
		row.import = imported;
		checks.check(imported.code === 0, `${state} ${round}: omp auth import stored the two accounts`, imported.output.slice(-300));

		const p1 = new Rpc(home, ws, ["--model", MODEL, "--session-id", sid], "p1");
		row.p1Answer = await p1.prompt(`PID:${pid} SPAWN=acct:Kept:${pid}s start the subagent`, 240_000);
		for (let i = 0; i < 60 && !stub.calls().some(c => c.pid === `${pid}s` && c.status === 200); i++) await sleep(1000);
		await sleep(2000);
		row.p1Exit = await p1.stop();
		p1.dump(path.join(dir, "p1-frames.jsonl"));
		const p1Calls = stub.calls();
		const p1Parent = accountsOf(p1Calls.filter(c => c.pid === pid && c.status === 200));
		const p1Sub = accountsOf(p1Calls.filter(c => c.pid === `${pid}s` && c.status === 200));
		row.p1ParentAccounts = p1Parent;
		row.p1SubAccounts = p1Sub;

		const files = subagentFiles(home);
		row.subagentFiles = files.map(f => path.relative(dir, f));
		const file = files[0];
		if (files.length !== 1 || !file) {
			checks.check(false, `${state} ${round}: program 1 left exactly one subagent transcript with a spawn spec`, { files: row.subagentFiles, p1Parent, p1Sub });
			checks.row(row);
			stub.stop();
			continue;
		}
		const init = records(file).find(r => r.type === "session_init" && r.spawnSpec);
		row.storedCredentialSource = init.spawnSpec.policy?.credentialSourceSessionId === undefined ? "absent" : "present";
		row.subagentPins = records(file).filter(r => r.type === "credential_pin").length;
		const agentId: string = init.spawnSpec.identity?.agentId ?? path.basename(file, ".jsonl");
		row.agentId = agentId;
		row.edited = damage(file, state);

		const pin = p1Parent.length === 1 && p1Parent[0] === "acc2" ? 1 : 2;
		row.pinned = `acc${pin}`;
		const t2 = Date.now();
		const p2 = new Rpc(home, ws, ["--model", MODEL, "--session-id", sid], "p2");
		const from = p2.frames.length;
		row.pinAnswer = await p2.prompt(`/session pin ${pin}`, 60_000);
		await sleep(500);
		row.pinReply = p2.framesWith("ccount", from).slice(0, 4);
		row.p2Answer = await p2.prompt(`PID:${pid}p MSG=${agentId}:${pid}r message the subagent`, 240_000);
		for (let i = 0; i < 120 && !stub.calls().some(c => c.pid === `${pid}r` && c.status === 200); i++) await sleep(1000);
		await sleep(3000);
		row.p2Exit = await p2.stop();
		p2.dump(path.join(dir, "p2-frames.jsonl"));
		const calls = stub.calls();
		stub.stop();
		const p2Parent = accountsOf(calls.filter(c => c.t >= t2 && c.pid === `${pid}p` && c.status === 200));
		const revived = accountsOf(calls.filter(c => c.t >= t2 && c.pid === `${pid}r` && c.status === 200));
		row.p2ParentAccounts = p2Parent;
		row.revivedAccounts = revived;
		row.parentWriteResult = calls.filter(c => c.t >= t2 && c.pid === `${pid}p` && c.afterTool).map(c => c.toolResult);
		row.otherPaths = [...new Set(calls.filter(c => c.kind === "other").map(c => `${c.method} ${c.path}`))];
		checks.row(row);
		console.log(
			`     ${state} round ${round} (${TREE}): program 1 main ${JSON.stringify(p1Parent)}, subagent ${JSON.stringify(p1Sub)}; pinned acc${pin}; program 2 main ${JSON.stringify(p2Parent)}; revived subagent ${JSON.stringify(revived)}`,
		);
		checks.check(p1Sub.length > 0, `${state} ${round}: program 1's subagent reached the model`, p1Sub);
		// The pin must hold in the main session, or the case shows nothing about its subagent.
		checks.check(p2Parent.length === 1 && p2Parent[0] === `acc${pin}`, `${state} ${round}: program 2's main session uses the pinned account`, { p2Parent, reply: row.pinReply });
		checks.check(revived.length > 0, `${state} ${round}: the revived subagent reached the model`, { revived, write: row.parentWriteResult });
	}
}
checks.end(`h68acct on ${TREE}`);
