import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	ContextNotesTool,
	GrepTool,
	NewContextTool,
	ReadTool,
	type Tool,
	type ToolSession,
} from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL } from "./sql-session-lease-fixture";

type HookMode = "extension-veto" | "park";

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`AgentSession compaction take-in on ${adapter} storage`, () => {
		describe.each([false, true])("experimental=%s", experimental => {
			let tempDir: TempDir;
			let authStorage: AuthStorage;
			let session: AgentSession;
			let db: LeaseDb | undefined;
			let storage: SessionStorage;
			let sessionManager: SessionManager;

			async function commitForeignEdit(original: string, replacement: string): Promise<void> {
				const file = sessionManager.getSessionFile();
				if (!file) throw new Error("UNKNOWN: the maintenance fixture has no stored journal");
				const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const read = async () => (db ? (await db.row(file))?.content : await other.readText(file));
				const before = await read();
				if (!before) throw new Error(`UNKNOWN: missing journal ${file}`);
				expect(before).toContain(original);
				await other.writeText(file, before.replace(original, replacement));
				await other.drain();
				const after = await read();
				if (!after) throw new Error(`UNKNOWN: missing journal ${file} after the foreign write`);
				expect(after).toContain(replacement);
				expect(after).not.toContain(original);
			}

			beforeEach(async () => {
				tempDir = TempDir.createSync("@pi-compaction-cancellation-");
				db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
				storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
				vi.spyOn(globalThis, "fetch").mockRejectedValue(
					new Error("Network access is forbidden in compaction cancellation tests"),
				);
				authStorage = await AuthStorage.create(":memory:");
				authStorage.keys.setRuntime("anthropic", "test-key");
			});

			afterEach(async () => {
				try {
					await session?.dispose();
					try {
						await sessionManager?.close();
					} finally {
						await db?.[Symbol.asyncDispose]();
					}
				} finally {
					authStorage?.close();
					tempDir.removeSync();
					vi.restoreAllMocks();
				}
			});

			async function createSession(
				mode: HookMode,
				entered?: () => void,
				gate?: Promise<void>,
			): Promise<AgentSession> {
				const runtime = new ExtensionRuntime();
				const extension = await loadExtensionFromFactory(
					pi => {
						pi.on("session_before_compact", async event => {
							if (mode === "extension-veto") return { cancel: true };
							entered?.();
							await gate;
							return {
								compaction: {
									summary: "compacted",
									shortSummary: undefined,
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
									details: {},
								},
							};
						});
					},
					tempDir.path(),
					new EventBus(),
					runtime,
					"compaction-cancellation-source",
				);
				sessionManager = SessionManager.create(tempDir.path(), tempDir.path(), storage, {
					suppressBreadcrumb: true,
				});
				const modelRegistry = new ModelRegistry(authStorage);
				const extensionRunner = new ExtensionRunner(
					[extension],
					runtime,
					tempDir.path(),
					sessionManager,
					modelRegistry,
				);
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!model) throw new Error("Expected bundled Anthropic model");
				const settings = Settings.isolated({
					"compaction.keepRecentTokens": 1,
					"compaction.experimentalContextManagement": experimental,
				});
				const toolSession: ToolSession = {
					cwd: tempDir.path(),
					hasUI: false,
					settings,
					sessionManager,
					getSessionId: () => sessionManager.getSessionId(),
					getSessionFile: () => sessionManager.getSessionFile() ?? null,
					getSessionSpawns: () => null,
				};
				const tools: Tool[] = experimental
					? [
							new ReadTool(toolSession),
							new GrepTool(toolSession),
							new ContextNotesTool(toolSession),
							new NewContextTool(toolSession),
						]
					: [];
				const agent = new Agent({
					initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
					convertToLlm,
				});

				sessionManager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
				sessionManager.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "first answer" }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: model.id,
					stopReason: "stop",
					usage: {
						input: 1_000,
						output: 100,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1_100,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: Date.now(),
				});
				sessionManager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });

				await sessionManager.flush();
				if (db) await sessionManager.claimOpenedSession();
				else sessionManager.claimForWriting();

				return new AgentSession({
					agent,
					sessionManager,
					settings,
					toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
					builtInToolNames: tools.map(tool => tool.name),
					modelRegistry,
					extensionRunner,
				});
			}

			async function cancellationFrom(promise: Promise<unknown>): Promise<CompactionCancelledError> {
				try {
					await promise;
				} catch (error) {
					if (error instanceof CompactionCancelledError) return error;
					throw error;
				}
				throw new Error("Expected compaction cancellation");
			}
			async function reachedBeforeSettling(entered: Promise<void>, compaction: Promise<unknown>): Promise<void> {
				await Promise.race([
					entered,
					compaction.then(() => {
						throw new Error("The compaction settled without reaching the held step");
					}),
				]);
			}

			/** Holds `target`'s manual compaction at its take-in of another writer's commits; `fail` rejects it. */
			function holdCompactionTakeIn(target: AgentSession): {
				entered: Promise<void>;
				release: () => void;
				fail: (error: Error) => void;
			} {
				const held = Promise.withResolvers<void>();
				const entered = Promise.withResolvers<void>();
				const manager = target.sessionManager;
				const takeIn = manager.takeInForeignWrites.bind(manager);
				vi.spyOn(manager, "takeInForeignWrites").mockImplementationOnce(() => {
					entered.resolve();
					return held.promise.then(() => takeIn());
				});
				return { entered: entered.promise, release: () => held.resolve(), fail: error => held.reject(error) };
			}

			it("PROBE holds an ordinary prompt submitted while manual compaction takes in another writer's commits", async () => {
				session = await createSession("park", undefined, Promise.resolve());
				await commitForeignEdit("first turn", "new turn");
				const { entered, release } = holdCompactionTakeIn(session);
				const compactionsAtPrompt: number[] = [];
				const mock = createMockModel({
					handler: () => {
						compactionsAtPrompt.push(
							sessionManager.getBranch().filter(entry => entry.type === "compaction").length,
						);
						return { content: ["answer after compaction"], stopReason: "stop" };
					},
				});
				session.agent.streamFn = mock.stream;
				session.agent.getApiKey = () => "test-key";
				const enteredAdmission = Promise.withResolvers<void>();
				let admissionSettled = false;
				const waitForCleanup = SessionMaintenance.prototype.waitForMaintenanceCleanup;
				vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(
					function (this: SessionMaintenance) {
						const waiting = waitForCleanup.call(this);
						enteredAdmission.resolve();
						void waiting.then(() => {
							admissionSettled = true;
						});
						return waiting;
					},
				);
				const compaction = session.compact();
				const compacting = session.isCompacting;
				let parked = false;
				let prompt = Promise.resolve(false);
				try {
					await reachedBeforeSettling(entered, compaction);
					prompt = session.prompt("normal prompt");
					await enteredAdmission.promise;
					await Promise.resolve();
					await Promise.resolve();
					parked = !admissionSettled;
				} finally {
					release();
				}
				await compaction;
				await prompt;
				expect(JSON.stringify(sessionManager.getEntries())).toContain("new turn");
				expect({ compacting, parked }).toEqual({ compacting: true, parked: true });
				expect(mock.calls).toHaveLength(1);
				expect(JSON.stringify(mock.calls[0]?.context)).toContain("normal prompt");
				expect(compactionsAtPrompt).toEqual([1]);
			});

			it("PROBE cancels manual compaction aborted while it takes in another writer's commits, with the abort's reason", async () => {
				session = await createSession("extension-veto");
				const { entered, release } = holdCompactionTakeIn(session);
				const compaction = session.compact();
				const cancellation = cancellationFrom(compaction);
				try {
					await reachedBeforeSettling(entered, compaction);
					session.abortCompaction(USER_INTERRUPT_LABEL);
				} finally {
					release();
				}
				const error = await cancellation;
				expect(error.cause).toBe(USER_INTERRUPT_LABEL);
				expect(session.isCompacting).toBe(false);
				expect(session.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
			});

			it("PROBE fails manual compaction whose take-in rejects, ends the pass, and lets a parked prompt through", async () => {
				session = await createSession("park", undefined, Promise.resolve());
				const { entered, release, fail } = holdCompactionTakeIn(session);
				const mock = createMockModel({ responses: [{ content: ["answer after failed compaction"] }] });
				session.agent.streamFn = mock.stream;
				session.agent.getApiKey = () => "test-key";
				const compaction = session.compact();
				const outcome = compaction.then(
					() => "committed",
					(error: unknown) =>
						error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error),
				);
				let prompt = Promise.resolve(false);
				try {
					await reachedBeforeSettling(entered, compaction);
					prompt = session.prompt("normal prompt");
					await Promise.resolve();
					fail(new Error("journal changed and is unreadable (probe)"));
				} finally {
					release();
				}
				const settled = await outcome;
				await withTimeout(prompt, 10_000, "prompt hung");
				expect(mock.calls).toHaveLength(1);
				expect(JSON.stringify(mock.calls[0]?.context)).toContain("normal prompt");
				expect({
					settled,
					compactingAfter: session.isCompacting,
					compactions: session.sessionManager.getBranch().filter(entry => entry.type === "compaction").length,
				}).toEqual({
					settled: "Error: journal changed and is unreadable (probe)",
					compactingAfter: false,
					compactions: 0,
				});
			});
		});
	});
}
