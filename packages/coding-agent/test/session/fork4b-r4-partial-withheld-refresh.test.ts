/**
 * An idle agent session read from its newest compaction's cut on takes in another writer's conflict record that
 * withholds a request before the cut, an input to that compaction, which has no provenance. The record names no entry
 * the session has loaded, so no foreign entry patch reaches the live messages: the withheld change itself must rebuild
 * them as a reload of the session builds them, without a new prompt. The stale summary leaves the live messages, and
 * no request is sent. Each case runs on file storage, SQLite, PostgreSQL and MySQL.
 */
import { describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	deterministic,
	generateEveryKindSession,
	pathSince,
	recordsWithOffsets,
	rewriteCompaction,
} from "./resume-tail-fixture";
import { LEASE_BACKENDS, openLeaseDb, STILL, until } from "./sql-session-lease-fixture";

const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];
/** The text of the fixture's newest compaction, built from the request the conflict withholds. */
const STALE_SUMMARY = "summary two";

function liveText(session: AgentSession): string {
	return JSON.stringify(convertToLlm(session.agent.state.messages));
}

/** The live messages a reload of the session builds now. */
function reloadText(session: AgentSession): string {
	return JSON.stringify(convertToLlm(session.buildDisplaySessionContext().messages));
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`an idle session read from its newest compaction's cut on, on ${adapter}`, () => {
		it("rebuilds its live messages when a conflict withholds a request before the cut", async () => {
			using dir = TempDir.createSync("@omp-fork4b-r4-partial-");
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			await using cleanup = new AsyncDisposableStack();
			const undo = deterministic();
			const generated = await generateEveryKindSession(dir.path()).finally(undo);
			const { newest, olderRequest } = generated;
			await rewriteCompaction(generated.file, newest, entry => {
				delete entry.provenance;
			});
			const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
			const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
			const file = db ? `/sessions/fork4b-r4/partial-${adapter}.jsonl` : generated.file;
			if (db) {
				await other.writeText(file, await Bun.file(generated.file).text());
				await other.drain(file);
				await storage.refresh?.({ paths: [file] });
			}
			const before = { ...SessionManager.transcriptLoads };
			const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			cleanup.defer(() => manager.close());
			if (db) await manager.claimOpenedSession();
			if (pathSince(before) !== "partial")
				throw new Error("UNKNOWN: the session was not read from its newest cut on");
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("UNKNOWN: no bundled anthropic model");
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "test-key");
			const mock = createMockModel({ handler: () => ({ content: ["ok"], stopReason: "stop" }) });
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
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
				modelRegistry: new ModelRegistry(authStorage),
			});
			cleanup.defer(() => session.dispose());
			expect(liveText(session)).toContain(STALE_SUMMARY);
			expect(manager.getLoadedBranch().some(entry => entry.id === olderRequest)).toBe(false);

			const last = (await recordsWithOffsets(generated.file)).at(-1)?.entry.id;
			if (!last) throw new Error("UNKNOWN: the generated journal has no records");
			const record = {
				type: "custom",
				customType: "fork_conflict",
				data: {
					conflictId: "fork4b-r4-partial-prefix-conflict",
					entryId: olderRequest,
					journal: { path: file, sessionId: manager.getSessionId() },
					linePosition: 0,
				},
				id: "r4conf01",
				parentId: last,
				timestamp: new Date().toISOString(),
			};
			const writer = other.openWriter(file);
			try {
				await writer.append(`${JSON.stringify(record)}\n`);
			} finally {
				await writer.close();
			}
			await other.drain(file);
			expect(await manager.takeInForeignWrites()).toBe(true);
			expect(manager.isHistoryLoaded()).toBe(true);
			expect(manager.getEntry(olderRequest)).toMatchObject({ customType: "withheld_entry" });
			expect(reloadText(session)).not.toContain(STALE_SUMMARY);

			await until(() => !liveText(session).includes(STALE_SUMMARY), 10_000).catch(() => undefined);
			expect(liveText(session)).not.toContain(STALE_SUMMARY);
			expect(liveText(session)).toBe(reloadText(session));
			expect(mock.calls).toHaveLength(0);
		}, 120_000);
	});
}
