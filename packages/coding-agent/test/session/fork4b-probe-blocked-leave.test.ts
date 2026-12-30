import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { JournalHolderChange } from "@oh-my-pi/pi-coding-agent/session/journal-holder";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

const OLD_OTHER = "SYNTHETIC_REVOKED_OTHER_M8P3";
const NEW_OTHER = "SYNTHETIC_PUBLIC_OTHER_T6W9_replacement";
const OLD_EDITED = "SYNTHETIC_REVOKED_EDITED_Q4K1";
const NEW_EDITED = "SYNTHETIC_PUBLIC_EDITED_B2X7_replacement";
const ATTACHMENT = "attachment reference before local edit";
const LOCAL_EDIT = "attachment removed locally";
const PROMPT = "check both revised notes";

// Keep the behavioral rows runnable on the base, which has no journal-holder module.
const journalHolder = (await Bun.file(new URL("../../src/session/journal-holder.ts", import.meta.url)).exists())
	? await import("@oh-my-pi/pi-coding-agent/session/journal-holder")
	: undefined;

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`blocked contested leave on ${adapter}`, () => {
		for (const mode of ["rewrite", "take-in before rewrite", "no pending edit"] as const) {
			it(`sends the two revocations after ${mode}`, async () => {
				using dir = TempDir.createSync("@omp-fork4b-blocked-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
				await using cleanup = new AsyncDisposableStack();
				const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
				const other = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, {
					suppressBreadcrumb: true,
				});
				cleanup.defer(() => manager.close());
				manager.appendMessage(userTurn(OLD_OTHER));
				manager.appendMessage(createAssistantMessage("first note received"));
				const edited = manager.appendMessage({
					...userTurn(""),
					content: [
						{ type: "text", text: OLD_EDITED },
						{ type: "text", text: ATTACHMENT },
					],
				});
				manager.appendMessage(createAssistantMessage("second note received"));
				await manager.flush();
				const source = manager.getSessionFile();
				if (!source) throw new Error("UNKNOWN: the original journal was never bound");
				const id = manager.getSessionId();
				const read = async (file: string): Promise<string> => {
					const text = db ? (await db.row(file))?.content : await other.readText(file);
					if (!text) throw new Error(`UNKNOWN: no transcript was read at ${file}`);
					return text;
				};
				const original = await read(source);
				for (const expected of [OLD_OTHER, OLD_EDITED, ATTACHMENT]) expect(original).toContain(expected);

				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!model) throw new Error("Expected the bundled Anthropic model");
				const auth = createInMemoryAuthStorage();
				cleanup.defer(() => auth.close());
				auth.keys.setRuntime("anthropic", "test-key");
				const mock = createMockModel({ handler: () => ({ content: ["notes checked"], stopReason: "stop" }) });
				const session = new AgentSession({
					agent: new Agent({
						getApiKey: () => "test-key",
						initialState: {
							model,
							systemPrompt: ["Test"],
							tools: [],
							messages: manager.buildSessionContext().messages,
						},
						streamFn: mock.stream,
						convertToLlm,
					}),
					sessionManager: manager,
					settings: Settings.isolated({
						"compaction.enabled": false,
						"retry.enabled": false,
						"features.unexpectedStopDetection": "none",
						"todo.enabled": false,
					}),
					modelRegistry: new ModelRegistry(auth),
				});
				cleanup.defer(() => session.dispose());
				const initial = JSON.stringify(session.messages);
				expect(initial).toContain(OLD_OTHER);
				expect(initial).toContain(OLD_EDITED);
				if (mode !== "no pending edit") {
					manager.updateEntryBody(edited, entry => {
						if (entry.type !== "message" || entry.message.role !== "user") {
							throw new Error("Expected the edited user message");
						}
						entry.message.content = [
							{ type: "text", text: OLD_EDITED },
							{ type: "text", text: LOCAL_EDIT },
						];
					});
					expect(JSON.stringify(manager.getEntry(edited))).toContain(LOCAL_EDIT);
					expect(await read(source)).toBe(original);
				}

				const revised = original.replace(OLD_OTHER, NEW_OTHER).replace(OLD_EDITED, NEW_EDITED);
				await other.writeText(source, revised);
				await other.drain();
				expect(await read(source)).toBe(revised);
				const changes: JournalHolderChange[] = [];
				const recover = async () => {
					if (mode === "no pending edit") {
						expect(await manager.takeInForeignWrites()).toBe(true);
					} else if (mode === "take-in before rewrite") {
						await expect(manager.takeInForeignWrites()).rejects.toThrow(/unsaved in-place edit/);
						expect(manager.getSessionFile()).toBe(source);
					}
					await manager.rewriteEntries();
					await manager.flush();
				};
				if (journalHolder)
					await journalHolder.withJournalHolderCensusForTests(change => changes.push(change), recover);
				else await recover();

				const target = manager.getSessionFile();
				if (!target) throw new Error("UNKNOWN: no journal was bound after recovery");
				if (mode === "no pending edit") {
					expect(target).toBe(source);
					expect(changes).toEqual([]);
				} else {
					expect(target).not.toBe(source);
					if (journalHolder) {
						expect(changes).toEqual([
							expect.objectContaining({
								method: "leave",
								mechanism: "blocked-read",
								before: { path: source, sessionId: id },
								after: { path: target, sessionId: manager.getSessionId() },
								debt: expect.objectContaining({ source: { file: source, sessionId: id } }),
							}),
						]);
					}
				}

				await session.prompt(PROMPT);
				await manager.flush();
				const call = mock.calls.at(-1);
				if (!call) throw new Error("UNKNOWN: the model stream received no request");
				for (const observed of [await read(target), JSON.stringify(call.context.messages)]) {
					expect(observed).toContain(PROMPT);
					expect(observed).toContain(NEW_OTHER);
					expect(observed).toContain(NEW_EDITED);
					expect(observed).not.toContain(OLD_OTHER);
					expect(observed).not.toContain(OLD_EDITED);
					expect(observed).toContain(mode === "no pending edit" ? ATTACHMENT : LOCAL_EDIT);
				}
			}, 60_000);
		}
	});
}
