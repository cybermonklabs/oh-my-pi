import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner, type BashSessionTransition } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import type { BuildSessionContextOptions, SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { refusalDisplayRows } from "../../agent/test/helpers";

/**
 * Regression for issue #3846: in-TUI `/resume` rebuilt the *previous*
 * session's display context before switching files. That call expands persisted
 * snapcompact archives and `openaiRemoteCompaction.replacementHistory` payloads
 * into messages, which can OOM on huge pre-fix sessions even though the loader
 * itself streams. The previous context is only needed for same-session reloads
 * (where `#didSessionMessagesChange` compares against the freshly rebuilt one);
 * different-session switches MUST skip that work.
 */
describe("AgentSession.switchSession previous-context build", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	const tempDirs: TempDir[] = [];
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		model = bundled;
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		while (sessions.length > 0) {
			await sessions.pop()?.dispose();
		}
		for (const dir of tempDirs.splice(0)) {
			try {
				await dir.remove();
			} catch {}
		}
	});

	function buildSession(
		tempDir: TempDir,
		extensionRunner?: ExtensionRunner,
		options: Pick<AgentSessionConfig, "rebuildSystemPrompt"> = {},
	): { session: AgentSession; sessionManager: SessionManager } {
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner,
			...options,
		});
		sessions.push(session);
		return { session, sessionManager };
	}

	/** Wrap `sessionManager.buildSessionContext` so each call's caller-visible
	 *  state (the manager's currently-loaded session file) is recorded in
	 *  invocation order. The constructor itself calls `buildSessionContext`
	 *  once; spying *after* construction means only switchSession-driven calls
	 *  are observed. */
	function instrumentBuildSessionContext(sessionManager: SessionManager): {
		calls: Array<{ sessionFile: string | undefined; transcript: boolean | undefined }>;
		restore: () => void;
	} {
		const calls: Array<{ sessionFile: string | undefined; transcript: boolean | undefined }> = [];
		const original = sessionManager.buildSessionContext.bind(sessionManager);
		const patched = (options?: BuildSessionContextOptions): SessionContext => {
			calls.push({ sessionFile: sessionManager.getSessionFile(), transcript: options?.transcript });
			return original(options);
		};
		sessionManager.buildSessionContext = patched as SessionManager["buildSessionContext"];
		return {
			calls,
			restore: () => {
				sessionManager.buildSessionContext = original;
			},
		};
	}

	it("skips building the previous display context when switching to a different session", async () => {
		const tempDir = TempDir.createSync("@pi-switch-prev-ctx-different-");
		tempDirs.push(tempDir);

		const { session, sessionManager } = buildSession(tempDir);
		sessionManager.appendMessage({ role: "user", content: "previous", timestamp: 1 });
		await sessionManager.flush();
		const previousSessionFile = sessionManager.getSessionFile();
		expect(previousSessionFile).toBeString();

		const otherManager = SessionManager.create(tempDir.path(), tempDir.path());
		otherManager.appendMessage({ role: "user", content: "target", timestamp: 2 });
		await otherManager.flush();
		const targetSessionFile = otherManager.getSessionFile();
		expect(targetSessionFile).toBeString();
		expect(targetSessionFile).not.toBe(previousSessionFile);
		await otherManager.close();

		const { calls, restore } = instrumentBuildSessionContext(sessionManager);
		try {
			const switched = await session.switchSession(targetSessionFile!);
			expect(switched).toBe(true);
			expect(session.sessionFile).toBe(targetSessionFile);
		} finally {
			restore();
		}

		// The previous session's display context MUST NOT be materialized. Only
		// the new target context (post-`setSessionFile`) should be built.
		expect(calls).toEqual([{ sessionFile: targetSessionFile!, transcript: undefined }]);
	});

	it("builds the previous display context for same-session reloads", async () => {
		const tempDir = TempDir.createSync("@pi-switch-prev-ctx-reload-");
		tempDirs.push(tempDir);

		const { session, sessionManager } = buildSession(tempDir);
		sessionManager.appendMessage({ role: "user", content: "current", timestamp: 1 });
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		expect(sessionFile).toBeString();

		const { calls, restore } = instrumentBuildSessionContext(sessionManager);
		try {
			const switched = await session.switchSession(sessionFile!);
			expect(switched).toBe(true);
			expect(session.sessionFile).toBe(sessionFile);
		} finally {
			restore();
		}

		// Same-session reload must snapshot the pre-reload context so
		// `#didSessionMessagesChange` can detect rollback edits.
		expect(calls).toEqual([
			{ sessionFile: sessionFile!, transcript: undefined },
			{ sessionFile: sessionFile!, transcript: undefined },
		]);
	});

	it("restores the previous session when cwd adoption is rejected", async () => {
		const sourceDir = TempDir.createSync("@pi-switch-cwd-source-");
		const targetDir = TempDir.createSync("@pi-switch-cwd-target-");
		tempDirs.push(sourceDir, targetDir);

		const { session, sessionManager } = buildSession(sourceDir);
		sessionManager.appendMessage({ role: "user", content: "source", timestamp: 1 });
		await sessionManager.flush();
		const previousSessionFile = sessionManager.getSessionFile();
		const targetManager = SessionManager.create(targetDir.path(), targetDir.path());
		targetManager.appendMessage({ role: "user", content: "target", timestamp: 2 });
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		const targetSessionFile = targetManager.getSessionFile();
		await targetManager.close();
		expect(previousSessionFile).toBeString();
		expect(targetSessionFile).toBeString();

		const onCwdChange = vi.fn(async () => false);
		const switched = await session.switchSession(targetSessionFile!, { onCwdChange });

		expect(switched).toBe(false);
		expect(onCwdChange).toHaveBeenCalledWith(targetDir.path(), sourceDir.path());
		expect(sessionManager.getSessionFile()).toBe(previousSessionFile);
		expect(sessionManager.getCwd()).toBe(sourceDir.path());
	});
	it("rejects callback-free switches across project directories", async () => {
		const sourceDir = TempDir.createSync("@pi-switch-no-callback-source-");
		const targetDir = TempDir.createSync("@pi-switch-no-callback-target-");
		tempDirs.push(sourceDir, targetDir);

		const { session, sessionManager } = buildSession(sourceDir);
		sessionManager.appendMessage({ role: "user", content: "source", timestamp: 1 });
		await sessionManager.flush();
		const previousSessionFile = sessionManager.getSessionFile();

		const targetManager = SessionManager.create(targetDir.path(), targetDir.path());
		targetManager.appendMessage({ role: "user", content: "target", timestamp: 2 });
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		const targetSessionFile = targetManager.getSessionFile();
		await targetManager.close();

		const switched = await session.switchSession(targetSessionFile!);

		expect(switched).toBe(false);
		expect(sessionManager.getSessionFile()).toBe(previousSessionFile);
		expect(sessionManager.getCwd()).toBe(sourceDir.path());
	});
	it("adopts a foreign replica without changing the local cwd", async () => {
		const sourceDir = TempDir.createSync("@pi-switch-collab-source-");
		const targetDir = TempDir.createSync("@pi-switch-collab-target-");
		const extraDir = TempDir.createSync("@pi-switch-collab-extra-");
		tempDirs.push(sourceDir, targetDir, extraDir);

		const { session, sessionManager } = buildSession(sourceDir);
		sessionManager.appendMessage({ role: "user", content: "source", timestamp: 1 });
		await sessionManager.flush();
		const targetManager = SessionManager.create(targetDir.path(), targetDir.path());
		targetManager.appendMessage({ role: "user", content: "host snapshot", timestamp: 2 });
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		const targetSessionFile = targetManager.getSessionFile();
		await targetManager.close();
		expect(targetSessionFile).toBeString();

		const processCwd = process.cwd();
		const onCwdChange = vi.fn(async () => {
			throw new Error("collab must not invoke cwd callback");
		});
		const switched = await session.switchSession(targetSessionFile!, {
			preserveLocalCwd: true,
			onCwdChange,
		});

		expect(switched).toBe(true);
		expect(onCwdChange).not.toHaveBeenCalled();
		expect(process.cwd()).toBe(processCwd);
		expect(sessionManager.getSessionFile()).toBe(targetSessionFile);
		expect(sessionManager.getCwd()).toBe(sourceDir.path());
		expect(sessionManager.getRecordedCwd()).toBe(targetDir.path());
		await sessionManager.addWorkspaceDirectory(extraDir.path());
		expect(await Bun.file(targetSessionFile!).text()).not.toContain(extraDir.path());
	});

	it("fails closed when cwd rollback throws after changing it", async () => {
		const sourceDir = TempDir.createSync("@pi-switch-cwd-error-source-");
		const targetDir = TempDir.createSync("@pi-switch-cwd-error-target-");
		tempDirs.push(sourceDir, targetDir);

		const { session, sessionManager } = buildSession(sourceDir);
		const targetManager = SessionManager.create(targetDir.path(), targetDir.path());
		targetManager.appendMessage({ role: "user", content: "target", timestamp: 2 });
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		const targetSessionFile = targetManager.getSessionFile();
		await targetManager.close();
		expect(targetSessionFile).toBeString();

		let actualCwd = sourceDir.path();
		let callbackCount = 0;
		const onCwdChange = vi.fn(async (newCwd: string, _previousCwd: string) => {
			actualCwd = newCwd;
			const call = callbackCount++;
			if (call === 0) throw new Error("settings reload failed");
			if (call === 1) throw new Error("cwd restore denied");
			return true;
		});

		await expect(session.switchSession(targetSessionFile!, { onCwdChange })).rejects.toThrow(
			/settings reload failed.*cwd restore denied.*process may remain in/,
		);

		expect(actualCwd).toBe(sourceDir.path());
		expect(onCwdChange).toHaveBeenCalledTimes(2);
		expect(onCwdChange).toHaveBeenNthCalledWith(2, sourceDir.path(), targetDir.path());
		expect(sessionManager.getCwd()).toBe(sourceDir.path());
		expect(session.isDisposed).toBe(true);
	});

	for (const where of ["rollback", "original"] as const) {
		it.each(refusalDisplayRows())(
			`finishes fail-closed cwd cleanup when the ${where} callback throws %s`,
			async (_label, failure) => {
				const sourceDir = TempDir.createSync("@pi-switch-unprintable-source-");
				const targetDir = TempDir.createSync("@pi-switch-unprintable-target-");
				tempDirs.push(sourceDir, targetDir);
				const { session } = buildSession(sourceDir);
				const target = SessionManager.create(targetDir.path(), targetDir.path());
				target.appendMessage({ role: "user", content: "target", timestamp: 2 });
				await target.ensureOnDisk();
				await target.flush();
				const file = target.getSessionFile();
				await target.close();
				if (!file) throw new Error("Expected target session file");
				let calls = 0;
				let transition: BashSessionTransition | undefined;
				const begin = BashRunner.prototype.beginSessionTransition;
				vi.spyOn(BashRunner.prototype, "beginSessionTransition").mockImplementation(
					function (this: BashRunner, options) {
						transition = begin.call(this, options);
						return transition;
					},
				);
				const outcome = await session
					.switchSession(file, {
						onCwdChange: async () => {
							if (calls++ === 0) throw where === "original" ? failure : new Error("settings reload failed");
							throw where === "rollback" ? failure : new Error("cwd restore denied");
						},
					})
					.then(
						() => undefined,
						reason => reason,
					);
				// beginDispose must run before the failure is reported; no further prompt may claim this session.
				expect(session.isDisposed, "The failed cwd rollback must fail closed").toBe(true);
				expect(transition?.newTarget.destination?.kind, "Bash ownership must settle after the failed switch").toBe(
					"current",
				);
				expect(transition?.newTarget.pending).toBeUndefined();
				expect(calls).toBe(2);
				expect(outcome).toBeInstanceOf(Error);
				expect((outcome as Error).message).toContain("cwd rollback failed");
				expect((outcome as Error).message).toContain("process may remain in");
			},
		);
	}

	for (const where of ["committed reconciler", "committed prompt", "rollback reconciler"] as const) {
		it.each(refusalDisplayRows())(
			`settles switch ownership after the ${where} throws %s`,
			async (_label, failure) => {
				const sourceDir = TempDir.createSync("@pi-switch-report-source-");
				const targetDir = TempDir.createSync("@pi-switch-report-target-");
				tempDirs.push(sourceDir, targetDir);
				let armed = false;
				const { session, sessionManager } = buildSession(sourceDir, undefined, {
					rebuildSystemPrompt: async () => {
						if (armed && where === "committed prompt") throw failure;
						return { systemPrompt: ["Test"] };
					},
				});
				const previous = session.sessionId;
				const target = SessionManager.create(targetDir.path(), targetDir.path());
				target.appendMessage({ role: "user", content: "target", timestamp: 2 });
				await target.ensureOnDisk();
				await target.flush();
				const file = target.getSessionFile();
				await target.close();
				if (!file) throw new Error("Expected target session file");
				let transition: BashSessionTransition | undefined;
				const begin = BashRunner.prototype.beginSessionTransition;
				vi.spyOn(BashRunner.prototype, "beginSessionTransition").mockImplementation(
					function (this: BashRunner, options) {
						transition = begin.call(this, options);
						return transition;
					},
				);
				if (where !== "committed prompt")
					session.setSessionSwitchReconciler(async () => {
						throw failure;
					});
				const original = new Error("switch rejected after cwd adoption");
				let cwdCalls = 0;
				armed = true;
				const outcome = await session
					.switchSession(file, {
						onCwdChange: async () => {
							cwdCalls++;
							if (where === "rollback reconciler" && cwdCalls === 1) throw original;
							return true;
						},
					})
					.then(
						value => ({ resolved: true, value, reason: undefined }),
						reason => ({ resolved: false, value: false, reason }),
					);
				expect(
					transition?.newTarget.destination?.kind,
					"Bash ownership must settle despite the failed report",
				).toBe("current");
				expect(transition?.newTarget.pending).toBeUndefined();
				if (where === "rollback reconciler") {
					expect(outcome.reason).toBe(original);
					expect(cwdCalls).toBe(2);
					expect(session.sessionId).toBe(previous);
				} else {
					expect(outcome).toMatchObject({ resolved: true, value: true });
					expect(session.sessionFile).toBe(file);
					expect(sessionManager.getCwd()).toBe(targetDir.path());
				}
				expect(session.isDisposed).toBe(false);
			},
		);
	}
	it("rejects reload when the session-before-switch hook cancels", async () => {
		const tempDir = TempDir.createSync("@pi-switch-reload-cancel-");
		tempDirs.push(tempDir);

		const emit = vi.fn(async () => ({ cancel: true }));
		const extensionRunner = {
			hasHandlers: (eventType: string) => eventType === "session_before_switch",
			emit,
		} as unknown as ExtensionRunner;
		const { session, sessionManager } = buildSession(tempDir, extensionRunner);
		sessionManager.appendMessage({ role: "user", content: "current", timestamp: 1 });
		await sessionManager.flush();
		const sessionFile = session.sessionFile;
		expect(sessionFile).toBeString();

		await expect(session.reload()).rejects.toThrow("Session reload cancelled");
		expect(emit).toHaveBeenCalledWith(
			expect.objectContaining({ type: "session_before_switch", targetSessionFile: sessionFile }),
		);
	});
});
