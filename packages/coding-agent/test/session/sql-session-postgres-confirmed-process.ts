/**
 * A session on PostgreSQL in a process of its own, for `sql-session-postgres-confirmed.test.ts`.
 * `CONFIRMED_SESSION_CONFIG` is a JSON {@link SessionProcessConfig}: other processes can read arguments, and it holds a
 * connection string. The process opens its store as the CLI does (with claims), creates the session or resumes `file`,
 * and writes one JSON line for each thing that happens:
 *
 * - `ready`: the session's `file` and `sessionId`;
 * - `receipt`: a confirmed row is durable (`entryId`), or `rejected` with `error`;
 * - `request`: the model got a request, and whether it `carries` the words sent last;
 * - `found`: the answer to `find`.
 *
 * It takes a JSON command on each line of stdin:
 *
 * - `{ op: "send", kind, text }`: send `text` as a confirmed message that asks for a turn, or as a confirmed entry;
 * - `{ op: "beside", text }`: append `text`, unconfirmed, in another session of this process on the same store;
 * - `{ op: "find", text }`: the ids of the session's entries that hold `text`;
 * - `{ op: "confirm", entryId }`: confirm a row that the journal already holds.
 *
 * It closes the session and exits when stdin ends. `CONFIRMED_BARRIER_CONTROL=plain` sends the same words unconfirmed
 * and reports the receipt at once: each case that needs a confirmation must then fail.
 */
import { Database } from "bun:sqlite";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as path from "node:path";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage, SqliteAuthCredentialStore } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";
import { openTestStoreClient } from "../helpers/sql-session-storage";

export interface SessionProcessConfig {
	dsn: string;
	table: string;
	leaseTable: string;
	cwd: string;
	sessionDir: string;
	/** Resume this session instead of creating one. */
	file?: string;
	/** Confirm a first entry before `ready`, so the rows of the test are appends to a journal that is already stored. */
	seed: boolean;
}

export type RowKind = "message" | "entry";

export type SessionEvent =
	| { event: "ready"; file: string; sessionId: string }
	| { event: "receipt"; entryId: string }
	| { event: "rejected"; error: string }
	| { event: "request"; carries: boolean }
	| { event: "found"; entryIds: string[] };

export type SessionCommand =
	| { op: "send"; kind: RowKind; text: string }
	| { op: "beside"; text: string }
	| { op: "find"; text: string }
	| { op: "confirm"; entryId: string };

const PLAIN_CONTROL = process.env.CONFIRMED_BARRIER_CONTROL === "plain";

if (import.meta.main) {
	const config = JSON.parse(process.env.CONFIRMED_SESSION_CONFIG!) as SessionProcessConfig;
	const report = (event: SessionEvent): void => {
		process.stdout.write(`${JSON.stringify(event)}\n`);
	};
	const receive = (durable: Promise<{ entryId: string }>): void => {
		durable.then(
			({ entryId }) => report({ event: "receipt", entryId }),
			(error: unknown) => report({ event: "rejected", error: String(error) }),
		);
	};

	// The pool the CLI gives its store (`session-storage-config.ts`).
	const client = openTestStoreClient(config.dsn, { max: 2 });
	const { table, leaseTable, cwd, sessionDir } = config;
	const storage = await SqlSessionStorage.create({ client, table, leaseTable, claims: true });
	await storage.refresh();
	const manager = config.file
		? await SessionManager.open(config.file, sessionDir, storage, { suppressBreadcrumb: true })
		: SessionManager.create(cwd, sessionDir, storage);
	if (config.file) await manager.claimOpenedSession();

	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled Anthropic model");
	let words = "";
	const mock = createMockModel({
		handler: async context => {
			report({ event: "request", carries: JSON.stringify(context.messages).includes(words) });
			return { content: ["done"] };
		},
	});
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			convertToLlm,
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
		modelRegistry: new ModelRegistry(auth, path.join(cwd, "models.yml")),
	});

	const send = (kind: RowKind, text: string): void => {
		words = text;
		const message = { customType: "card", content: text, display: true };
		if (PLAIN_CONTROL) {
			if (kind === "entry") manager.appendCustomEntry("effect", { text });
			else void session.sendCustomMessage(message, { triggerTurn: true });
			receive(Promise.resolve({ entryId: "unconfirmed" }));
			return;
		}
		const binding = manager.getJournalBinding();
		receive(
			kind === "entry"
				? manager.appendEntryConfirmed(binding, "effect", { text })
				: session.sendCustomMessageConfirmed(message, { binding, triggerTurn: true }).durable,
		);
	};

	let beside: SessionManager | undefined;
	if (config.seed) await manager.appendEntryConfirmed(manager.getJournalBinding(), "seed");
	report({ event: "ready", file: manager.getSessionFile()!, sessionId: manager.getSessionId() });

	for await (const line of console) {
		// The end of stdin gives an empty last line.
		if (!line) continue;
		const command = JSON.parse(line) as SessionCommand;
		if (command.op === "send") send(command.kind, command.text);
		else if (command.op === "beside") {
			beside ??= SessionManager.create(cwd, path.join(sessionDir, "beside"), storage);
			await beside.ensureOnDisk();
			beside.appendCustomEntry("effect", { text: command.text });
		} else if (command.op === "confirm") {
			receive(manager.confirmEntry(manager.getEntryReference(manager.getJournalBinding(), command.entryId)));
		} else {
			const found = manager.getEntries().filter(entry => JSON.stringify(entry).includes(command.text));
			report({ event: "found", entryIds: found.map(entry => entry.id) });
		}
	}
	await session.dispose();
	await beside?.close();
	auth.close();
	await client.end();
}
