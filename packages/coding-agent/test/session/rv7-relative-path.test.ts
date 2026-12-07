// Reviewer probe: a relative path that resolves (against cwd) to the absolute key under which SQLite session storage
// holds session X. Does `SessionManager.open` (no throwIfMissing), `setSessionFile` (with and without a claim), and
// `AgentSession.switchSession` (what RPC `switch_session` calls) open X? Prints one PROBE line per case.
import { expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, STILL } from "./sql-session-lease-fixture";

const X = "06a6fb00-6666-7000-8000-000000000006";
const Y = "07b7fc00-7777-7000-8000-000000000007";

function transcript(id: string, text: string): string {
	const slot = serializeTitleSlot({ title: `title ${text}`, updatedAt: "2026-12-06T00:00:01.000Z" });
	const header = { type: "session", version: 3, id, cwd: process.cwd(), timestamp: "2026-12-06T00:00:00.000Z" };
	const turn = {
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-12-06T00:00:01.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	};
	return `${slot}${JSON.stringify(header)}\n${JSON.stringify(turn)}\n`;
}

function prompts(entries: readonly SessionEntry[]): unknown[] {
	return entries.flatMap(entry =>
		entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
	);
}

const WAYS = ["open", "setSessionFile", "setSessionFile+claim", "AgentSession.switchSession"] as const;

for (const claims of [false, true]) {
	for (const way of WAYS) {
		it(`relative path to an absolute-keyed session: ${way}, claims ${claims}`, async () => {
			await using scope = new AsyncDisposableStack();
			const tmp = scope.adopt(TempDir.createSync("@rv7-relative-"), dir => dir.remove());
			useAgentDir(scope, tmp.join("agent"));
			const db = scope.use(await openLeaseDb("sqlite", "sqlite"));
			const storage = await db.open(claims ? { claims: true, lease: STILL } : { claims: false });
			const dir = tmp.join("sessions");
			const xFile = path.join(dir, `2026-12-06T00-00-00-000Z_${X}.jsonl`);
			const yFile = path.join(dir, `2026-12-06T00-00-01-000Z_${Y}.jsonl`);
			const relative = path.relative(process.cwd(), xFile);
			expect(path.resolve(relative)).toBe(xFile);
			expect(relative).not.toBe(xFile);
			await storage.writeText(xFile, transcript(X, "x turn"));
			await storage.writeText(yFile, transcript(Y, "y turn"));
			await storage.drain();

			const result: Record<string, unknown> = { way, claims };
			let manager: SessionManager | undefined;
			const authStorage = createInMemoryAuthStorage();
			try {
				if (way === "open") {
					manager = await SessionManager.open(relative, dir, storage, { suppressBreadcrumb: true });
				} else {
					manager = await SessionManager.open(yFile, dir, storage, { suppressBreadcrumb: true });
					if (way === "setSessionFile") await manager.setSessionFile(relative);
					else if (way === "setSessionFile+claim")
						await manager.setSessionFile(relative, { claim: { waitMs: 0 } });
					else {
						authStorage.keys.setRuntime("anthropic", "test-key");
						const model = getBundledModel("anthropic", "claude-sonnet-4-5");
						if (!model) throw new Error("expected the bundled anthropic claude-sonnet-4-5");
						const session = new AgentSession({
							agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
							sessionManager: manager,
							settings: Settings.isolated(),
							modelRegistry: new ModelRegistry(authStorage, tmp.join("models.yml")),
							agentId: "Main",
						});
						result.switched = await session.switchSession(relative);
					}
				}
				result.id = manager.getSessionId();
				result.file =
					manager.getSessionFile() === xFile
						? "absolute key"
						: manager.getSessionFile() === relative
							? "relative key"
							: manager.getSessionFile();
				result.prompts = prompts(manager.getEntries());
				manager.appendMessage({ role: "user", content: "appended after the switch", timestamp: 2 });
				await manager.flush();
			} catch (err) {
				result.error = String(err).slice(0, 200);
			} finally {
				await manager?.close().catch(() => undefined);
				authStorage.close();
				AsyncJobManager.resetForTests();
			}
			await storage.drain();
			result.keys = storage
				.listAllSync()
				.map(key =>
					key === xFile ? "X absolute" : key === yFile ? "Y absolute" : key === relative ? "relative" : key,
				);
			result.xGotAppend = ((await db.row(xFile))?.content ?? "").includes("appended after the switch");
			result.relativeRow = (await db.row(relative)) !== undefined;
			console.log("PROBE", JSON.stringify(result));
			expect(result.id).toBe(X);
		}, 60_000);
	}
}
