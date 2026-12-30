/**
 * A subagent's transcript is stored under the session its parent held when the subagent started. The parent can leave
 * that session (`/new`, a fork, a switch) while a write of the subagent still waits for the store, and the subagent can
 * write there once more as it is stopped, or later. The parent's last close ends the process, so it waits for each of
 * those writes, although none is to a file of the session that the parent holds then.
 * PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { openLeaseDb, reserveWrapped, ROW_LEASE_BACKENDS, STILL, userTurn } from "./sql-session-lease-fixture";

const BEFORE = "written before the parent leaves";
const STOPPED = "written as the subagent is stopped";
const AFTER = "written after the parent left";

/** A statement that carries `text` waits here, unsent, until `open()`. */
interface Hold {
	readonly text: string;
	readonly met: Promise<void>;
	open(): void;
	/** Wait until `open()` when a statement's `values` carry the text. */
	pass(values: unknown[] | undefined): Promise<void>;
}

function holdOn(text: string): Hold {
	const met = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	let open = false;
	return {
		text,
		met: met.promise,
		open() {
			open = true;
			opened.resolve();
		},
		async pass(values) {
			if (open || !JSON.stringify(values ?? []).includes(text)) return;
			met.resolve();
			await opened.promise;
		},
	};
}

/** `client`, whose statements wait at each of `holds`. */
function heldClient(client: SqlSessionStorageClient, holds: readonly Hold[]): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			for (const hold of holds) await hold.pass(values);
			return connection.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: wrap(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/** Whether `step` ends although a write is held: it gets half a second for it. */
function endsMeanwhile(step: Promise<unknown>): Promise<boolean> {
	return Promise.race([step.then(() => true), Bun.sleep(500).then(() => false)]);
}

const WAYS: Array<{ way: string; leave: (session: AgentSession, other: string) => Promise<unknown> }> = [
	{ way: "/new", leave: session => session.newSession() },
	{ way: "a fork", leave: session => session.fork() },
	{ way: "a switch", leave: (session, other) => session.switchSession(other) },
];

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent's write under a session its parent left (${adapter})`, () => {
		let authStorage: AuthStorage;

		beforeEach(() => {
			authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "runtime-key");
			AgentRegistry.resetGlobalForTests();
		});

		afterEach(() => {
			AgentRegistry.resetGlobalForTests();
			AsyncJobManager.resetForTests();
			authStorage.close();
		});

		for (const { way, leave } of WAYS) {
			it(`is stored once the process has closed, when it waited for the store as the parent left by ${way}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const before = holdOn(BEFORE);
				const stopped = holdOn(STOPPED);
				const after = holdOn(AFTER);
				const storage = await db.open({
					lease: STILL,
					wrap: client => heldClient(client, [before, stopped, after]),
				});
				const project = db.dir.join("project");
				const sessions = db.dir.join("sessions", "-project-");
				const next = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
				await next.ensureOnDisk();
				await next.close();
				const parent = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
				parent.appendMessage(userTurn("start a subagent"));
				parent.appendMessage(createAssistantMessage("it runs"));
				await parent.flush();
				const file = parent.getSessionFile();
				const other = next.getSessionFile();
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!file || !other || !model) throw new Error("expected two session files and the bundled model");

				const child = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
				const header = {
					type: "session",
					version: 3,
					id: "Worker",
					timestamp: new Date().toISOString(),
					cwd: project,
				};
				await storage.writeText(child, `${JSON.stringify(header)}\n`);
				const worker = await SessionManager.open(child, path.dirname(child), storage, { suppressBreadcrumb: true });
				const jobs = new AsyncJobManager({});
				jobs.register(
					"task",
					"Worker",
					async ({ signal }) => {
						const stop = Promise.withResolvers<void>();
						signal.addEventListener("abort", () => stop.resolve(), { once: true });
						await stop.promise;
						worker.appendMessage(createAssistantMessage(STOPPED));
						return "stopped";
					},
					{ ownerId: "Main" },
				);
				const session = new AgentSession({
					agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
					sessionManager: parent,
					settings: Settings.isolated(),
					modelRegistry: new ModelRegistry(authStorage, db.dir.join("models.yml")),
					agentId: "Main",
					asyncJobManager: jobs,
				});

				worker.appendMessage(createAssistantMessage(BEFORE));
				await before.met;
				const leaving = leave(session, other);
				// A way out may wait for the subagent's writes itself: then they go on before it ends.
				const waited = !(await endsMeanwhile(leaving));
				if (waited) before.open();
				if (!(await endsMeanwhile(leaving))) stopped.open();
				await leaving;
				expect(parent.getSessionFile()).not.toBe(file);

				worker.appendMessage(createAssistantMessage(AFTER));
				// One of the subagent's writes waits now: the first one still, or this one, or the one it made as it was stopped.
				if (waited) await Promise.race([stopped.met, after.met]);
				const closing = session.dispose();
				const closedBefore = await endsMeanwhile(closing);
				for (const hold of [before, stopped, after]) hold.open();
				await closing;
				const stored = (await db.row(child))?.content ?? "";
				expect({
					closedBefore,
					stored: [BEFORE, STOPPED, AFTER].map(text => stored.split(text).length - 1),
				}).toEqual({ closedBefore: false, stored: [1, 1, 1] });
				await worker.close();
			}, 60_000);
		}
	});
}
