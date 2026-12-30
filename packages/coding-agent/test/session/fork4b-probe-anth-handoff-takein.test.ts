import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL } from "./sql-session-lease-fixture";

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`AgentSession handoff take-in on ${adapter} storage`, () => {
		let sharedDir: TempDir;
		let authStorage: AuthStorage;
		let modelRegistry: ModelRegistry;
		let model: Model;

		let tempDir: TempDir;
		let session: AgentSession;
		let db: LeaseDb | undefined;
		let storage: SessionStorage;
		let sessionManager: SessionManager;

		async function commitForeignEdit(): Promise<void> {
			const original = "seed response";
			const replacement = "revised";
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

		beforeAll(async () => {
			sharedDir = TempDir.createSync("@pi-handoff-shared-");
			authStorage = await AuthStorage.create(path.join(sharedDir.path(), "testauth.db"));
			authStorage.keys.setRuntime("anthropic", "test-key");
			modelRegistry = new ModelRegistry(authStorage);

			const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!bundled) {
				throw new Error("Expected built-in anthropic model to exist");
			}
			model = bundled;
		});

		afterAll(async () => {
			authStorage.close();
			try {
				await sharedDir.remove();
			} catch {}
		});

		beforeEach(async () => {
			tempDir = TempDir.createSync("@pi-handoff-");
			db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
			sessionManager = SessionManager.create(tempDir.path(), tempDir.path(), storage, { suppressBreadcrumb: true });

			const agent = new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
				convertToLlm: compactionModule.defaultConvertToLlm,
			});

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({
					"compaction.enabled": true,
					"compaction.autoContinue": false,
					"compaction.asyncEnabled": false,
					"compaction.keepRecentTokens": 1,
				}),
				modelRegistry,
			});

			sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "seed" }],
				timestamp: Date.now() - 2,
			});
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "seed response" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "stop",
				usage: {
					input: 16,
					output: 8,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 24,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now() - 1,
			});
			await sessionManager.flush();
			if (db) await sessionManager.claimOpenedSession();
			else sessionManager.claimForWriting();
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
				await tempDir.remove();
				vi.restoreAllMocks();
			}
		});

		function holdHandoffTakeIn(): {
			entered: Promise<void>;
			release: () => void;
			fail: (error: Error) => void;
			awaited: () => Promise<boolean>;
		} {
			const held = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const takeIn = sessionManager.takeInForeignWrites.bind(sessionManager);
			let awaited: Promise<boolean> | undefined;
			vi.spyOn(sessionManager, "takeInForeignWrites").mockImplementationOnce(() => {
				entered.resolve();
				awaited = held.promise.then(() => takeIn());
				return awaited;
			});
			return {
				entered: entered.promise,
				release: () => held.resolve(),
				fail: error => held.reject(error),
				awaited: () => {
					if (!awaited) throw new Error("The handoff has not reached the held step");
					return awaited;
				},
			};
		}

		/** Waits until the handoff reaches the held step; a handoff that settles first never reached it. */
		async function reachedBeforeSettling(entered: Promise<void>, handoff: Promise<unknown>): Promise<void> {
			await Promise.race([
				entered,
				handoff.then(() => {
					throw new Error("The handoff settled without reaching the held step");
				}),
			]);
		}

		it("holds a prompt submitted while a manual handoff takes in another writer's commits", async () => {
			await commitForeignEdit();
			const mock = createMockModel({ responses: [{ content: ["post-handoff answer"] }] });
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
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release, awaited } = holdHandoffTakeIn();

			const handoff = session.handoff();
			const compacting = session.isCompacting;
			let parked = false;
			let prompt = Promise.resolve(false);
			try {
				await reachedBeforeSettling(entered, handoff);
				prompt = session.prompt("next task");
				await enteredAdmission.promise;
				await Promise.resolve();
				await Promise.resolve();
				parked = !admissionSettled;
			} finally {
				release();
			}
			await handoff;
			await prompt;
			expect(await awaited()).toBe(true);

			expect({ compacting, parked }).toEqual({ compacting: true, parked: true });
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0]?.context)).toContain("Continue from handoff");
		});

		it("cancels a manual handoff aborted while it takes in foreign writes", async () => {
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release } = holdHandoffTakeIn();

			const handoff = session.handoff();
			const compacting = session.isCompacting;
			try {
				await reachedBeforeSettling(entered, handoff);
				session.abortCompaction();
			} finally {
				release();
			}
			const outcome = await handoff.then(
				() => "committed",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);

			expect({ compacting, outcome }).toEqual({ compacting: true, outcome: "Handoff cancelled" });
			expect(generateHandoffSpy).not.toHaveBeenCalled();
			expect(session.isCompacting).toBe(false);
			expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		});

		it("surfaces the harness reason for a handoff aborted while it takes in foreign writes", async () => {
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release } = holdHandoffTakeIn();

			const handoff = session.handoff();
			let aborting = Promise.resolve();
			try {
				await reachedBeforeSettling(entered, handoff);
				aborting = session.abort({ reason: "Harness stopped the session" });
			} finally {
				release();
			}
			await aborting;

			await expect(handoff).rejects.toThrow("Harness stopped the session");
			expect(generateHandoffSpy).not.toHaveBeenCalled();
			expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		});

		it("cancels a handoff aborted just after it takes in foreign writes, before its generation", async () => {
			await commitForeignEdit();
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release, awaited } = holdHandoffTakeIn();

			const handoff = session.handoff();
			let aborting = Promise.resolve();
			try {
				await reachedBeforeSettling(entered, handoff);
				// Queued on the step's promise after the handoff's own await: it runs as soon as the handoff has gone on.
				void awaited().then(() => {
					aborting = session.abort({ reason: "Harness stopped the session" });
				});
			} finally {
				release();
			}

			await expect(handoff).rejects.toThrow("Harness stopped the session");
			await aborting;
			// A request that went out despite the abort would carry a live signal.
			expect(generateHandoffSpy.mock.calls.every(call => call[2]?.streamOptions?.signal?.aborted === true)).toBe(
				true,
			);
			expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		});

		it("reports the abort over a failed step when a handoff aborted while it takes in foreign writes", async () => {
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release, fail } = holdHandoffTakeIn();

			const handoff = session.handoff();
			let aborting = Promise.resolve();
			try {
				await reachedBeforeSettling(entered, handoff);
				aborting = session.abort({ reason: "Harness stopped the session" });
				fail(new Error("stored range unreadable"));
			} finally {
				release();
			}
			await aborting;

			await expect(handoff).rejects.toThrow("Harness stopped the session");
			expect(generateHandoffSpy).not.toHaveBeenCalled();
		});

		it("reports a failure while taking in foreign writes before a handoff", async () => {
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release, fail } = holdHandoffTakeIn();

			const handoff = session.handoff();
			try {
				await reachedBeforeSettling(entered, handoff);
				fail(new Error("stored range unreadable"));
			} finally {
				release();
			}

			await expect(handoff).rejects.toThrow("stored range unreadable");
			expect(generateHandoffSpy).not.toHaveBeenCalled();
			expect(session.isCompacting).toBe(false);
		});

		it("ends a handoff whose caller's signal aborts while it takes in foreign writes, before take-in settles", async () => {
			await commitForeignEdit();
			const generate = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release, awaited } = holdHandoffTakeIn();
			const caller = new AbortController();

			const handoff = session.handoff(undefined, { signal: caller.signal });
			const outcome = handoff.then(
				() => "committed",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			let settledWhileHeld = false;
			let compactingAfter = true;
			try {
				await reachedBeforeSettling(entered, handoff);
				caller.abort(new Error("caller stopped"));
				let done = false;
				void outcome.then(() => {
					done = true;
				});
				for (let turn = 0; turn < 50 && !done; turn++) await Promise.resolve();
				settledWhileHeld = done;
				compactingAfter = session.isCompacting;
			} finally {
				release();
			}

			expect({ settledWhileHeld, compactingAfter, outcome: await outcome }).toEqual({
				settledWhileHeld: true,
				compactingAfter: false,
				outcome: "caller stopped",
			});
			await awaited();
			expect(generate).not.toHaveBeenCalled();
		});
	});
}
