/**
 * A message reaches the agent its sender resolved, whichever agent holds the id by the time it is delivered: the bus
 * binds it to that agent's address, and every point that hands it to an agent (the delivery, a receiver, a wait, a
 * mailbox, the receiving session) checks the address of the agent that takes it. An agent's transcript reached through
 * a link is its tree's.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { type AgentLifecycleApi, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { resolveMessageRecipient } from "@oh-my-pi/pi-coding-agent/registry/message-recipient";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "../helpers/agent-session-8";
import { toolSession } from "../helpers/ucodingagen7";
import { LEASE_BACKENDS, openLeaseDb } from "../session/sql-session-lease-fixture";

/** A live session that records each message's body under `name`, or throws when `fails`. */
function session(received: string[], name: string, fails = false): AgentSession {
	return {
		deliverIrcMessage: async (message: IrcMessage) => {
			if (fails) throw new Error(`${name} is shutting down`);
			received.push(`${name}:${message.body}`);
			return "injected";
		},
	} as unknown as AgentSession;
}

/** A lifecycle of `registry` whose revive of a parked agent runs `revive`. */
function lifecycle(registry: AgentRegistryApi, revive: (id: string) => AgentSession): AgentLifecycleApi {
	return {
		manages: (other: unknown) => other === registry,
		isParking: () => false,
		has: () => false,
		ensureLive: async (id: string) => revive(id),
	} as unknown as AgentLifecycleApi;
}

/**
 * Two main sessions of this process in one store: `Main` on `here.jsonl` and `Other` on `there.jsonl`. `agent`
 * registers `X`, an agent of one of their trees, live in `live` or with no session.
 */
