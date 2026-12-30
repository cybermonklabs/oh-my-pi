/**
 * A live session whose ownership lease check could not complete keeps writing: the session daemon
 * never answers its claim, the request times out, and the session's own appends and whole rewrites
 * still reach its journal while nothing else writes. A close after such a timeout saves the edit it
 * owes and gives the claim up.
 *
 * These rows carry the behaviour of the fork's "PostgreSQL lease fence" rows onto this lease design:
 * there the lease is a database row whose lock can refuse a write, here it is a claim the session
 * daemon grants, and a claim it cannot answer leaves the holder writing offline.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { daemonBuildId } from "../../src/daemon/build";
import { daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import { localLeaseHeld } from "../../src/session/lease-client";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "../../src/session/move-control";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);

/** A running {@link holdingDaemon}: `asked` resolves with "asked" at the next request it holds. */
interface HoldingDaemon extends AsyncDisposable {
	asked(): Promise<string>;
}

/**
 * A stand-in daemon on this runtime dir's endpoint that welcomes a client and then never answers a
 * request, as a database holding the fork's lease row never lets its check finish. It prints "asked"
 * at each request and holds it until the process is killed. It runs in its own process because a
 * synchronous lease claim blocks this thread while it waits.
 */
async function holdingDaemon(): Promise<HoldingDaemon> {
	const welcome: DaemonWelcome = {
		v: DAEMON_PROTOCOL_VERSION,
		daemon: { pid: process.pid, build: daemonBuildId(), startedAt: Date.now() },
		caps: { [SESSION_LEASES_KIND]: SESSION_LEASES_CAPABILITY.version },
	};
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { IpcServer } from ${JSON.stringify(NATIVES)};
const [endpoint, welcome] = process.argv.slice(-2);
await IpcServer.listen(endpoint, { framing: "lines" }, conn => {
	let welcomed = false;
	conn.start(() => {
		if (welcomed) return process.stdout.write("asked");
		welcomed = true;
		conn.send(welcome);
	}, () => {});
});
process.stdout.write("ready");
for await (const _ of console) {}`,
			daemonEndpoint(),
			JSON.stringify(welcome),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	if (decoder.decode((await reader.read()).value) !== "ready") {
		child.kill("SIGKILL");
		throw new Error(`Stand-in daemon did not start: ${await new Response(child.stderr).text()}`);
	}
	return {
		asked: async () => decoder.decode((await reader.read()).value),
		async [Symbol.asyncDispose]() {
			reader.releaseLock();
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

function stored(file: string | undefined): string {
	return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

/** The session journals in `dir`, by name. */
function journals(dir: string): string[] {
	return fs.readdirSync(dir).filter(name => name.endsWith(".jsonl"));
}

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

/**
 * A new session in `temp` whose claim the stand-in daemon holds unanswered until it times out, with one
 * assistant turn saved by a whole rewrite.
 */
async function sessionPastLeaseTimeout(temp: TempDir, holding: HoldingDaemon) {
	const warn = spyOn(logger, "warn");
	let manager: SessionManager;
	let warnings: unknown[];
	try {
		// The claim this create sends is the request the stand-in holds; it returns once the request timed out.
		manager = SessionManager.create(temp.path(), temp.join("sessions"));
	} finally {
		warnings = warn.mock.calls.map(([message]) => message);
		warn.mockRestore();
	}
	expect(await holding.asked()).toStartWith("asked");
	expect(warnings).toContain("Session lease request timed out; continuing without the daemon");
	manager.appendMessage(userTurn("original user turn"));
	manager.appendMessage(createAssistantMessage("turn saved before the lease check"));
	await manager.rewriteEntries();
	const file = manager.getSessionFile();
	const id = manager.getSessionId();
	expect(stored(file)).toContain("turn saved before the lease check");
	expect(localLeaseHeld(getSessionsDir(), `session:${id}`)).toBe(true);
	return { manager, file, id };
}

describe("a session whose lease check timed out", () => {
	it("persists an idle append without another write", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using temp = TempDir.createSync("omp-lease-idle-append-");
		await using holding = await holdingDaemon();
		const pending = "append made after the lease check timed out";
		const { manager, file, id } = await sessionPastLeaseTimeout(temp, holding);
		try {
			manager.appendMessage(userTurn(pending));
			// Nothing else writes this store: only the session's own append can carry the entry.
			const settled = await manager.flush().then(
				() => undefined,
				(error: unknown) => error,
			);
			expect({
				settled,
				copies: stored(file).split(pending).length - 1,
				id: manager.getSessionId(),
				file: manager.getSessionFile(),
				journals: journals(temp.join("sessions")),
			}).toEqual({ settled: undefined, copies: 1, id, file, journals: [path.basename(file ?? "")] });
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 60_000);

	it("keeps an append made after the timeout ahead of the next ordinary append", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using temp = TempDir.createSync("omp-lease-idle-order-");
		await using holding = await holdingDaemon();
		const pending = "pending turn after the lease check timed out";
		const next = "ordinary turn after that";
		const { manager, file } = await sessionPastLeaseTimeout(temp, holding);
		try {
			manager.appendMessage(userTurn(pending));
			await manager.flush().catch(() => undefined);
			manager.appendMessage(userTurn(next));
			await manager.flush().catch(() => undefined);
			const body = stored(file);
			expect({
				pending: body.split(pending).length - 1,
				next: body.split(next).length - 1,
				ordered: body.indexOf(pending) < body.indexOf(next),
				file: manager.getSessionFile(),
			}).toEqual({ pending: 1, next: 1, ordered: true, file });
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 60_000);

	it("on close after the timeout, saves the whole-transcript edit and gives the claim up", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using temp = TempDir.createSync("omp-lease-idle-close-");
		await using holding = await holdingDaemon();
		const pending = "whole-transcript edit made after the lease check timed out";
		const { manager, file, id } = await sessionPastLeaseTimeout(temp, holding);
		let closed: unknown;
		try {
			const turn = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
			if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected the original turn");
			turn.message.content = pending;
			await manager.rewriteEntries().catch(() => undefined);
			manager.seal();
			closed = await manager.close().then(
				() => undefined,
				(error: unknown) => error,
			);
		} finally {
			await manager.close().catch(() => undefined);
		}
		const body = stored(file);
		expect({
			closed,
			edit: body.split(pending).length - 1,
			original: body.includes("original user turn"),
			held: localLeaseHeld(getSessionsDir(), `session:${id}`),
		}).toEqual({ closed: undefined, edit: 1, original: false, held: false });
	}, 60_000);
});
