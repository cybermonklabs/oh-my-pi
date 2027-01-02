import { systemPromptHash } from "@oh-my-pi/pi-agent-core";
import { expect, it, vi } from "bun:test";
import { readFileSync } from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { isRecord, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as loggerModule from "@oh-my-pi/pi-utils/logger";
import { heldOpen, textOf, withoutCacheControl } from "../../helpers/anthropic-gateway";
import { memoryBlock, namedBuiltinTools } from "../../helpers/prompt-tool-names";
import {
	APPEND_ONLY_TARGETS,
	call,
	captureRequests,
	changePersonality,
	defaultSettings,
	inventory,
	leadingDeveloperTexts,
	logical,
	lookupTool,
	OPUS,
	ROW_TIMEOUT_MS,
	type RecordedRequest,
	TARGETS,
	toolNames,
	type WireRequest,
	withSession,
	writeModels,
} from "./harness";

const MEMORY_TOOLS = ["recall", "reflect", "retain"];
const PROMPT_CHANGE_NOTICE = /<system-notice id="system-prompt-change">[\s\S]*?<\/system-notice>/g;
const WARM_TARGETS = TARGETS.filter(target => !APPEND_ONLY_TARGETS.some(append => append.name === target.name));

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

function effectivePrompt(request: WireRequest): string {
	const items = request.messages ?? request.input ?? [];
	const notice = items.flatMap(item => textOf(item.content).match(PROMPT_CHANGE_NOTICE) ?? []).at(-1);
	if (notice) return notice;
	if (request.messages) return textOf(request.system);
	return [textOf(request.instructions), ...leadingDeveloperTexts(request).map(textOf)].filter(Boolean).join("\n\n");
}

function promptMemoryTools(prompt: string): string[] {
	const named = new Set(namedBuiltinTools(memoryBlock(prompt)));
	return MEMORY_TOOLS.filter(name => named.has(name));
}

function promptTools(request: WireRequest): PromptTools {
	const prompt = effectivePrompt(request);
	const inventory = /^# Tool Inventory\n([^\n]+)/m.exec(prompt)?.[1];
	if (inventory === undefined) throw new Error("the prompt has no tool inventory");
	return { memory: promptMemoryTools(prompt), inventory: inventory.split(", ").toSorted() };
}

function expectPromptsFollow(requests: RecordedRequest[], callable: PromptTools[]): void {
	expect(callable[0]?.memory, "the roster change left the callable memory tools as they were").not.toEqual(
		callable[1]?.memory,
	);
	expect(logical(requests).map(promptTools)).toEqual(callable);
}

/** The prompt a request leads with: the system prompt, or the instructions and leading developer items. */
function leadingPrompt(request: WireRequest): unknown {
	return request.messages ? request.system : [request.instructions, ...leadingDeveloperTexts(request)];
}

/** The prompt change notices a request carries, oldest first. */
function promptChangeNotices(request: WireRequest): string[] {
	return Array.from(textOf(request.messages ?? request.input).matchAll(PROMPT_CHANGE_NOTICE), ([notice]) => notice);
}

/** Whether every request leads with the prompt the first one sent. */
function keepsLeadingPrompt(requests: readonly WireRequest[]): boolean {
	const first = withoutCacheControl(leadingPrompt(requests[0]!));
	return requests.every(request => withoutCacheControl(leadingPrompt(request)) === first);
}

/**
 * Rewrites each prompt change notice the session file holds to record `promptHash`; returns how many it rewrote.
 */
async function recordNoticeHash(sessionFile: string, promptHash: string): Promise<number> {
	let rewritten = 0;
	const lines = (await Bun.file(sessionFile).text()).split("\n").map(line => {
		if (!line.trim()) return line;
		const entry: unknown = JSON.parse(line);
		if (
			!isRecord(entry) ||
			entry.type !== "custom_message" ||
			entry.customType !== SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE ||
			!isRecord(entry.details)
		) {
			return line;
		}
		rewritten++;
		return JSON.stringify({ ...entry, details: { ...entry.details, promptHash } });
	});
	await Bun.write(sessionFile, lines.join("\n"));
	return rewritten;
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

for (const target of WARM_TARGETS) {
	for (const restore of [false, true]) {
		for (const personality of [false, true]) {
			it(
				`the memory tools a held prompt lists and names are the ones its request declares and runs, with retain ${restore ? "restored" : "withdrawn"}${personality ? " beside a personality change" : ""} / ${target.name}`,
				async () => {
					using dir = TempDir.createSync("@pi-memory-tools-");
					await writeModels(dir, target);
					const capture = captureRequests((request, turn, messages) =>
						restore && turn === 2 && toolNames(request).includes("retain")
							? call(turn, messages, "retain", {
									i: "Keep a record",
									items: [{ content: "Scratch verification fact." }],
								})
							: undefined,
					);
					const realNow = Date.now.bind(Date);
					const clock = vi.spyOn(Date, "now");
					const callable: string[][] = [];
					try {
						await withSession(
							dir,
							target,
							{ settings: memorySettings(dir), toolNames: ["read", ...MEMORY_TOOLS] },
							async fixture => {
								const { session, setClock } = fixture;
								const roster = session.getEnabledToolNames();
								const withoutRetain = roster.filter(name => name !== "retain");
								if (restore) await session.setActiveToolsByName(withoutRetain);
								callable.push(callableTools(session).memory);
								await session.prompt("First turn.");
								setClock(1);
								await session.setActiveToolsByName(restore ? roster : withoutRetain);
								if (personality) await changePersonality(fixture);
								callable.push(callableTools(session).memory);
								await session.prompt("Second turn.");
								expect(session.headChangeHeld, "the prompt was refreshed before the second turn").toBe(true);
								const result = session.messages.find(
									message => message.role === "toolResult" && message.toolName === "retain",
								);
								if (result) expect(result).toMatchObject({ isError: false });
							},
							minutes => clock.mockImplementation(() => realNow() + minutes * 60_000),
						);
						expect(capture.errors).toEqual([]);
						const requests = capture.requests.filter(request => !request.compact).map(request => request.logical);
						const declaredAndCallable = requests.map((request, index) => {
							const memory = (callable[Math.min(index, 1)] ?? []).filter(name =>
								toolNames(request).includes(name),
							);
							return { memory, inventory: memory };
						});
						expect(
							requests.map(request => {
								const { memory, inventory } = promptTools(request);
								return { memory, inventory: inventory.filter(name => MEMORY_TOOLS.includes(name)) };
							}),
						).toEqual(declaredAndCallable);
					} finally {
						clock.mockRestore();
						capture.restore();
					}
				},
				ROW_TIMEOUT_MS,
			);
		}
	}
}

for (const target of WARM_TARGETS) {
	it(
		`a notice a turn takes while the held prompt renders again is sent once / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-notice-interleave-");
			await writeModels(dir, target);
			const modelStepAt = Promise.withResolvers<void>();
			const releaseModelStep = Promise.withResolvers<void>();
			const stepHasSent = Promise.withResolvers<void>();
			const releaseNextStep = Promise.withResolvers<void>();
			const renderingAgain = Promise.withResolvers<void>();
			const releaseSecondRender = Promise.withResolvers<void>();
			const stepTookNotice = Promise.withResolvers<void>();
			const settings = Settings.isolated({
				...defaultSettings,
				"memory.backend": "mnemopi",
				"mnemopi.autoRecall": false,
				"mnemopi.autoRetain": false,
				"mnemopi.scoping": "global",
				"mnemopi.dbPath": dir.join("mnemopi.db"),
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
				"mnemopi.recallRelevance": "off",
				"autolearn.enabled": false,
			});
			const capture = captureRequests((_request, index, messages) => {
				if (index !== 2 && index !== 3) return undefined;
				const reply = call(index, messages, "lookup_record", { i: "Look up a record", key: "A" });
				if (index === 2) {
					modelStepAt.resolve();
					return heldOpen(reply, releaseModelStep.promise);
				}
				stepHasSent.resolve();
				return heldOpen(reply, releaseNextStep.promise);
			});
			const counts = () =>
				capture.requests.map(
					request =>
						textOf(request.logical.messages ?? request.logical.input).match(PROMPT_CHANGE_NOTICE)?.length ?? 0,
				);
			let renderCount = 0;
			try {
				await withSession(
					dir,
					target,
					{ settings, toolNames: ["read", ...MEMORY_TOOLS] },
					async ({ session }) => {
						await session.refreshRpcHostTools([lookupTool()]);
						await session.prompt("Warm the prefix.");
						const pendingTurn = session.prompt("Use the lookup tool twice.");
						let pendingRender: Promise<void> | undefined;
						try {
							await withTimeout(modelStepAt.promise, 5_000, "Second request did not start");
							await session.setActiveToolsByName(
								session.getEnabledToolNames().filter(name => name !== "retain"),
							);
							await session.proposeHeadRefresh();
							expect(session.headChangeHeld).toBe(true);
							const takeStepNotices = SessionTools.prototype.takeStepNotices;
							vi.spyOn(SessionTools.prototype, "takeStepNotices").mockImplementation(function (
								this: SessionTools,
							) {
								const notices = takeStepNotices.call(this);
								if (notices.some(notice => notice.customType === "system-prompt-change"))
									stepTookNotice.resolve();
								return notices;
							});
							const time = loggerModule.time as (
								op: string,
								fn: (...args: unknown[]) => unknown,
								...args: unknown[]
							) => unknown;
							vi.spyOn(loggerModule, "time").mockImplementation(((
								op: string,
								fn: (...args: unknown[]) => unknown,
								...args: unknown[]
							) => {
								if (
									op === "resolveActiveRepoContext" &&
									new Error().stack?.includes("renderPromptChangeNotice")
								) {
									renderCount++;
									if (renderCount === 2) {
										renderingAgain.resolve();
										return releaseSecondRender.promise.then(() => time(op, fn, ...args));
									}
								}
								return time(op, fn, ...args);
							}) as typeof loggerModule.time);
							pendingRender = session.proposeHeadRefresh();
							await withTimeout(
								Promise.race([renderingAgain.promise, pendingRender]),
								5_000,
								"Refresh did not reach the second render or complete",
							);
							releaseModelStep.resolve();
							await withTimeout(
								stepTookNotice.promise,
								5_000,
								"The work boundary did not take the first notice",
							);
							releaseSecondRender.resolve();
							await pendingRender;
							await withTimeout(stepHasSent.promise, 5_000, "The first lookup did not lead to a model step");
							expect(counts()).toEqual([0, 0, 1]);
						} finally {
							releaseModelStep.resolve();
							releaseSecondRender.resolve();
							try {
								await pendingRender;
							} finally {
								releaseNextStep.resolve();
								await pendingTurn;
							}
						}
						await session.prompt("One unchanged turn.");
					},
					() => undefined,
				);
				const prefix = capture.requests.map(({ logical: request }) =>
					withoutCacheControl(
						request.messages ? request.system : [request.instructions, ...leadingDeveloperTexts(request)],
					),
				);
				expect(renderCount, "the held prompt was not rendered a second time").toBeGreaterThanOrEqual(2);
				expect(capture.errors).toEqual([]);
				expect(prefix.every(value => value === prefix[0])).toBe(true);
				expect(counts()).toEqual([0, 0, 1, 1, 1]);
			} finally {
				vi.restoreAllMocks();
				capture.restore();
			}
		},
		ROW_TIMEOUT_MS,
	);
}

for (const target of WARM_TARGETS) {
	for (const revert of [false, true]) {
		it(
			`a held prompt's notice tells the instructions ${revert ? "put back after an edit made" : "edited"} while it renders / ${target.name}`,
			async () => {
				using dir = TempDir.createSync("@pi-instruction-edit-");
				const base = "Use the baseline validation command.";
				const first = "Run the parser tests before editing.";
				const later = "Run the renderer tests before editing.";
				const instructions = dir.join("instructions.txt");
				await Bun.write(instructions, `${base}\n`);
				await writeModels(dir, target);
				const settings = Settings.isolated({
					...defaultSettings,
					"memory.backend": "mnemopi",
					"mnemopi.autoRecall": false,
					"mnemopi.autoRetain": false,
					"mnemopi.scoping": "global",
					"mnemopi.dbPath": dir.join("mnemopi.db"),
					"mnemopi.noEmbeddings": true,
					"mnemopi.llmMode": "none",
					"mnemopi.recallRelevance": "off",
					"autolearn.enabled": false,
				});
				const capture = captureRequests();
				let renderCount = 0;
				try {
					await withSession(
						dir,
						target,
						{
							settings,
							toolNames: ["read", ...MEMORY_TOOLS],
							systemPrompt: blocks => [...blocks, readFileSync(instructions, "utf8").trim()],
						},
						async ({ session }) => {
							await session.prompt("Warm the prefix.");
							await Bun.write(instructions, `${first}\n`);
							await session.setActiveToolsByName(
								session.getEnabledToolNames().filter(name => name !== "retain"),
							);
							expect(session.headChangeHeld).toBe(true);
							const renderingAgain = Promise.withResolvers<void>();
							const releaseSecondRender = Promise.withResolvers<void>();
							const time = loggerModule.time as (
								op: string,
								fn: (...args: unknown[]) => unknown,
								...args: unknown[]
							) => unknown;
							const spy = vi.spyOn(loggerModule, "time").mockImplementation(((
								op: string,
								fn: (...args: unknown[]) => unknown,
								...args: unknown[]
							) => {
								if (
									op === "resolveActiveRepoContext" &&
									new Error().stack?.includes("renderPromptChangeNotice")
								) {
									renderCount++;
									if (renderCount === 2) {
										renderingAgain.resolve();
										return releaseSecondRender.promise.then(() => time(op, fn, ...args));
									}
								}
								return time(op, fn, ...args);
							}) as typeof loggerModule.time);
							const turn = session.prompt("Send the updated instructions.");
							try {
								await withTimeout(
									Promise.race([renderingAgain.promise, turn]),
									8_000,
									"Did not reach the render or finish the request",
								);
								await Bun.write(instructions, `${later}\n`);
							} finally {
								releaseSecondRender.resolve();
								try {
									await turn;
								} finally {
									spy.mockRestore();
								}
							}
							if (revert) await Bun.write(instructions, `${first}\n`);
							await session.prompt("Continue with the current instructions.");
							await session.prompt("Continue again.");
						},
						() => undefined,
					);
					const prefixes = capture.requests.map(({ logical: request }) =>
						request.messages ? request.system : [request.instructions, ...leadingDeveloperTexts(request)],
					);
					expect(textOf(prefixes[0])).toContain(base);
					expect(prefixes.every(prefix => withoutCacheControl(prefix) === withoutCacheControl(prefixes[0]))).toBe(
						true,
					);
					expect(capture.errors).toEqual([]);
					const told = capture.requests.map(({ logical: request }) =>
						Array.from(textOf(request.messages ?? request.input).matchAll(PROMPT_CHANGE_NOTICE), ([notice]) =>
							notice.includes(later) ? "later" : notice.includes(first) ? "first" : "other",
						),
					);
					expect(told).toHaveLength(4);
					expect(told.at(-1)?.at(-1)).toBe(revert ? "first" : "later");
					expect(told.every(notices => notices.filter(notice => notice === "later").length <= 1)).toBe(true);
				} finally {
					capture.restore();
				}
			},
			ROW_TIMEOUT_MS,
		);
	}
}

/** Whether `request` declares `name` in a native tool addition. */
function addsToolNatively(request: WireRequest, name: string): boolean {
	return (request.messages ?? []).some(
		(message: unknown) =>
			isRecord(message) &&
			message.role === "system" &&
			Array.isArray(message.content) &&
			message.content.some(
				block =>
					isRecord(block) &&
					block.type === "tool_addition" &&
					isRecord(block.tool) &&
					(block.tool.name === name || (isRecord(block.tool.definition) && block.tool.definition.name === name)),
			),
	);
}

for (const target of WARM_TARGETS) {
	it(
		`a held prompt's notice tells authored instructions under a Tool Inventory heading / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-authored-inventory-");
			await writeModels(dir, target);
			const initial = "Ask before editing any files.";
			const updated = "Ask before reading or editing any files.";
			let rule = initial;
			const capture = captureRequests();
			try {
				await withSession(
					dir,
					target,
					{ systemPrompt: blocks => [`# Tool Inventory\n${rule}`, ...blocks] },
					async ({ session }) => {
						await session.prompt("Warm the prefix.");
						rule = updated;
						await session.proposeHeadRefresh();
						expect(session.headChangeHeld).toBe(true);
						await session.prompt("Apply the policy update.");
						await session.prompt("Use the same policy.");
					},
					() => undefined,
				);
				const requests = capture.requests.map(({ logical: request }) => request);
				expect(capture.errors).toEqual([]);
				expect(textOf(leadingPrompt(requests[0]!))).toContain(initial);
				expect(keepsLeadingPrompt(requests)).toBe(true);
				expect(
					requests.map(request => promptChangeNotices(request).map(notice => notice.includes(updated))),
				).toEqual([[], [true], [true]]);
			} finally {
				capture.restore();
			}
		},
		ROW_TIMEOUT_MS,
	);

	it(
		`a held prompt's notice tells authored instructions a callback wrote into its input in place / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-in-place-policy-");
			await writeModels(dir, target);
			const initial = "Do NOT use bash for this task.";
			const intermediate = "Do NOT use bash for tasks in this directory.";
			const final = "Please use bash for tasks in this directory.";
			let rule = initial;
			const capture = captureRequests();
			try {
				await withSession(
					dir,
					target,
					{
						toolNames: ["read", "bash"],
						systemPrompt: blocks => {
							blocks[0] = blocks[0]!.replace(/^# Tool Inventory\n[^\n]+$/m, `# Command Policy\n${rule}`);
							return blocks;
						},
					},
					async ({ session }) => {
						await session.prompt("Warm the prefix.");
						rule = intermediate;
						await session.proposeHeadRefresh();
						expect(session.headChangeHeld).toBe(true);
						await session.prompt("Read the revised policy.");
						rule = final;
						await session.proposeHeadRefresh();
						await session.prompt("Read the revised policy again.");
						await session.prompt("Keep the same policy.");
					},
					() => undefined,
				);
				const requests = capture.requests.map(({ logical: request }) => request);
				expect(capture.errors).toEqual([]);
				const rows = requests.map(request => {
					const notices = promptChangeNotices(request);
					const effective = notices.at(-1) ?? textOf(leadingPrompt(request));
					return { count: notices.length, policy: /^# Command Policy\n([^\n]+)$/m.exec(effective)?.[1] };
				});
				expect(rows.map(row => row.policy)).toEqual([initial, intermediate, final, final]);
				expect(rows.map(row => row.count)).toEqual([0, 1, 2, 2]);
				expect(keepsLeadingPrompt(requests)).toBe(true);
			} finally {
				capture.restore();
			}
		},
		ROW_TIMEOUT_MS,
	);

	it(
		`a held prompt sends no notice for an RPC tool alone when a callback prepends to its input in place / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-in-place-prepend-");
			await writeModels(dir, target);
			const capture = captureRequests();
			try {
				await withSession(
					dir,
					target,
					{
						systemPrompt: blocks => {
							blocks.unshift("# Work Order\nCheck the current order before editing.");
							return blocks;
						},
					},
					async ({ session }) => {
						await session.prompt("Warm the prefix.");
						await session.refreshRpcHostTools([lookupTool()]);
						await session.prompt("A lookup tool alone was added.");
						await session.prompt("The roster did not change again.");
					},
					() => undefined,
				);
				const requests = capture.requests.map(({ logical: request }) => request);
				expect(capture.errors).toEqual([]);
				if (target.model === OPUS) expect(addsToolNatively(requests[1]!, "lookup_record")).toBe(true);
				expect(requests.map(request => promptChangeNotices(request).length)).toEqual([0, 0, 0]);
			} finally {
				capture.restore();
			}
		},
		ROW_TIMEOUT_MS,
	);

	it(
		`a notice an earlier version recorded over the whole prompt is not told again after a tool change alone / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-earlier-notice-");
			await writeModels(dir, target);
			const original = "Validate with the parser suite.";
			const changed = "Validate with the renderer suite.";
			const final = "Validate with the integration suite.";
			let instructions = original;
			let lastReturned: string[] = [];
			const options = {
				toolNames: ["read", "bash"],
				contextFiles: [],
				systemPrompt: (blocks: string[]) => (lastReturned = [...blocks, `# Validation\n${instructions}`]),
			};
			const capture = captureRequests();
			try {
				let sessionFile: string | undefined;
				await withSession(
					dir,
					target,
					options,
					async ({ session }) => {
						await session.prompt("Warm the prefix.");
						instructions = changed;
						await session.proposeHeadRefresh();
						await session.prompt("Send the new instructions.");
						await session.sessionManager.flush();
						sessionFile = session.sessionManager.getSessionFile();
					},
					() => undefined,
				);
				if (!sessionFile) throw new Error("Expected a persisted session to reopen");
				expect(await recordNoticeHash(sessionFile, systemPromptHash(lastReturned))).toBe(1);
				const manager = await SessionManager.open(sessionFile, dir.join("sessions"));
				await withSession(
					dir,
					target,
					{ ...options, sessionManager: manager },
					async ({ session }) => {
						await session.prompt("Nothing changed since the reopen.");
						if (target.model === OPUS) {
							await session.refreshRpcHostTools([lookupTool()]);
							await session.prompt("A lookup tool was added without new instructions.");
						}
						instructions = final;
						await session.proposeHeadRefresh();
						await session.prompt("Send the newer instructions.");
						await session.prompt("There are no further changes.");
					},
					() => undefined,
				);
				const requests = capture.requests.map(({ logical: request }) => request);
				expect(capture.errors).toEqual([]);
				if (target.model === OPUS) expect(addsToolNatively(requests[3]!, "lookup_record")).toBe(true);
				const told: string[][] = requests.map(request =>
					promptChangeNotices(request).map(notice =>
						notice.includes(changed) ? "renderer" : notice.includes(final) ? "integration" : "other",
					),
				);
				expect(told).toEqual([
					[],
					["renderer"],
					["renderer"],
					...(target.model === OPUS ? [["renderer"]] : []),
					["renderer", "integration"],
					["renderer", "integration"],
				]);
			} finally {
				capture.restore();
			}
		},
		ROW_TIMEOUT_MS,
	);

	it(
		`a held inline catalog tells a withdrawn, then restored RPC tool once each / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-inline-catalog-");
			await writeModels(dir, target);
			const capture = captureRequests();
			try {
				await withSession(
					dir,
					target,
					{ settings: Settings.isolated({ ...defaultSettings, inlineToolDescriptors: "on" }) },
					async ({ session }) => {
						await session.refreshRpcHostTools([lookupTool()]);
						await session.prompt("Warm the catalog.");
						await session.refreshRpcHostTools([]);
						expect(session.headChangeHeld).toBe(true);
						await session.prompt("The lookup tool is withdrawn.");
						await session.prompt("The lookup tool has stayed withdrawn.");
						await session.refreshRpcHostTools([lookupTool()]);
						await session.prompt("The lookup tool is restored.");
					},
					() => undefined,
				);
				const requests = capture.requests.map(({ logical: request }) => request);
				expect(capture.errors).toEqual([]);
				const rows = requests.map(request => {
					const notices = promptChangeNotices(request);
					const effective = notices.at(-1) ?? textOf(leadingPrompt(request));
					return {
						count: notices.length,
						catalog: effective.includes("namespace functions"),
						lookup: effective.includes("type lookup_record"),
					};
				});
				expect(rows.map(row => row.catalog)).toEqual([true, true, true, true]);
				expect(rows.map(row => row.lookup)).toEqual([true, false, false, true]);
				expect(rows.map(row => row.count)).toEqual([0, 1, 1, 2]);
				expect(keepsLeadingPrompt(requests)).toBe(true);
			} finally {
				capture.restore();
			}
		},
		ROW_TIMEOUT_MS,
	);
}
