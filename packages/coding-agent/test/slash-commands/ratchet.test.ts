import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgRatchetEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

function ratchet(tools = ["read", "eval", "task", "ask"], available = true) {
	const settings = Settings.isolated({ "ratchet.enabled": false });
	const h = acpSlash({
		settings,
		getEnabledToolNames: () => tools,
		getEvalPreludes: () => (cfgRatchetEnabled.get(settings) && available ? [{ name: "ratchet" }] : []),
	});
	return { ...h, settings, prompt: async (input: string) => ((await h.run(input)) as { prompt: string }).prompt };
}

describe("/ratchet slash command", () => {
	it("enables the prelude for the session only and submits the request as data inside the kickoff", async () => {
		const h = ratchet();
		const prompt = await h.prompt("/ratchet the inbox router in src/router, lower cost");
		expect(cfgRatchetEnabled.get(h.settings)).toBe(true);
		expect(h.settings.getGlobalSettings()).toEqual({});
		expect(prompt).toContain("<ratchet-request>\nthe inbox router in src/router, lower cost\n</ratchet-request>");
		expect(prompt).not.toContain("No `ask` in this session");
	});

	it("tells a session without ask to only continue fully approved flows", async () => {
		const prompt = await ratchet(["eval", "task"]).prompt("/ratchet");
		expect(prompt).toContain("No `ask` in this session: NEVER build or approve.");
		expect(prompt).toContain("No flow named");
	});

	it.each([
		["without the task tool", ["eval", "ask"], true, "/ratchet needs the task tool active."],
		[
			"when the session cannot host the prelude",
			undefined,
			false,
			"The ratchet eval prelude is unavailable in this session.",
		],
	])("refuses %s and leaves the prelude off", async (_case, tools, available, message) => {
		const h = ratchet(tools, available);
		expect(await h.run("/ratchet router")).toEqual({ consumed: true, failed: true });
		expect(cfgRatchetEnabled.get(h.settings)).toBe(false);
		expect(h.output).toHaveBeenCalledWith(message);
	});

	// If this regresses, the command leaves the editor, no turn starts and nothing says so.
	it("goes back to the editor when the session refuses its kickoff", async () => {
		const settings = Settings.isolated({ "ratchet.enabled": false });
		const prompt = vi.fn(async (_text: string, options?: { throwOnDrop?: boolean }) => {
			if (options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		});
		const h = tuiSlash({
			session: {
				isStreaming: false,
				settings,
				getEnabledToolNames: () => ["eval", "task"],
				getEvalPreludes: () => [{ name: "ratchet" }],
				prompt,
			},
		});
		const setRichText = vi.fn();
		Object.assign(h.composer, {
			pendingImages: [],
			pendingImageLinks: [],
			pendingAudios: [],
			pendingAudioLinks: [],
			richText: () => [],
			setRichText,
		});

		await h.run("/ratchet the triage flow");

		expect(prompt).toHaveBeenCalledTimes(1);
		expect(h.showError).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(setRichText.mock.calls)).toContain("/ratchet the triage flow");
	});
});
