/**
 * A restarted prefix-bound GPT-6.2 session continues the transcript's head: a prompt, setting, tool or effort change
 * made while it was stopped goes at the end of `input`, and a masked secret in the session store replays as its
 * stored marker. Opus and GPT-6.1 are the control rows.
 */
import { expect } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTodoEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { isRecord } from "@oh-my-pi/pi-utils";
import { answer as messagesAnswer, textOf } from "../../helpers/anthropic-gateway";
import { responsesTextAnswer } from "../../helpers/openai-gateway";
import {
	APPEND_ONLY_TARGETS,
	call,
	changePersonality,
	committedHeadEntries,
	defaultSettings,
	expectAddedTool,
	expectPrefix,
	expectRestartNotice,
	FIRST_APPEND,
	findModel,
	GPT61,
	GPT62,
	headOf,
	inventory,
	logical,
	lookupTool,
	NEXT_APPEND,
	OPUS,
	PRAGMATIC,
	readOverlay,
	restartPrompt,
	strictFallbackRow,
	TARGETS,
	tail,
	type WireRequest,
	wireNotices,
} from "./harness";

for (const kind of ["lapse", "appended-text", "setting", "held-due"] as const) {
	inventory(`restart-${kind}`, (_target, dir) => {
		const setting = kind === "setting" || kind === "held-due";
		const held = kind === "held-due";
		const contextFiles = [{ path: dir.join("AGENTS.md"), content: "Check the test report before editing." }];
		return {
			count: 2,
			bindPrompt: true,
			options: kind === "appended-text" ? { appendSystemPrompt: FIRST_APPEND } : {},
			async drive(fixture) {
				await fixture.session.prompt("Before restarting.");
				if (held) await changePersonality(fixture);
			},
			restarts: [
				{
					async before(_file, setClock) {
						setClock(kind === "lapse" ? 1500 : held ? 7 : 1);
						if (setting) await Bun.write(dir.join("overlay.yml"), "personality: pragmatic\n");
					},
					async options() {
						if (setting) return { settings: await readOverlay(dir) };
						if (kind === "lapse") return { contextFiles };
						return { appendSystemPrompt: NEXT_APPEND };
					},
					async drive({ session }) {
						await session.prompt("After restarting.");
					},
				},
			],
			assert(requests) {
				const [before, after] = logical(requests);
				expectRestartNotice(
					before!,
					after!,
					...(kind === "lapse"
						? ["AGENTS.md", contextFiles[0]!.content]
						: setting
							? [PRAGMATIC]
							: ["Rules", "Run the renderer tests."]),
				);
			},
		};
	});
}

const additions = (body: WireRequest) => body.input?.filter(item => item.type === "additional_tools");

for (const kind of ["tool-added", "tool-removed", "declaration-changed"] as const) {
	inventory(`restart-${kind}`, () => {
		const original = lookupTool();
		const added = { ...lookupTool(), name: "inspect_record", description: "Inspect a record's status." };
		const active =
			kind === "tool-added"
				? [original]
				: kind === "tool-removed"
					? [added]
					: [{ ...original, description: "Find a record by its new identifier." }, added];
		return {
			count: 3,
			customPrefix: true,
			async drive({ session }) {
				if (kind !== "tool-added") await session.refreshRpcHostTools([original]);
				await session.prompt("Before the tool change.");
				await session.refreshRpcHostTools(active);
				await session.prompt("After the tool change.");
			},
			restarts: [
				{
					options: {},
					async drive({ session }) {
						await session.refreshRpcHostTools(active);
						await session.prompt("After restarting with the changed tools.");
					},
				},
			],
			assert(requests) {
				const [first, before, after] = logical(requests);
				expectPrefix({ ...before!, tools: first!.tools }, after!);
				expectAddedTool(first!, before!, kind === "tool-added" ? original.name : added.name);
				expect(additions(after!), "additional tool declarations at restart").toEqual(additions(before!));
			},
		};
	});
}

/**
 * A tool an `additional_tools` item added stays where it was sent after a restart: the restarted session starts
 * with it ("by-settings"), gets it back only after its first request ("not-yet-back"), or gets it back with a new
 * description ("defined-anew"), which goes by value at the end of `input`.
 */
