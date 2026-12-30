// The provider boundary for tools, through a real subagent over the pi-native transport: the agent loop builds each
// provider-bound spec from pi-ai's `Tool` fields and the projection builds each tool new from `PROVIDER_TOOL_FIELDS`,
// so no own field of the coding agent's tool classes (its session, runner, label, load mode, an extension wrapper's
// inner tool) is in the POST. The row lists the posted tools' keys outside those fields. Control: the POST carried the
// `read` tool, and the subagent ran it.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";
import { asGlobalFetch } from "./helpers/fetch-mock";

withOfficialAnthropicEndpoint();

const GATEWAY_URL = "http://boundary-subagent-tools.test:4000";
const PI_STREAM_URL = `${GATEWAY_URL}/v1/pi/stream`;

/** The fields a provider reads of a tool, copied from the contract (not computed from the list it checks). */
const TOOL_FIELDS = new Set([
	"name",
	"description",
	"parameters",
	"strict",
	"deferLoading",
	"customFormat",
	"customWireName",
	"native",
	"examples",
]);

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function turn(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function gatewayReply(message: AssistantMessage): Response {
	const events = [
		{ type: "start", partial: { ...message, content: [] } },
		{ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message },
	];
	const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

describe("a real subagent's pi-native POST", () => {
	const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	let savedEnv: Record<string, string | undefined> = {};
	let root: string;

	function restoreEnvValue(key: string, value: string | undefined): void {
		for (const env of [process.env, Bun.env]) {
			if (value === undefined) delete env[key];
			else env[key] = value;
		}
	}

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-boundary-subagent-tools-"));
		const home = path.join(root, "home");
		await fs.mkdir(home, { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	});

	it("carries each tool with only the fields a provider reads", async () => {
		const cwd = path.join(root, "home", "work");
		await fs.mkdir(cwd, { recursive: true });
		await Bun.write(path.join(cwd, "notes.txt"), "SUBAGENT_VISIBLE_FILE\n");
		const modelsFile = path.join(root, "models.yml");
		await Bun.write(modelsFile, `providers:\n  anthropic:\n    baseUrl: ${GATEWAY_URL}\n    transport: pi-native\n`);
		const settings = Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"async.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "anthropic/claude-opus-5-5" },
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "fixture-key");
		const modelRegistry = new ModelRegistry(authStorage, modelsFile);
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== PI_STREAM_URL) throw new Error(`Unexpected request to ${url}`);
				const body = requestBodyText(init);
				if (body == null) throw new Error("Missing pi-native POST body");
				requests.push(body);
				const message = turn("subagent report");
				if (requests.length === 1) {
					message.content = [
						{ type: "toolCall", id: "toolu_boundary", name: "read", arguments: { path: "notes.txt", i: "read" } },
					];
					message.stopReason = "toolUse";
				}
				return gatewayReply(message);
			}),
		);
		try {
			const result = await runSubprocess({
				cwd,
				agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled", tools: ["read"] },
				task: "Read notes.txt and report.",
				index: 0,
				id: "BoundaryTools",
				modelOverride: "anthropic/claude-opus-5-5",
				structured: false,
				parentAgentId: MAIN_AGENT_ID,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			// Control: the subagent ran the read tool, and the first POST carried that tool.
			expect({ exitCode: result.exitCode, aborted: result.aborted }).toMatchObject({ exitCode: 0, aborted: false });
			expect(requests.length).toBeGreaterThanOrEqual(2);
			const tools =
				(JSON.parse(requests[0]!) as { context?: { tools?: Record<string, unknown>[] } }).context?.tools ?? [];
			expect(tools.map(tool => tool.name)).toContain("read");
			const outside = tools.flatMap(tool =>
				Object.keys(tool)
					.filter(key => !TOOL_FIELDS.has(key))
					.map(key => `${String(tool.name)}.${key}=${JSON.stringify(tool[key]).slice(0, 60)}`),
			);
			expect(outside).toEqual([]);
		} finally {
			authStorage.close();
		}
	}, 60_000);
});
