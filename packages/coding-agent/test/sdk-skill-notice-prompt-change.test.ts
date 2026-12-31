import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgPersonality } from "@oh-my-pi/pi-coding-agent/session/settings";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { restoreEnvValue } from "./helpers/settings-test-state";

const SKILL = "pickup-watch";
const PROMPT_CHANGE = 'id=\\"system-prompt-change\\"';
const wireMessages = (body: string): Array<{ role: string; content: unknown }> => JSON.parse(body).messages;
const systemPrompt = (body: string) => JSON.stringify(wireMessages(body).filter(message => message.role === "system"));
/** Non-system messages whose content holds `needle`. */
const mentions = (body: string, needle: string) =>
	wireMessages(body).filter(message => message.role !== "system" && JSON.stringify(message.content).includes(needle))
		.length;

/** Answers every `fetch` with an "ok" completion that reads the prompt cache, so the head stays held. */
function captureCachedFetchBodies(): string[] {
	const bodies: string[] = [];
	const chunk = {
		choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
		usage: {
			prompt_tokens: 101,
			completion_tokens: 1,
			total_tokens: 102,
			prompt_tokens_details: { cached_tokens: 100 },
		},
	};
	spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((_input, init) => {
			bodies.push(String(init?.body ?? ""));
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		}),
	);
	return bodies;
}

describe("skill notice next to a prompt change notice", () => {
	let kit: LeanSessionKit;
	let cwd: string;
	let originalAgentDir: string;
	let originalClaudeConfigDir: string | undefined;
	let requests: string[];
	const turns = () => requests.filter(body => body.includes('"messages"'));

	beforeEach(() => {
		originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CONFIG_DIR;
		delete Bun.env.CLAUDE_CONFIG_DIR;
		originalAgentDir = getAgentDir();
		kit = new LeanSessionKit("omp-skill-prompt-change-", { keys: ["venice"] });
		cwd = kit.dir.join("work");
		fs.mkdirSync(cwd);
		spyOn(os, "homedir").mockReturnValue(kit.dir.path());
		setAgentDir(kit.dir.join(".omp", "agent"));
		requests = captureCachedFetchBodies();
	});

	afterEach(async () => {
		await kit[Symbol.asyncDispose]();
		vi.restoreAllMocks();
		restoreEnvValue("CLAUDE_CONFIG_DIR", originalClaudeConfigDir);
		setAgentDir(originalAgentDir);
	});

	it("tells a new skill that the prompt change notice does not list", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false, "autolearn.enabled": true });
		const session = await kit.start({
			cwd,
			agentDir: getAgentDir(),
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			model: getBundledModel("venice", "deepseek-v4-1-flash"),
			skills: undefined,
			toolNames: ["edit", "read"],
		});
		// The head is rendered with no tool that reads skill://, so its prompt lists no skills.
		await session.setActiveToolsByName(session.getEnabledToolNames().filter(name => name !== "read"));
		await session.sendUserMessage("first");
		expect(systemPrompt(turns().at(-1)!), "the head lists skills").not.toContain("skill://");
		await session.setActiveToolsByName([...session.getEnabledToolNames(), "read"]);
		await session.getToolByName("manage_skill")!.execute("call-create", {
			action: "create",
			name: SKILL,
			description: "Poll Apple store pickup",
			body: "# Pickup watch\n\nPoll the endpoint.",
		});
		// A rule change the held head does not show: the next turn carries a prompt change notice.
		cfgPersonality.override(settings, "pragmatic");
		await Promise.resolve();
		await session.proposeHeadRefresh();
		await session.sendUserMessage("second");

		const second = turns().at(-1)!;
		expect(mentions(second, PROMPT_CHANGE), "the rule change was not told").toBe(1);
		expect(systemPrompt(second)).not.toContain(SKILL);
		// That notice holds the head's tools, so it lists no skills: the skill notice must tell the new one.
		expect(mentions(second, SKILL), "the new skill was not told").toBe(1);
	});
});
