import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as path from "node:path";
import {
	buildMemoryToolDeveloperInstructions,
	getMemoryRoot,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
	saveLearnedLesson,
} from "@oh-my-pi/pi-coding-agent/memories";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { cfgPersonality } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createInMemoryAuthStorage, reloadOverlay } from "./helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	mockGatewayFetch,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

/** One-hour cache entries. */
const LONG_ENTRIES = "providers:\n  cacheRetention: long\n";

/** Past the longest a held settings change waits while requests keep the cache warm. */
const PAST_HOLD_BOUND_MS = 6 * 60_000;

// A held settings change keeps the tool definitions of the request the conversation continues from. A hold that began
// on one branch kept that branch's definitions; after `/tree` to a reply whose request declared other definitions, the
// next request continues from that reply, and only its definitions read the cache entry it left.
describe("a settings change held on one branch, then /tree to a reply sent with other tool definitions", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("declares what the request of the reply /tree moved to declared", async () => {
		using tempDir = TempDir.createSync("@pi-declhold-tree-follow-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, LONG_ENTRIES);
		const settings = await Settings.loadIsolated({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			configFiles: [overlay],
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.join("sessions")),
			authStorage,
			modelRegistry,
			settings,
			model,
			toolNames: ["read", "bash"],
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("first");
			const firstReply = session.sessionManager
				.getBranchView()
				.find(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!firstReply) throw new Error("Expected the first reply on the branch");
			// The change is held, then goes out with the first request five minutes or more after it.
			await reloadOverlay({ session, settings, overlay }, `${LONG_ENTRIES}tools:\n  maxTimeout: 120\n`, [
				"holdToolDeclarationChange",
			]);
			now += PAST_HOLD_BOUND_MS;
			await session.prompt("second");
			// Putting the timeout back is held too: the tools keep what the second request declared.
			await reloadOverlay({ session, settings, overlay }, LONG_ENTRIES, ["holdToolDeclarationChange"]);
			// The user continues from the first reply while that change is still held.
			await session.navigateTree(firstReply.id);
			await session.prompt("third, on the branch from the first reply");
		} finally {
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}

		const [first, second, third] = gateway.requests;
		if (!first || !second || !third) throw new Error("Expected three requests");
		// Preconditions: the second request sent the changed definition under the same system prompt.
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		expect(withoutCacheControl(second.tools)).toContain("(default 120s)");
		// Tools come first in cache order: keeping the definitions of the branch the hold began on writes the whole
		// conversation again, where the first request's definitions read the entry its reply left.
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(first.system));
		expect(withoutCacheControl(third.tools)).toBe(withoutCacheControl(first.tools));
	}, 60_000);

	// Failure mode: a startup summary adopted while a settings change is held reaches the held prompt, which `/tree` to an
	// empty root and the primary request's capture then send.
	it("keeps startup memory out of a held settings prompt through /tree to an empty root and primary capture", async () => {
		using dir = TempDir.createSync("@pi-held-memory-empty-tree-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const overlay = dir.join("overlay.yml");
		const local = `${LONG_ENTRIES}memory:\n  backend: local\n`;
		await Bun.write(overlay, `${local}personality: default\n`);
		await saveLearnedLesson(dir.path(), dir.path(), { content: "FIRST-BRANCH-LESSON" });
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const settings = await Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.path(), configFiles: [overlay] });
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway model");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			settings,
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		const release = Promise.withResolvers<void>();
		let turn: Promise<unknown> | undefined;
		let detach: (() => void) | undefined;
		try {
			await session.prompt("first");
			const firstPrompt = [...session.agent.state.systemPrompt];
			const user = session.sessionManager
				.getBranchView()
				.find(entry => entry.type === "message" && entry.message.role === "user");
			if (!user) throw new Error("Expected the first real user turn");
			await reloadOverlay({ session, settings, overlay }, `${local}personality: pragmatic\n`);
			expect(cfgPersonality.get(settings)).toBe("pragmatic");
			expect(session.agent.state.systemPrompt).toEqual(firstPrompt);
			await session.navigateTree(user.id, { summarize: false });
			// The branch keeps the session's setup records (model, thinking level, reminders) and no message.
			expect(session.sessionManager.getBranch().some(entry => entry.type === "message")).toBe(false);
			expect(session.agent.state.systemPrompt).toEqual(firstPrompt);
			await buildMemoryToolDeveloperInstructions(dir.path(), dir.path(), settings, session);
			await saveLearnedLesson(dir.path(), dir.path(), { content: "NEXT-TRANSCRIPT-LESSON" });
			await Bun.write(
				path.join(getMemoryRoot(dir.path(), dir.path()), "memory_summary.md"),
				"REJECTED-HELD-STARTUP",
			);
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				session,
				dir.path(),
				dir.path(),
				settings,
				() => true,
			);
			const view = await buildMemoryToolDeveloperInstructions(dir.path(), dir.path(), settings, session);
			expect(view).toContain("FIRST-BRANCH-LESSON");
			expect(view).not.toContain("NEXT-TRANSCRIPT-LESSON");
			expect(view).not.toContain("REJECTED-HELD-STARTUP");
			const entered = Promise.withResolvers<void>();
			detach = session.agent.addBeforeModelCallHook(async () => {
				entered.resolve();
				await release.promise;
			});
			turn = session.prompt("after tree");
			await Promise.race([
				entered.promise,
				turn.then(() => {
					throw new Error("The primary request did not reach its capture checkpoint");
				}),
			]);
			// Nothing on the empty branch binds the prompt, so the run sends the held change with the branch's memory.
			const captured = session.agent.state.systemPrompt.join("\n");
			expect(captured).toContain("FIRST-BRANCH-LESSON");
			expect(captured).not.toContain("NEXT-TRANSCRIPT-LESSON");
			expect(captured).not.toContain("REJECTED-HELD-STARTUP");
			expect(gateway.requests).toHaveLength(1);
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				session,
				dir.path(),
				dir.path(),
				settings,
				() => true,
			);
			expect(session.agent.state.systemPrompt.join("\n")).not.toContain("REJECTED-HELD-STARTUP");
			release.resolve();
			detach();
			detach = undefined;
			await turn;
			const request = gateway.requests.at(-1);
			expect(withoutCacheControl(request?.system)).toContain("FIRST-BRANCH-LESSON");
			expect(withoutCacheControl(request?.system)).not.toContain("NEXT-TRANSCRIPT-LESSON");
			expect(withoutCacheControl(request?.system)).not.toContain("REJECTED-HELD-STARTUP");
		} finally {
			release.resolve();
			detach?.();
			try {
				await turn;
			} finally {
				await session.dispose();
				authStorage.close();
				gateway.restore();
			}
		}
	}, 60_000);
});
