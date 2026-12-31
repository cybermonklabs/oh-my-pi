import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { gatewaySessionOptions, textOf } from "./helpers/anthropic-gateway";
import { type ResponsesInputItem, responsesTextAnswer } from "./helpers/openai-gateway";

const PRE_CLAIM = "Wait until a task is claimed.";
const CLAIMED = "Work on the claimed task.";
const SHARED = "Shared policy marker: record each decision.";
const CURRENT = "Read the current task.";
const AFTER_CLAIM = "Continue with the new claim.";
const NEXT = "What should happen next?";
const AFTER_RESUME = "Continue after the restart.";

type WireRequest = { input: ResponsesInputItem[]; previous_response_id?: string; instructions?: string };

function developerText(request: WireRequest): string[] {
	return request.input.filter(item => item.role === "developer").map(item => textOf(item).trim());
}

function visibleTurns(request: WireRequest): string[][] {
	return request.input
		.filter(item => item.role === "user" || item.role === "assistant")
		.map(item => [item.role!, textOf(item).trim().split("\n\n").at(-1)!]);
}

/** A text reply that also carries an encrypted reasoning item, `opaque-fixture-<turn>`. */
async function answerWithOpaqueFixture(turn: number): Promise<Response> {
	const answer = await responsesTextAnswer(turn, `Local answer ${turn}`).text();
	const reasoning = { type: "reasoning", id: `rs_${turn}`, summary: [], encrypted_content: `opaque-fixture-${turn}` };
	const events = [
		{ type: "response.output_item.added", output_index: 1, item: { ...reasoning, encrypted_content: undefined } },
		{ type: "response.output_item.done", output_index: 1, item: reasoning },
	];
	const prefix = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(prefix + answer, { headers: { "content-type": "text/event-stream" } });
}

/** A local Responses endpoint that records each request and answers it with {@link answerWithOpaqueFixture}. */
function serveResponses(requests: WireRequest[]) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/responses") {
				return new Response(null, { status: 404 });
			}
			requests.push((await request.json()) as WireRequest);
			return answerWithOpaqueFixture(requests.length);
		},
	});
}

/** Without `supportsDeveloperRole` the prompt goes as `instructions`, and no sent prompt is kept. */
function localResponsesModel(serverUrl: URL, prefixBinding: boolean, supportsDeveloperRole = true) {
	return buildModel({
		api: "openai-responses",
		provider: "openai",
		id: "local-prefix-binding-test",
		name: "Local Prefix Binding Test",
		baseUrl: new URL("/v1", serverUrl).href,
		input: ["text"],
		contextWindow: 200_000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low], prefixBinding },
		compat: { supportsDeveloperRole, statefulResponses: true },
	});
}

/** Starts sessions on the local model with `extensions`; the caller closes `authStorage`. */
function sessionStarter(
	dir: TempDir,
	model: ReturnType<typeof localResponsesModel>,
	authStorage: ReturnType<typeof createInMemoryAuthStorage>,
	extensions: ExtensionFactory[],
) {
	authStorage.keys.setRuntime("openai", "local-test-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"providers.cacheWarming": "off",
		"retry.enabled": false,
	});
	return async (sessionManager: SessionManager) =>
		(
			await createAgentSession({
				...gatewaySessionOptions(dir),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
				settings,
				model,
				sessionManager,
				toolNames: [],
				contextFiles: [],
				skills: [],
				systemPrompt: [PRE_CLAIM],
				extensions,
			})
		).session;
}

