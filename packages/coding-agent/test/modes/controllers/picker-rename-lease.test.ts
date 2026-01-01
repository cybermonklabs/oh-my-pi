/**
 * Renaming the active session from the `/resume` picker first claims the
 * session's ownership lease, and refuses while another omp process holds it.
 * The lease belongs to the file backend: a backend with no lease (SQL) has no
 * owner to defer to, so the rename goes through even when some other holder
 * has the file lease for that id.
 */
import { SQL } from "bun";
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import * as SessionSelector from "@oh-my-pi/pi-tui/overlays/session-selector";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	transcript,
} from "../../session/sql-session-lease-fixture";

beforeAll(async () => {
	await initTheme();
});

describe("/resume picker rename lease", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	for (const kind of ["file", "sql"] as const) {
		it(`${kind === "file" ? "refuses" : "renames"} the active ${kind} session while another holder has its file lease`, async () => {
			const previous = defaultSessionStorage();
			let storage: SessionStorage = new FileSessionStorage();
			let reopen = async (): Promise<SessionStorage> => new FileSessionStorage();
			if (kind === "sql") {
				const client = new SQL("sqlite::memory:");
				storage = await SqlSessionStorage.create({ client });
				reopen = () => SqlSessionStorage.create({ client });
				cleanups.push(() => client.end());
			}
			setDefaultSessionStorage(storage);
			cleanups.push(() => setDefaultSessionStorage(previous));
			const dir = TempDir.createSync("@omp-picker-rename-lease-");
			cleanups.push(() => dir.removeSync());
			const sessionId = `rename-lease-${kind}-${crypto.randomUUID()}`;
			const sessionFile = dir.join(`${sessionId}.jsonl`);
			await storage.writeText(
				sessionFile,
				`${[
					{ type: "session", version: 3, id: sessionId, timestamp: "2026-11-02T00:00:00.000Z", cwd: dir.path() },
					{
						type: "message",
						id: "u1",
						parentId: null,
						timestamp: "2026-11-02T00:00:01.000Z",
						message: { role: "user", content: "first turn", timestamp: 1 },
					},
				]
					.map(entry => JSON.stringify(entry))
					.join("\n")}\n`,
			);
			// Held the way another live omp process holds a session it writes.
			const held = tryAcquireSessionLease(sessionId);
			if (!held) throw new Error("expected to take the session lease");
			cleanups.push(() => held.release());
			const manager = await SessionManager.open(sessionFile, dir.path(), storage);
			cleanups.push(() => manager.close());

			const session: SessionInfo = {
				path: sessionFile,
				id: sessionId,
				cwd: dir.path(),
				title: undefined,
				created: new Date("2026-11-02T00:00:00.000Z"),
				modified: new Date("2026-11-02T00:00:01.000Z"),
				messageCount: 1,
				size: 1,
				firstMessage: "first turn",
				allMessagesText: "first turn",
			};
			const listed = [session];
			vi.spyOn(SessionManager, "listForPicker").mockResolvedValue({
				sessions: listed,
				complete: Promise.resolve(listed),
			});
			let options: SessionSelector.SessionSelectorOptions<SessionInfo> | undefined;
			const OriginalSelector = SessionSelector.SessionSelectorComponent;
			vi.spyOn(SessionSelector, "SessionSelectorComponent").mockImplementation(((
				sessions: SessionInfo[],
				onSelect: (session: SessionInfo) => void,
				onCancel: () => void,
				onExit: () => void,
				selectorOptions: SessionSelector.SessionSelectorOptions<SessionInfo>,
			) => {
				options = selectorOptions;
				return new OriginalSelector<SessionInfo>(sessions, onSelect, onCancel, onExit, selectorOptions);
			}) as never);
			const ctx = {
				sessionManager: manager,
				settings: Settings.isolated(),
				showStatus: vi.fn(),
				showError: vi.fn(),
				ui: {
					requestRender: vi.fn(),
					setFocus: vi.fn(),
					terminal: { rows: 24 },
					showOverlay: vi.fn(() => ({ hide: vi.fn(), setHidden: vi.fn(), isHidden: () => false })),
				},
				editor: {},
				editorContainer: { children: [], clear: vi.fn(), addChild: vi.fn() },
			} as unknown as InteractiveModeContext;
			await new SelectorController(ctx).showSessionSelector();
			const onRename = options?.onRename;
			if (!onRename) throw new Error("the picker offered no rename");

			if (kind === "file") {
				await expect(onRename(session, "Renamed title")).rejects.toThrow("in use by another omp process");
				expect(manager.getSessionName()).toBeUndefined();
			} else {
				expect(await onRename(session, "Renamed title")).toBe("Renamed title");
				await storage.drain();
				expect(await (await reopen()).readText(sessionFile)).toContain("Renamed title");
			}
		});
	}
});

