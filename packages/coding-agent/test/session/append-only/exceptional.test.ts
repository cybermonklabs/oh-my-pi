/**
 * Exceptional requests on a prefix-bound GPT-6.2 session: a request whose tools carry a credential, a forced named
 * tool on a host that takes only string `tool_choice` values, a request rejected in its stream, and requests a
 * `before_provider_request` hook rewrites. An exceptional request records no head and changes no earlier input item;
 * the ordinary request after it continues the kept prefix, and each request sends the kept system items once. A head
 * that only an exceptional request sent is recorded by the first accepted request, also after a switch to another
 * model and back, so a restart keeps the prefix.
 */
import { expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { textOf } from "../../helpers/anthropic-gateway";
import { type ResponsesInputItem, responsesToolCallAnswer } from "../../helpers/openai-gateway";
import { pinSnapshotHost } from "../../helpers/snapshot-host";
import {
	APPEND_ONLY_TARGETS,
	captureRequests,
	changePersonality,
	committedHeads,
	credentialHook,
	EFFORT_LOW,
	expectInputSequence,
	expectPrefix,
	expectPromptChange,
	expectRestartNotice,
	expectSequence,
	FIRST_APPEND,
	FULL_REQUEST_TARGETS,
	findModel,
	GPT61,
	GPT62,
	headOf,
	headToolNames,
	inventory,
	leadingDeveloperTexts,
	logical,
	MCP_CREDENTIAL,
	MCP_SERVER,
	NEXT_APPEND,
	PRAGMATIC,
	ROW_TIMEOUT_MS,
	type Row,
	stringOnlyToolChoice,
	tail,
	toolNames,
	type WireRequest,
	withSession,
	writeModels,
} from "./harness";

/**
 * A `before_provider_request` hook adds a credential-bearing MCP declaration to the requests `exceptional` marks.
 * With `restart`, the session starts again before the ordinary request after the credential request.
 */
function credentialRow(
	tool: Record<string, unknown>,
	exceptionalFirst: boolean,
	effortChange = false,
	restart = false,
): Row {
	let exceptional = exceptionalFirst;
	let recordsBefore: SessionEntry[] = [];
	let recordsAfterException: SessionEntry[] = [];
	const extension: ExtensionFactory = pi => {
		pi.on("before_provider_request", event => {
			if (!exceptional) return undefined;
			const payload = event.payload as WireRequest;
			return { ...payload, tools: [...(payload.tools ?? []), tool] };
		});
	};
	return {
		count: 3,
		customPrefix: true,
		options: { extensions: [extension] },
		async drive({ session }) {
			if (effortChange) session.setThinkingLevel(ThinkingLevel.High);
			if (!exceptionalFirst) {
				await session.prompt("Ordinary request before the credential.");
				recordsBefore = committedHeads(session);
				exceptional = true;
				if (effortChange) session.setThinkingLevel(ThinkingLevel.Low);
			}
			await session.prompt("Request whose tools carry an MCP credential.");
			exceptional = false;
			recordsAfterException = committedHeads(session);
			if (exceptionalFirst) recordsBefore = recordsAfterException;
			if (!restart) await session.prompt("Ordinary request after the credential.");
			if (exceptionalFirst) await session.prompt("Another ordinary request.");
		},
		restarts: restart
			? [
					{
						options: {},
						async drive({ session }) {
							await session.prompt("Ordinary request after the restart.");
						},
					},
				]
			: undefined,
		assert(requests, { session }) {
			const sent = logical(requests);
			const credential = sent[exceptionalFirst ? 0 : 1]!;
			expectInputSequence(sent);
			expect(credential.tools, "the credential request sends the hook's tools, not the kept ones").toContainEqual(
				tool,
			);
			expect(JSON.stringify(session.sessionManager.getBranch()), "the session stored the credential").not.toContain(
				MCP_CREDENTIAL,
			);
			if (exceptionalFirst) {
				const [, established, kept] = sent;
				expect(recordsBefore, "the credential request recorded a head").toEqual([]);
				expect(established!.tools, "the first ordinary request establishes its own tools").not.toContainEqual(tool);
				const records = committedHeads(session);
				expect(records, "only the ordinary request records").toHaveLength(1);
				expect(headToolNames(records[0]), "the recorded head's tools").toEqual(toolNames(established!));
				expectPrefix(established!, kept!);
			} else {
				const [first, , after] = sent;
				expect(recordsBefore, "the first request keeps a head").toHaveLength(1);
				expect(recordsAfterException, "the credential request changed the records").toEqual(recordsBefore);
				expectPrefix(first!, after!);
				if (effortChange) {
					expect(credential.reasoning, "the credential request sends its effort in reasoning").toMatchObject({
						effort: "low",
					});
					expect(tail(credential, after!), "the next request places the effort update").toContainEqual(EFFORT_LOW);
				}
			}
		},
	};
}

inventory(
	"credential tools: ordinary, exceptional, ordinary",
	() => credentialRow({ ...MCP_SERVER, authorization: MCP_CREDENTIAL }, false),
	APPEND_ONLY_TARGETS,
);
inventory(
	"credential tools: exceptional first",
	() => credentialRow({ ...MCP_SERVER, headers: { Authorization: `Bearer ${MCP_CREDENTIAL}` } }, true),
	APPEND_ONLY_TARGETS,
);
inventory(
	"credential tools: effort changes on the exceptional request",
	() => credentialRow({ ...MCP_SERVER, authorization: MCP_CREDENTIAL }, false, true),
	APPEND_ONLY_TARGETS,
);
inventory(
	"credential tools: effort changes on the exceptional request, then a restart",
	() => credentialRow({ ...MCP_SERVER, authorization: MCP_CREDENTIAL }, false, true, true),
	APPEND_ONLY_TARGETS,
);

/** A forced named tool on a host that takes only string `tool_choice` values. */
function namedChoiceRow(exceptionalFirst: boolean, effortChange = false): Row {
	const forcedTurn = exceptionalFirst ? 1 : effortChange ? 3 : 2;
	let recordsBefore: SessionEntry[] = [];
	return {
		count: forcedTurn + 2,
		customPrefix: true,
		modelsYml: stringOnlyToolChoice,
		reply(_request, turn) {
			if (turn !== forcedTurn) return undefined;
			return responsesToolCallAnswer(turn, "read", { i: "Read the fixture", path: "note.txt" });
		},
		async drive({ session, dir }) {
			if (effortChange) session.setThinkingLevel(ThinkingLevel.High);
			expect(session.model?.compat).toMatchObject({ supportsNamedToolChoice: false });
			await Bun.write(dir.join("note.txt"), "The fixture note.\n");
			if (!exceptionalFirst) {
				await session.prompt("Ordinary request before the forced tool.");
				if (effortChange) {
					session.setThinkingLevel(ThinkingLevel.Low);
					await session.prompt("Ordinary request after an effort change.");
					session.setThinkingLevel(ThinkingLevel.High);
				}
				recordsBefore = committedHeads(session);
			}
			session.setForcedToolChoice("read");
			await session.prompt("Read the fixture with the forced tool.");
			await session.prompt("Ordinary request after the forced tool.");
		},
		assert(requests, { session }) {
			const sent = logical(requests);
			const forced = sent[forcedTurn - 1]!;
			expectInputSequence(sent);
			expect(forced.tool_choice, "a string-only host forces the tool as required").toBe("required");
			expect(toolNames(forced), "the forced request declares only the named tool").toEqual(["read"]);
			if (exceptionalFirst) {
				const [, established, kept] = sent;
				expect(toolNames(established!), "the first ordinary request establishes the whole catalogue").toContain(
					"bash",
				);
				const records = committedHeads(session);
				expect(records, "only the ordinary request records").toHaveLength(1);
				expect(headToolNames(records[0]), "the recorded head's tools").toEqual(toolNames(established!));
				expectPrefix(established!, kept!);
			} else {
				const [before, result, after] = sent.slice(forcedTurn - 2).filter(request => request !== forced);
				// The head holds the prompt and tools, which neither the forced request nor the one after it changes.
				expect(committedHeads(session), "the forced request changed the records").toEqual(recordsBefore);
				expectPrefix(before!, result!);
				expectPrefix(result!, after!);
				if (effortChange) {
					expect(forced.reasoning, "the forced request sends its effort in reasoning").toMatchObject({
						effort: "high",
					});
				}
			}
		},
	};
}

inventory(
	"named tool choice on a string-only host: ordinary, exceptional, ordinary",
	() => namedChoiceRow(false),
	APPEND_ONLY_TARGETS,
);
inventory(
	"named tool choice on a string-only host: exceptional first",
	() => namedChoiceRow(true),
	APPEND_ONLY_TARGETS,
);
inventory(
	"named tool choice on a string-only host: effort changes around the exceptional request",
	() => namedChoiceRow(false, true),
	APPEND_ONLY_TARGETS,
);

inventory(
	"credential tools: a prompt change after an exceptional first request",
	() => {
		let exceptional = true;
		return {
			count: 2,
			customPrefix: true,
			options: { extensions: [credentialHook(() => exceptional)] },
			async drive(fixture) {
				await fixture.session.prompt("Request whose tools carry an MCP credential.");
				exceptional = false;
				await changePersonality(fixture);
				await fixture.session.prompt("After the prompt change.");
			},
			assert(requests) {
				const [credential, changed] = logical(requests);
				expectInputSequence([credential!, changed!]);
				expectPromptChange(credential!, changed!, PRAGMATIC);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

inventory(
	"named tool choice on a string-only host: a prompt change after an exceptional first request",
	() => ({
		count: 3,
		customPrefix: true,
		modelsYml: stringOnlyToolChoice,
		reply(_request, turn) {
			if (turn === 1) return responsesToolCallAnswer(turn, "read", { i: "Read the fixture", path: "note.txt" });
			// The request after the tool result is rejected, so no ordinary request is accepted before the change.
			if (turn === 2) {
				return Response.json(
					{ error: { type: "invalid_request_error", message: "Invalid value." } },
					{ status: 400 },
				);
			}
		},
		async drive(fixture) {
			const { session, dir } = fixture;
			await Bun.write(dir.join("note.txt"), "The fixture note.\n");
			session.setForcedToolChoice("read");
			await session.prompt("Read the fixture with the forced tool.");
			await changePersonality(fixture);
			await session.prompt("After the prompt change.");
		},
		assert(requests) {
			const sent = logical(requests);
			expect(sent[0]!.tool_choice, "the first request is the exceptional one").toBe("required");
			expectInputSequence(sent);
			expectPromptChange(sent[1]!, sent[2]!, PRAGMATIC);
		},
	}),
	APPEND_ONLY_TARGETS,
);

/** A 200 whose first stream event rejects the request. */
function streamRejection(): Response {
	const rejection = {
		type: "error",
		code: "invalid_request_error",
		message: "Invalid value for 'text.format'.",
		param: "text.format",
		sequence_number: 0,
	};
	return new Response(`data: ${JSON.stringify(rejection)}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

inventory(
	"a 200 whose first event rejects the request records nothing",
	() => {
		let recordsAfterRejection: SessionEntry[] = [];
		return {
			count: 3,
			customPrefix: true,
			reply(_request, turn) {
				return turn === 1 ? streamRejection() : undefined;
			},
			async drive({ session }) {
				await session.prompt("Request rejected in its stream.");
				recordsAfterRejection = committedHeads(session);
				await session.prompt("First accepted request.");
				await session.prompt("Second accepted request.");
			},
			assert(requests, { session }) {
				const [, accepted, later] = logical(requests);
				expect(recordsAfterRejection, "the rejected request left a record").toEqual([]);
				const records = committedHeads(session);
				expect(records, "the accepted request records once").toHaveLength(1);
				expect(headToolNames(records[0]), "the recorded head's tools").toEqual(toolNames(accepted!));
				expectPrefix(accepted!, later!);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

/**
 * `lead` with its text rewritten by `edit`, where it is a leading `developer` item whose text goes as a string or as
 * the one `input_text` part a host that marks the prompt's cache head sends; undefined where it is not, or where `edit`
 * declines.
 */
function withLeadText(
	lead: ResponsesInputItem | undefined,
	edit: (text: string) => string | undefined,
): ResponsesInputItem | undefined {
	if (lead?.type !== undefined || lead?.role !== "developer") return undefined;
	if (typeof lead.content === "string") {
		const text = edit(lead.content);
		return text === undefined ? undefined : { ...lead, content: text };
	}
	const [part, ...others] = Array.isArray(lead.content) ? lead.content : [];
	if (!isRecord(part) || part.type !== "input_text" || typeof part.text !== "string" || others.length > 0) {
		return undefined;
	}
	const text = edit(part.text);
	return text === undefined ? undefined : { ...lead, content: [{ ...part, text }] };
}

inventory(
	"payload hook edits the leading developer item",
	() => {
		let edits = 0;
		const extension: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as WireRequest;
				const [lead, ...rest] = payload.input ?? [];
				const edited = withLeadText(lead, text => `${text}\n\nHook edit ${edits + 1}.`);
				if (!edited) return undefined;
				edits++;
				return { ...payload, input: [edited, ...rest] };
			});
		};
		return {
			count: 3,
			customPrefix: true,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("First turn.");
				await session.prompt("Second turn.");
				await session.prompt("Third turn.");
			},
			assert(requests, { session }) {
				const [first, ...later] = logical(requests);
				expect(textOf(first!.input?.[0]), "the hook edited the first request").toContain("Hook edit 1.");
				for (const [index, request] of later.entries()) {
					expect(request.input?.[0], `request ${index + 2} replaced the kept developer item`).toEqual(
						first!.input?.[0],
					);
				}
				expect(
					committedHeads(session).map(entry => headOf(entry).systemPrompt),
					"the recorded system prompt is the one the first request sent",
				).toEqual([leadingDeveloperTexts(first!)]);
				expectSequence([first!, ...later]);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

/** A vendor prompt's line for each tool: a hook renders the lines for the tools the session has into block 0. */
const TOOL_ADVICE: readonly (readonly [tool: string, line: string])[] = [
	["ask", "Ask the user when a choice is theirs."],
	["bash", "Run commands in the shell tool."],
	["edit", "Change files with the edit tool."],
	["eval", "Run code cells with the eval tool."],
	["glob", "Find files by name with the glob tool."],
	["grep", "Search file contents with the grep tool."],
	["read", "Read files with the read tool."],
	["task", "Give independent work to subagents."],
	["todo", "Track the steps of the work in the todo list."],
	["write", "Create new files with the write tool."],
];
const ADVICE_HEADING = "# Tool advice\n";
const ADVICE_END = "\n\n# Session prompt\n";

/** `text` with the advice for `tools` in front, in place of the advice an earlier rendering put there. */
function withToolAdvice(text: string, tools: readonly string[]): string {
	const end = text.startsWith(ADVICE_HEADING) ? text.indexOf(ADVICE_END) : -1;
	const base = end < 0 ? text : text.slice(end + ADVICE_END.length);
	const advice = TOOL_ADVICE.filter(([tool]) => tools.includes(tool)).map(([, line]) => `- ${line}`);
	return `${ADVICE_HEADING}${advice.join("\n")}${ADVICE_END}${base}`;
}

inventory(
	"payload hook renders the leading developer item from the active tools, and a tool goes",
	() => {
		const renders: { grep: boolean; text: string }[] = [];
		// Each mode binds `pi.getActiveTools()` to the session's enabled tools; these sessions bind no mode.
		let activeTools: () => string[] = () => [];
		const extension: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as WireRequest;
				// Block 0 leads a full request; a delta request starts with new items.
				if (payload.previous_response_id !== undefined) return undefined;
				const [lead, ...rest] = payload.input ?? [];
				const tools = activeTools();
				const edited = withLeadText(lead, text => {
					const rendered = withToolAdvice(text, tools);
					renders.push({ grep: tools.includes("grep"), text: rendered });
					return rendered === text ? undefined : rendered;
				});
				return edited ? { ...payload, input: [edited, ...rest] } : undefined;
			});
		};
		return {
			count: 3,
			customPrefix: true,
			options: { extensions: [extension], toolNames: ["read", "bash", "grep"] },
			async drive({ session }) {
				activeTools = () => session.getEnabledToolNames();
				await session.prompt("First turn.");
				await session.setActiveToolsByName(["read", "bash"]);
				await session.prompt("Turn after grep goes.");
			},
			// A delta request sends no block 0; the full request after a resume does.
			reopen: {
				options: { extensions: [extension], toolNames: ["read", "bash"] },
				async drive({ session }) {
					activeTools = () => session.getEnabledToolNames();
					await session.prompt("Turn after resuming.");
				},
			},
			assert(requests) {
				const [first, ...later] = logical(requests);
				// The hook saw the tool change: each render after request 1 lacks the grep line.
				const [firstRender, ...laterRenders] = renders;
				expect(firstRender?.grep, "the hook rendered request 1's block 0 with grep").toBe(true);
				expect(leadingDeveloperTexts(first!)[0], "request 1 sent the hook's render").toBe(firstRender?.text);
				expect(laterRenders.length, "the hook rendered block 0 again after grep went").toBeGreaterThan(0);
				for (const render of laterRenders) {
					expect(render.grep, "the hook saw grep go").toBe(false);
					expect(render.text, "the hook's render after grep went").not.toBe(firstRender?.text);
				}
				for (const [index, request] of later.entries()) {
					expect(request.input?.[0], `request ${index + 2} replaced the kept developer item`).toEqual(
						first!.input?.[0],
					);
				}
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

inventory(
	"payload hook removes the leading developer items",
	() => {
		let remove = true;
		let recordsAfterRemoval: SessionEntry[] = [];
		const extension: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				if (!remove) return undefined;
				const payload = event.payload as WireRequest;
				const input = payload.input ?? [];
				return { ...payload, input: input.slice(leadingDeveloperTexts(payload).length) };
			});
		};
		return {
			count: 3,
			customPrefix: true,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("Request whose hook removes the system prompt.");
				recordsAfterRemoval = committedHeads(session);
				remove = false;
				await session.prompt("First request with the system prompt.");
				await session.prompt("Second request with the system prompt.");
			},
			assert(requests, { session }) {
				const [removed, established, later] = logical(requests);
				expect(leadingDeveloperTexts(removed!), "the hook removed the system prompt").toEqual([]);
				expect(recordsAfterRemoval, "the request without its system prompt left a record").toEqual([]);
				const records = committedHeads(session);
				expect(records, "the next request establishes the head").toHaveLength(1);
				expect(headToolNames(records[0]), "the recorded head's tools").toEqual(toolNames(established!));
				expectPrefix(established!, later!);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

/** A hook that leaves the first request alone and rewrites every later one with `rewrite`. */
function laterRequestsHook(rewrite: (input: ResponsesInputItem[]) => ResponsesInputItem[]): ExtensionFactory {
	let requests = 0;
	return pi => {
		pi.on("before_provider_request", event => {
			if (++requests === 1) return undefined;
			const payload = event.payload as WireRequest;
			return { ...payload, input: rewrite(payload.input ?? []) };
		});
	};
}

inventory(
	"payload hook sends the kept developer items in the explicit message form",
	() => ({
		count: 3,
		customPrefix: true,
		options: {
			extensions: [
				laterRequestsHook(input =>
					input.map(item =>
						item.type === undefined && item.role === "developer" && typeof item.content === "string"
							? { type: "message", role: "developer", content: [{ type: "input_text", text: item.content }] }
							: item,
					),
				),
			],
		},
		async drive({ session }) {
			await session.prompt("First request.");
			await session.prompt("Request whose hook rewrites the form of the system prompt.");
			await session.prompt("Another such request.");
		},
		assert(requests) {
			const sent = logical(requests);
			for (const [index, request] of sent.entries()) {
				expect(
					leadingDeveloperTexts(request),
					`request ${index + 1} does not send the kept items once, in their own form`,
				).toEqual(leadingDeveloperTexts(sent[0]!));
			}
			expectInputSequence(sent);
		},
	}),
	FULL_REQUEST_TARGETS,
);

const HOOK_CONTEXT = { role: "user", content: [{ type: "input_text", text: "Context the hook puts first." }] };

inventory(
	"payload hook puts an item in front of the kept developer items",
	() => ({
		count: 3,
		customPrefix: true,
		options: { extensions: [laterRequestsHook(input => [HOOK_CONTEXT, ...input])] },
		async drive({ session }) {
			await session.prompt("First request.");
			await session.prompt("Request whose hook puts an item first.");
			await session.prompt("Another such request.");
		},
		assert(requests) {
			const [first, ...later] = logical(requests);
			const kept = leadingDeveloperTexts(first!);
			for (const [index, request] of later.entries()) {
				expect(request.input?.[0], `request ${index + 2} lost the hook's item`).toEqual(HOOK_CONTEXT);
				expect(
					request.input?.slice(1, 1 + kept.length).map(item => item.content),
					`request ${index + 2} does not send the kept items once, after the hook's item`,
				).toEqual(kept);
				expect(
					request.input?.filter(item => kept.includes(item.content)),
					`request ${index + 2} sent the kept items twice`,
				).toHaveLength(kept.length);
			}
			expectInputSequence(later);
		},
	}),
	FULL_REQUEST_TARGETS,
);

const HOOK_RULE = "\n\nFollow the rule the hook adds.";

inventory(
	"payload hook makes the same edit on every request",
	() => {
		const extension: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as WireRequest;
				const [lead, ...rest] = payload.input ?? [];
				const edited = withLeadText(lead, text => (text.endsWith(HOOK_RULE) ? undefined : `${text}${HOOK_RULE}`));
				return edited ? { ...payload, input: [edited, ...rest] } : undefined;
			});
		};
		return {
			count: 3,
			customPrefix: true,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("First turn.");
				await session.prompt("Second turn.");
				await session.prompt("Third turn.");
			},
			assert(requests) {
				const [first, ...later] = logical(requests);
				expect(textOf(first!.input?.[0]), "the hook edited the first request").toContain(HOOK_RULE.trim());
				for (const [index, request] of later.entries()) {
					expect(request.input?.[0], `request ${index + 2} did not resend the edited item`).toEqual(
						first!.input?.[0],
					);
				}
				expectInputSequence([first!, ...later]);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A user item in front leaves no developer item at `input[0]`; a developer item in front joins the kept items' run.
for (const front of [HOOK_CONTEXT, { role: "developer", content: "Context the hook puts first." }]) {
	inventory(
		`payload hook puts a ${front.role} item first from the first request`,
		() => {
			const extension: ExtensionFactory = pi => {
				pi.on("before_provider_request", event => {
					const payload = event.payload as WireRequest;
					return { ...payload, input: [front, ...(payload.input ?? [])] };
				});
			};
			return {
				count: 2,
				customPrefix: true,
				options: { extensions: [extension] },
				async drive(fixture) {
					await fixture.session.prompt("First request.");
					await changePersonality(fixture);
					await fixture.session.prompt("After the prompt change.");
				},
				assert(requests, { session }) {
					const [first, changed] = logical(requests);
					expect(committedHeads(session), "the session kept no head").toHaveLength(1);
					expectPromptChange(first!, changed!, PRAGMATIC);
					expectInputSequence([first!, changed!]);
				},
			};
		},
		FULL_REQUEST_TARGETS,
	);
}

// An exceptional request, and the first ordinary request after an exceptional first request, which holds no head:
// each sends the kept system items, with the hook's developer item among them, exactly once.
for (const kind of ["credential", "forced named tool"] as const) {
	for (const exceptionalFirst of [false, true]) {
		inventory(
			`a hook's developer item and a ${kind} ${exceptionalFirst ? "first request" : "request"} send the system items once`,
			() => {
				const forcedTurn = exceptionalFirst ? 1 : 2;
				let exceptional = false;
				const extension: ExtensionFactory = pi => {
					pi.on("before_provider_request", event => {
						const payload = event.payload as WireRequest;
						const tools =
							exceptional && kind === "credential"
								? [...(payload.tools ?? []), { ...MCP_SERVER, authorization: MCP_CREDENTIAL }]
								: payload.tools;
						return {
							...payload,
							tools,
							input: [{ role: "developer", content: "Context the hook puts first." }, ...(payload.input ?? [])],
						};
					});
				};
				return {
					count: kind === "credential" || exceptionalFirst ? 3 : 4,
					customPrefix: true,
					options: { extensions: [extension] },
					modelsYml: kind === "credential" ? undefined : stringOnlyToolChoice,
					reply(_request, turn) {
						if (kind === "credential" || turn !== forcedTurn) return undefined;
						return responsesToolCallAnswer(turn, "read", { i: "Read the fixture", path: "note.txt" });
					},
					async drive({ session, dir }) {
						await Bun.write(dir.join("note.txt"), "The fixture note.\n");
						if (!exceptionalFirst) await session.prompt("Ordinary request.");
						exceptional = true;
						if (kind === "credential") {
							await session.prompt("Request whose tools carry an MCP credential.");
						} else {
							session.setForcedToolChoice("read");
							await session.prompt("Read the fixture with the forced tool.");
						}
						exceptional = false;
						await session.prompt("Ordinary request after the exceptional one.");
						if (exceptionalFirst && kind === "credential") await session.prompt("Another ordinary request.");
					},
					assert(requests) {
						const sent = logical(requests);
						if (kind === "forced named tool") {
							expect(sent[forcedTurn - 1]!.tool_choice, "a string-only host forces the tool as required").toBe(
								"required",
							);
						}
						const system = leadingDeveloperTexts(sent[0]!);
						for (const [index, request] of sent.entries()) {
							const contents = (request.input ?? []).map(item => item.content);
							for (const block of system) {
								expect(
									contents.filter(content => content === block),
									`request ${index + 1} did not send a kept system item exactly once`,
								).toHaveLength(1);
							}
						}
						expectInputSequence(sent);
					},
				};
			},
			FULL_REQUEST_TARGETS,
		);
	}
}

/** A `before_provider_request` hook that edits the leading developer item of each full GPT-6.2 request differently. */
function leadEditHook(): ExtensionFactory {
	let edits = 0;
	return pi => {
		pi.on("before_provider_request", event => {
			const payload = event.payload as WireRequest;
			if (payload.model !== GPT62 || payload.previous_response_id !== undefined) return undefined;
			const [lead, ...rest] = payload.input ?? [];
			const edited = withLeadText(lead, text => `${text}\n\nHook edit ${edits + 1}.`);
			if (!edited) return undefined;
			edits++;
			return { ...payload, input: [edited, ...rest] };
		});
	};
}

// A GPT-6.2 head that only a rejected or credential-bearing first request sent, replaced by another model's head on a
// switch away: after the switch back, the first accepted request records it, so a restart with changed rules keeps the
// prefix and appends the change. The accepted first request is the control. The GPT-6.1 request is not checked here,
// so the row takes no control snapshot. With a payload hook that edits the leading developer item on every request,
// the record holds the run the first request sent, which every later request sends again, also after the restart.
for (const edit of [false, true]) {
	for (const first of ["accepted", "rejected", "credential"] as const) {
		for (const target of APPEND_ONLY_TARGETS) {
			it(
				`${first === "accepted" ? "an" : "a"} ${first} first request${edit ? " under a hook that edits the leading developer item" : ""}, a switch away and back, then a restart keeps the head / ${target.name}`,
				async () => {
					using dir = TempDir.createSync("@pi-append-only-");
					await writeModels(dir, target);
					const capture = captureRequests((_request, turn) =>
						first === "rejected" && turn === 1 ? streamRejection() : undefined,
					);
					const restoreHost = pinSnapshotHost();
					const editHooks = edit ? [leadEditHook()] : [];
					let exceptional = first === "credential";
					let sessionFile: string | undefined;
					let recordsBeforeRestart: SessionEntry[] = [];
					try {
						await withSession(
							dir,
							target,
							{
								appendSystemPrompt: FIRST_APPEND,
								extensions: [...editHooks, credentialHook(() => exceptional)],
							},
							async ({ session, registry }) => {
								await session.prompt("First request on GPT-6.2.");
								exceptional = false;
								await session.setModel(findModel(registry, GPT61));
								await session.prompt("Continue on a model that keeps no prefix.");
								await session.setModel(findModel(registry, target.model));
								await session.prompt("Return to GPT-6.2.");
								recordsBeforeRestart = committedHeads(session);
								await session.sessionManager.flush();
								sessionFile = session.sessionManager.getSessionFile();
							},
							() => undefined,
						);
						if (!sessionFile) throw new Error("Expected a persisted session to restart");
						const manager = await SessionManager.open(sessionFile, dir.join("sessions"));
						await withSession(
							dir,
							target,
							{
								appendSystemPrompt: NEXT_APPEND,
								sessionManager: manager,
								...(edit ? { extensions: editHooks } : {}),
							},
							async ({ session }) => {
								await session.prompt("After restarting with changed rules.");
								await manager.flush();
							},
							() => undefined,
						);
						expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
						expect(
							capture.requests.map(request => request.body.model),
							"model stints",
						).toEqual([GPT62, GPT61, GPT62, GPT62]);
						expect(recordsBeforeRestart, "the accepted GPT-6.2 request records its head once").toHaveLength(1);
						const [firstRequest, returned, restarted] = logical(
							capture.requests.filter(request => request.body.model === GPT62),
						);
						expect(headToolNames(recordsBeforeRestart[0]), "the recorded head's tools").toEqual(
							toolNames(returned!),
						);
						if (edit) {
							expect(textOf(firstRequest!.input?.[0]), "the hook edited the first request").toContain(
								"Hook edit 1.",
							);
							expect(leadingDeveloperTexts(returned!), "the returned request sends the first run").toEqual(
								leadingDeveloperTexts(firstRequest!),
							);
							expect(
								headOf(recordsBeforeRestart[0]).systemPrompt,
								"the record holds the run the returned request sent",
							).toEqual(leadingDeveloperTexts(returned!));
						}
						expectPrefix(returned!, restarted!);
						expectRestartNotice(returned!, restarted!, "Rules", "Run the renderer tests.");
					} finally {
						capture.restore();
						restoreHost();
					}
				},
				ROW_TIMEOUT_MS,
			);
		}
	}
}

// A credential-bearing first GPT-6.2 request under a hook that edits the leading developer item, then more requests on
// GPT-6.2: on the host that chains them too, the record holds the run the first request sent, which every later full
// request sends again, also after a restart and a switch away and back.
for (const target of APPEND_ONLY_TARGETS) {
	it(
		`a credential first request under a hook that edits the leading developer item, more requests, then a restart and a switch away and back keep the head / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-append-only-");
			await writeModels(dir, target);
			const capture = captureRequests();
			const restoreHost = pinSnapshotHost();
			const editHook = leadEditHook();
			let exceptional = true;
			let sessionFile: string | undefined;
			let recordsBeforeRestart: SessionEntry[] = [];
			try {
				await withSession(
					dir,
					target,
					{ appendSystemPrompt: FIRST_APPEND, extensions: [editHook, credentialHook(() => exceptional)] },
					async ({ session }) => {
						await session.prompt("First request on GPT-6.2, with a credential.");
						exceptional = false;
						await session.prompt("Second request.");
						await session.prompt("Third request.");
						recordsBeforeRestart = committedHeads(session);
						await session.sessionManager.flush();
						sessionFile = session.sessionManager.getSessionFile();
					},
					() => undefined,
				);
				if (!sessionFile) throw new Error("Expected a persisted session to restart");
				const manager = await SessionManager.open(sessionFile, dir.join("sessions"));
				await withSession(
					dir,
					target,
					{ appendSystemPrompt: FIRST_APPEND, sessionManager: manager, extensions: [editHook] },
					async ({ session, registry }) => {
						await session.prompt("After restarting.");
						await session.setModel(findModel(registry, GPT61));
						await session.prompt("Continue on a model that keeps no prefix.");
						await session.setModel(findModel(registry, target.model));
						await session.prompt("Return to GPT-6.2.");
						await manager.flush();
					},
					() => undefined,
				);
				expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
				const record = recordsBeforeRestart.at(-1);
				expect(record, "a GPT-6.2 request recorded the head").toBeDefined();
				const [first, second, , restarted, returned] = logical(
					capture.requests.filter(request => request.body.model === GPT62),
				);
				expect(textOf(first!.input?.[0]), "the hook edited the first request").toContain("Hook edit 1.");
				expect(headOf(record).systemPrompt, "the record holds the run the first request sent").toEqual(
					leadingDeveloperTexts(first!),
				);
				expect(leadingDeveloperTexts(restarted!), "the restarted request sends the first run").toEqual(
					leadingDeveloperTexts(first!),
				);
				expect(leadingDeveloperTexts(returned!), "the returned request sends the first run").toEqual(
					leadingDeveloperTexts(first!),
				);
				expectPrefix(second!, restarted!);
				expectPrefix(restarted!, returned!);
			} finally {
				capture.restore();
				restoreHost();
			}
		},
		ROW_TIMEOUT_MS,
	);
}

// GPT-6.1 used first, so its head stays warm; a rejected first GPT-6.2 request under a hook that edits the leading
// developer item; a switch back to GPT-6.1 and a request there, which restores its head with no fold of its own. That
// request does not write the GPT-6.2 head with its built prompt: the head on record holds the run the rejected request
// sent, which the next GPT-6.2 request sends again, and so does a request after a restart.
for (const target of APPEND_ONLY_TARGETS) {
	it(
		`a rejected first request under a hook that edits the leading developer item, between requests to a warm GPT-6.1, then a restart keeps the head / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-append-only-");
			await writeModels(dir, target);
			let rejected = false;
			const capture = captureRequests(request => {
				if (request.model !== GPT62 || rejected) return undefined;
				rejected = true;
				return streamRejection();
			});
			const restoreHost = pinSnapshotHost();
			const editHook = leadEditHook();
			let sessionFile: string | undefined;
			let recordsBeforeRestart: SessionEntry[] = [];
			try {
				await withSession(
					dir,
					target,
					{ appendSystemPrompt: FIRST_APPEND, extensions: [editHook] },
					async ({ session, registry }) => {
						await session.setModel(findModel(registry, GPT61));
						await session.prompt("Warm GPT-6.1 first.");
						await session.setModel(findModel(registry, target.model));
						await session.prompt("First GPT-6.2 request, rejected in its stream.");
						await session.setModel(findModel(registry, GPT61));
						await session.prompt("Back on the warm GPT-6.1.");
						await session.setModel(findModel(registry, target.model));
						await session.prompt("Return to GPT-6.2.");
						recordsBeforeRestart = committedHeads(session);
						await session.sessionManager.flush();
						sessionFile = session.sessionManager.getSessionFile();
					},
					() => undefined,
				);
				if (!sessionFile) throw new Error("Expected a persisted session to restart");
				const manager = await SessionManager.open(sessionFile, dir.join("sessions"));
				await withSession(
					dir,
					target,
					{ appendSystemPrompt: FIRST_APPEND, sessionManager: manager, extensions: [editHook] },
					async ({ session }) => {
						await session.prompt("After restarting on GPT-6.2.");
						await manager.flush();
					},
					() => undefined,
				);
				expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
				expect(
					capture.requests.map(request => request.body.model),
					"model stints",
				).toEqual([GPT61, GPT62, GPT61, GPT62, GPT62]);
				const record = recordsBeforeRestart.at(-1);
				expect(record, "a GPT-6.2 head is on record").toBeDefined();
				const [first, returned, restarted] = logical(
					capture.requests.filter(request => request.body.model === GPT62),
				);
				expect(textOf(first!.input?.[0]), "the hook edited the rejected request").toContain("Hook edit 1.");
				expect(leadingDeveloperTexts(returned!), "the returned request sends the rejected one's run").toEqual(
					leadingDeveloperTexts(first!),
				);
				expect(headOf(record).systemPrompt, "the record holds the run the returned request sent").toEqual(
					leadingDeveloperTexts(returned!),
				);
				expect(leadingDeveloperTexts(restarted!), "the restarted request sends that run").toEqual(
					leadingDeveloperTexts(returned!),
				);
				expectPrefix(returned!, restarted!);
			} finally {
				capture.restore();
				restoreHost();
			}
		},
		ROW_TIMEOUT_MS,
	);
}
