/**
 * A kept-alive subagent of a parent without a session file writes its result and transcript into a temporary lease.
 * Its run ends and it parks; nothing in omp removes the lease. Its parent reads `agent://<id>` and `history://<id>`
 * from the lease, and a message revives it cold through the lifecycle manager that adopted it, from the transcript
 * there. The subagent runs on the real executor against a scripted model ({@link openReviveEnv}).
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { resetTemporaryLeasesForTests, temporaryLeasesForTests } from "@oh-my-pi/pi-coding-agent/task/temporary-leases";
import { openReviveEnv, SPAWN_MODEL, SPAWN_TASK, userTexts, WAKE_BODY } from "./revive-harness";

it("reads and revives a parked subagent whose result and transcript sit in its parent's temporary lease", async () => {
	// If this regresses, the run's end (or a later step) removes the lease of a kept-alive subagent: its parent gets
	// progress or `Not found` from `agent://<id>`, no transcript from `history://<id>`, and a message cannot revive it.
	const env = await openReviveEnv();
	const savedTmpdir = process.env.TMPDIR;
	// Leases go to `os.tmpdir()`: a root of this test's own.
	const tmp = path.join(env.root, "tmp");
	await fs.mkdir(tmp, { recursive: true });
	process.env.TMPDIR = tmp;
	resetTemporaryLeasesForTests();
	try {
		const root = env.createLiveParent();
		env.installColdReviver(root);
		const id = "LeaseWorker";
		const execution = await runStructuredSubagent({
			session: root.toolSession,
			invocationKind: "task",
			assignment: SPAWN_TASK,
			agent: "task",
			model: SPAWN_MODEL,
			identity: { id },
			keepAlive: true,
		});
		expect(execution.result.exitCode, execution.result.error).toBe(0);
		const lease = execution.artifactsDir;
		expect(path.dirname(lease)).toBe(tmp);
		expect(path.basename(lease)).toStartWith("omp-task-");
		await env.park(id);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");

		// The parent (session id `root-session`, no session file) reads the result and the transcript in its lease.
		const router = InternalUrlRouter.instance();
		const caller = { sessionId: root.toolSession.getSessionId?.() ?? undefined };
		const outputPath = path.join(lease, `${id}.md`);
		const output = await router.resolve(`agent://${id}`, caller);
		expect(output.sourcePath).toBe(outputPath);
		expect(output.content).toBe(await fs.readFile(outputPath, "utf8"));
		expect(output.content.trim().length).toBeGreaterThan(0);
		expect(await router.locate(`agent://${id}`, caller)).toBe(outputPath);
		const history = await router.resolve(`history://${id}`, caller);
		expect(history.sourcePath).toBe(path.join(lease, `${id}.jsonl`));
		expect(history.content).toContain(SPAWN_TASK);

		// A message revives it cold, from its transcript in the lease: the woken turn carries the spawn's task.
		env.dropWarmReviver(id);
		const sent = await env.ircSend(id);
		expect(sent.receipt.outcome).toBe("revived");
		const texts = userTexts(sent.request!);
		expect(texts.some(text => text.includes(SPAWN_TASK))).toBe(true);
		expect(texts.some(text => text.includes(WAKE_BODY))).toBe(true);
		expect(temporaryLeasesForTests()).toEqual([lease]);
	} finally {
		await env.close();
		for (const dir of temporaryLeasesForTests()) await fs.rm(dir, { recursive: true, force: true });
		resetTemporaryLeasesForTests();
		if (savedTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmpdir;
	}
}, 60_000);
