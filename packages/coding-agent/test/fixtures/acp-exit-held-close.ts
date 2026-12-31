/**
 * Child process for acp-exit-unstored-results.test.ts: the production ACP stdio mode (`runAcpMode`, with the
 * process's own signal handlers) serving one file-backed session that has a Bash result queued. The session's
 * disposal says on standard error when it starts, and with mode `hold` never ends. Arguments: the cwd, the agent dir,
 * and the mode (`release` or `hold`). Standard error gets the journal's path first.
 */
import { runAcpMode } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { postmortem, setAgentDir } from "@oh-my-pi/pi-utils";
import { createTestSession, userMsg } from "../utilities";

/** The parent test reads this command on standard error and in the journal (it holds the same text). */
const HELD_CLOSE_COMMAND = "queued Bash command of the exiting ACP session";

const [cwd, agentDir, mode] = Bun.argv.slice(2);
setAgentDir(agentDir!);
postmortem.installProcessHandlers();
await runAcpMode(async () => {
	const manager = SessionManager.create(cwd!, agentDir!, new FileSessionStorage());
	const { session } = await createTestSession({ sessionManager: manager });
	manager.appendMessage(userMsg("seed request"));
	manager.appendMessage(userMsg("seed follow-up"));
	await manager.ensureOnDisk();
	await session.flushToDisk();
	process.stderr.write(`JOURNAL ${manager.getSessionFile()}\n`);
	// A command that ended during a turn: its result waits in the Bash queue for the session's close.
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
	try {
		session.recordBashResult(HELD_CLOSE_COMMAND, {
			output: "done",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: 4,
			outputLines: 1,
			outputBytes: 4,
		});
	} finally {
		Reflect.deleteProperty(session, "isStreaming");
	}
	if (!session.hasPendingBashMessages) throw new Error("the fixture did not queue the Bash result");
	const dispose = session.dispose.bind(session);
	session.dispose = async options => {
		process.stderr.write("CLOSE STARTED\n");
		if (mode === "hold") await Promise.withResolvers<void>().promise;
		await dispose(options);
	};
	return session;
});
