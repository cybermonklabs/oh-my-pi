/**
 * Child process for test/input-session-binding-branch-rpc.test.ts. Runs native RPC mode over a real SDK session
 * (`createAgentSession`). Its model is served by the loopback Anthropic gateway that the test passes as the first
 * argument. No stream function is replaced, so each model request goes through the SDK's own stream guard.
 *
 * The transcript starts with one earlier exchange, so a branch at the RPC prompt copies that exchange into a new
 * journal. The one custom tool holds its result until the test creates the release file in the working directory:
 * a session change can then land while the run is live between its first and second model request.
 *
 * The optional second argument selects a mode. Both modes seed a second exchange, which a branch can select, and
 * hold the first credential lookup of the SDK agent's loop (`agent.getApiKey`, which the loop calls after the run
 * is claimed and before the provider starts) until the test creates the credential release file:
 * - `hold-credentials`: the second exchange is answered.
 * - `retry-hold-credentials`: the second exchange ends in a failed reply that native `/retry` can retry.
 *
 * usage: input-session-binding-branch-rpc-agent.ts <gateway-origin> [hold-credentials | retry-hold-credentials]
 */
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { waitForFile } from "../helpers/input-session-rpc";

// The test file repeats these names and the second seeded question: importing this file would start the fixture.
const HELD_TOOL = "held_lookup";
const RELEASE_FILE = "release-held-lookup";
const CREDENTIALS_HELD_FILE = "credentials-held";
const CREDENTIALS_RELEASE_FILE = "release-credentials";
const MODEL_ID = "claude-opus-5-5";
const HOLD_LIMIT_MS = 30_000;
const MODES = [
	"hold-credentials",
	"retry-hold-credentials",
	"hold-unanswered-credentials",
	"hold-follow-up-at-wire",
	"retry-hold-compaction",
	"retry-hold-compaction-hook",
	"retry-hold-preparation",
] as const;
type Mode = (typeof MODES)[number];

const [origin, modeArgument] = process.argv.slice(2);
const usage = `usage: input-session-binding-branch-rpc-agent.ts <gateway-origin> [${MODES.join(" | ")}]`;
if (!origin) throw new Error(usage);
const mode = MODES.find(candidate => candidate === modeArgument);
if (modeArgument !== undefined && mode === undefined) throw new Error(usage);
const cwd = process.cwd();
const holdCompactionHook = mode === "retry-hold-compaction-hook";
const replayCompactionFixture = mode === "retry-hold-compaction" || holdCompactionHook;
const modelsYml = path.join(cwd, "models.yml");

