import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { gatewaySessionOptions, textOf } from "./helpers/anthropic-gateway";
import { responsesTextAnswer, type ResponsesInputItem } from "./helpers/openai-gateway";

const PRE_CLAIM = "Wait until a task is claimed.";
const CLAIMED = "Work on the claimed task.";
const SHARED = "Shared policy marker: record each decision.";
const CURRENT = "Read the current task.";
const AFTER_CLAIM = "Continue with the new claim.";
const NEXT = "What should happen next?";
const BEFORE_COMPACTION = "Keep the second question.";
const AFTER_COMPACTION = "Read the compacted conversation.";
const NATIVE_PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
const NATIVE_ITEM = { type: "compaction", id: "cmp_old_fixture", encrypted_content: "opaque-native-fixture" };

type WireRequest = { input: ResponsesInputItem[]; previous_response_id?: string; instructions?: string };

function developerText(request: WireRequest): string[] {
	return request.input.filter(item => item.role === "developer").map(item => textOf(item).trim());
}

function visibleTurns(request: WireRequest): string[][] {
	return request.input
		.filter(item => item.role === "user" || item.role === "assistant")
		.map(item => [item.role!, textOf(item).trim().split("\n\n").at(-1)!]);
}

async function answerWithOpaqueFixture(turn: number, useOldFixtureIds: boolean): Promise<Response> {
	let answer = await responsesTextAnswer(turn, `Local answer ${turn}`).text();
	if (useOldFixtureIds) answer = answer.replaceAll(`"msg_${turn}"`, `"msg_old_fixture_${turn}"`);
	const reasoning = { type: "reasoning", id: `rs_${turn}`, summary: [], encrypted_content: `opaque-fixture-${turn}` };
	const events = [
		{ type: "response.output_item.added", output_index: 1, item: { ...reasoning, encrypted_content: undefined } },
		{ type: "response.output_item.done", output_index: 1, item: reasoning },
	];
	const prefix = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(prefix + answer, { headers: { "content-type": "text/event-stream" } });
}

