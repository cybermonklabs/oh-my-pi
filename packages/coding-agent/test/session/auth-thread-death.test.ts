/**
 * The auth thread's death (`session/auth-thread-host.ts`, `thread/rpc.ts`).
 *
 * In this process: once the shared death word is set, a credential call already in flight on a client's link rejects
 * within DEATH_BOUND_MS with the death error, and a call made after it rejects at once; neither waits for the link to
 * close. The thread is stopped in order first, so the word cannot end this test process.
 *
 * In a process of its own each (`fixtures/auth-thread-death-process.ts`), because the host's death path ends the
 * process: a dead thread ends it non-zero with the named fatal (killed, killed while main is busy, an uncaught error
 * inside the thread), a store that cannot open rejects the start by name, and the control with the thread alive
 * reaches STILL-ALIVE with its held lookup still pending, so the instrument can see a hang.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { authThreadLink, connectAuthClient } from "@oh-my-pi/pi-coding-agent/session/auth-thread-client";
import { AuthThreadHost } from "@oh-my-pi/pi-coding-agent/session/auth-thread-host";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A call in flight rejects within this many ms of the death word: the link reads the word every 50 ms. */
const DEATH_BOUND_MS = 500;
const FIXTURE = path.join(import.meta.dir, "fixtures", "auth-thread-death-process.ts");

type Settled = { status: "resolved" } | { status: "rejected"; name: string; message: string } | { status: "pending" };

function settle(call: Promise<unknown>): Promise<Settled> {
	return call.then(
		() => ({ status: "resolved" }) as const,
		(error: Error) => ({ status: "rejected", name: error.name, message: error.message }) as const,
	);
}

/** `call`'s state after `ms` (0: after one macrotask, so only a call settled at once reads settled). */
function stateAfter(call: Promise<Settled>, ms: number): Promise<Settled> {
	const { promise, resolve } = Promise.withResolvers<Settled>();
	const timer = setTimeout(() => resolve({ status: "pending" }), ms);
	void call.then(value => {
		clearTimeout(timer);
		resolve(value);
	});
	return promise;
}

test("a credential call in flight rejects once the death word is set, and a later call rejects at once", async () => {
	await using root = await TempDir.create("@auth-thread-death-");
	const host = await AuthThreadHost.start({ agentDir: root.path(), projectDir: root.path(), env: { ...process.env } });
	const { ends } = host.clientEnds("death-row");
	const client = await connectAuthClient(ends);
	const link = authThreadLink(client);
	if (!link) throw new Error("UNKNOWN: the client has no auth link");
	try {
		const ping = await link.call("ping", 642);
		// The thread holds this lookup: it waits for a revision main never sends, so no answer can come.
		link.notify("expectRevision", 1_000_000);
		const held = settle(client.keys.get("death-row"));
		// The control: with the thread alive the held lookup stays pending, so the instrument can see a hang.
		const whileAlive = await stateAfter(held, 300);
		await host.shutdown();
		const setAt = performance.now();
		Atomics.store(new Int32Array(ends.death), 0, 1);
		const afterDeath = await stateAfter(held, DEATH_BOUND_MS);
		const readAfterMs = Math.round(performance.now() - setAt);
		console.log(`death row: the held call read ${afterDeath.status} ${readAfterMs} ms after the death word`);
		const later = await stateAfter(settle(client.keys.get("death-row-later")), 0);
		let sync: string;
		try {
			sync = `returned ${client.credentials.has("death-row")}`;
		} catch (error) {
			sync = `threw ${(error as Error).message}`;
		}
		const dead = "RPC link death-row↔auth closed: the other end is dead";
		expect({ ping, whileAlive, afterDeath, later, sync }).toEqual({
			ping: 642,
			whileAlive: { status: "pending" },
			afterDeath: { status: "rejected", name: "RpcClosedError", message: dead },
			later: { status: "rejected", name: "RpcClosedError", message: dead },
			sync: expect.stringContaining("the other end is dead"),
		});
	} finally {
		link.close();
		ends.framePort.close();
		ends.replyPort.close();
		await host.shutdown();
	}
}, 60_000);

