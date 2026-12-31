/**
 * A SIGTERM ends the production ACP stdio mode (`runAcpMode`) while a session's close holds a Bash result the
 * session has not stored. Postmortem's cleanup deadline (10 s) ends the wait for the close and the process with it,
 * and the exit drops the result: standard error names it first, and the client, which no longer gets an answer, is
 * not the only one who could have known. A control lets the close store the result first: then nothing is named.
 * The child is `fixtures/acp-exit-held-close.ts`, the product's ACP mode and signal handlers over real stdio.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

/** The command of the fixture's queued Bash result (`HELD_CLOSE_COMMAND` there). */
const COMMAND = "queued Bash command of the exiting ACP session";

/** Hands each line `stream` carries to `onLine`, until the stream ends. */
async function scanLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
			pending = lines.pop()!;
			for (const line of lines) onLine(line);
		}
		pending += decoder.decode();
		if (pending) onLine(pending);
	} finally {
		reader.releaseLock();
	}
}

/**
 * Starts the fixture, opens a session, sends session/close of it and, once the session's disposal started (with
 * `release`, once the close answered too), sends SIGTERM. Reads the exit code, how long the exit took after the
 * signal, whether the close answered, whether the journal holds the result, and what standard error got.
 */
async function terminateDuringTheClose(mode: "release" | "hold") {
	using dir = TempDir.createSync("@pi-acp-exit-");
	const fixture = path.join(import.meta.dir, "fixtures", "acp-exit-held-close.ts");
	const child = Bun.spawn([process.execPath, fixture, dir.path(), dir.path(), mode], {
		cwd: dir.path(),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const opened = Promise.withResolvers<string>();
	const closeStarted = Promise.withResolvers<void>();
	const closeAnswered = Promise.withResolvers<void>();
	let answered = false;
	let journal: string | undefined;
	const stderr: string[] = [];
	const out = scanLines(child.stdout, line => {
		const message = JSON.parse(line);
		if (message.id === 2 && message.result?.sessionId) opened.resolve(message.result.sessionId);
		if (message.id === 3 && message.result) {
			answered = true;
			closeAnswered.resolve();
		}
	});
	const err = scanLines(child.stderr, line => {
		stderr.push(line);
		if (line.startsWith("JOURNAL ")) journal = line.slice("JOURNAL ".length);
		if (line === "CLOSE STARTED") closeStarted.resolve();
	});
	const send = (id: number, method: string, params: object) => {
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		child.stdin.flush();
	};
	const exitedTooSoon = child.exited.then(code => {
		throw new Error(`UNKNOWN: the ACP process exited (${code}) before the signal: ${stderr.join("\n")}`);
	});
	void exitedTooSoon.catch(() => undefined);
	try {
		send(1, "initialize", { protocolVersion: 1 });
		send(2, "session/new", { cwd: dir.path(), mcpServers: [] });
		const sessionId = await Promise.race([opened.promise, exitedTooSoon]);
		send(3, "session/close", { sessionId });
		await Promise.race([closeStarted.promise, exitedTooSoon]);
		if (mode === "release") await Promise.race([closeAnswered.promise, exitedTooSoon]);
		const signalled = performance.now();
		child.kill("SIGTERM");
		const code = await child.exited;
		const elapsed = Math.round(performance.now() - signalled);
		await Promise.all([out, err]);
		if (!journal) throw new Error("UNKNOWN: the fixture named no journal before the signal");
		return {
			code,
			elapsed,
			answered,
			stored: fs.readFileSync(journal, "utf8").includes(COMMAND),
			named: stderr.filter(line => line.includes(`\`${COMMAND}\``)),
		};
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await Promise.allSettled([out, err]);
	}
}

it("control: a SIGTERM after the ACP close stored the queued Bash result exits 143, and standard error names no result", async () => {
	const row = await terminateDuringTheClose("release");
	expect(row, JSON.stringify(row)).toMatchObject({ code: 143, answered: true, stored: true, named: [] });
}, 25_000);

it("names on standard error, before the exit's deadline ends it, a Bash result the ACP close held at a SIGTERM had not stored", async () => {
	const row = await terminateDuringTheClose("hold");
	expect(row, JSON.stringify(row)).toMatchObject({ code: 143, answered: false, stored: false });
	expect(row.elapsed, JSON.stringify(row)).toBeLessThan(20_000);
	expect(row.named, JSON.stringify(row)).toHaveLength(1);
	expect(row.named[0]).toContain("is not saved to session");
}, 25_000);