async function twoTrees(store: SessionStorage, dir: string) {
	const registry = AgentRegistry.global();
	const roots = { Main: path.join(dir, "here.jsonl"), Other: path.join(dir, "there.jsonl") };
	for (const [id, root] of Object.entries(roots)) {
		await store.writeText(root, `${JSON.stringify({ type: "session", version: 3, id: `${id}-root` })}\n`);
		registry.register({
			id,
			displayName: id,
			kind: "main",
			sessionFile: root,
			sessionStorage: store,
			session: session([], id),
		});
	}
	const fileOf = (owner: keyof typeof roots) => `${roots[owner].slice(0, -".jsonl".length)}/X.jsonl`;
	const agent = (
		owner: keyof typeof roots,
		live: AgentSession | null,
		status: AgentRef["status"] = live ? "running" : "parked",
	): AgentRef =>
		registry.register({
			id: "X",
			displayName: "X",
			kind: "sub",
			parentId: owner,
			status,
			sessionFile: fileOf(owner),
			sessionStorage: store,
			session: live,
		});
	return { registry, roots, fileOf, agent };
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});
afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("the bus delivers a message to the agent it was addressed to", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`fails a message resolved before its recipient's live session moved to another transcript, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const { registry, roots, agent } = await twoTrees(store, db.dir.path());
				const received: string[] = [];
				const live = session(received, "X");
				agent("Main", live);
				const pin = await resolveMessageRecipient({
					registry,
					senderId: "Main",
					named: "X",
					callerFile: roots.Main,
					callerStorage: store,
				});
				if (pin.kind !== "agent") throw new Error(`X resolved to ${JSON.stringify(pin)}`);
				// The same live session goes on in another transcript, as `/new` or a session switch does.
				registry.attachSession("X", live, path.join(db.dir.path(), "new.jsonl"), live);

				const result = await executeSend(
					{ registry, senderId: "Main", sessionFileHint: null, toAddress: pin.address },
					{ to: "X", message: "for the session it left" },
				);

				expect(result.isError).toBe(true);
				expect(JSON.stringify(result.details?.receipts)).toContain("now names another agent");
				expect(received).toEqual([]);
			},
		);

		it.skipIf(!url)(
			`does not bring back another session's parked agent that took the id of the agent a message is bound to, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const { registry, agent } = await twoTrees(store, db.dir.path());
				const mine = agent("Main", session([], "X"));
				registry.unregister("X");
				agent("Other", null);
				const revived: Array<string | null> = [];
				AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
					async ref => async () => {
						revived.push(ref.sessionFile);
						return session([], "revived");
					},
					() => 0,
				);

				const receipt = await IrcBus.global().send({
					from: "Main",
					to: "X",
					body: "for the X of here",
					toAddress: mine.address,
					localOnly: true,
				});

				expect(receipt).toMatchObject({
					outcome: "failed",
					error: expect.stringContaining("now names another agent"),
				});
				expect({ revived, status: registry.get("X")?.status }).toEqual({ revived: [], status: "parked" });
			},
		);

		it.skipIf(!url)(
			`fails a message to a parked agent when another agent takes the id while the lifecycle brings it back, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const { registry, agent } = await twoTrees(store, db.dir.path());
				const received: string[] = [];
				agent("Main", null);
				const bus = new IrcBus(
					registry,
					lifecycle(registry, () => {
						const live = session(received, "other");
						registry.unregister("X");
						agent("Other", live);
						return live;
					}),
				);

				const receipt = await bus.send({ from: "Main", to: "X", body: "hi" });

				expect(receipt).toMatchObject({
					outcome: "failed",
					error: expect.stringContaining("now names another agent"),
				});
				expect(received).toEqual([]);
			},
		);

		it.skipIf(!url)(
			`delivers a message to a killed agent of the caller's tree that its lifecycle reopens as a new generation, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const { registry, roots, agent } = await twoTrees(store, db.dir.path());
				const killed = agent("Main", null, "aborted");
				const received: string[] = [];
				AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
					async () => async () => session(received, "reopened"),
					() => 0,
				);

				const result = await new WriteTool(
					toolSession("/tmp", {
						getSessionSpawns: () => "*",
						getAgentId: () => "Main",
						agentRegistry: registry,
						getSessionFile: () => roots.Main,
					}),
				).execute("send", { path: "agent://X", content: "hi" });

				expect(result.content[0]).toEqual({ type: "text", text: "Queued for X (was parked; revived)." });
				expect(received).toEqual(["reopened:hi"]);
				expect(registry.get("X")).toMatchObject({ generation: expect.any(Number), address: killed.address });
				expect(registry.get("X")?.generation).not.toBe(killed.generation);
			},
		);

		it.skipIf(!url)(
			`holds a message for an agent of the caller's that has not started, for that agent alone, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const { registry, roots, agent } = await twoTrees(store, db.dir.path());
				// The spawn registered its agent with the address it minted, and has not attached its session yet.
				const starting = agent("Main", null, "running");
				const jobs = new AsyncJobManager({});
				const run = Promise.withResolvers<string>();
				jobs.register("task", "X", () => run.promise, {
					id: "X",
					agentId: "X",
					agentAddress: starting.address,
					ownerId: "Main",
				});
				try {
					const result = await new WriteTool(
						toolSession("/tmp", {
							getSessionSpawns: () => "*",
							getAgentId: () => "Main",
							agentRegistry: registry,
							getSessionFile: () => roots.Main,
							asyncJobManager: jobs,
						}),
					).execute("send", { path: "agent://X", content: "use v2" });
					expect(result.content[0]).toEqual({
						type: "text",
						text: "Queued for X (not started yet; delivered when it starts).",
					});
					// The spawn ends before its session opens, and another session's agent takes the id.
					registry.unregister("X");
					const other = agent("Other", session([], "other"));

					expect(IrcBus.global().take("X", undefined, other.address)).toBeUndefined();
					expect(IrcBus.global().take("X", undefined, starting.address)).toMatchObject({
						from: "Main",
						body: "use v2",
					});
				} finally {
					run.resolve("done");
					await jobs.dispose();
				}
			},
		);

		it.skipIf(!url)(
			`a wait of an agent that no longer holds the id does not take a message bound to the agent that holds it now, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const { registry, agent } = await twoTrees(store, db.dir.path());
				const received: string[] = [];
				const old = agent("Main", session(received, "old"));
				const waiting = IrcBus.global().wait("X", {}, 300, undefined, { reader: old.address });
				registry.unregister("X");
				const now = agent("Other", session(received, "now"));

				const result = await executeSend(
					{ registry, senderId: "Other", toAddress: now.address },
					{ to: "X", message: "for the X of there" },
				);

				expect(result.isError).toBe(false);
				expect(await waiting).toBeNull();
				expect(received).toEqual(["now:for the X of there"]);
			},
		);

		it.skipIf(!url)(
			`a receiver attached for an agent that no longer holds the id gets no message bound to the agent that does, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const { registry, agent } = await twoTrees(store, db.dir.path());
				const received: string[] = [];
				agent("Main", null, "running");
				const detach = IrcBus.global().attachReceiver("X", async message => {
					received.push(`receiver:${message.body}`);
				});
				try {
					registry.unregister("X");
					const now = agent("Other", session(received, "now"));

					const receipt = await IrcBus.global().send({
						from: "Other",
						to: "X",
						body: "for the X of there",
						toAddress: now.address,
						localOnly: true,
					});
					const handed = IrcBus.global()
						.handToReceiver("X", { from: "operator", body: "typed by the operator" })
						.then(
							() => "handed",
							(error: Error) => error.message,
						);

					expect(receipt).toMatchObject({
						outcome: "failed",
						error: expect.stringContaining("now names another agent"),
					});
					expect(await handed).toContain("now names another agent");
					expect(received).toEqual([]);
				} finally {
					detach();
				}
			},
		);

		it.skipIf(!url)(
			`keeps mail a failed hand-off buffered for the agent it went to, not for another agent that takes the id, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const { registry, agent } = await twoTrees(store, db.dir.path());
				const received: string[] = [];
				const closing = agent("Main", session(received, "closing", true));
				const bus = IrcBus.global();
				expect((await bus.send({ from: "Main", to: "X", body: "for the X of here" })).outcome).toBe("failed");

				registry.unregister("X");
				const other = agent("Other", session(received, "other"));
				const takenByOther = bus.take("X", undefined, other.address);
				const waitedByOther = await bus.wait("X", {}, 1, undefined, { drainPending: true, reader: other.address });
				// The agent the message went to holds the id again, as a reopen of it does.
				registry.unregister("X");
				registry.register({
					id: "X",
					displayName: "X",
					kind: "sub",
					parentId: "Main",
					status: "running",
					sessionFile: closing.sessionFile,
					sessionStorage: store,
					session: session(received, "back"),
					address: closing.address,
				});
				const takenByAgent = bus.take("X", undefined, closing.address);

				expect({ takenByOther, waitedByOther }).toEqual({ takenByOther: undefined, waitedByOther: null });
				expect(takenByAgent).toMatchObject({ to: "X", body: "for the X of here" });
			},
		);
	}
});

