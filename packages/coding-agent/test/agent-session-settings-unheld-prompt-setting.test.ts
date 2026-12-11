import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import pragmaticPersonality from "../src/prompts/system/personalities/pragmatic.md" with { type: "text" };
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	mockGatewayFetch,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

/** One-hour cache entries. */
const LONG_ENTRIES = "providers:\n  cacheRetention: long\n";

/** The first line the `pragmatic` personality renders into the system prompt. */
const PRAGMATIC_TEXT = pragmaticPersonality.split("\n", 1)[0] ?? "";

// `personality` renders into the system prompt only (it moves no tool definition). Its change starts one held
// rebuild; a later rebuild that would change nothing of its own (a memory backend's periodic refresh, a reload that
// finds nothing new) must not send it ahead of the hold.
describe("a configuration reload of a setting only the system prompt renders, on a bound prompt", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps the system prompt through a rebuild that changes nothing of its own", async () => {
		using tempDir = TempDir.createSync("@pi-declhold-unheld-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, LONG_ENTRIES);
		const settings = await Settings.loadIsolated({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			configFiles: [overlay],
		});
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
			toolNames: ["read", "task"],
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("first");
			await session.refreshBaseSystemPrompt();
			await session.prompt("second");
			const spies = (["refreshBaseSystemPrompt", "holdToolDeclarationChange"] as const).map(call =>
				vi.spyOn(session, call),
			);
			await Bun.write(overlay, `${LONG_ENTRIES}personality: pragmatic\n`);
			await settings.reloadFromDisk();
			await Promise.resolve();
			await Promise.all(spies.flatMap(spy => spy.mock.results.map(result => result.value)));
			for (const spy of spies) spy.mockRestore();
			await session.refreshBaseSystemPrompt();
			await session.prompt("third");
		} finally {
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}

		const [first, second, third] = gateway.requests;
		if (!first || !second || !third) throw new Error("Expected three requests");
		// Precondition: the rebuild alone changes nothing.
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		// The change would rewrite the whole cached prompt a moment after its last write, where a held change waits for
		// a lapse, a cut or five minutes.
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(first.system));
		expect(withoutCacheControl(third.system)).not.toContain(PRAGMATIC_TEXT);
	}, 60_000);
});
