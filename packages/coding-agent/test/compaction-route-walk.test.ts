/**
 * Contract: one compaction entry call (`checkCompaction`, `runPrePromptCompactionIfNeeded`,
 * `maintainContextMidRun`) walks the session's routes (`SessionMaintenanceHost.routeReaders`, a walk that resolves
 * the whole fallback chain and checks every provider's credentials) once, however often it reads its policy and its
 * window. The walk ends with the call: the next call, and work the call started that runs after it returns, walk
 * afresh, so a credentials file that appears between two calls is seen by the second. Each walk is one decision
 * (`inOneDecision`): however many credentials checks it makes, it stats each AWS shared file once. Each read walking
 * again made session pods stat the missing AWS files about 300 times a second (2026-12-30).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// An OpenAI Responses compactor: its remote compaction binds its readers, so its policy reads the routes too.
const active = getBundledModel("openai-codex", "gpt-6.1-sol")!;
/** Credentials checks one walk makes: one per chain entry, as `TurnRecovery.routeCandidates` does. */
const CHECKS_PER_WALK = 4;
// Every input `packages/ai/src/registry/aws.ts` and `packages/ai/src/utils/aws-profile.ts` read.
const AWS_KEYS = [
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_BEARER_TOKEN_BEDROCK",
	"AWS_BEDROCK_SKIP_AUTH",
	"AWS_PROFILE",
	"AWS_SDK_LOAD_CONFIG",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"AWS_ROLE_ARN",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_EC2_METADATA_SERVICE_ENDPOINT",
	"AWS_SHARED_CREDENTIALS_FILE",
	"AWS_CONFIG_FILE",
	"AWS_EC2_METADATA_DISABLED",
	"AWS_REGION",
	"AWS_DEFAULT_REGION",
] as const;

let saved: (string | undefined)[] = [];
let dir: string;
let credentials: string;
let config: string;

beforeEach(() => {
	saved = AWS_KEYS.map(key => process.env[key]);
	for (const key of AWS_KEYS) delete process.env[key];
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-route-walk-"));
	credentials = path.join(dir, "aws", "credentials");
	config = path.join(dir, "aws", "config");
	process.env.AWS_SHARED_CREDENTIALS_FILE = credentials;
	process.env.AWS_CONFIG_FILE = config;
	process.env.AWS_EC2_METADATA_DISABLED = "true";
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [index, key] of AWS_KEYS.entries()) {
		if (saved[index] === undefined) delete process.env[key];
		else process.env[key] = saved[index];
	}
	fs.rmSync(dir, { recursive: true, force: true });
});

function writeCredentials(): void {
	fs.mkdirSync(path.dirname(credentials), { recursive: true });
	fs.writeFileSync(credentials, "[default]\naws_access_key_id = AKIATEST\naws_secret_access_key = test-secret\n");
}

