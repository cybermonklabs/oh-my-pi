/**
 * Real RPC dispatch over a test session with two queued Bash results. The store refuses the first one's append every
 * time (an append under an entry the session does not hold); with `LOST_BASH_ABORT=yes` the branch summary's abort
 * lands as it is refused the second time. Writes `target` (the entry to navigate to) at start, and `witness.json`
 * (the appends tried, the Bash results the journal holds, and the session's own navigation result) once a navigation
 * has tried the first result twice.
 */
import { writeFileSync } from "node:fs";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { assistantMsg, createTestSession, userMsg } from "../utilities";

const { session, sessionManager } = await createTestSession({ inMemory: true });
const command = "first Bash command";
sessionManager.appendMessage(userMsg("root"));
const target = sessionManager.appendMessage(assistantMsg("target"));
sessionManager.appendMessage(userMsg("the branch being left"));
writeFileSync("target", target);
let streaming = true;
Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
for (const text of [command, "next Bash command"]) {
	session.recordBashResult(text, {
		output: text,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: text.length,
		outputLines: 1,
		outputBytes: text.length,
	});
}
streaming = false;
if (!session.hasPendingBashMessages) throw new Error("UNKNOWN: no Bash result was queued");
const attempts: string[] = [];
const append = sessionManager.appendMessage.bind(sessionManager);
sessionManager.appendMessage = message => {
	if (message.role !== "bashExecution") return append(message);
	attempts.push(message.command);
	if (message.command !== command) return append(message);
	if (attempts.length === 2 && process.env.LOST_BASH_ABORT === "yes") session.abortBranchSummary();
	return sessionManager.appendMessageToBranch(message, "missing-entry");
};
const navigateTree = session.navigateTree.bind(session);
session.navigateTree = async (...args) => {
	let result: unknown;
	try {
		const answer = await navigateTree(...args);
		result = answer;
		return answer;
	} finally {
		if (attempts.length === 2) {
			await session.flushToDisk();
			const commands = sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "bashExecution" ? [entry.message.command] : [],
				);
			writeFileSync("witness.json", JSON.stringify({ attempts, commands, result }));
		}
	}
};
await runRpcMode(session);