describe("a session that another transcript replaced", () => {
	const harness = useSessionHarness();

	it("refuses a message handed to it for the transcript it wrote before, and takes one for the transcript it writes", async () => {
		const { session: live, sessionManager } = harness.create({});
		const current = sessionManager.getSessionFile() ?? undefined;
		const message = (toSessionFile: string | undefined): IrcMessage => ({
			id: "m",
			ts: Date.now(),
			from: "Main",
			to: "X",
			body: "hi",
			...(toSessionFile === undefined ? {} : { toSessionFile }),
		});

		const left = await live.deliverIrcMessage(message("/sessions/left.jsonl")).then(
			() => "delivered",
			(error: Error) => error.message,
		);
		const own = await live.deliverIrcMessage(message(current));

		expect(left).toBe("X moved to another session; the message addressed to the one it left was not delivered.");
		// An idle session starts a turn for it.
		expect(own).toBe("woken");
	});
});

describe("the recipient a name resolves to", () => {
	it("counts an agent whose transcript the caller's tree reaches through a link as an agent of that tree", async () => {
		using tmp = TempDir.createSync("@omp-recipient-link-");
		const real = tmp.join("real");
		fs.mkdirSync(path.join(real, "root"), { recursive: true });
		fs.writeFileSync(path.join(real, "root.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "r" })}\n`);
		fs.writeFileSync(
			path.join(real, "root", "Shared.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "s" })}\n`,
		);
		fs.symlinkSync(real, tmp.join("link"));
		const callerFile = tmp.join("link", "root.jsonl");
		const registry = new AgentRegistry();
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			sessionFile: callerFile,
			session: session([], "main"),
		});
		// The agent runs: a scan of the tree does not replace it with a ref of the linked path.
		const shared = registry.register({
			id: "Shared",
			displayName: "Shared",
			kind: "sub",
			parentId: "Main",
			status: "running",
			sessionFile: path.join(real, "root", "Shared.jsonl"),
			session: session([], "shared"),
		});

		const recipient = await resolveMessageRecipient({ registry, senderId: "Main", named: "Shared", callerFile });

		expect(recipient).toEqual({ kind: "agent", id: "Shared", address: shared.address });
	});
});
