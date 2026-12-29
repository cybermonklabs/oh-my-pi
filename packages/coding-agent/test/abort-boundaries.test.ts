import { afterEach, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ABORT_STOP_WAIT_MS, executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Shell, type ShellRunResult } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

afterEach(() => vi.restoreAllMocks());

function makeSession(cwd: string, extensionRunner?: ExtensionRunner) {
	const auth = createInMemoryAuthStorage();
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const agent = new Agent({ initialState: { model, systemPrompt: [], tools: [], messages: [] } });
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth),
		extensionRunner,
	});
	return { session, auth };
}

function shortenTimers(intervals: Map<number, number>) {
	const original = globalThis.setTimeout;
	return vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementation(((handler: () => void, ms?: number, ...args: unknown[]) =>
			original(
				handler,
				ms === undefined ? ms : (intervals.get(ms) ?? ms),
				...args,
			)) as typeof globalThis.setTimeout);
}

const resultAfterStop = { exitCode: 143, cancelled: true, timedOut: false } satisfies ShellRunResult;

test("a successful stop while user_bash is pending prevents the requested command from starting later", async () => {
	using tmp = TempDir.createSync("@pi-abort-held-hook-");
	const hookEntered = Promise.withResolvers<void>();
	const releaseHook = Promise.withResolvers<void>();
	const extensionRunner = {
		hasHandlers: (kind: string) => kind === "user_bash",
		emitUserBash: async () => {
			hookEntered.resolve();
			await releaseHook.promise;
			return undefined;
		},
		emit: async () => undefined,
	} as unknown as ExtensionRunner;
	const { session, auth } = makeSession(tmp.path(), extensionRunner);
	const marker = Bun.file(path.join(tmp.path(), "ran-after-stop"));
	try {
		const command = session.executeBash(": > ran-after-stop");
		await hookEntered.promise;
		expect(await marker.exists()).toBe(false);
		const stop = session.stopBash();
		releaseHook.resolve();
		const [unconfirmed, result] = await Promise.all([stop, command]);
		const wrote = await marker.exists();
		console.error(
			`held hook: unconfirmed=${JSON.stringify(unconfirmed)}; bash cancelled=${result.cancelled}; ran=${wrote}`,
		);
		expect(unconfirmed).toEqual([]);
		expect(wrote).toBe(false);
	} finally {
		releaseHook.resolve();
		await session.dispose();
		auth.close();
	}
});

test("a repeated abort keeps the original wait bound and an active fork gets stopped too", async () => {
	using tmp = TempDir.createSync("@pi-abort-busy-fork-");
	const originalFork = Shell.prototype.fork;
	const forkSpy = vi.spyOn(Shell.prototype, "fork").mockImplementation(function (this: Shell) {
		return originalFork.call(this);
	});
	const primaryStarted = Promise.withResolvers<AbortSignal>();
	const forkStarted = Promise.withResolvers<AbortSignal>();
	const primaryEnd = Promise.withResolvers<ShellRunResult>();
	const forkEnd = Promise.withResolvers<ShellRunResult>();
	let runCalls = 0;
	vi.spyOn(Shell.prototype, "run").mockImplementation(options => {
		if (++runCalls === 1) {
			primaryStarted.resolve(options.signal as AbortSignal);
			return primaryEnd.promise;
		}
		forkStarted.resolve(options.signal as AbortSignal);
		return forkEnd.promise;
	});
	vi.spyOn(Shell.prototype, "abort").mockResolvedValue();
	const { session, auth } = makeSession(tmp.path());
	try {
		const primary = session.executeBash("printf runner-primary");
		const primarySignal = await primaryStarted.promise;
		const fork = session.executeBash("printf runner-fork");
		const forkSignal = await forkStarted.promise;
		const timer = shortenTimers(new Map([[ABORT_STOP_WAIT_MS, 100]]));
		const stop = session.stopBash();
		session.abortBash();
		expect(forkSpy).toHaveBeenCalledTimes(1);
		expect(primarySignal.aborted).toBe(true);
		expect(forkSignal.aborted).toBe(true);
		forkEnd.resolve(resultAfterStop);
		const outcome = await Promise.race([
			Promise.all([stop, primary, fork]),
			// An independent watchdog detects a broken product timer.
			Bun.sleep(2_000).then(() => null),
		]);
		timer.mockRestore();
		expect(outcome).not.toBeNull();
		if (outcome === null) return;
		const [unconfirmed, primaryResult, forkResult] = outcome;
		console.error(
			`busy fork: unconfirmed=${JSON.stringify(unconfirmed)}; primary=${JSON.stringify(primaryResult.output)}; fork=${JSON.stringify(forkResult.output)}`,
		);
		// Only the run still going is named, and by its command: the answer tells the user what may still run.
		expect(unconfirmed).toEqual([{ command: "printf runner-primary", reason: "running" }]);
		expect(primaryResult.output).toContain("stop is not confirmed");
		expect(forkResult.output).not.toContain("stop is not confirmed");
		primaryEnd.resolve(resultAfterStop);
		// That run ended: its stop is confirmed now, so the next stop names nothing.
		expect(await session.stopBash()).toEqual([]);
	} finally {
		primaryEnd.resolve(resultAfterStop);
		forkEnd.resolve(resultAfterStop);
		await session.dispose();
		auth.close();
	}
});

test("a shell-reported deadline proves stop, while the JS watchdog cannot confirm a pending native run", async () => {
	using tmp = TempDir.createSync("@pi-abort-watchdog-");
	const running = Promise.withResolvers<ShellRunResult>();
	vi.spyOn(Shell.prototype, "abort").mockResolvedValue();
	vi.spyOn(Shell.prototype, "run").mockImplementation(options =>
		options.command === "printf deadline-from-shell"
			? Promise.resolve({ cancelled: true, timedOut: true })
			: running.promise,
	);
	const timer = shortenTimers(
		new Map([
			[1_000, 20],
			[6_000, 20],
			[ABORT_STOP_WAIT_MS, 20],
		]),
	);
	try {
		const native = await executeBash("printf deadline-from-shell", { cwd: tmp.path(), timeout: 1_000 });
		expect(native).toMatchObject({ cancelled: true, timedOut: true });
		const fallback = await executeBash("printf deadline-from-watchdog", { cwd: tmp.path(), timeout: 1_000 });
		console.error(`pending run at JS timeout: ${JSON.stringify(fallback)}`);
		expect(fallback).toMatchObject({ cancelled: false, timedOut: true, stopUnconfirmed: true });
	} finally {
		running.resolve(resultAfterStop);
		timer.mockRestore();
	}
});
