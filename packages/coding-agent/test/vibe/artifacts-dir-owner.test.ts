/**
 * Contract: a vibe worker spawned by a parent with no session file works in a temporary artifacts dir that stays in
 * the process-global artifacts-dir set (which `agent://`, `history://` and `artifact://` read) only while that parent
 * session lives. Before, nothing took it out, so a long-lived process that hosts many session-less sessions (an ACP
 * server started with `--no-session`, an SDK host) kept one entry per worker for its whole life.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { PathLike } from "node:fs";
import * as fs from "node:fs/promises";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";

/** A parent with no session file that reports its disposal, as an SDK session does: `dispose()` runs the callbacks. */
function disposableParent(): { session: ToolSession; dispose(): void } {
	const callbacks = new Set<() => void>();
	let disposed = false;
	const session = {
		cwd: "/tmp",
		settings: Settings.isolated(),
		asyncJobManager: new AsyncJobManager({ onJobComplete: () => {} }),
		getSessionId: () => "parent-session",
		getSessionFile: () => null,
		getArtifactsDir: () => null,
		taskDepth: 0,
		enableLsp: false,
		isDisposed: () => disposed,
		registerDisposeCallback: (callback: () => void) => {
			callbacks.add(callback);
			return () => callbacks.delete(callback);
		},
	} as unknown as ToolSession;
	return {
		session,
		dispose: () => {
			disposed = true;
			for (const callback of callbacks) callback();
			callbacks.clear();
		},
	};
}

/** Stub the worker's run and return the options it was launched with. */
function captureLaunch(): Promise<ExecutorOptions> {
	const captured = Promise.withResolvers<ExecutorOptions>();
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		captured.resolve(options);
		return {
			index: 0,
			id: options.id,
			agent: options.agent.name,
			agentSource: "bundled",
			task: options.task,
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 0,
		} as SingleResult;
	});
	return captured.promise;
}

describe("a session-less vibe worker's artifacts dir", () => {
	const dirs: string[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
		await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
	});

	it("leaves the artifacts-dir set when its parent session ends", async () => {
		const launched = captureLaunch();
		const parent = disposableParent();

		await VibeSessionRegistry.global().spawn(parent.session, { cli: "good", prompt: "work" });
		const { artifactsDir } = await launched;
		if (!artifactsDir) throw new Error("Expected the worker's artifacts dir");
		dirs.push(artifactsDir);

		expect(artifactsDirsFromRegistry()).toContain(artifactsDir);
		parent.dispose();
		expect(artifactsDirsFromRegistry()).not.toContain(artifactsDir);
	});

	it("stays out of the set when its parent ended before the dir was made", async () => {
		// If this regresses, a launch whose `mkdir` outlasts its parent's disposal registers the dir after the parent
		// ran its disposal callbacks, and nothing takes it out for the life of the process.
		const launched = captureLaunch();
		const parent = disposableParent();
		const mkdir = fs.mkdir;
		vi.spyOn(fs, "mkdir").mockImplementation((async (target: PathLike, options: never) => {
			if (String(target).includes("omp-vibe-")) parent.dispose();
			return mkdir(target, options);
		}) as typeof fs.mkdir);

		await VibeSessionRegistry.global().spawn(parent.session, { cli: "good", prompt: "work" });
		const { artifactsDir } = await launched;
		if (!artifactsDir) throw new Error("Expected the worker's artifacts dir");
		dirs.push(artifactsDir);

		expect(artifactsDirsFromRegistry()).not.toContain(artifactsDir);
	});
});