async function run(mode: string, extra: Record<string, string> = {}) {
	await using dir = await TempDir.create("@auth-thread-death-process-");
	const started = performance.now();
	const child = Bun.spawn([process.execPath, FIXTURE], {
		cwd: path.join(import.meta.dir, ".."),
		env: { ...process.env, AUTH_DEATH_MODE: mode, AUTH_DEATH_DIR: dir.path(), ...extra },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const wallMs = Math.round(performance.now() - started);
	console.log(
		`--- mode ${mode} code ${code} wall ${wallMs} ms\nSTDOUT:\n${stdout}\nSTDERR (tail):\n${stderr.slice(-1500)}`,
	);
	return { stdout, stderr, code, wallMs };
}

/** The fixture's timestamp on the line that starts with `marker`. */
function at(stdout: string, marker: string): number | undefined {
	const match = new RegExp(`^${marker}[^\\n]*@(\\d+)$`, "m").exec(stdout);
	return match ? Number(match[1]) : undefined;
}

test("control: with the thread alive, the held lookup stays pending and nothing ends the process", async () => {
	const r = await run("nokill");
	expect({
		ready: r.stdout.includes("READY"),
		asyncSettled: /ASYNC-(RESOLVED|REJECTED)/.test(r.stdout),
		stillAlive: r.stdout.includes("STILL-ALIVE"),
		code: r.code,
	}).toEqual({ ready: true, asyncSettled: false, stillAlive: true, code: 0 });
}, 60_000);

test("the auth thread dies: the process ends non-zero with the named fatal, within 5 s", async () => {
	const r = await run("kill");
	const kill = at(r.stdout, "KILL");
	expect({
		ready: r.stdout.includes("READY"),
		stillAlive: r.stdout.includes("STILL-ALIVE"),
		named: r.stderr.includes("The auth thread is dead"),
		nonZero: r.code !== 0,
		endedWithin5s: kill !== undefined && r.wallMs - kill < 5_000 + 3_000,
	}).toEqual({ ready: true, stillAlive: false, named: true, nonZero: true, endedWithin5s: true });
}, 60_000);

test("the auth thread dies while main is busy: the process still ends once main runs", async () => {
	const r = await run("blocked", { AUTH_DEATH_BLOCK_MS: "5000" });
	expect({
		ready: r.stdout.includes("READY"),
		stillAlive: r.stdout.includes("STILL-ALIVE"),
		named: r.stderr.includes("The auth thread is dead"),
		nonZero: r.code !== 0,
	}).toEqual({ ready: true, stillAlive: false, named: true, nonZero: true });
}, 60_000);

test("an uncaught error inside the auth thread: the client is told, not left waiting", async () => {
	const r = await run("throw");
	const lookup = /^MAIN-LOOKUP (\S+)/m.exec(r.stdout)?.[1];
	expect({
		threw: r.stdout.includes("THROW"),
		lookupPending: lookup === "PENDING-5S",
		stillAlive: r.stdout.includes("STILL-ALIVE"),
	}).toEqual({ threw: true, lookupPending: false, stillAlive: false });
}, 90_000);

test("the auth thread cannot open its store: start rejects with a named error, no hang", async () => {
	const r = await run("badopen");
	const rejected = /^START-REJECTED (\S+):/m.exec(r.stdout)?.[1];
	expect({
		pending10s: r.stdout.includes("START-PENDING-10S"),
		resolved: r.stdout.includes("START-RESOLVED"),
		rejectedWith: rejected !== undefined,
		code: r.code,
	}).toEqual({ pending10s: false, resolved: false, rejectedWith: true, code: 0 });
}, 60_000);
