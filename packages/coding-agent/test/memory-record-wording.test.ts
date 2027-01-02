/**
 * What the model is told to keep when it stores a memory: the `retain` tool's description and
 * one-line summary, the Mnemopi and Hindsight memory instructions in the system prompt, the
 * system prompt of Mnemopi's fact extractor, the `learn` guidance auto-learn adds, the request of
 * auto-learn's capture turn, and the `memory` field of the `learn` tool. Each asks for a record a
 * later session can weigh (what was said or done, by whom, when, the reason given and where to find
 * it), not for "durable facts" or "explicit instructions" that end up stored as bare commands. The
 * CLI's tool list says the same to a person.
 */
import { describe, expect, it } from "bun:test";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { AutoLearnController, buildAutoLearnInstructions } from "@oh-my-pi/pi-coding-agent/autolearn/controller";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { renderMemoryInstructions } from "@oh-my-pi/pi-coding-agent/memory-backend/instructions";
import { resolveMemoryCompletionInput } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { renderMnemopiInstructions } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BUILTIN_TOOL_HELP } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";

/** Fails with the first part of a record that `text` does not ask for, or the fact wording it still uses. */
function expectAsksForRecord(text: string): void {
	for (const part of [/\bwhat was said or done\b/, /\bby whom\b/, /\bwhen\b/, /\breason given\b/]) {
		expect(text).toMatch(part);
	}
	expect(text).toMatch(/\bwhere to find it\b|\ba link or path to the source\b/);
	expect(text).toMatch(/\ba record, not\b|\bas a record, not as a rule or command\b/);
	expect(text).not.toMatch(/\bdurable facts\b|\bdurable, reusable knowledge\b|\bimportant facts\b/);
}

const kMemoryToolRefs = { recall: "recall", retain: "retain", reflect: "reflect" };
const kAutoLearnToolRefs = { manage_skill: "manage_skill", learn: "learn" };

function retainTool(scoping: "per-project" | "per-project-tagged"): MemoryRetainTool {
	const settings = Settings.isolated({ "memory.backend": "mnemopi", "mnemopi.scoping": scoping });
	return new MemoryRetainTool({ settings } as unknown as ToolSession);
}

describe("what the model is told to keep in a memory", () => {
	it.each(["per-project", "per-project-tagged"] as const)(
		"the retain tool's description asks for a record, not a rule (%s)",
		scoping => {
			expectAsksForRecord(retainTool(scoping).description);
		},
	);

	it("the retain tool's one-line summary, listed in the system prompt, asks for a record", () => {
		const { summary } = retainTool("per-project-tagged");
		expect(summary).toMatch(/\bwhat was said or done\b/);
		expect(summary).toMatch(/\bby whom\b/);
		expect(summary).not.toMatch(/\bfacts\b/);
	});

	it.each([
		["top-level, auto-retain on", false],
		["subagent", true],
	] as const)("the Mnemopi instructions ask for a record (%s)", (_label, subagent) => {
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		expectAsksForRecord(renderMnemopiInstructions(settings, subagent, kMemoryToolRefs));
	});

	it("the Hindsight instructions ask for a record", async () => {
		const settings = Settings.isolated({ "memory.backend": "hindsight", "hindsight.apiUrl": "http://127.0.0.1:9" });
		const text = renderMemoryInstructions(
			await hindsightBackend.buildDeveloperInstructions("/tmp", "/tmp", settings, undefined),
			{ toolRefs: kMemoryToolRefs },
		);
		if (text === undefined) throw new Error("the Hindsight backend gave no instructions");
		expectAsksForRecord(text);
	});

	it("the fact extractor treats its input as text to extract from and keeps a request as a record", () => {
		const { systemPrompt } = resolveMemoryCompletionInput("the prompt Mnemopi rendered", {
			task: {
				kind: "memory-extraction",
				input: "The reviewer asked on 2026-11-20 for tabs, to match the repository.",
			},
		});
		if (systemPrompt === undefined) throw new Error("the extraction call has no system prompt");
		expect(systemPrompt).toMatch(/\bnot a request to you\b/);
		for (const part of [/\bwho said or decided each thing\b/, /\bwhen\b/, /\breason given\b/, /\bsource link\b/]) {
			expect(systemPrompt).toMatch(part);
		}
		expect(systemPrompt).toMatch(/\ba request as a record of who asked for what, not as a command\b/);
		expect(systemPrompt).not.toMatch(/\bexplicit instructions to the assistant\b/);
	});

	it("the learn guidance auto-learn adds asks for a record", () => {
		const guidance = buildAutoLearnInstructions(kAutoLearnToolRefs);
		const withoutLearn = buildAutoLearnInstructions({ manage_skill: "manage_skill" });
		if (!guidance || withoutLearn === null) throw new Error("auto-learn gave no guidance");
		expectAsksForRecord(guidance.slice(withoutLearn.length));
		expect(guidance).not.toMatch(/\bDurable fact\b/);
	});

	it("the capture turn auto-learn runs after a turn asks for a record when it asks for learn", () => {
		const listeners: ((event: AgentSessionEvent) => void)[] = [];
		const session = {
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => {};
			},
			getPlanModeState: () => undefined,
			getGoalModeState: () => undefined,
		};
		const captures: string[] = [];
		new AutoLearnController({
			session: session as unknown as AgentSession,
			settings: Settings.isolated({ "autolearn.enabled": true, "autolearn.autoContinue": true }),
			capture: async content => {
				captures.push(typeof content === "string" ? content : content(kAutoLearnToolRefs));
			},
		});
		const emit = (event: AgentSessionEvent) => {
			for (const listener of listeners) listener(event);
		};
		// Five tool calls reach the default `autolearn.minToolCalls`.
		for (let i = 0; i < 5; i++) {
			emit({ type: "tool_execution_end", toolCallId: `t${i}`, toolName: "read", result: null });
		}
		emit({ type: "agent_end", messages: [] });
		expect(captures).toHaveLength(1);
		expect(captures[0]).toMatch(/`learn`/);
		expectAsksForRecord(captures[0]);
		expect(captures[0]).not.toMatch(/\bdurable fact\b/);
	});

	it.each(["per-project", "per-project-tagged"] as const)(
		"the learn tool's memory field, as the model receives it, asks for a record (%s)",
		scoping => {
			const settings = Settings.isolated({
				"memory.backend": "mnemopi",
				"mnemopi.scoping": scoping,
				"autolearn.enabled": true,
			});
			const wire = toolWireSchema(new LearnTool({ settings } as unknown as ToolSession)) as {
				properties: { memory: { description: string } };
			};
			const { description } = wire.properties.memory;
			for (const part of [/\bwhat was said or done\b/, /\bby whom\b/, /\bwhen\b/, /\breason given\b/]) {
				expect(description).toMatch(part);
			}
			expect(description).toMatch(/\bwhere to find it\b/);
			expect(description).not.toMatch(/\bdurable\b/);
		},
	);

	it("the CLI's tool list says retain keeps a record", () => {
		const { summary } = BUILTIN_TOOL_HELP.retain;
		expect(summary).toMatch(/\bwhat was said or done\b/);
		expect(summary).not.toMatch(/\bfacts\b/);
	});
});
