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

/** A `before_provider_request` hook adds a credential-bearing MCP declaration to the requests `exceptional` marks. */
function credentialRow(tool: Record<string, unknown>, exceptionalFirst: boolean, effortChange = false): Row {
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
			await session.prompt("Ordinary request after the credential.");
			if (exceptionalFirst) await session.prompt("Another ordinary request.");
		},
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

// A GPT-6.2 head that only a rejected or credential-bearing first request sent, replaced by another model's head on a
// switch away: after the switch back, the first accepted request records it, so a restart with changed rules keeps the
// prefix and appends the change. The accepted first request is the control. The GPT-6.1 request is not checked here,
// so the row takes no control snapshot.
for (const first of ["accepted", "rejected", "credential"] as const) {
	for (const target of APPEND_ONLY_TARGETS) {
		it(
			`${first === "accepted" ? "an" : "a"} ${first} first request, a switch away and back, then a restart keeps the head / ${target.name}`,
			async () => {
				using dir = TempDir.createSync("@pi-append-only-");
				await writeModels(dir, target);
				const capture = captureRequests((_request, turn) =>
					first === "rejected" && turn === 1 ? streamRejection() : undefined,
				);
				const restoreHost = pinSnapshotHost();
				let exceptional = first === "credential";
				let sessionFile: string | undefined;
				let recordsBeforeRestart: SessionEntry[] = [];
				try {
					await withSession(
						dir,
						target,
						{ appendSystemPrompt: FIRST_APPEND, extensions: [credentialHook(() => exceptional)] },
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
						{ appendSystemPrompt: NEXT_APPEND, sessionManager: manager },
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
					const [, returned, restarted] = logical(
						capture.requests.filter(request => request.body.model === GPT62),
					);
					expect(headToolNames(recordsBeforeRestart[0]), "the recorded head's tools").toEqual(
						toolNames(returned!),
					);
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
