/**
 * Under `OMP_SESSION_EXCLUSIVE=1` a session that started fresh at a path, switched away from it, and switched back
 * to a transcript another process now holds stops the process, as every session another process holds does: the
 * mark that said it published nothing there belongs to the session it left, so the move off it is forbidden and
 * the owner's transcript is untouched. A session still at its own unpublished path moves to a sibling instead,
 * which this suite's in-process cases cover; the stop ends a process, so it is asserted out of process.
 *
 * The recipe is the review's own probe, kept as it discriminates: a flat absolute path for the fresh session, the
 * explicit `claim` option on the second switch, and both the first non-publication and the first successful switch
 * asserted before any claim is refused. Removing the marker reset in `#loadSessionFile` makes the child print a
 * generated sibling and exit 0 instead. The stop ends the process from a task it starts, which can run before the
 * switch returns, so the probe also prints the path the session holds when the process exits.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CODING_AGENT = path.resolve(import.meta.dir, "../..");

/** The review's probe, with the module under test given as its first argument and a scratch root as its second. */
const PROBE = `
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FileSessionStorage } from ${JSON.stringify(`${CODING_AGENT}/src/session/session-storage`)};
const { SessionManager } = await import(process.argv[2]);
const root = process.argv[3];
const file = path.join(root,'fresh.jsonl');
const other = path.join(root,'other.jsonl');
const a = new FileSessionStorage();
const b = new FileSessionStorage();
const header = (id) => JSON.stringify({type:'session',version:3,id,timestamp:new Date().toISOString(),cwd:root})+'\\n';
const fileHeaderId='01a1f600-0000-7000-8000-000000000011';
await b.writeTextAtomic(other,header('01a1f600-0000-7000-8000-000000000022'),{expectedSize:null});
let refuseWrites = true;
const deny = (p) => { if (p===file && refuseWrites) throw Object.assign(new Error('initial write intentionally refused'),{code:'ENOSPC'}); };
const lineAtomic = a.writeLinesAtomic.bind(a);
const lineSync = a.writeLinesSync.bind(a);
a.writeLinesSync = (p,l,o) => {deny(p); return lineSync(p,l,o);};
a.writeLinesAtomic = (p,l,o) => {deny(p); return lineAtomic(p,l,o);};
const pending = await SessionManager.open(file,undefined,a,{fresh:true,initialCwd:root,suppressBreadcrumb:true});
try { await pending.flush(); } catch {}
assert.equal(a.existsSync(file),false,'fresh file still unpublished');
await pending.setSessionFile(other);
assert.equal(pending.getSessionFile(),other,'other stored transcript was switched into');
refuseWrites = false;
await b.writeTextAtomic(file,header(fileHeaderId),{expectedSize:null});
a.acquireSessionClaim = async () => null;
a.claimSession = () => null;
a.sessionClaimHolder = () => Promise.resolve({host:'other-host',pid:1});
process.on('exit', () => fs.writeSync(1, 'process exits, resulting path: ' + pending.getSessionFile() + '\\n'));
await pending.setSessionFile(file,{claim:{}});
console.log('claim refused while loading stored transcript at original path, resulting path:', pending.getSessionFile());
await Bun.sleep(3500);
`;

it("stops the process instead of moving a session it switched back to that another process holds", async () => {
	const reviewDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fresh-switch-stop-"));
	try {
		const probe = path.join(reviewDir, "review-switch.ts");
		fs.writeFileSync(probe, PROBE);
		const claimDir = fs.mkdtempSync(path.join(reviewDir, "claim-"));

		const child = Bun.spawn(
			[process.execPath, probe, path.join(CODING_AGENT, "src/session/session-manager.ts"), claimDir],
			{
				cwd: CODING_AGENT,
				env: { ...process.env, TMPDIR: reviewDir, OMP_SESSION_EXCLUSIVE: "1" },
				stdout: "pipe",
				stderr: "pipe",
				signal: AbortSignal.timeout(15_000),
			},
		);
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({
			exitCode,
			stayed: stdout.includes("resulting path: ") && stdout.trimEnd().endsWith(path.join(claimDir, "fresh.jsonl")),
			stopped: stderr.includes("stops (open-elsewhere): another omp process holds its lease"),
		}).toEqual({ exitCode: 1, stayed: true, stopped: true });
	} finally {
		fs.rmSync(reviewDir, { recursive: true, force: true });
	}
}, 60_000);