it.each([
	{
		label: "replays no reasoning from before an opted-in replacement of a policy passage",
		replace: true,
		policy: CLAIMED,
	},
	{
		label: "replays no reasoning from before an opted-in override that only adds a marker",
		replace: true,
		policy: PRE_CLAIM,
	},
	{
		label: "replays no reasoning from before an opted-in replacement after a restart",
		replace: true,
		policy: CLAIMED,
		restart: true,
	},
	{ label: "keeps the chain of a changed override without opt-in", replace: false, policy: CLAIMED },
	{
		label: "keeps the chain when a later handler replaces an opt-in override",
		replace: false,
		policy: CLAIMED,
		priorOptIn: true,
	},
	{
		label: "keeps the reasoning on a model without prefix binding that opts in",
		replace: true,
		policy: CLAIMED,
		prefixBinding: false,
	},
	{
		label: "refuses a payload hook that reattaches an old response after the replacement",
		replace: true,
		policy: CLAIMED,
		reattach: true,
	},
])(
	"$label",
	async ({ replace, policy, reattach = false, priorOptIn = false, restart = false, prefixBinding = true }) => {
		using dir = TempDir.createSync("@pi-responses-prompt-prefix-");
		const requests: WireRequest[] = [];
		const server = serveResponses(requests);
		const authStorage = createInMemoryAuthStorage();
		try {
			const model = localResponsesModel(server.url, prefixBinding);
			let claimed = false;
			const extension: ExtensionFactory = pi => {
				pi.on("before_agent_start", () => {
					if (!claimed) return;
					return {
						systemPrompt: [policy, SHARED, ""],
						...(replace ? { replaceSystemPromptPrefix: true } : {}),
					};
				});
				if (reattach) {
					pi.on("before_provider_request", ({ payload }) => {
						if (claimed && typeof payload === "object" && payload !== null) {
							return { ...payload, previous_response_id: "resp_1" };
						}
					});
				}
			};
			const preceding: ExtensionFactory = pi => {
				pi.on("before_agent_start", () => {
					if (claimed)
						return {
							systemPrompt: ["An earlier handler selected another policy."],
							replaceSystemPromptPrefix: true,
						};
				});
			};
			const startSession = sessionStarter(
				dir,
				model,
				authStorage,
				priorOptIn ? [preceding, extension] : [extension],
			);
			const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
			const session = await startSession(sessionManager);
			let sessionFile: string | undefined;
			let replacements: SessionEntry[] = [];
			try {
				await session.prompt(CURRENT);
				await session.waitForIdle();
				expect(JSON.stringify(session.messages)).toContain("opaque-fixture-1");
				claimed = true;
				await session.prompt(AFTER_CLAIM);
				await session.waitForIdle();
				if (reattach) {
					expect(requests).toHaveLength(1);
					expect(JSON.stringify(session.messages)).toContain("cannot reuse a previous response ID");
					return;
				}
				await session.prompt(NEXT);
				await session.waitForIdle();
				replacements = sessionManager
					.getBranch()
					.filter(entry => entry.type === "custom" && entry.customType === "system-prompt-replaced");
				sessionFile = session.sessionFile;
			} finally {
				await session.dispose();
			}

			expect(requests).toHaveLength(3);
			const [before, claim, next] = requests as [WireRequest, WireRequest, WireRequest];
			expect(before).not.toHaveProperty("previous_response_id");
			expect(developerText(before)).toEqual([PRE_CLAIM]);
			// A model that keeps its sent prompt is told an override that did not opt in, on the chain it has.
			if (!replace) {
				expect(claim.previous_response_id).toBe("resp_1");
				expect(developerText(claim)).toHaveLength(1);
				expect(developerText(claim)[0]).toContain(CLAIMED);
				expect(developerText(claim)[0]).toContain(SHARED);
				expect(developerText(claim)[0]).not.toContain("An earlier handler selected another policy.");
			} else {
				expect(claim).not.toHaveProperty("previous_response_id");
				expect(developerText(claim)).toEqual([policy, SHARED]);
				expect(visibleTurns(claim)).toEqual([
					["user", CURRENT],
					["assistant", "Local answer 1"],
					["user", AFTER_CLAIM],
				]);
				if (policy !== PRE_CLAIM) expect(textOf(claim.input)).not.toContain(PRE_CLAIM);
			}
			if (replace && prefixBinding) {
				expect(JSON.stringify(claim.input)).not.toContain("opaque-fixture-1");
				expect(claim.input.map(item => item.type)).not.toContain("reasoning");
			} else if (replace) {
				// Control: a model that does not bind reasoning to the prefix keeps the reasoning from before the change.
				expect(JSON.stringify(claim.input)).toContain("opaque-fixture-1");
			}
			// The claim's request is the next run's base, whether it replayed the conversation or continued the chain.
			expect(next.previous_response_id).toBe("resp_2");
			expect(developerText(next)).toEqual([]);
			expect(next.input.filter(item => item.role === "user").map(item => textOf(item).trim())).toEqual([NEXT]);
			// One replacement is recorded; the unchanged override of the third run records nothing.
			expect(replacements).toHaveLength(replace ? 1 : 0);
			expect(JSON.stringify(replacements), "an export carries the entry, so it holds no prompt").not.toContain(
				SHARED,
			);

			if (!restart) return;
			// A new process has no response chain: it replays everything, and reads the replacement from the branch.
			const resumed = await startSession(await SessionManager.open(sessionFile!, dir.join("sessions")));
			try {
				await resumed.prompt(AFTER_RESUME);
				await resumed.waitForIdle();
			} finally {
				await resumed.dispose();
			}
			expect(requests).toHaveLength(4);
			const replay = requests[3]!;
			expect(replay).not.toHaveProperty("previous_response_id");
			expect(JSON.stringify(replay.input)).not.toContain("opaque-fixture-1");
			// Reasoning issued under the new prompt still replays.
			expect(JSON.stringify(replay.input)).toContain("opaque-fixture-2");
			expect(JSON.stringify(replay.input)).toContain("opaque-fixture-3");
		} finally {
			authStorage.close();
			server.stop(true);
		}
	},
);

