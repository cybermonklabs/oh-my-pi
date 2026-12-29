/**
 * `omp --session-id <id> --preset <name>` whose id is unused at the first lookup, but which another launch stores
 * before this launch's claimed recheck: the launch resumes that session, and the preset's thinking level, which seeds
 * only a fresh session, must not overwrite the resumed session's own level.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getProjectDir, logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";

import { createSessionDefaults } from "./helpers/session-defaults";
import { headlessArgs } from "./helpers/Ucodingagen29";

const ID = "019ea530-5e55-7000-8000-0000000051e1";

afterEach(() => {
	clearOmpExtensionCliRoots();
	logger.endTiming();
});

describe("omp --session-id with --preset", () => {
	it("keeps a session another launch stored before the claimed recheck free of the preset's thinking level", async () => {
		await using dir = await TempDir.create("@pi-session-id-preset-");
		const authStorage = await AuthStorage.create(":memory:");
		// Another launch stores the id after this launch's first lookup and before its claimed recheck.
		const createWithSessionId = SessionManager.createWithSessionId.bind(SessionManager);
		const creations: string[] = [];
		let stored: string | undefined;
		const createSpy = spyOn(SessionManager, "createWithSessionId").mockImplementation(
			async (cwd, sessionDir, sessionId, isHeld) => {
				const timestamp = "2026-11-01T10:00:00.000Z";
				stored = path.join(sessionDir ?? dir.path(), `2026-11-01T10-00-00-000Z_${sessionId}.jsonl`);
				const rows = [
					// The launch's own project, so opening it moves startup nowhere.
					{ type: "session", version: 3, id: sessionId, timestamp, cwd: getProjectDir() },
					{ type: "thinking_level_change", id: "thinking", parentId: null, timestamp, thinkingLevel: "high" },
					{
						type: "message",
						id: "user",
						parentId: "thinking",
						timestamp,
						message: { role: "user", content: "stored by another launch", timestamp: Date.parse(timestamp) },
					},
				];
				await Bun.write(stored, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
				const creation = await createWithSessionId(cwd, sessionDir, sessionId, isHeld);
				creations.push(creation.status);
				return creation;
			},
		);
		const thinkingWrites: unknown[] = [];
		let resumed: SessionManager | undefined;
		let resumedSession: { file: string | undefined; id: string | undefined } | undefined;
		const quitSpy = spyOn(postmortem, "quit").mockImplementation(async () => {});
		const argv = ["--session-id", ID, "--preset", "deep", "--print", "hello"];
		try {
			await runRootCommand(headlessArgs(argv, dir.path()), argv, {
				discoverAuthStorage: async () => authStorage,
				settings: Settings.isolated({
					"marketplace.autoUpdate": "off",
					modelPresets: {
						deep: { modelRoles: { default: "anthropic/claude-sonnet-4-5" }, defaultThinkingLevel: "low" },
					},
				}),
				createAgentSession: async options => {
					resumed = options?.sessionManager;
					resumedSession = { file: resumed?.getSessionFile(), id: resumed?.getSessionId() };
					const session = {
						...createSessionDefaults(),
						extensionRunner: undefined,
						model: { provider: "anthropic", id: "test-model" },
						settings: Settings.isolated(),
						sessionManager: resumed,
						subscribe: () => {},
						setScopedModelsRefresher: () => {},
						getAllToolNames: () => [],
						validateRetryFallbackChains: () => {},
						disableStopTimeTodoReminders: () => {},
						setTextOutputCommitted: () => {},
						setThinkingLevel: (level: unknown) => {
							thinkingWrites.push(level);
						},
						prompt: async () => {},
						dispose: () => resumed?.close(),
					} as unknown as AgentSession;
					return { session } as unknown as CreateAgentSessionResult;
				},
			});
		} finally {
			quitSpy.mockRestore();
			createSpy.mockRestore();
			authStorage.close();
			await resumed?.close().catch(() => undefined);
		}
		expect(creations, "the claimed recheck found the stored session").toEqual(["held"]);
		expect(resumedSession, "the launch resumed the stored session").toEqual({ file: stored, id: ID });
		expect(thinkingWrites, "the preset's level seeds only a fresh session").toEqual([]);
	}, 15_000);
});