/** Run `body` and count the stats of each AWS shared file it made. */
async function countingAwsStats(body: () => Promise<unknown>): Promise<{ credentials: number; config: number }> {
	const spy = vi.spyOn(fs, "statSync");
	try {
		await body();
		return {
			credentials: spy.mock.calls.filter(call => call[0] === credentials).length,
			config: spy.mock.calls.filter(call => call[0] === config).length,
		};
	} finally {
		spy.mockRestore();
	}
}

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: active.api,
		provider: active.provider,
		model: active.id,
		stopReason: "stop",
		usage: {
			input: 2_000,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2_100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

interface Harness {
	maintenance: SessionMaintenance;
	/** Walks of the session's routes so far. */
	walks(): number;
	/** Reads of the Bedrock route's window so far: the route is among the readers a window read used. */
	bedrockReads(): number;
	/** Whether the latest walk found the Bedrock route. */
	lastWalkSawBedrock(): boolean;
	/** Starts `later` at the next walk, in that walk's async context. */
	onFirstWalk(later: () => Promise<void>): void;
	/** Makes `model` the active model from the next walk on. */
	switchModelAtNextWalk(model: Model): void;
}

/**
 * A session whose routes are the active model plus a Bedrock route while AWS credentials exist: the walk checks
 * the AWS shared files once per chain entry ({@link CHECKS_PER_WALK}), as `TurnRecovery.routeCandidates` does
 * through the model registry.
 */
function harness(): Harness {
	let walks = 0;
	let bedrockReads = 0;
	let lastWalkSawBedrock = false;
	let firstWalk: (() => Promise<void>) | undefined;
	let current: Model = active;
	let switchTo: Model | undefined;
	const bedrock = { ...active, provider: "amazon-bedrock", id: "bedrock-route" } as Model;
	Object.defineProperty(bedrock, "contextWindow", {
		get: () => {
			bedrockReads++;
			return active.contextWindow;
		},
	});
	const agent = new Agent({ initialState: { model: active, systemPrompt: ["Test"], tools: [], messages: [] } });
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage(userMessage("conversation"));
	sessionManager.appendMessage(assistantMessage("response"));
	const host = {
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.enabled": true,
			"compaction.methodOrder": ["remote", "soft"],
			"compaction.autoContinue": false,
		}),
		modelRegistry: undefined,
		extensionRunner: undefined,
		sideStreamFn: async () => {
			throw new Error("No summary request is expected below the threshold");
		},
		routeReaders: () => {
			walks++;
			if (switchTo) {
				current = switchTo;
				switchTo = undefined;
			}
			const later = firstWalk;
			firstWalk = undefined;
			if (later) void later();
			for (let check = 0; check < CHECKS_PER_WALK; check++) {
				lastWalkSawBedrock = getEnvApiKey("bedrock-mantle") !== undefined;
			}
			return lastWalkSawBedrock ? [active, bedrock] : [active];
		},
		providerSessionState: new Map(),
		buildVisibleCompactionContext: async () => sessionManager.buildSessionContext({ model: active }),
		preferWebsockets: () => undefined,
		model: () => current,
		thinkingLevel: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isGeneratingHandoff: () => false,
		promptGeneration: () => 0,
		hasExperimentalContextRolloverTools: () => false,
		queueExperimentalContextNotesReminder: () => {},
		sessionId: () => sessionManager.getSessionId(),
		messages: () => agent.state.messages,
		baseSystemPrompt: () => ["Test"],
		goalModeState: () => undefined,
		planReferencePath: () => "",
		nonMessageTokenSource: () => ({}),
		memoryBackendSession: () => undefined,
		emitSessionEvent: async () => {},
		emitNotice: () => {},
		scheduleAgentContinue: () => {},
		scheduleCompactionContinuation: () => false,
		persistTurnMessagesForMidRunCompaction: async () => false,
		retainsAppendOnlyPrefix: () => false,
		findLastAssistantMessage: () => undefined,
		disconnectFromAgent: () => {},
		reconnectToAgent: () => {},
		drainStrandedQueuedMessages: () => {},
		buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
		replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
		persistEvalStateContext: () => {},
		convertToLlmForSideRequest: (messages: AgentMessage[]) => messages as never,
		buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
		obfuscateTextForProvider: (text: string | undefined) => text,
		obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
		getPromptCacheKeyForModel: () => undefined,
		closeCodexProviderSessionsForHistoryRewrite: () => {},
		resetCodexProviderAfterCompaction: () => {},
		resetPlanReference: () => {},
		syncTodoPhasesFromBranch: () => {},
		resetAdvisorRuntimes: () => {},
		rebaseAfterCompaction: () => {},
		releaseBeforeCut: () => {},
		recordAnchoredHistoryRewrite: () => {},
		getContextBreakdown: () => undefined,
		getContextUsage: () => undefined,
		getContextAnswer: () => undefined,
		shake: async () => ({ modified: false, tokensRemoved: 0 }),
		dropImages: async () => ({ removed: 0 }),
		generateHandoffDocument: async () => undefined,
		removeAssistantMessageFromActiveContext: () => {},
		dropPersistedAssistantTurn: async () => undefined,
		runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
		parseRetryAfterMsFromError: () => undefined,
		setModelTemporary: async () => {},
		abort: async () => {},
		abortHandoff: () => {},
		chooseSideRoute: async (models: readonly Model[], _signal: AbortSignal, tried: ReadonlySet<string>) =>
			models.find(model => !tried.has(formatModelStringWithRouting(model))),
		sideRouteServes: async (models: readonly Model[], _signal: AbortSignal, tried: ReadonlySet<string>) =>
			models.some(model => !tried.has(formatModelStringWithRouting(model))),
	} as unknown as SessionMaintenanceHost;
	return {
		maintenance: new SessionMaintenance(host),
		walks: () => walks,
		bedrockReads: () => bedrockReads,
		lastWalkSawBedrock: () => lastWalkSawBedrock,
		onFirstWalk: later => {
			firstWalk = later;
		},
		switchModelAtNextWalk: model => {
			switchTo = model;
		},
	};
}