for (const kind of ["by-settings", "not-yet-back", "defined-anew"] as const) {
	const redefined = { ...lookupTool(), description: "Find a record by its new key." };
	inventory(
		`restart-carried-tool-${kind}`,
		() => ({
			count: kind === "defined-anew" ? 3 : 4,
			options:
				kind === "by-settings"
					? { toolNames: undefined, settings: Settings.isolated({ ...defaultSettings, "todo.enabled": false }) }
					: {},
			async drive({ session, settings, setClock }) {
				await session.prompt("First turn.");
				if (kind === "by-settings") {
					cfgTodoEnabled.override(settings, true);
					// As in tools.test.ts: one microtask turn lets the settings listeners start before this reconcile.
					await Promise.resolve();
					await session.reconcileBuiltinTools();
					await session.prompt("After enabling the todo tool.");
					setClock(7);
					await session.prompt("After the hold deadline.");
					return;
				}
				await session.refreshRpcHostTools([lookupTool()]);
				await session.prompt("After adding the tool.");
			},
			restarts: [
				{
					options:
						kind === "by-settings"
							? {
									toolNames: undefined,
									settings: Settings.isolated({ ...defaultSettings, "todo.enabled": true }),
								}
							: {},
					async drive({ session }) {
						if (kind === "defined-anew") await session.refreshRpcHostTools([redefined]);
						await session.prompt("After restarting.");
						if (kind !== "not-yet-back") return;
						await session.refreshRpcHostTools([lookupTool()]);
						await session.prompt("After the tool is back.");
					},
				},
			],
			assert(requests) {
				const sent = logical(requests);
				const carried = sent.findIndex(request => additions(request)?.length);
				expect(carried, "an item added the tool before the restart").toBeGreaterThan(0);
				const before = sent[carried]!;
				const restarted = kind === "by-settings" ? sent.slice(3) : sent.slice(2);
				for (const [index, after] of restarted.entries()) {
					if (kind === "defined-anew") {
						expect(
							additions(after)?.slice(additions(before)!.length),
							"the new description goes by value",
						).toMatchObject([{ tools: [{ name: redefined.name, description: redefined.description }] }]);
					} else {
						expect(additions(after), `additional tool declarations ${index + 1} after the restart`).toEqual(
							additions(before),
						);
					}
				}
			},
		}),
		APPEND_ONLY_TARGETS,
	);
}

const CONTROL_TARGETS = TARGETS.filter(target => target.model !== GPT62);
const todoSettings = (enabled: boolean): CreateAgentSessionOptions => ({
	toolNames: undefined,
	settings: Settings.isolated({ ...defaultSettings, "todo.enabled": enabled }),
});
const offered = (request: WireRequest) =>
	[
		...(request.tools ?? []),
		...(additions(request) ?? []).flatMap(item => (item.tools as unknown[] | undefined) ?? []),
	].map(tool => (isRecord(tool) ? tool.name : undefined));

/**
 * A restarted session starts with a tool no request before the restart sent. GPT-6.2 carries it in an
 * `additional_tools` item at once. A control model keeps the head it resumed, and its snapshot pins those bytes.
 */
inventory("restart-starts-with-unsent-tool", () => ({
	count: 2,
	options: todoSettings(false),
	async drive({ session }) {
		await session.prompt("One.");
	},
	restarts: [
		{
			options: todoSettings(true),
			async drive({ session }) {
				await session.prompt("Two.");
			},
		},
	],
	assert(requests) {
		const [before, after] = logical(requests);
		expect(offered(before!), "todo before the restart").not.toContain("todo");
		expect(offered(after!), "todo after the restart").toContain("todo");
	},
}));

/** A control model that restarts without a tool its kept head declares keeps that head. */
inventory(
	"restart-lacks-sent-tool",
	() => ({
		count: 2,
		options: todoSettings(true),
		async drive({ session }) {
			await session.prompt("One.");
		},
		restarts: [
			{
				options: todoSettings(false),
				async drive({ session }) {
					await session.prompt("Two.");
				},
			},
		],
	}),
	CONTROL_TARGETS,
);

