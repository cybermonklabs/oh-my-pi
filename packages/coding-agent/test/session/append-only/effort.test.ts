/**
 * A reasoning effort change on a prefix-bound GPT-6.2 session goes as a `configuration_update` item at the end of
 * `input`, and the request-level `reasoning` stays as the first request sent it. Without `configuration_update`
 * support the change waits for a compaction. Opus and GPT-6.1 are the control rows.
 */
import { expect } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { APPEND_ONLY_TARGETS, defaultSettings, expectPrefix, inventory, logical, tail } from "./harness";

for (const off of [false, true]) {
	inventory(off ? "thinking-off" : "effort-change", () => ({
		count: 3,
		async drive({ session }) {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("First turn at high effort.");
			session.setThinkingLevel(off ? ThinkingLevel.Off : ThinkingLevel.Low);
			await session.prompt("After adjusting effort.");
			await session.prompt("One more turn.");
		},
		assert(requests) {
			const [first, changed, later] = logical(requests);
			expect(first!.reasoning, "baseline effort").toMatchObject({ effort: "high" });
			expect(
				tail(first!, changed!).filter(item => item.type === "configuration_update"),
				"effort update at the tail",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			expect(
				later!.input?.filter(item => item.type === "configuration_update"),
				"effort update was dropped or repeated",
			).toHaveLength(1);
			if (off)
				expect(JSON.stringify(requests), "Off sent a none effort or Juice item").not.toMatch(
					/"effort":"none"|Juice:/,
				);
		},
	}));
}

inventory(
	"effort waits for compaction without configuration_update",
	() => ({
		count: 5,
		customPrefix: true,
		bindPrompt: true,
		modelsYml: models =>
			models.replace(
				"compat: {supportsDeveloperRole: true}",
				"compat: {supportsDeveloperRole: true, supportsConfigurationUpdate: false}",
			),
		options: {
			settings: Settings.isolated({
				...defaultSettings,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["remote"],
				"compaction.remoteStreamingV2Enabled": false,
			}),
		},
		async drive({ session }) {
			expect(session.model?.compat).toMatchObject({ supportsConfigurationUpdate: false });
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Before changing effort.");
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("After changing effort.");
			await session.prompt("One more turn before compaction.");
			await session.compact();
			await session.prompt("After compaction.");
		},
		assert(requests) {
			const [first, changed, later, after] = logical(requests);
			expect(first!.reasoning, "initial effort").toMatchObject({ effort: "high" });
			expectPrefix({ reasoning: first!.reasoning }, { reasoning: changed!.reasoning });
			expectPrefix(first!, changed!);
			expectPrefix(changed!, later!);
			expect(requests.at(-2)?.compact, "compaction must precede the new effort").toBe(true);
			expect(after!.reasoning, "effort after compaction").toMatchObject({ effort: "low" });
			for (const request of requests) {
				expect(request.body.input?.some(item => item.type === "configuration_update") ?? false).toBe(false);
			}
		},
	}),
	APPEND_ONLY_TARGETS,
);