describe("one walk of the session's routes per compaction entry call", () => {
	it("checkCompaction walks the routes once", async () => {
		const h = harness();
		await h.maintenance.checkCompaction(assistantMessage("done"));
		expect(h.walks()).toBe(1);
	});

	it("runPrePromptCompactionIfNeeded walks the routes once", async () => {
		const h = harness();
		await h.maintenance.runPrePromptCompactionIfNeeded([userMessage("next request")]);
		expect(h.walks()).toBe(1);
	});

	it("maintainContextMidRun walks the routes once", async () => {
		const h = harness();
		const message = assistantMessage("working");
		await h.maintenance.maintainContextMidRun([userMessage("request"), message], undefined, {
			message,
			toolResults: [],
			willContinue: true,
		} as never);
		expect(h.walks()).toBe(1);
	});

	it("checkCompaction stats each AWS shared file once", async () => {
		const h = harness();
		const stats = await countingAwsStats(() => h.maintenance.checkCompaction(assistantMessage("done")));
		expect(stats).toEqual({ credentials: 1, config: 1 });
	});

	it("runPrePromptCompactionIfNeeded stats each AWS shared file once", async () => {
		const h = harness();
		const stats = await countingAwsStats(() =>
			h.maintenance.runPrePromptCompactionIfNeeded([userMessage("next request")]),
		);
		expect(stats).toEqual({ credentials: 1, config: 1 });
	});

	it("maintainContextMidRun stats each AWS shared file once", async () => {
		const h = harness();
		const message = assistantMessage("working");
		const stats = await countingAwsStats(() =>
			h.maintenance.maintainContextMidRun([userMessage("request"), message], undefined, {
				message,
				toolResults: [],
				willContinue: true,
			} as never),
		);
		expect(stats).toEqual({ credentials: 1, config: 1 });
	});

	it("a walk outside an entry call stats each AWS shared file once", async () => {
		const h = harness();
		// Its policy read: an OpenAI Responses compactor checks every route.
		const stats = await countingAwsStats(async () => h.maintenance.contextFitsModel(active));
		expect(h.walks()).toBeGreaterThan(0);
		expect(stats).toEqual({ credentials: h.walks(), config: h.walks() });
	});

	it("walks again within the call when the active model changes", async () => {
		const h = harness();
		h.switchModelAtNextWalk({ ...active, id: "promoted" } as Model);
		await h.maintenance.checkCompaction(assistantMessage("done"));
		expect(h.walks()).toBe(2);
	});

	it("sees a credentials file that appears between two calls on the second call", async () => {
		const h = harness();
		await h.maintenance.checkCompaction(assistantMessage("first"));
		expect(h.bedrockReads()).toBe(0);
		writeCredentials();
		await h.maintenance.checkCompaction(assistantMessage("second"));
		expect(h.walks()).toBe(2);
		expect(h.bedrockReads()).toBeGreaterThan(0);
	});

	it("walks afresh for work a call started that runs after the call returns", async () => {
		const h = harness();
		const { promise: returned, resolve: callReturned } = Promise.withResolvers<void>();
		const { promise: ran, resolve } = Promise.withResolvers<{ walks: number; sawBedrock: boolean }>();
		// Started inside the call's walk, it runs on once the call has returned.
		h.onFirstWalk(async () => {
			await returned;
			const before = h.walks();
			// Its policy read: an OpenAI Responses compactor checks every route.
			h.maintenance.contextFitsModel(active);
			resolve({ walks: h.walks() - before, sawBedrock: h.lastWalkSawBedrock() });
		});
		await h.maintenance.checkCompaction(assistantMessage("first"));
		writeCredentials();
		callReturned();
		const later = await ran;
		expect(later.walks).toBeGreaterThan(0);
		expect(later.sawBedrock).toBe(true);
	});
});