/**
 * A rename from the `/resume` picker whose claim the session store cannot take (the database ends the connection of
 * every claim write) fails with the store's refusal after the picker's own words, which the picker shows as they
 * are: the open session's rename, which claims through the storage, and another session's, through
 * `SessionManager.renameSessionTitle`.
 */
describe("/resume picker rename when the session store cannot take the claim", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	for (const { adapter, url } of ROW_LEASE_BACKENDS) {
		it.skipIf(!url)(
			`shows "Failed to rename session:" and the refusal (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// The claim's own insert; never a MySQL start-up's zero-row grants probe, which ends `WHERE 1 = 0`.
				const claimWrite = new RegExp(
					`^(?!.* WHERE 1 = 0$)(?:SET STATEMENT innodb_lock_wait_timeout = \\d+ FOR )?INSERT INTO (?:"[^"]+"\\.)?${db.leaseTable} `,
				);
				const code = adapter === "postgres" ? "ERR_POSTGRES_CONNECTION_CLOSED" : "ERR_MYSQL_CONNECTION_CLOSED";
				const closing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						if (claimWrite.test(query)) throw Object.assign(new Error("server closed the connection"), { code });
						return executor.unsafe(query, values);
					},
				});
				const storage = await db.open({
					lease: STILL,
					wrap: (client): SqlSessionStorageClient => ({
						options: client.options,
						unsafe: closing(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(closing(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, closing),
					}),
				});
				const previous = defaultSessionStorage();
				setDefaultSessionStorage(storage);
				cleanups.push(() => setDefaultSessionStorage(previous));
				const dir = TempDir.createSync("@omp-picker-rename-refused-");
				cleanups.push(() => dir.removeSync());
				const sessions = ["01a1f000-0000-7000-8000-00000000c001", "01a1f000-0000-7000-8000-00000000c002"].map(
					(id): SessionInfo => ({
						path: dir.join(`2026-11-17T00-00-00-000Z_${id}.jsonl`),
						id,
						cwd: dir.path(),
						title: undefined,
						created: new Date("2026-11-17T00:00:00.000Z"),
						modified: new Date("2026-11-17T00:00:00.000Z"),
						messageCount: 1,
						size: 1,
						firstMessage: "before",
						allMessagesText: "before",
					}),
				);
				for (const session of sessions) await storage.writeText(session.path, transcript(session.id, "before"));
				await storage.drain();
				const [open, other] = sessions;
				if (!open || !other) throw new Error("expected two sessions");
				const manager = await SessionManager.open(open.path, dir.path(), storage);
				cleanups.push(() => manager.close());
				vi.spyOn(SessionManager, "listForPicker").mockResolvedValue({
					sessions,
					complete: Promise.resolve(sessions),
				});
				let options: SessionSelector.SessionSelectorOptions<SessionInfo> | undefined;
				const OriginalSelector = SessionSelector.SessionSelectorComponent;
				vi.spyOn(SessionSelector, "SessionSelectorComponent").mockImplementation(((
					listed: SessionInfo[],
					onSelect: (session: SessionInfo) => void,
					onCancel: () => void,
					onExit: () => void,
					selectorOptions: SessionSelector.SessionSelectorOptions<SessionInfo>,
				) => {
					options = selectorOptions;
					return new OriginalSelector<SessionInfo>(listed, onSelect, onCancel, onExit, selectorOptions);
				}) as never);
				const ctx = {
					sessionManager: manager,
					settings: Settings.isolated(),
					showStatus: vi.fn(),
					showError: vi.fn(),
					ui: {
						requestRender: vi.fn(),
						setFocus: vi.fn(),
						terminal: { rows: 24 },
						showOverlay: vi.fn(() => ({ hide: vi.fn(), setHidden: vi.fn(), isHidden: () => false })),
					},
					editor: {},
					editorContainer: { children: [], clear: vi.fn(), addChild: vi.fn() },
				} as unknown as InteractiveModeContext;
				await new SelectorController(ctx).showSessionSelector();
				const onRename = options?.onRename;
				if (!onRename) throw new Error("the picker offered no rename");
				const shown = async (session: SessionInfo) =>
					onRename(session, "Renamed title").then(
						() => "renamed",
						(err: unknown) => (err instanceof Error ? err.message : String(err)),
					);
				const refusal = (id: string) =>
					`Failed to rename session: Session ${id} could not be claimed: the session database failed the claim (${code}). ` +
					"Nothing was written to the session; try again.";
				expect({
					open: await shown(open),
					other: await shown(other),
					openName: manager.getSessionName(),
					stored: [await storage.readText(open.path), await storage.readText(other.path)],
				}).toEqual({
					open: refusal(open.id),
					other: refusal(other.id),
					openName: undefined,
					stored: [transcript(open.id, "before"), transcript(other.id, "before")],
				});
			},
			60_000,
		);
	}
});
