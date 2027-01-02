import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

const PACKAGE_DIR = path.join(import.meta.dir, "..");
const WORKER = path.join(import.meta.dir, "fixtures", "fake-jsonl-worker.ts");

/**
 * An `omp acp` process that exits: the connection's teardown, registered as `omp acp` registers it, still closes a
 * session when the exit's callbacks start, and that close opens a fresh inference tunnel through the shared daemon
 * client (a memory consolidation's first embedding for a model no session used yet). Prints what the tunnel answered.
 * It runs as `bun -e` source in a child process, where a real exit can run, so its imports are dynamic.
 */
const EXITING_HOST = `
const path = await import("node:path");
const { postmortem } = await import("@oh-my-pi/pi-utils");
const { daemonClient } = await import("@oh-my-pi/pi-coding-agent/daemon/client");
const { InferConnection } = await import("@oh-my-pi/pi-coding-agent/daemon/modules/infer");
const { registerAcpTeardown } = await import("@oh-my-pi/pi-coding-agent/modes/acp/acp-mode");
const worker = process.env.FAKE_JSONL_WORKER;
// The daemon client the sessions used while they ran.
await daemonClient();
registerAcpTeardown(() => ({
	async dispose() {
		const { promise, resolve } = Promise.withResolvers();
		const connection = new InferConnection(
			async () => ({
				key: "embed:acp-exit-final",
				params: {
					worker: "embed",
					label: "fake embed worker",
					application: process.execPath,
					args: [worker],
					cwd: path.dirname(worker),
					env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
				},
			}),
			message => {
				if (message.id === "final") resolve({ answered: true, pid: message.pid });
			},
			error => resolve({ answered: false, error: error.message }),
		);
		connection.send({ type: "pid", id: "final" });
		process.stdout.write(JSON.stringify(await promise) + "\\n");
		await connection.close();
	},
}));
await postmortem.quit(0);
`;

describe("the process exit of an ACP server", () => {
	it("keeps the shared daemon client up until the connection's teardown is done, also for a tunnel a session's close opens then", async () => {
		await using daemon = await IsolatedDaemon.create();
		daemon.track((await daemonClient()).welcome.daemon.pid);
		const child = Bun.spawn([process.execPath, "-e", EXITING_HOST], {
			cwd: PACKAGE_DIR,
			env: { ...process.env, FAKE_JSONL_WORKER: WORKER },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		let outcome: { answered?: boolean; error?: string; pid?: number } | string;
		try {
			outcome = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
		} catch {
			outcome = stdout;
		}
		if (typeof outcome === "object" && outcome.pid) daemon.track(outcome.pid);

		expect({
			exitCode,
			answered: typeof outcome === "object" ? outcome.answered : outcome,
			error: typeof outcome === "object" ? outcome.error : undefined,
			stderr: exitCode === 0 ? "" : stderr,
		}).toEqual({ exitCode: 0, answered: true, error: undefined, stderr: "" });
	}, 60_000);
});