it.each([
	{
		label: "keeps the reasoning of an opted-in override that returns to a model that was not sent another prompt",
		keepsPrompt: true,
	},
	{
		label: "replays no reasoning from before an opted-in override that returns to a model that was sent the base",
		keepsPrompt: false,
	},
])("$label", async ({ keepsPrompt }) => {
	using dir = TempDir.createSync("@pi-responses-prompt-prefix-");
	const requests: WireRequest[] = [];
	const server = serveResponses(requests);
	const authStorage = createInMemoryAuthStorage();
	try {
		let optIn = false;
		const extension: ExtensionFactory = pi => {
			pi.on("before_agent_start", () =>
				optIn ? { systemPrompt: [CLAIMED, SHARED, ""], replaceSystemPromptPrefix: true } : undefined,
			);
		};
		const model = localResponsesModel(server.url, true, keepsPrompt);
		const startSession = sessionStarter(dir, model, authStorage, [extension]);
		const session = await startSession(SessionManager.create(dir.path(), dir.join("sessions")));
		let sessionFile: string | undefined;
		try {
			await session.prompt(CURRENT);
			await session.waitForIdle();
			optIn = true;
			await session.prompt(AFTER_CLAIM);
			await session.waitForIdle();
			// This run has no override: a model that keeps its prompt is told so, and any other is sent the base prompt.
			optIn = false;
			await session.prompt(NEXT);
			await session.waitForIdle();
			sessionFile = session.sessionFile;
		} finally {
			await session.dispose();
		}
		optIn = true;
		const resumed = await startSession(await SessionManager.open(sessionFile!, dir.join("sessions")));
		try {
			await resumed.prompt(AFTER_RESUME);
			await resumed.waitForIdle();
		} finally {
			await resumed.dispose();
		}

		expect(requests).toHaveLength(4);
		const replay = requests[3]!;
		expect(keepsPrompt ? developerText(replay).slice(0, 2).join("\n\n") : replay.instructions).toBe(
			[CLAIMED, SHARED].join("\n\n"),
		);
		expect(JSON.stringify(replay.input).includes("opaque-fixture-3")).toBe(keepsPrompt);
		expect(JSON.stringify(replay.input)).not.toContain("opaque-fixture-1");
	} finally {
		authStorage.close();
		server.stop(true);
	}
});
