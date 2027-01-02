import { expect, it, vi } from "bun:test";
import { readFileSync } from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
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
