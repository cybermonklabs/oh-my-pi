/**
 * A Responses run whose system-prompt prefix replacement expanded a native compaction into the running history: a
 * note in that history another process patches after the first tool continuation reaches the full replay the run then
 * sends (with no `previous_response_id`), not the note as it was. The unpatched run is the control.
 */
import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { patchNoteElsewhere } from "./session/foreign-patch-writer";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { gatewaySessionOptions, textOf } from "./helpers/anthropic-gateway";
import { responsesTextAnswer, responsesToolCallAnswer, type ResponsesInputItem } from "./helpers/openai-gateway";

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

it.each([false, true])(
	"sends a note another process patched in history a prefix replacement expanded (patch: %s)",
	async patch => {
		using dir = TempDir.createSync("@omp-sol-prefix-patch-");
		await Bun.write(dir.join("sample-one.txt"), "fixture one");
		await Bun.write(dir.join("sample-two.txt"), "fixture two");
		const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
		const original = "VISIBLE_NOTE_OLD_MARKER";
		const replacement = "VISIBLE_NOTE_NEW_MARKER";
		const requests: WireRequest[] = [];
		let noteId: string | undefined;
		let journal: string | undefined;
		let writer: number | undefined;
		let rebases = 0;
		let writerError: unknown;
		let storedAtFinalRequest: unknown;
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
				if (turn < 4) return answerWithOpaqueFixture(turn, true);
				if (turn === 4)
					return responsesToolCallAnswer(turn, "read", { i: "Read first fixture", path: "sample-one.txt" });
				if (turn === 5) {
					try {
						await sessionManager.flush();
						if (patch) writer = await patchNoteElsewhere(dir.path(), journal!, noteId!, replacement);
					} catch (error) {
						writerError = error;
						return new Response("foreign writer failed", { status: 500 });
					}
					return responsesToolCallAnswer(turn, "read", { i: "Read second fixture", path: "sample-two.txt" });
				}
				if (wire.previous_response_id && rebases++ === 0) {
					return Response.json(
						{
							error: {
								message: `Previous response with id '${wire.previous_response_id}' not found.`,
								type: "invalid_request_error",
								param: "previous_response_id",
								code: "previous_response_not_found",
							},
						},
						{ status: 404 },
					);
				}
				const stored = sessionManager.getEntries().find(entry => entry.id === noteId);
				storedAtFinalRequest = stored?.type === "custom_message" ? stored.content : null;
				return responsesTextAnswer(turn, "CONTINUATION_DONE");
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
			const contextCatches: { before: boolean; after: boolean }[] = [];
			const extension: ExtensionFactory = pi => {
				pi.on("before_agent_start", () =>
					claimed ? { systemPrompt: [CLAIMED, SHARED, ""], replaceSystemPromptPrefix: true } : undefined,
				);
				pi.on("context", event => {
					const raw = JSON.stringify(event.messages);
					contextCatches.push({ before: raw.includes(original), after: raw.includes(replacement) });
				});
			};
			const settings = Settings.isolated({
				"provider.appendOnlyContext": "on",
				"compaction.enabled": false,
				"providers.cacheWarming": "off",
				"retry.enabled": false,
			});
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
				settings,
				model,
				sessionManager,
				toolNames: ["read"],
				contextFiles: [],
				skills: [],
				systemPrompt: [PRE_CLAIM],
				extensions: [extension],
			});
			try {
				await session.prompt(CURRENT);
				await session.waitForIdle();
				noteId = sessionManager.appendCustomMessageEntry("sol_prefix_note", original, true);
				await session.prompt(BEFORE_COMPACTION);
				await session.waitForIdle();
				const snapshot = sessionManager.getBranch().findLast(entry => entry.type === "message");
				if (snapshot?.type !== "message" || snapshot.message.role !== "assistant")
					throw new Error("Missing compaction snapshot");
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
				await sessionManager.flush();
				journal = sessionManager.getSessionFile()!;
				const compacted = requests[2];
				const nativeFrame = compacted?.input.some(item => item.type === "compaction");
				const wasHidden = !JSON.stringify(session.messages).includes(original);
				claimed = true;
				await session.prompt(AFTER_CLAIM);
				await session.waitForIdle();
				if (writerError) throw writerError;
				const wire = requests.map(request => ({
					previous: request.previous_response_id ?? null,
					old: JSON.stringify(request).includes(original),
					replacement: JSON.stringify(request).includes(replacement),
				}));
				const final = wire.at(-1);
				expect(nativeFrame && wasHidden).toBe(true);
				expect(wire[3]?.old).toBe(true);
				expect(wire.length).toBeGreaterThanOrEqual(6);
				if (patch) expect(writer).not.toBe(process.pid);
				expect(storedAtFinalRequest).toBe(patch ? replacement : original);
				expect(JSON.stringify(session.getLastAssistantMessage()?.content)).toContain("CONTINUATION_DONE");
				expect(contextCatches.length).toBeGreaterThan(0);
				expect(final).toEqual({ previous: null, old: !patch, replacement: patch });
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
			server.stop(true);
		}
	},
	60_000,
);
