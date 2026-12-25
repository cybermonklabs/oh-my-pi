import { expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { buildShareSnapshot } from "@oh-my-pi/pi-coding-agent/export/share";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	findMostRecentNonEmptySession,
	findSessionContinuation,
	findRecentSessionContinuation,
	listSessions,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { configs, fixture, hidden, transcript, header, turn, X, Y } from "./sol8-fixture";
for (const [kind, url] of configs) {
	it.skipIf(!url)(
		`SOL8 CONSUMERS ${kind}: RPC switch, reload, export and fork use the stored id`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, storage } = await fixture(scope, kind, url!);
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(storage);
			scope.defer(() => setDefaultSessionStorage(previous));
			const dir = tmp.join("sessions"),
				file = path.join(dir, "hidden.jsonl"),
				start = tmp.join("start.jsonl");
			await storage.writeText(file, hidden("/"));
			await storage.writeText(start, transcript(X, "/"));
			await storage.drain();
			const manager = await SessionManager.open(start, dir, storage, { suppressBreadcrumb: true });
			scope.defer(() => manager.close());
			const auth = createInMemoryAuthStorage();
			scope.defer(() => auth.close());
			scope.defer(() => AsyncJobManager.resetForTests());
			auth.keys.setRuntime("anthropic", "test-key");
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw Error("bundled model absent");
			const session = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
				sessionManager: manager,
				settings: Settings.isolated(),
				modelRegistry: new ModelRegistry(auth, tmp.join("models.yml")),
				agentId: "Main",
			});
			// This store takes no ownership lease (Redis), so RPC `switch_session` to a stored session is refused
			// without the command's own `allowUnleasedResume`: this case switches on purpose, to see which id its
			// consumers then report. A store that leases ignores the field.
			await handleRpcSessionChange(session, {
				type: "switch_session",
				sessionPath: file,
				allowUnleasedResume: true,
			});
			const switched = manager.getSessionId();
			await session.reload();
			const reloaded = manager.getSessionId();
			const exported = buildSessionData(manager).header?.id,
				shared = buildShareSnapshot(manager).header?.id;
			const fork = await SessionManager.forkFrom(file, "/", dir, storage, {
				copyArtifacts: false,
				suppressBreadcrumb: true,
			});
			let parent: string | undefined;
			try {
				parent = fork.getHeader()?.parentSession;
			} finally {
				await fork.close();
			}
			const actual = { kind, switched, reloaded, exported, shared, parent };
			console.log("SOL8_CONSUMERS", JSON.stringify(actual));
			expect(actual).toEqual({ kind, switched: Y, reloaded: Y, exported: Y, shared: Y, parent: Y });
		},
		60000,
	);
	it.skipIf(!url)(
		`SOL8 ACP ${kind}: load, resume and fork resolve only the stored header id`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { storage } = await fixture(scope, kind, url!);
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(storage);
			scope.defer(() => setDefaultSessionStorage(previous));
			const dir = SessionManager.getDefaultSessionDir("/", undefined, storage),
				file = path.join(dir, "hidden.jsonl");
			await storage.writeText(file, hidden("/"));
			await storage.drain();
			// Stop precisely after the public ACP method resolves its source, before creating a runtime session.
			const marker = new Error("LOOKUP_REACHED_FACTORY");
			const acp = new AcpAgent({} as AgentSideConnection, async () => {
				throw marker;
			});
			const result: Record<string, string> = {};
			for (const method of ["load", "resume", "fork"] as const)
				for (const id of [Y, X]) {
					try {
						const request = { sessionId: id, cwd: "/", mcpServers: [] };
						if (method === "load") await acp.loadSession(request);
						else if (method === "resume") await acp.resumeSession(request);
						else await acp.unstable_forkSession(request);
						result[method + ":" + id] = "unexpected success";
					} catch (e) {
						result[method + ":" + id] = e === marker ? "selected" : String(e);
					}
				}
			console.log("SOL8_ACP", JSON.stringify({ kind, result }));
			for (const method of ["load", "resume", "fork"]) {
				expect(result[method + ":" + Y]).toBe("selected");
				expect(result[method + ":" + X]).toContain("ACP session not found");
			}
		},
		60000,
	);
	it.skipIf(!url)(
		`SOL8 PICKER ${kind}: the listed id can claim the session its row names`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, storage } = await fixture(scope, kind, url!);
			const dir = tmp.join("sessions"),
				file = path.join(dir, "hidden.jsonl");
			await storage.writeText(file, hidden("/"));
			await storage.drain();
			const listing = await listSessions(dir, storage),
				item = listing.find(s => s.path === file);
			let claimed: boolean | undefined;
			if (item && storage.acquireSessionClaim) {
				const release = await storage.acquireSessionClaim(item.id, file, { waitMs: 0 });
				claimed = !!release;
				release?.();
			}
			console.log("SOL8_PICKER", JSON.stringify({ kind, id: item?.id, claimed }));
			expect(item?.id).toBe(Y);
			if (claimed !== undefined) expect(claimed).toBe(true);
		},
		60000,
	);
	it.skipIf(!url)(
		`SOL8 CONTINUATION ${kind}: newest and both continuation walks judge stored headers`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, storage } = await fixture(scope, kind, url!);
			const dir = tmp.join("sessions"),
				root = path.join(dir, `2026-12-06T00-00-00-000Z_${Y}.jsonl`),
				child = path.join(dir, `2026-12-07T00-00-00-000Z_${X}.jsonl`);
			await storage.writeText(root, hidden("/"));
			const continued = JSON.parse(header(X, "/"));
			continued.timestamp = "2026-12-07T00:00:00.000Z";
			continued.continuationOf = Y;
			const last = JSON.parse(turn("child turn"));
			last.id = "u2";
			last.parentId = "u1";
			last.timestamp = "2026-12-07T00:00:01.000Z";
			await storage.writeText(
				child,
				JSON.stringify(continued) + "\n" + turn("physical turn") + JSON.stringify(last) + "\n",
			);
			await storage.drain();
			const direct = await findSessionContinuation(root, storage),
				recent = await findRecentSessionContinuation(root, storage),
				pick = await findMostRecentNonEmptySession(dir, storage);
			console.log(
				"SOL8_CONTINUATION",
				JSON.stringify({ kind, direct: direct?.session.path, recent: recent?.session.path, pick, child }),
			);
			expect(direct?.session.path).toBe(child);
			expect(recent?.session.path).toBe(child);
			expect(pick).toBe(child);
		},
		60000,
	);
}
