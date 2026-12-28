/**
 * One omp process start, for the legacy home sweep tests in `session-paths.test.ts`. The caller gives the home
 * (`HOME`), the temp root (`TMPDIR`) and the agent directory (`PI_CODING_AGENT_DIR`). Each run is a process of its
 * own, so the sweep of legacy home directories, which runs once per process, runs again.
 *
 * argv: `create <cwd> <out>` writes a session of one turn for `cwd` where omp files it, and writes `{ id, file }`
 * to `out`. `list <cwd> <out>` writes the id of each session the project listing of `cwd` finds to `out`.
 */
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const [action, cwd, out] = process.argv.slice(2);
if (cwd === undefined || out === undefined) throw new Error("usage: session-start-probe.ts create|list <cwd> <out>");

if (action === "create") {
	const session = SessionManager.create(cwd);
	try {
		session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-20250514",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await session.flush();
		await Bun.write(out, JSON.stringify({ id: session.getSessionId(), file: session.getSessionFile() }));
	} finally {
		await session.close();
	}
} else if (action === "list") {
	const sessions = await SessionManager.list(cwd);
	await Bun.write(out, JSON.stringify(sessions.map(session => session.id)));
} else {
	throw new Error(`unknown action: ${action}`);
}
// A timer some module left running would keep the process, and the test waiting on it, alive.
process.exit(0);
