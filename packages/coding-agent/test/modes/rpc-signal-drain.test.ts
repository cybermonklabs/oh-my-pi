/**
 * Contract: when a signal ends an RPC-mode process, its teardown disposes the session and then drains the RPC writer
 * before the process exits, so a history-guard failure the session's final flush sends as an error notice still
 * reaches the client, also behind output the client has not read yet.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

/** Notify frames the child queues ahead of the failure's notice: four times a 64 KiB pipe buffer. */
const FILLER_FRAMES = 8;
const FILLER_BYTES = 32 * 1024;
const QUEUED_MARKER = "filler queued";
/** How long the test leaves the child's stdout unread after the signal, unless the child exits first. */
const EXIT_WAIT_MS = 5_000;

describe("RPC mode's signal teardown", () => {
	// If this regresses, a guard failure the session's dispose sends as an RPC notice is still queued behind output the
	// client has not read when the signal's exit runs, and the client never receives it.
	it("drains a guard failure's notice queued behind unread output before the process exits", async () => {
		await using temp = await TempDir.create("@rpc-signal-drain-");
		const fixturePath = temp.join("runtime.ts");
		const sourceDir = path.resolve(import.meta.dir, "../../src");
		const utilsIndex = path.resolve(import.meta.dir, "../../../utils/src/index.ts");
		await Bun.write(
			fixturePath,
			`
import { createAgentSession, Settings } from ${JSON.stringify(path.join(sourceDir, "sdk.ts"))};
import { runRpcMode } from ${JSON.stringify(path.join(sourceDir, "modes/rpc/rpc-mode.ts"))};
import { SessionHistoryNotLoadedError } from ${JSON.stringify(path.join(sourceDir, "session/session-history-error.ts"))};
import { postmortem } from ${JSON.stringify(utilsIndex)};
globalThis.fetch = async () => { throw new Error("Offline drain fixture refuses network"); };
// A signal ends the process through postmortem's cleanup, as for the CLI.
postmortem.installProcessHandlers();
const { session } = await createAgentSession({
  cwd: process.cwd(),
  toolNames: [],
  enableMCP: false,
  enableLsp: false,
  disableExtensionDiscovery: true,
  settings: Settings.isolated({ "compaction.enabled": false }),
});
await runRpcMode(session, {
  headless: true,
  setToolUIContext(ui) {
    // Unreported until the session's final flush at dispose, which sends it as a "session-history" notice.
    session.sessionManager.recordExtensionHistoryFailure(new SessionHistoryNotLoadedError("read the transcript at exit"));
    for (let frame = 0; frame < ${FILLER_FRAMES}; frame++) ui.notify("filler " + frame + " " + "x".repeat(${FILLER_BYTES}));
    process.stderr.write(${JSON.stringify(`${QUEUED_MARKER}\n`)});
  },
});
`,
		);
		// The child's stdout is a FIFO whose read end the test holds unread, so the kernel's pipe buffer fills and the
		// child's writer backs up: a pipe Bun.spawn makes is read into the parent's buffer whether the test reads or not.
		const fifoPath = temp.join("stdout.fifo");
		expect(Bun.spawnSync(["mkfifo", fifoPath]).exitCode).toBe(0);
		const stdoutFd = fs.openSync(fifoPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		const child = Bun.spawn(["sh", "-c", 'exec "$0" "$1" > "$2"', process.execPath, fixturePath, fifoPath], {
			cwd: temp.path(),
			env: {
				PATH: Bun.env.PATH,
				HOME: temp.join("home"),
				PI_CODING_AGENT_DIR: temp.join("agent"),
				XDG_CONFIG_HOME: temp.join("config"),
				XDG_DATA_HOME: temp.join("data"),
				XDG_CACHE_HOME: temp.join("cache"),
				CI: "true",
				PI_NO_TITLE: "1",
			},
			stdin: "pipe",
			stdout: "ignore",
			stderr: "pipe",
			timeout: 25_000,
		});
		let stderr = "";
		const decoder = new TextDecoder();
		const stderrReader = child.stderr.getReader();
		while (!stderr.includes(QUEUED_MARKER)) {
			const { done, value } = await stderrReader.read();
			if (done) break;
			stderr += decoder.decode(value, { stream: true });
		}
		child.kill("SIGTERM");
		// Real time, deliberately: a teardown that drains blocks on the full pipe until the test reads, so the child is
		// still alive when this wait ends; one that does not drain exits during it, and nothing marks "would have exited
		// by now".
		const waited = Promise.withResolvers<false>();
		const timer = setTimeout(() => waited.resolve(false), EXIT_WAIT_MS);
		const exitedBeforeRead = await Promise.race([child.exited.then(() => true), waited.promise]);
		clearTimeout(timer);
		const output = await new Response(Bun.file(stdoutFd).stream()).text();
		fs.closeSync(stdoutFd);
		// A process that exits with output still queued can leave its last frame cut off mid-line.
		const lines = output.split("\n");
		const cutFrame = lines.pop() !== "";
		const frames = lines.map(line => JSON.parse(line) as unknown).filter(isRecord);
		const exitCode = await child.exited;
		for (;;) {
			const { done, value } = await stderrReader.read();
			if (done) break;
			stderr += decoder.decode(value, { stream: true });
		}
		const fillerAt = frames.findLastIndex(
			frame => typeof frame.message === "string" && frame.message.startsWith(`filler ${FILLER_FRAMES - 1} `),
		);
		const noticeAt = frames.findIndex(frame => frame.source === "session-history");
		expect(
			{
				exitedBeforeRead,
				exitCode,
				cutFrame,
				filler: fillerAt >= 0,
				notice: noticeAt >= 0,
				noticeAfterFiller: noticeAt > fillerAt,
			},
			stderr,
		).toEqual({
			exitedBeforeRead: false,
			exitCode: 143,
			cutFrame: false,
			filler: true,
			notice: true,
			noticeAfterFiller: true,
		});
	}, 30_000);
});
