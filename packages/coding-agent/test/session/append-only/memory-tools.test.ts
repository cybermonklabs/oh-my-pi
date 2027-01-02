import { expect } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { TempDir } from "@oh-my-pi/pi-utils";
import { textOf } from "../../helpers/anthropic-gateway";
import { memoryBlock, namedBuiltinTools } from "../../helpers/prompt-tool-names";
import {
	APPEND_ONLY_TARGETS,
	defaultSettings,
	inventory,
	leadingDeveloperTexts,
	logical,
	type RecordedRequest,
	type WireRequest,
} from "./harness";

const MEMORY_TOOLS = ["recall", "reflect", "retain"];
const PROMPT_CHANGE_NOTICE = '<system-notice id="system-prompt-change">';

function memorySettings(dir: TempDir): Settings {
	return Settings.isolated({
		...defaultSettings,
		"memory.backend": "mnemopi",
		"mnemopi.autoRetain": false,
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.recallRelevance": "off",
		"autolearn.enabled": false,
	});
}

interface PromptTools {
	memory: string[];
	inventory: string[];
}

function callableTools(session: AgentSession): PromptTools {
	const callable = new Set([...session.getActiveToolNames(), ...session.getMountedToolCommandNames()]);
	return {
		memory: MEMORY_TOOLS.filter(name => callable.has(name)),
		inventory: session.getActiveToolNames().toSorted(),
	};
}

function promptTools(request: WireRequest): PromptTools {
	const notice = request.input?.findLast(
		item => item.role === "developer" && textOf(item.content).startsWith(PROMPT_CHANGE_NOTICE),
	);
	const prompt = notice ? textOf(notice.content) : leadingDeveloperTexts(request).join("\n\n");
	const named = new Set(namedBuiltinTools(memoryBlock(prompt)));
	const inventory = /^# Tool Inventory\n([^\n]+)/m.exec(prompt)?.[1];
	if (inventory === undefined) throw new Error("the prompt has no tool inventory");
	return { memory: MEMORY_TOOLS.filter(name => named.has(name)), inventory: inventory.split(", ").toSorted() };
}

function expectPromptsFollow(requests: RecordedRequest[], callable: PromptTools[]): void {
	expect(callable[0]?.memory, "the roster change left the callable memory tools as they were").not.toEqual(
		callable[1]?.memory,
	);
	expect(logical(requests).map(promptTools)).toEqual(callable);
}

for (const mounted of [true, false]) {
	for (const change of ["withdrawn", "withdrawn through /reload", "restored"]) {
		inventory(
			`the tools the prompt names follow ${mounted ? "a mounted" : "a top-level"} retain ${change}`,
			(_target, dir) => {
				const callable: PromptTools[] = [];
				return {
					bindPrompt: true,
					count: 2,
					options: {
						settings: memorySettings(dir),
						toolNames: mounted ? undefined : ["read", ...MEMORY_TOOLS],
					},
					async drive({ session, setClock }) {
						const roster = session.getEnabledToolNames();
						const withoutRetain = roster.filter(name => name !== "retain");
						if (change === "restored") await session.setActiveToolsByName(withoutRetain);
						callable.push(callableTools(session));
						await session.prompt("First turn.");
						const update = async () => {
							if (change !== "restored") await session.setActiveToolsByName(withoutRetain);
							else if (mounted) {
								await session.setActiveToolPresentation(roster, [
									...session.getMountedToolCommandNames(),
									"retain",
								]);
							} else await session.setActiveToolsByName(roster);
						};
						setClock(1);
						if (change === "withdrawn through /reload") await session.reloadAll(update);
						else await update();
						callable.push(callableTools(session));
						await session.prompt("Second turn.");
					},
					assert(requests) {
						expectPromptsFollow(requests, callable);
					},
				};
			},
			APPEND_ONLY_TARGETS,
		);
	}
}

inventory(
	"the tools the prompt names follow a reopen with other tools",
	(_target, dir) => {
		const settings = memorySettings(dir);
		const callable: PromptTools[] = [];
		return {
			bindPrompt: true,
			customPrefix: true,
			count: 2,
			options: { settings, toolNames: undefined },
			async drive({ session }) {
				callable.push(callableTools(session));
				await session.prompt("First turn.");
			},
			restarts: [
				{
					options: { settings, toolNames: ["read", "recall"] },
					async drive({ session, setClock }) {
						setClock(1);
						callable.push(callableTools(session));
						await session.prompt("Second turn.");
					},
				},
			],
			assert(requests) {
				expectPromptsFollow(requests, callable);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);
