/**
 * `/resume` of a session read from its newest compaction on (`switchSession` → `setSessionFile`): the switch reads the
 * entries before the cut only when a context it builds needs them, and then gives the context the full open of that
 * session gives. The newest compaction of the session here is OpenAI-native, so an Anthropic model's context starts
 * at the older compaction, before the cut; an OpenAI Responses model's starts at the newest one.
 */
import { describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	deterministic,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	registerFoldedCards,
	user,
} from "./resume-tail-fixture";

describe("switch into a session read from its newest compaction on", () => {
	for (const departing of ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"] as const) {
		it(`reads the older entries a Claude model's context needs, switching from ${departing}`, async () => {
			using dir = TempDir.createSync("@omp-resume-switch-");
			registerFoldedCards();
			const undo = deterministic();
			const fixture = await generateEveryKindSession(dir.path(), { newest: "unreplayable" });
			const left = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			left.appendModelChange(departing);
			left.appendMessage(user("the session the switch leaves"));
			await left.ensureOnDisk();
			const leftFile = left.getSessionFile()!;
			await left.close();
			undo();

			// The full open restores the session's default model, Claude Sonnet, and gives the context to compare with.
			const reference = await openAgentSession(fixture.file, dir.path(), new FullReadStorage());
			const expected = JSON.stringify(reference.session.messages);
			try {
				expect(reference.path).toBe("full");
				expect(reference.session.model?.id).toBe("claude-sonnet-4-6");
			} finally {
				await reference.close();
			}

			// The models the reference open wrote, and a key for the bundled OpenAI models.
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("openai", "openai-test-key");
			const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
			const opened = await openAgentSession(leftFile, dir.path(), new FileSessionStorage(), {
				authStorage,
				modelRegistry,
			});
			try {
				expect(`${opened.session.model?.provider}/${opened.session.model?.id}`).toBe(departing);
				const before = { ...SessionManager.transcriptLoads };
				expect(await opened.session.switchSession(fixture.file)).toBe(true);
				expect(opened.session.sessionFile).toBe(fixture.file);
				// The switch opened the session from its newest compaction on, then read the entries before the cut.
				expect(SessionManager.transcriptLoads.partial - before.partial).toBe(1);
				expect(SessionManager.transcriptLoads.history - before.history).toBe(1);
				expect(opened.manager.isHistoryLoaded()).toBe(true);
				expect(opened.session.model?.id).toBe("claude-sonnet-4-6");
				expect(JSON.stringify(opened.session.messages)).toBe(expected);
			} finally {
				await opened.close();
				authStorage.close();
			}
		}, 180_000);
	}
});