it.each([
	{
		label: "starts a fresh Responses chain when an opt-in replaces a policy passage",
		replace: true,
		policy: CLAIMED,
		reattach: false,
	},
	{
		label: "starts a fresh Responses chain when an opt-in only adds a marker",
		replace: true,
		policy: PRE_CLAIM,
		reattach: false,
	},
	{
		label: "rebuilds and keeps visible history when an opt-in replaces policy after native compaction",
		replace: true,
		policy: CLAIMED,
		reattach: false,
		nativeCompaction: true,
	},
	{ label: "keeps the Responses chain without opt-in", replace: false, policy: CLAIMED, reattach: false },
	{
		label: "keeps the chain when a later handler replaces an opt-in override",
		replace: false,
		policy: CLAIMED,
		reattach: false,
		priorOptIn: true,
	},
	{
		label: "refuses an HTTP hook that tries to reuse the old response after replacement",
		replace: true,
		policy: CLAIMED,
		reattach: true,
	},
])("$label", async ({ replace, policy, reattach, nativeCompaction = false, priorOptIn = false }) => {
	using dir = TempDir.createSync("@pi-responses-prompt-prefix-");
	const requests: WireRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/responses") {
				return new Response(null, { status: 404 });
			}
			const wire = (await request.json()) as WireRequest;
			requests.push(wire);
			const turn = requests.length;
			if (nativeCompaction && turn > 3) {
				if (turn === 5 && wire.previous_response_id === "resp_4") {
					// Exercise the full replay even if the next turn first sends a delta.
					return Response.json(
						{
							error: {
								message: "Previous response with id 'resp_4' not found.",
								type: "invalid_request_error",
								param: "previous_response_id",
								code: "previous_response_not_found",
							},
						},
						{ status: 404 },
					);
				}
				return responsesTextAnswer(turn, `Local answer ${turn}`);
			}
			return answerWithOpaqueFixture(turn, nativeCompaction);
		},
	});
	const authStorage = createInMemoryAuthStorage();
	try {
		authStorage.keys.setRuntime("openai", "local-test-key");
		const model = buildModel({
			api: "openai-responses",
			provider: "openai",
			id: "local-prefix-binding-test",
			name: "Local Prefix Binding Test",
			baseUrl: new URL("/v1", server.url).href,
			input: ["text"],
			contextWindow: 200_000,
			maxTokens: 8192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low], prefixBinding: true },
			compat: { supportsDeveloperRole: true, statefulResponses: true },
		});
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
		const settings = Settings.isolated({
			"provider.appendOnlyContext": "on",
			"compaction.enabled": false,
			"providers.cacheWarming": "off",
			"retry.enabled": false,
		});
		const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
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
			extensions: priorOptIn ? [preceding, extension] : [extension],
		});
		try {
			await session.prompt(CURRENT);
			await session.waitForIdle();
			expect(JSON.stringify(session.messages)).toContain("opaque-fixture-1");
			if (nativeCompaction) {
				await session.prompt(BEFORE_COMPACTION);
				await session.waitForIdle();
				const snapshot = sessionManager.getBranch().findLast(entry => entry.type === "message");
				if (snapshot?.type !== "message" || snapshot.message.role !== "assistant") {
					throw new Error("Expected a persisted assistant reply before compaction");
				}
				sessionManager.appendCompaction(NATIVE_PLACEHOLDER, "Remote compaction", "", 10_000, {
					method: "remote",
					providerReplayThroughEntryId: snapshot.id,
					preserveData: {
						openaiRemoteCompaction: {
							provider: model.provider,
							replacementHistory: [
								{ type: "message", role: "user", content: [{ type: "input_text", text: BEFORE_COMPACTION }] },
								NATIVE_ITEM,
							],
							compactionItem: NATIVE_ITEM,
						},
					},
				});
				session.replaceMessagesFromSessionContext(session.buildDisplaySessionContext().messages);
				await session.prompt(AFTER_COMPACTION);
				await session.waitForIdle();
				expect(requests).toHaveLength(3);
				const compacted = requests[2]!;
				expect(compacted.input as unknown[]).toContainEqual({
					type: "compaction",
					encrypted_content: NATIVE_ITEM.encrypted_content,
				});
				expect(visibleTurns(compacted)).toEqual([
					["user", BEFORE_COMPACTION],
					["user", AFTER_COMPACTION],
				]);
			}
			claimed = true;
			await session.prompt(AFTER_CLAIM);
			await session.waitForIdle();
			if (nativeCompaction) {
				expect(requests).toHaveLength(4);
				const claim = requests[3]!;
				const expectCleanReplay = (request: WireRequest) => {
					expect(request).not.toHaveProperty("previous_response_id");
					expect(request).not.toHaveProperty("instructions");
					expect(request.input.slice(0, 2)).toEqual([
						{ role: "developer", content: CLAIMED },
						{ role: "developer", content: SHARED },
					]);
					expect(developerText(request)).toEqual([CLAIMED, SHARED]);
					expect(request.input.map(item => item.type)).not.toContain("item_reference");
					expect(request.input.map(item => item.type)).not.toContain("reasoning");
					expect(request.input.map(item => item.type)).not.toContain("compaction");
					expect(request.input.map(item => item.type)).not.toContain("compaction_summary");
					expect(JSON.stringify(request)).not.toMatch(
						/opaque-(?:native-)?fixture|cmp_old_fixture|msg_old_fixture_|"(?:resp|rs)_[123]"/,
					);
					expect(textOf(request.input)).not.toContain(PRE_CLAIM);
					expect(textOf(request.input)).not.toContain(NATIVE_PLACEHOLDER);
				};
				const priorTurns = [
					["user", CURRENT],
					["assistant", "Local answer 1"],
					["user", BEFORE_COMPACTION],
					["assistant", "Local answer 2"],
					["user", AFTER_COMPACTION],
					["assistant", "Local answer 3"],
					["user", AFTER_CLAIM],
				];
				expectCleanReplay(claim);
				expect(visibleTurns(claim)).toEqual(priorTurns);

				await session.prompt(NEXT);
				await session.waitForIdle();
				const next = requests[4]!;
				if (next.previous_response_id !== undefined) {
					expect(next.previous_response_id).toBe("resp_4");
					expect(visibleTurns(next)).toEqual([["user", NEXT]]);
					expect(requests).toHaveLength(6);
				} else {
					expect(requests).toHaveLength(5);
				}
				const replay = requests.at(-1)!;
				expectCleanReplay(replay);
				expect(replay.input.slice(0, claim.input.length)).toEqual(claim.input);
				expect(visibleTurns(replay)).toEqual([...priorTurns, ["assistant", "Local answer 4"], ["user", NEXT]]);

				claimed = false;
				// This route never opted in. It can read the same provider's native cut.
				const other = { ...model, id: "local-prefix-binding-other", name: "Other local route" };
				await session.setModel(other);
				session.replaceMessagesFromSessionContext(session.buildDisplaySessionContext(other).messages);
				await session.prompt("Continue on the untouched route.");
				await session.waitForIdle();
				const untouched = requests.at(-1)!;
				expect(untouched).not.toBe(replay);
				expect(untouched.input.map(item => item.type)).toContain("compaction");
				expect(textOf(untouched.input)).toContain("Continue on the untouched route.");
				return;
			}
			if (reattach) {
				expect(requests).toHaveLength(1);
				expect(JSON.stringify(session.messages)).toContain("cannot reuse a previous response ID");
				return;
			}
			await session.prompt(NEXT);
			await session.waitForIdle();
		} finally {
			await session.dispose();
		}

		expect(requests).toHaveLength(3);
		const [before, claim, next] = requests as [WireRequest, WireRequest, WireRequest];
		expect(before).not.toHaveProperty("previous_response_id");
		expect(developerText(before)).toEqual([PRE_CLAIM]);
		if (replace) {
			expect(claim).not.toHaveProperty("previous_response_id");
			expect(claim).not.toHaveProperty("instructions");
			expect(claim.input.slice(0, 2)).toEqual([
				{ role: "developer", content: policy },
				{ role: "developer", content: SHARED },
			]);
			expect(JSON.stringify(claim.input)).not.toContain("opaque-fixture-1");
			expect(developerText(claim)).toEqual([policy, SHARED]);
			if (policy !== PRE_CLAIM) expect(textOf(claim.input)).not.toContain(PRE_CLAIM);
			expect(visibleTurns(claim)).toEqual([
				["user", CURRENT],
				["assistant", "Local answer 1"],
				["user", AFTER_CLAIM],
			]);
		} else {
			expect(claim.previous_response_id).toBe("resp_1");
			expect(developerText(claim)).toHaveLength(1);
			expect(developerText(claim)[0]).toContain(CLAIMED);
			expect(developerText(claim)[0]).toContain(SHARED);
		}
		expect(next.previous_response_id).toBe("resp_2");
		expect(developerText(next)).toEqual([]);
		expect(next.input.filter(item => item.role === "user").map(item => textOf(item).trim())).toEqual([NEXT]);
	} finally {
		authStorage.close();
		server.stop(true);
	}
});