/** The carried-tool restarts above, on the control models: their requests stay as they were. */
for (const kind of ["by-settings", "not-yet-back", "defined-anew"] as const) {
	const redefined = { ...lookupTool(), description: "Find a record by its new key." };
	inventory(
		`restart-carried-tool-${kind} control`,
		() => ({
			options: kind === "by-settings" ? todoSettings(false) : {},
			async drive({ session, settings, setClock }) {
				await session.prompt("First turn.");
				if (kind === "by-settings") {
					cfgTodoEnabled.override(settings, true);
					await Promise.resolve();
					await session.reconcileBuiltinTools();
					await session.prompt("After enabling the todo tool.");
					setClock(7);
					await session.prompt("After the hold deadline.");
					return;
				}
				await session.refreshRpcHostTools([lookupTool()]);
				await session.prompt("After adding the tool.");
			},
			restarts: [
				{
					options: kind === "by-settings" ? todoSettings(true) : {},
					async drive({ session }) {
						if (kind === "defined-anew") await session.refreshRpcHostTools([redefined]);
						await session.prompt("After restarting.");
						if (kind !== "not-yet-back") return;
						await session.refreshRpcHostTools([lookupTool()]);
						await session.prompt("After the tool is back.");
					},
				},
			],
		}),
		CONTROL_TARGETS,
	);
}

/** A control model left for the other one, a tool change there, and a switch back while its cache is warm. */
inventory(
	"switch-back-warm",
	target => ({
		count: 3,
		async drive({ session, registry }) {
			const home = findModel(registry, target.model);
			const other = findModel(registry, target.model === OPUS ? GPT61 : OPUS);
			await session.prompt("One.");
			await session.setModel(other);
			await session.refreshRpcHostTools([lookupTool()]);
			await session.prompt("Two.");
			await session.setModel(home);
			await session.prompt("Three.");
		},
	}),
	CONTROL_TARGETS,
);

/** Rewrites the session file to its header and messages: a transcript from a release that wrote no head. */
async function keepLegacyMessages(sessionFile: string): Promise<void> {
	const [header, ...entries] = parseSessionContent(await Bun.file(sessionFile).text()).entries;
	if (header?.type !== "session") throw new Error("Expected the session writer's header");
	// Keep the real turn from the session writer. Re-link only messages, dropping all prompt, tool and effort metadata.
	let parentId: string | null = null;
	const messages = entries
		.filter(entry => entry.type === "message")
		.map(entry => {
			const linked = { ...entry, parentId };
			parentId = entry.id;
			return linked;
		});
	// That release recorded neither the tool controls nor the effort of its responses.
	const dropped = new Set(["responsesToolControls", "responsesEffortControls"]);
	const legacy = (entry: unknown) =>
		JSON.stringify(entry, (key, value: unknown) => (dropped.has(key) ? undefined : value));
	await Bun.write(sessionFile, [header, ...messages].map(legacy).join("\n") + "\n");
}