await Bun.write(
	modelsYml,
	`providers:
  anthropic:
    baseUrl: ${origin}
    api: anthropic-messages
    auth: apiKey
    apiKey: branch-fixture-key
    compat:
      replayUnsignedThinking: false
      supportsLongCacheRetention: true
    models:
      - {id: ${MODEL_ID}, name: Branch Fixture Opus, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
);

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage, modelsYml);
const model = modelRegistry.find("anthropic", MODEL_ID);
if (!model) throw new Error(`models.yml did not register anthropic/${MODEL_ID}`);

const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
const seededAt = Date.now() - 60_000;
const reply = (text: string | undefined, timestamp: number) => ({
	role: "assistant" as const,
	content: text === undefined ? [] : [{ type: "text" as const, text }],
	api: model.api,
	provider: model.provider,
	model: model.id,
	stopReason: text === undefined ? ("error" as const) : ("stop" as const),
	...(text === undefined ? { errorMessage: "529 overloaded_error: the gateway was busy" } : {}),
	usage: {
		input: 12,
		output: text === undefined ? 0 : 7,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: text === undefined ? 12 : 19,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	timestamp,
});
sessionManager.appendMessage({
	role: "user",
	content: [{ type: "text", text: "Which ledger rows were open yesterday?" }],
	timestamp: seededAt,
});
sessionManager.appendMessage(reply("Rows 3 and 7 were open yesterday.", seededAt + 1));
if (replayCompactionFixture) {
	for (let index = 0; index < 8; index++) {
		const timestamp = seededAt + 2 + index;
		sessionManager.appendMessage({
			role: "user",
			content: `Earlier ledger question ${index}. ${"Details ".repeat(80)}`,
			timestamp,
		});
		sessionManager.appendMessage(reply(`Earlier answer ${index}. ${"Notes ".repeat(60)}`, timestamp));
	}
}
if (mode !== undefined) {
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Which ledger rows close this week?" }],
		timestamp: seededAt + 2,
	});
	if (mode === "retry-hold-preparation" || replayCompactionFixture) {
		sessionManager.appendMessage({
			...reply(undefined, seededAt + 3),
			content: [{ type: "toolCall", id: "call_retry_lookup", name: HELD_TOOL, arguments: {} }],
			...(replayCompactionFixture
				? { usage: { ...reply(undefined, seededAt).usage, input: 40000, totalTokens: 40000 } }
				: {}),
			stopReason: "toolUse",
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call_retry_lookup",
			toolName: HELD_TOOL,
			content: [{ type: "text", text: "Execution interrupted" }],
			// Release 5 replays a tool batch only on proof that no call ran: the marker an interrupt writes.
			details: { __synthetic: true, source: "interrupt_skipped", executed: false },
			isError: true,
			timestamp: seededAt + 4,
		});
		sessionManager.appendMessage({
			...reply(undefined, seededAt + 5),
			stopReason: "aborted",
			errorMessage: "Interrupted by user",
		});
	} else if (mode === "hold-unanswered-credentials") {
		// A branch before this request ends at the preceding unanswered user message.
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Which notes should we review next?" }],
			timestamp: seededAt + 3,
		});
	} else {
		// The failed reply carries no output, as a provider failure before the first token leaves it.
		sessionManager.appendMessage(
			reply(mode === "retry-hold-credentials" ? undefined : "Rows 2 and 5 close this week.", seededAt + 3),
		);
	}
}
await sessionManager.ensureOnDisk();

const heldLookup: CustomTool = {
	name: HELD_TOOL,
	label: "Held lookup",
	description: "Read one ledger row. The result arrives only when the test releases it.",
	parameters: type({}),
	loadMode: "essential",
	async execute() {
		if (mode === "retry-hold-preparation" || replayCompactionFixture) {
			await Bun.write(path.join(cwd, "retried-lookup-executed"), "ran");
			return { content: [{ type: "text" as const, text: "ledger row 7 is balanced" }], details: {} };
		}
		await withTimeout(waitForFile(path.join(cwd, RELEASE_FILE)), HOLD_LIMIT_MS, `${RELEASE_FILE} was not created`);
		return { content: [{ type: "text" as const, text: "ledger row 7 is balanced" }], details: {} };
	},
};

if (mode === "retry-hold-compaction") {
	const install = Agent.prototype.setOnTurnEnd;
	Agent.prototype.setOnTurnEnd = function (handler) {
		install.call(
			this,
			handler &&
				(async (messages, signal, context) => {
					if (context?.toolResults.some(result => result.toolCallId === "call_retry_lookup")) {
						await Bun.write(path.join(cwd, "retry-compaction-held"), "");
						await withTimeout(
							waitForFile(path.join(cwd, "release-retry-compaction")),
							HOLD_LIMIT_MS,
							"No release for mid-run compaction",
						);
					}
					await handler(messages, signal, context);
				}),
		);
	};
}

const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	disableExtensionDiscovery: true,
	extensions: holdCompactionHook
		? [
				pi => {
					pi.on("session_before_compact", async () => {
						await Bun.write(path.join(cwd, "retry-compaction-hook-held"), "");
						await withTimeout(
							waitForFile(path.join(cwd, "release-retry-compaction-hook")),
							HOLD_LIMIT_MS,
							"No release for the replay compaction hook",
						);
					});
				},
			]
		: [],
	promptTemplates: [],
	slashCommands: [],
	skills: [],
	contextFiles: [],
	rules: [],
	enableMCP: false,
	enableLsp: false,
	skipPythonPreflight: true,
	authStorage,
	modelRegistry,
	model,
	sessionManager,
	toolNames: [HELD_TOOL],
	customTools: [heldLookup],
	settings: Settings.isolated({
		"providers.cacheWarming": "off",
		"retry.enabled": false,
		"compaction.enabled": replayCompactionFixture,
		"compaction.methodOrder": ["soft"],
		"compaction.asyncEnabled": false,
		"compaction.midTurnEnabled": true,
		"compaction.thresholdTokens": 30000,
		"compaction.thresholdPercent": -1,
		"compaction.keepRecentTokens": 500,
		"contextPromotion.enabled": false,
		"todo.enabled": false,
		"advisor.enabled": false,
		"marketplace.autoUpdate": "off",
	}),
});

if (mode === "retry-hold-preparation") {
	const beforeToolCall = session.agent.beforeToolCall;
	session.agent.beforeToolCall = async (ctx, signal) => {
		await Bun.write(path.join(cwd, "retry-preparation-held"), "");
		await withTimeout(
			waitForFile(path.join(cwd, "release-retry-preparation")),
			HOLD_LIMIT_MS,
			"No release for tool preparation",
		);
		return beforeToolCall?.(ctx, signal);
	};
} else if (mode === "hold-follow-up-at-wire") {
	const provider = session.agent.streamFn;
	let held = false;
	session.agent.streamFn = (model, context, options) => {
		if (held || !JSON.stringify(context.messages).includes("Afterwards also list ledger row 9 for the audit.")) {
			return provider(model, context, options);
		}
		const onPayload = options?.onPayload;
		return provider(model, context, {
			...options,
			onPayload: async (payload, model, signal) => {
				if (!held) {
					held = true;
					await Bun.write(path.join(cwd, "follow-up-wire-held"), "");
					await withTimeout(
						waitForFile(path.join(cwd, "release-follow-up-wire")),
						HOLD_LIMIT_MS,
						"No release for the queued follow-up's provider payload",
					);
				}
				return onPayload?.(payload, model, signal);
			},
		});
	};
} else if (mode !== undefined && !replayCompactionFixture) holdFirstCredentialLookup(mode);

await runRpcMode(session);

/**
 * Holds the first call of the agent's credential lookup. Only the agent loop calls it, once per provider request,
 * after the run is claimed and before the provider starts (agent-loop.ts `getApiKey`), and the loop reads it when
 * the run starts: so the first call is the first request of the first run started after this.
 */
function holdFirstCredentialLookup(selected: Mode): void {
	const resolveCredential = session.agent.getApiKey;
	if (!resolveCredential) throw new Error(`${selected}: the SDK agent has no credential lookup to hold`);
	let held = false;
	session.agent.getApiKey = async requestModel => {
		if (!held) {
			held = true;
			await Bun.write(path.join(cwd, CREDENTIALS_HELD_FILE), "");
			await withTimeout(
				waitForFile(path.join(cwd, CREDENTIALS_RELEASE_FILE)),
				HOLD_LIMIT_MS,
				`${CREDENTIALS_RELEASE_FILE} was not created`,
			);
		}
		return resolveCredential(requestModel);
	};
}
