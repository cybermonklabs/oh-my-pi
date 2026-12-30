import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import * as natives from "@oh-my-pi/pi-natives";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Polls real OS process state (a kill or spawn has no event to await), bounded at ~3s. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

describe.skipIf(process.platform === "win32")("createAgentSession bash.reapBackground", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: string;
	let session: AgentSession | undefined;
	/** Children a case started, killed after it whatever it asserted. */
	const spawned: number[] = [];

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		for (const pid of spawned.splice(0)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
		removeSyncWithRetries(tempDir);
	});

	/** Starts `command` with the real bash tool as agent `ownerId` on `jobs`; returns the child's pid. */
	async function startChild(jobs: AsyncJobManagerApi, ownerId: string, command: string): Promise<number> {
		const tool = new BashTool({
			cwd: tempDir,
			settings: session!.settings,
			hasUI: false,
			backgroundLifecycle: "interactive",
			asyncJobManager: jobs,
			getAgentId: () => ownerId,
			getSessionId: () => session!.sessionManager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		});
		const result = await tool.execute(`bg-${ownerId}`, { command: `${command} >/dev/null 2>&1 &` });
		const [job] = result.details?.backgroundJobs ?? [];
		if (!job) throw new Error(`${command} was not published as a job`);
		expect(jobs.getJob(job.id)?.origin).toBe("shellChild");
		let pid = 0;
		await waitFor(() => {
			const pids = [...(jobs.getJob(job.id)?.process?.pids() ?? [])];
			pid = natives.processInfo(pids).find(proc => proc.command.includes(command))?.pid ?? 0;
			return pid > 0;
		}, `${command}'s pid`);
		spawned.push(pid);
		return pid;
	}

	/** Survival is real OS process state with no event to await: sample it for 1 s. */
	async function expectAlive(pid: number): Promise<void> {
		for (let i = 0; i < 10; i++) {
			expect(alive(pid)).toBe(true);
			await Bun.sleep(100);
		}
	}

	it.each([
		[false, "keeps"],
		[undefined, "kills"],
		[true, "kills"],
	] as const)(
		"with bash.reapBackground %p, the session's job manager %s a subagent's `&` children",
		async (reapBackground, fate) => {
			tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-reap-background-${Snowflake.next()}-`));
			vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([]);
			({ session } = await createAgentSession({
				...bareSessionOptions(),
				cwd: tempDir,
				agentDir: path.join(tempDir, "agent"),
				modelRegistry,
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				sessionManager: SessionManager.inMemory(tempDir),
				settings: Settings.isolated(reapBackground === undefined ? {} : { "bash.reapBackground": reapBackground }),
				backgroundLifecycle: "interactive",
			}));
			const jobs = session.asyncJobManager!;
			// A subagent's jobs end when it finishes (the task executor's reap) or with the manager.
			const reaped = await startChild(jobs, "Sub", "/bin/sleep 311");
			const leftToDispose = await startChild(jobs, "Other", "/bin/sleep 312");

			await jobs.cancelAndReapOwnerJobs("Sub", Date.now() + 2_000);
			if (fate === "kills") await waitFor(() => !alive(reaped), "the reaped subagent's child to die");
			else await expectAlive(reaped);

			await session.dispose();
			session = undefined;
			if (fate === "kills") await waitFor(() => !alive(leftToDispose), "the child left to dispose to die");
			else await expectAlive(leftToDispose);
		},
	);
});