inventory("restart-no-record", (_target, dir) => {
	const startup = async (appendSystemPrompt: string): Promise<CreateAgentSessionOptions> => {
		const settings = await readOverlay(dir);
		const thinkingLevel = cfgDefaultThinkingLevel.get(settings) as ThinkingLevel;
		return { settings, thinkingLevel, appendSystemPrompt, toolNames: ["read", "edit"] };
	};
	return {
		count: 4,
		customPrefix: true,
		options: {
			appendSystemPrompt: "# Rules\nUse the old layout.",
			thinkingLevel: ThinkingLevel.Medium,
			toolNames: ["read"],
		},
		async drive({ session }) {
			await session.prompt("Legacy turn.");
		},
		restarts: [
			{
				...restartPrompt("First start on the new release.", () => startup(FIRST_APPEND)),
				async before(sessionFile) {
					await keepLegacyMessages(sessionFile);
					await Bun.write(dir.join("overlay.yml"), "defaultThinkingLevel: high\n");
				},
			},
			restartPrompt("Second start with no changes.", () => startup(FIRST_APPEND)),
			{
				...restartPrompt("Third start with changes.", () => startup(NEXT_APPEND)),
				async before() {
					await Bun.write(dir.join("overlay.yml"), "defaultThinkingLevel: low\n");
				},
			},
		],
		assert(requests) {
			const [legacy, first, second, third] = logical(requests);
			expect(
				textOf(first!.input?.filter(item => item.role === "developer")),
				"first start builds the current system prompt",
			).toContain("Run the parser tests.");
			expect(first!.reasoning, "first start uses the current effort").toMatchObject({ effort: "high" });
			// With `bash` off, the special tool `report_issue` is presented top-level (src/tools/special-tools.ts), and
			// it is registered while Auto QA is on, the default.
			expect(
				first!.tools?.map(tool => isRecord(tool) && tool.name),
				"first start declares the current tools",
			).toEqual(["read", "edit", "report_issue"]);
			expect(
				legacy!.tools?.map(tool => isRecord(tool) && tool.name),
				"legacy tool declaration",
			).toEqual(["read", "report_issue"]);
			expectPrefix(first!, second!);
			expectPrefix(second!, third!);
			expectRestartNotice(second!, third!, "Rules", "Run the renderer tests.");
			expect(
				tail(second!, third!).filter(item => item.type === "configuration_update"),
				"effort update at third start",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
		},
	};
});

for (const off of [false, true]) {
	inventory(off ? "thinking-off restart" : "effort-restart", () => ({
		count: 3,
		customPrefix: true,
		options: { thinkingLevel: ThinkingLevel.High },
		async drive({ session }) {
			await session.prompt("Before adjusting effort.");
			session.setThinkingLevel(off ? ThinkingLevel.Off : ThinkingLevel.Low);
			await session.prompt("After adjusting effort.");
		},
		restarts: [restartPrompt("After restarting.")],
		assert(requests) {
			const [first, before, after] = logical(requests);
			expect(first!.reasoning, "initial reasoning").toMatchObject({ effort: "high" });
			expect(
				tail(first!, before!).filter(item => item.type === "configuration_update"),
				"pre-restart effort update",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			expectPrefix({ ...before!, reasoning: first!.reasoning }, after!);
			expect(
				after!.input?.filter(item => item.type === "configuration_update"),
				"effort update must not repeat",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			if (off)
				expect(JSON.stringify(after), "Off sent a none effort or Juice item").not.toMatch(/"effort":"none"|Juice:/);
		},
	}));
}

const MASK_VALUE = "zq9-synthetic-restart-key-4821";
const MASK_MARKER = "[REDACTED:env:INVENTORY_SERVICE_API_KEY]";
const SAFE_REPLY = "The fixture answer is complete.";
type MaskCase = "tool-result" | "text" | "arguments" | "reasoning-summary" | "prompt";

async function maskedAssistantReply(
	kind: "text" | "reasoning-summary",
	turn: number,
	messages: boolean,
): Promise<Response> {
	const secretText = `The fixture key is ${MASK_VALUE}.`;
	const text = kind === "text" ? secretText : SAFE_REPLY;
	const response = messages
		? messagesAnswer(turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" })
		: responsesTextAnswer(turn, text);
	let stream = await response.text();
	if (messages) stream = stream.replace(`seen ${turn}`, text);
	if (kind === "reasoning-summary") {
		if (messages) {
			const thinking = [
				{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: secretText } },
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "signature_delta", signature: "fixture-signature" },
				},
				{ type: "content_block_stop", index: 0 },
			]
				.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
				.join("");
			stream = stream
				.replaceAll('"index":0', '"index":1')
				.replace("event: content_block_start", `${thinking}event: content_block_start`);
		} else {
			const item = { type: "reasoning", id: `rs_${turn}`, encrypted_content: "fixture-encrypted-reasoning" };
			const thinking = [
				{ type: "response.output_item.added", output_index: 0, item: { ...item, summary: [] } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...item, summary: [{ type: "summary_text", text: secretText }] },
				},
			]
				.map(event => `data: ${JSON.stringify(event)}\n\n`)
				.join("");
			stream = thinking + stream.replaceAll('"output_index":0', '"output_index":1');
		}
	}
	return new Response(stream, { headers: response.headers });
}

