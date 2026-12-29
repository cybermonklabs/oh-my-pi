import { afterEach, describe, expect, it, vi } from "bun:test";
import type { PathLike } from "node:fs";
import * as fs from "node:fs/promises";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { sdkDisposeCallbacks } from "../helpers/dispose-callbacks";
import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

/** A parent with no session file that runs its dispose callbacks as an SDK session does. */
function disposableParent(): { session: ToolSession; dispose(): void } {
	const { registerDisposeCallback, isDisposed, dispose } = sdkDisposeCallbacks();
	const session = vibeParent(new AsyncJobManager({ onJobComplete: () => {} }), {
		registerDisposeCallback,
		isDisposed,
	});
	return { session, dispose };
}

/** Stub the worker's run and return the options it was launched with. */
function captureLaunch(): Promise<ExecutorOptions> {
	const captured = Promise.withResolvers<ExecutorOptions>();
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		captured.resolve(options);
		return finishedVibeRun(options);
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

	it("is in the set for a parent that takes no dispose callbacks", async () => {
		// Such a host lists the dir for the life of the process, as before; `agent://` must still find the worker.
		const launched = captureLaunch();
		const parent = disposableParent();
		Reflect.deleteProperty(parent.session, "registerDisposeCallback");

		await VibeSessionRegistry.global().spawn(parent.session, { cli: "good", prompt: "work" });
		const { artifactsDir } = await launched;
		if (!artifactsDir) throw new Error("Expected the worker's artifacts dir");
		dirs.push(artifactsDir);

		expect(artifactsDirsFromRegistry()).toContain(artifactsDir);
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
