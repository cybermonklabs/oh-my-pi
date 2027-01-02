/**
 * Child process of indeterminate-close-exit-record.test.ts: a session's close ends without knowing what its store
 * holds, the process exits, and a later process opens the session.
 *
 * Usage: bun indeterminate-close-child.ts DIR MODE STORE [DSN]
 * - MODE `other`: another program that takes no lease rewrites the stored transcript whole while the session is open,
 *   with its own change of the first turn; the session appends its last turn, and its agent session disposes. The
 *   child writes `DIR/closed.json` and exits, as `/exit` does.
 * - MODE `signal`: as `other`, but the process then stops on a SIGTERM.
 * - MODE `unkept`: as `other`, in a process that keeps no exit records (an SDK caller that never turns them on).
 * - MODE `lost`: no other writer. The session appends its last turn and stops request capture; that whole write
 *   lands, but its reply is lost and every read fails, and the close's whole write does not land: the store took
 *   everything, and the close ends without knowing it.
 * - MODE `reopen`: opens the session with exit records on and writes `DIR/reopened.json`.
 * - STORE: `sqlite` (a file in DIR), `postgres` (DSN) or `file`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { storedTranscriptChunks } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant } from "../helpers/refusing-session-stores";
import { openTestStoreClient } from "../helpers/sql-session-storage";

const [dir = "", mode = "", store = "sqlite", dsn] = process.argv.slice(2);
postmortem.installProcessHandlers();
const records = path.join(dir, "unsent-sessions");
const sessions = path.join(dir, "sessions");
const closedJson = path.join(dir, "closed.json");
const url = dsn ?? `sqlite://${path.join(dir, "sessions.db")}`;
const userTurn = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });

async function sqlStore(table: string, claims: boolean): Promise<SessionStorage> {
	const client = openTestStoreClient(url, { durable: true });
	const storage = await SqlSessionStorage.create({ client, table, leaseTable: `${table}_leases`, claims });
	await storage.refresh();
	return storage;
}

async function storedText(storage: SessionStorage, file: string): Promise<string> {
	const parts: Uint8Array[] = [];
	for await (const item of storedTranscriptChunks(file, storage)) if (item instanceof Uint8Array) parts.push(item);
	return Buffer.concat(parts).toString("utf8");
}

/** While `lost.on`: the first whole write lands and then fails as a lost reply does; later ones fail unlanded; reads fail. */
function loseReplies(storage: SessionStorage, lost: { on: boolean }): void {
	const target = storage as unknown as Record<string, unknown>;
	const lostReply = (): Error => new Error("the connection closed before the store's reply came");
	let landed = false;
	for (const name of ["writeLinesAtomic", "writeTextAtomic"]) {
		const original = target[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
		if (!original) continue;
		target[name] = async (...args: unknown[]) => {
			if (!lost.on) return original.apply(storage, args);
			if (landed) throw lostReply();
			landed = true;
			await original.apply(storage, args);
			throw lostReply();
		};
	}
	const readChunks = storage.readChunks?.bind(storage);
	if (readChunks)
		target.readChunks = (...args: Parameters<typeof readChunks>) => {
			if (lost.on) throw lostReply();
			return readChunks(...args);
		};
}

function agentSession(sessionManager: SessionManager): AgentSession {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("expected bundled model");
	const authStorage = createInMemoryAuthStorage();
	return new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
		agentId: "Main",
	});
}

if (mode === "other" || mode === "signal" || mode === "lost" || mode === "unkept") {
	if (mode !== "unkept") SessionManager.keepUnsentAtExit(records);
	const table = store === "file" ? "" : `ic_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const storage = store === "file" ? new FileSessionStorage() : await sqlStore(table, true);
	const lost = { on: false };
	if (mode === "lost") loseReplies(storage, lost);
	const manager = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
	const session = agentSession(manager);
	manager.appendMessage(userTurn("FIRST_TURN_ORIGINAL"));
	manager.appendMessage(assistant("first answer"));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile() ?? "";
	if (mode === "lost") {
		manager.appendMessage(userTurn("OWN_LAST_TURN"));
		lost.on = true;
		await manager.stopRequestCapture(manager.getSessionId(), "credential-match").catch(() => undefined);
	} else {
		// Another program that takes no lease (an older build, a store opened without claims) rewrites it whole.
		const other = store === "file" ? new FileSessionStorage() : await sqlStore(table, false);
		const text = await storedText(other, file);
		await other.writeText(file, text.replace("FIRST_TURN_ORIGINAL", "FIRST_TURN_OTHER_WRITER"));
		await other.drain(file);
		manager.appendMessage(userTurn("OWN_LAST_TURN"));
	}
	const closed = await session.dispose().then(
		() => "closed",
		(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
	);
	await Bun.write(
		closedJson,
		JSON.stringify({
			table,
			file,
			closed,
			keeps: manager.keepsUnsentEntries(),
			entries: manager.getEntries().length,
		}),
	);
	if (mode === "signal") {
		process.kill(process.pid, "SIGTERM");
		await new Promise(() => {});
	}
	await postmortem.exitAfterCleanup(0);
} else if (mode === "reopen") {
	const { table, file } = (await Bun.file(closedJson).json()) as { table: string; file: string };
	const storage = store === "file" ? new FileSessionStorage() : await sqlStore(table, true);
	SessionManager.keepUnsentAtExit(records);
	const before = fs.existsSync(records) ? fs.readdirSync(records) : [];
	const manager = await SessionManager.open(file, sessions, storage);
	const entries = JSON.stringify(manager.getEntries());
	await manager.close();
	await Bun.write(
		path.join(dir, "reopened.json"),
		JSON.stringify({
			before,
			after: fs.existsSync(records) ? fs.readdirSync(records) : [],
			stored: await storedText(storage, file),
			entries,
			stop: manager.getHeader()?.requestCaptureStop ?? null,
		}),
	);
	await postmortem.exitAfterCleanup(0);
} else {
	throw new Error(`unknown mode ${mode}`);
}
