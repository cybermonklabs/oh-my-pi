import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createModeHarness } from "./helpers/tcodingagen19";

describe("teardown while startup restores the draft", () => {
	/** A mode, the teardown that a signal runs once its start has begun, and the draft that the next launch finds. */
	async function createStartingMode() {
		const h = await createModeHarness();
		let teardown: ((reason: postmortem.Reason) => unknown) | undefined;
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			if (id === "session-teardown") teardown = callback;
			return register(id, callback, options);
		});
		const file = Bun.file(path.join(h.session.sessionManager.getArtifactsDir()!, "draft.txt"));
		return {
			h,
			signal: async () => void (await teardown!(postmortem.Reason.SIGTERM)),
			savedDraft: async () => ((await file.exists()) ? file.text() : undefined),
		};
	}

	it("keeps the draft that the teardown saved when startup goes on after it", async () => {
		const { h, signal, savedDraft } = await createStartingMode();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(h.mode, "initHooksAndCustomTools").mockImplementation(() => {
			entered.resolve();
			return release.promise;
		});
		try {
			const starting = h.mode.init({ suppressWelcomeIntro: true });
			await entered.promise;
			h.mode.composer.setText("typed during startup");
			await signal();
			release.resolve();
			await starting;
			expect(await savedDraft()).toBe("typed during startup");
		} finally {
			release.resolve();
			await h.dispose();
		}
	});

	it.each([
		["has read and deleted it, with an empty composer", "after", ""],
		["has read and deleted it, with typed text", "after", ", typed during startup"],
		["is about to read it, with typed text", "before", ", typed during startup"],
	] as const)("puts the last run's draft back when the signal comes while startup %s", async (_label, hold, typed) => {
		const { h, signal, savedDraft } = await createStartingMode();
		const { sessionManager } = h.session;
		await sessionManager.saveDraft("draft of the last run");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const consume = sessionManager.consumeDraft.bind(sessionManager);
		vi.spyOn(sessionManager, "consumeDraft").mockImplementation(async () => {
			const draft = hold === "after" ? await consume() : undefined;
			entered.resolve();
			await release.promise;
			return draft === undefined ? consume() : draft;
		});
		try {
			const starting = h.mode.init({ suppressWelcomeIntro: true });
			await entered.promise;
			h.mode.composer.setText(typed);
			const tornDown = signal();
			release.resolve();
			await Promise.all([starting, tornDown]);
			expect(await savedDraft()).toBe(`draft of the last run${typed}`);
		} finally {
			release.resolve();
			await h.dispose();
		}
	});
});