for (const kind of ["tool-result", "text", "arguments", "reasoning-summary", "prompt"] satisfies MaskCase[]) {
	inventory(`restart-masked-secret ${kind}`, (_target, dir) => {
		const tool = kind === "tool-result" || kind === "arguments";
		const appendSystemPrompt =
			kind === "prompt" ? `# Fixture credentials\nThe fixture key is ${MASK_VALUE}.` : undefined;
		const beforeCount = kind === "prompt" ? 1 : 2;
		let stored: SessionEntry[];
		const child = { appendSystemPrompt, secret: MASK_VALUE };
		return {
			count: beforeCount + 2,
			customPrefix: true,
			secret: MASK_VALUE,
			bindPrompt: kind === "prompt",
			options: {
				appendSystemPrompt,
				// The session store's secret mask, as a deployment sets it.
				settings: Settings.isolated({ ...defaultSettings, "secrets.maskSessionStore": true }),
			},
			reply(_request, turn, messages) {
				if (turn !== 1) return undefined;
				if (tool) {
					return call(turn, messages, "read", {
						path: "fixture.txt",
						i: kind === "arguments" ? MASK_VALUE : "Read the fixture",
					});
				}
				if (kind === "text" || kind === "reasoning-summary") return maskedAssistantReply(kind, turn, messages);
				return undefined;
			},
			async drive({ session }) {
				if (tool)
					await Bun.write(dir.join("fixture.txt"), kind === "tool-result" ? MASK_VALUE : "Safe fixture contents.");
				await session.prompt("First turn.");
				if (!tool && kind !== "prompt") await session.prompt("Replay the first reply while still running.");
			},
			restarts: [
				{
					async before(file) {
						const jsonl = await Bun.file(file).text();
						stored = parseSessionContent(jsonl).entries.filter(entry => entry.type !== "session");
						if (kind !== "prompt") {
							expect(jsonl.includes(MASK_MARKER), "session record contains the marker").toBe(true);
							expect(jsonl.includes(MASK_VALUE), "session record contains the live value").toBe(false);
						}
					},
					child: { ...child, prompt: "After the first restart." },
				},
				{ child: { ...child, prompt: "After the second restart." } },
			],
			assert(requests) {
				const [first, next] = logical(requests).slice(-2);
				const [live] = logical(requests).slice(beforeCount - 1, beforeCount);
				expect(JSON.stringify(live).includes(MASK_VALUE), "live request contained the fixture key").toBe(true);
				if (kind === "prompt") {
					const record = committedHeadEntries(stored).at(-1);
					if (!record) throw new Error("Expected a stored committed head");
					const blocks = headOf(record).systemPrompt.filter(
						(block): block is string => typeof block === "string" && block.trim().length > 0,
					);
					expect(blocks.join("\n"), "masked section in the stored prompt").toContain(MASK_MARKER);
					// The official host's block is a part with a cache marker, which the stored text does not hold.
					const expected = blocks.map((text, index) => {
						const sent = live?.input?.[index]?.content;
						return { role: "developer", content: Array.isArray(sent) ? [{ ...sent[0], text }] : text };
					});
					expectPrefix({ ...live!, input: expected }, first!);
				} else {
					const messages = stored.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
					const assistant = messages.find(message => message.role === "assistant");
					if (!assistant || assistant.role !== "assistant") throw new Error("Expected a stored assistant reply");
					if (kind !== "tool-result")
						expect(assistant.providerPayload, "native payload of the masked reply").toBeUndefined();
					const input = first!.input ?? [];
					if (kind === "tool-result") {
						const result = messages.find(message => message.role === "toolResult");
						const output = input.find(item => item.type === "function_call_output");
						const text = result?.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
						expect(text).toContain(MASK_MARKER);
						expect(isRecord(output) && output.output, "tool output from the stored result").toBe(text);
					} else if (kind === "arguments") {
						const block = assistant.content.find(block => block.type === "toolCall");
						const wire = input.find(item => item.type === "function_call");
						if (!block) throw new Error("Expected a tool call in the stored reply");
						const args = JSON.stringify(block.arguments);
						expect(args).toContain(MASK_MARKER);
						expect(isRecord(wire) && wire.arguments, "arguments from the stored function call").toBe(args);
						expect(wire, "the restored call must not reuse the native item id").not.toHaveProperty("id");
					} else {
						const block = assistant.content.find(block => block.type === "text");
						const wire = input.find(item => item.type === "message" && item.role === "assistant");
						expect(wire?.content, "assistant text from the stored reply").toEqual([
							{ type: "output_text", text: block?.text, annotations: [] },
						]);
						if (kind === "text") {
							expect(block?.text).toContain(MASK_MARKER);
							expect(block?.textSignature).toBeUndefined();
							expect(wire, "the restored reply must not reuse its text signature").not.toHaveProperty("id");
						} else {
							const thinking = assistant.content.find(block => block.type === "thinking");
							expect(thinking?.thinking).toContain(MASK_MARKER);
							expect(thinking?.thinkingSignature).toBeUndefined();
							// Responses does not send an unsigned reasoning summary. The stored text block still replays.
							expect(input.some(item => item.type === "reasoning")).toBe(false);
						}
					}
				}
				expect(JSON.stringify(first).includes(MASK_VALUE), "replay leaked the live value").toBe(false);
				expect(wireNotices(live!, first!), "no developer notice for a store-masked section").toEqual([]);
				expectPrefix(first!, next!);
			},
		};
	});
}

inventory("strict-fallback restart", target => strictFallbackRow(target, true));
