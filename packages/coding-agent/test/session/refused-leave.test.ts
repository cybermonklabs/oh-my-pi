/**
 * A session that is not left because its store refuses an entry goes on as before: it stays connected to its agent, and
 * keeps the model's context, its background jobs and the messages the person queued. A second `newSession()` for the
 * same unsaved state leaves it.
 */
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant, installFullDisk, RefusingSqlClient } from "../helpers/refusing-session-stores";

interface Left {
	session: AgentSession;
	manager: SessionManager;
	/** The file of the session that is left. */
	file: string;
	/** Another session's file. */
	other: string;
	/** Has the store refuse an entry of the session, and every write until {@link accept}. */
	refuseEntry(): void;
	accept(): void;
	/** What the store holds of the session that is left. */
	content(): Promise<string>;
}

type Store = "file" | "sqlite";
/** From which entry on the store refuses every write. */
type RefusedFrom = "a later entry" | "the first entry";

const WAYS: Array<{ way: string; leave: (left: Left) => Promise<unknown> }> = [
	{ way: "newSession()", leave: ({ session }) => session.newSession() },
	{ way: "switchSession()", leave: ({ session, other }) => session.switchSession(other) },
];

describe("a session that could not be left", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-refused-leave-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose().catch(() => {});
		session = undefined;
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		authStorage.close();
		dir.removeSync();
	});

	/**
	 * A session of two questions and answers whose model has them too, stored unless its store refuses every write
	 * from the first entry on (`refusedFrom`).
	 */
	async function stored(
		streamFn?: AgentOptions["streamFn"],
		jobs?: AsyncJobManager,
		{ store = "file", refusedFrom = "a later entry" }: { store?: Store; refusedFrom?: RefusedFrom } = {},
	): Promise<Left> {
		const client = store === "sqlite" ? new RefusingSqlClient(new SQL("sqlite::memory:")) : undefined;
		const storage = client ? await SqlSessionStorage.create({ client }) : new FileSessionStorage();
		const sessions = dir.join("sessions");
		const next = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
		await next.ensureOnDisk();
		await next.close();
		const other = next.getSessionFile();
		const manager = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
		const file = manager.getSessionFile();
		// The writer that the first entry opens is the one the full disk refuses later.
		const disk = installFullDisk(target => target === file, false);
		const refuse = (refused: boolean): void => {
			disk.full = refused;
			if (client) client.refusal = refused ? "read-only" : undefined;
		};
		if (refusedFrom === "the first entry") refuse(true);
		manager.appendMessage({ role: "user", content: "the first question", timestamp: 1 });
		manager.appendMessage(assistant("the first answer"));
		manager.appendMessage({ role: "user", content: "the second question", timestamp: 2 });
		manager.appendMessage(assistant("the second answer"));
		if (refusedFrom === "the first entry") await expect(manager.flush()).rejects.toThrow();
		else await manager.flush();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model || !file || !other) throw new Error("expected the bundled model and two session files");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] }, streamFn }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
			agentId: "Main",
			asyncJobManager: jobs,
		});
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		return {
			session,
			manager,
			file,
			other,
			refuseEntry() {
				refuse(true);
				manager.appendMessage({ role: "user", content: "refused by the store", timestamp: 3 });
			},
			accept: () => refuse(false),
			content: () => storage.readText(file),
		};
	}

	/** Leave by `leave`: how the call ended, and whether the manager holds another session after it. */
	async function tryToLeave(left: Left, leave: (left: Left) => Promise<unknown>): Promise<string> {
		const call = await leave(left).then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		return `${call}, ${left.manager.getSessionFile() === left.file ? "stayed" : "left"}`;
	}

	for (const { way, leave } of WAYS) {
		for (const refusedBy of ["the first check", "the last step"] as const) {
			// What a /new that fails after its reset leaves behind is in agent-session-reset-window.test.ts.
			if (way === "newSession()" && refusedBy === "the last step") continue;
			it(`goes on whole after ${refusedBy} of ${way} refused to leave it, and is left later`, async () => {
				const model = createMockModel({ handler: () => ({ content: ["the model goes on"] }) });
				const left = await stored(model.stream);
				const { session, manager } = left;
				const away = new Error("the store is away");
				if (refusedBy === "the first check") left.refuseEntry();
				else vi.spyOn(manager, "setSessionFile").mockRejectedValueOnce(away);
				const refused = await tryToLeave(left, leave);
				left.accept();

				const shown: string[] = [];
				const textOf = (message: object): string => {
					const content = "content" in message ? message.content : undefined;
					if (typeof content === "string") return content;
					return Array.isArray(content) ? content.map(part => part.text ?? "").join("") : "";
				};
				session.subscribe(event => {
					if (event.type === "message_end") shown.push(textOf(event.message));
				});
				await session.prompt("the person goes on");
				await manager.flush();
				const file = fs.readFileSync(left.file, "utf8");
				expect({
					stayed: refused.endsWith(", stayed"),
					modelGot: model.calls.map(({ context }) => context.messages.map(textOf)),
					// A failed save adds a notice of its own.
					shown: shown.filter(text => text.endsWith("goes on")),
					stored: ["the person goes on", "the model goes on"].map(text => file.includes(text)),
					later: await tryToLeave(left, leave),
				}).toEqual({
					stayed: true,
					modelGot: [
						[
							"the first question",
							"the first answer",
							"the second question",
							"the second answer",
							"the person goes on",
						],
					],
					shown: ["the person goes on", "the model goes on"],
					stored: [true, true],
					later: "resolved, left",
				});
			});
		}
	}

	for (const store of ["file", "sqlite"] as const) {
		for (const refusedFrom of ["a later entry", "the first entry"] as const) {
			for (const back of ["first", "second"] as const) {
				it(`stores every entry when the store (${store}), which refused from ${refusedFrom} on, is back before the ${back} newSession()`, async () => {
					const left = await stored(undefined, undefined, { store, refusedFrom });
					if (refusedFrom === "a later entry") left.refuseEntry();
					if (back === "second") expect(await tryToLeave(left, WAYS[0]!.leave)).toEndWith(", stayed");
					left.accept();
					const outcome = await tryToLeave(left, WAYS[0]!.leave);
					const content = await left.content();
					const entries = [
						"the first question",
						"the first answer",
						"the second question",
						"the second answer",
						...(refusedFrom === "a later entry" ? ["refused by the store"] : []),
					];
					expect({ outcome, stored: entries.map(text => content.split(text).length - 1) }).toEqual({
						outcome: "resolved, left",
						stored: entries.map(() => 1),
					});
				});
			}

			it(`loses nothing to a newSession() that the store (${store}) refuses, which it did from ${refusedFrom} on, and is left by the second`, async () => {
				const model = createMockModel({ handler: () => ({ content: ["the model goes on"] }) });
				const jobs = new AsyncJobManager({});
				const left = await stored(model.stream, jobs, { store, refusedFrom });
				const { session } = left;
				const end = Promise.withResolvers<string>();
				const job = jobs.register("bash", "a running command", () => end.promise, { ownerId: "Main" });
				const closed = vi.fn();
				session.providerSessionState.set("a connection", { close: closed });
				session.agent.followUp({ role: "user", content: "queued by the person", timestamp: 4 });
				if (refusedFrom === "a later entry") left.refuseEntry();
				const refused = await tryToLeave(left, WAYS[0]!.leave);
				await session.waitForIdle();
				const kept = {
					job: jobs.getJob(job)?.status,
					connectionsClosed: closed.mock.calls.length,
					queued: session.agent.peekFollowUpQueue().length,
					context: session.agent.state.messages.length,
					// The abort of a way out does not send the queued message.
					asked: model.calls.length,
				};
				const again = await tryToLeave(left, WAYS[0]!.leave);
				expect({ first: refused.split(", ").at(-1), kept, second: again.split(", ").at(-1) }).toEqual({
					first: "stayed",
					kept: { job: "running", connectionsClosed: 0, queued: 1, context: 4, asked: 0 },
					second: "left",
				});
				end.resolve("the command ends");
			});
		}
	}

	it("writes nothing for newSession() when it owes only the rewrite its load asks for", async () => {
		const { manager: first, file } = await stored();
		await first.close();
		fs.appendFileSync(file, '{"type":"message","id":"torn"');
		const before = fs.readFileSync(file, "utf8");
		const manager = await SessionManager.open(file, dir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const abandons = await manager.saveBeforeNewSession();
		expect({ abandons, unchanged: fs.readFileSync(file, "utf8") === before }).toEqual({
			abandons: false,
			unchanged: true,
		});
		await manager.close();
	});

	it("keeps its queued messages when a branch of a side question is refused", async () => {
		const left = await stored();
		const { session, manager } = left;
		session.agent.followUp({ role: "user", content: "queued by the person", timestamp: 4 });
		left.refuseEntry();
		const refused = await tryToLeave(left, () =>
			session.branchFromBtw(
				"a side question",
				assistant("a side answer"),
				manager.getLeafId() ?? "",
				manager.getSessionId(),
			),
		);
		expect({ stayed: refused.endsWith(", stayed"), queued: session.agent.peekFollowUpQueue().length }).toEqual({
			stayed: true,
			queued: 1,
		});
	});
});
