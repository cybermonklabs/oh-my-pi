/**
 * A store that goes away between a park's check and the close of the parked subagent's session: the close fails, and the
 * session's manager keeps what it could not write, with its claim, until the store takes writes again
 * (`SessionManager.holdsTranscript`). A message that revives the subagent then opens the transcript in the same process.
 * The open sends what the closed manager holds first, so the subagent goes on in its own file under its own id, and a
 * later process that lists the parent's subagents finds every turn there. Without that, the revived session took its own
 * process's claim for another one's: it went on in a file beside its parent, or, with no parent above it and
 * `OMP_SESSION_EXCLUSIVE=1`, ended the process.
 *
 * The transcript lies under its parent's session, whose lease it is written under, as a role's subagents do, and in a
 * plain directory, where its lease is its own. SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as path from "node:path";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";
import { RefusingLink } from "../helpers/refusing-sql-link";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { user } from "../session/resume-tail-fixture";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	openLeaseDb,
	STILL,
	transcript,
	until,
	userTurn,
} from "../session/sql-session-lease-fixture";
import { type LiveParent, openReviveEnv, type ReviveEnv, taskSpawn } from "./revive-harness";

const AGENT_ID = "ParkedInOutage";
const PARENT_ID = "01a2be0a-0000-7000-8000-000000000001";
const OTHER_ID = "01a2be0a-0000-7000-8000-000000000002";
/** Lines of 64 KiB each: 18 of them put the transcript past the 1 MiB from which an open reads from the cut. */
const BULK_LINE = "x".repeat(64 * 1024);

const LAYOUTS = ["under its parent's session", "in a plain directory"] as const;
const KINDS = ["warm", "cold"] as const;

interface Rig {
	db: LeaseDb;
	link: RefusingLink;
	storage: SqlSessionStorage;
	env: ReviveEnv;
	root: LiveParent;
	/** The parent's manager, which holds the lease its subagents are written under. */
	parent: SessionManager | undefined;
	parentFile: string;
	/** The subagent's transcript, and its session id. */
	file: string;
	sessionId: string;
	/** The closed manager, which holds what the store refused. */
	held: SessionManager;
}

/** The entries stored for `file`: their ids, how many session exits, and in how many each of `bodies` came in. */
async function storedEntries(db: LeaseDb, file: string, bodies: readonly string[] = []) {
	const lines = ((await db.row(file))?.content ?? "").split("\n").filter(line => line.trim() !== "");
	const entries = lines
		.map(line => ({ line, ...(JSON.parse(line) as { type: string; id: string; customType?: string }) }))
		.filter(entry => entry.type !== "session" && entry.type !== "title");
	return {
		ids: entries.map(entry => entry.id),
		exits: entries.filter(entry => entry.customType === SESSION_EXIT_CUSTOM_TYPE).length,
		// A message that comes while the turn of another runs is stored as a user message of that turn.
		messages: bodies.map(
			body => entries.filter(entry => /^(custom_)?message$/.test(entry.type) && entry.line.includes(body)).length,
		),
	};
}

const refOf = () => AgentRegistry.global().get(AGENT_ID);
const liveSession = (): AgentSession => localSession(refOf()?.session);
/** Whether the model context of `session` holds each of `bodies`. */
const knows = (session: AgentSession, bodies: readonly string[]): boolean =>
	bodies.every(body => session.messages.some(message => JSON.stringify(message).includes(body)));

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent parked while its store goes away (${adapter})`, () => {
		const previousStorage = defaultSessionStorage();
		const previousExclusive = process.env.OMP_SESSION_EXCLUSIVE;
		let rig: Rig | undefined;
		let exit: Mock<typeof process.exit>;

		beforeEach(() => {
			// An exclusive stop ends the process; here it only records that it would.
			exit = spyOn(process, "exit").mockImplementation((() => undefined) as never);
		});

		afterEach(async () => {
			if (rig) {
				rig.link.refusal = undefined;
				await rig.env.close();
				await rig.parent?.close().catch(() => undefined);
				setDefaultSessionStorage(previousStorage);
				await rig.db[Symbol.asyncDispose]();
			}
			rig = undefined;
			exit.mockRestore();
			restoreEnvValue("OMP_SESSION_EXCLUSIVE", previousExclusive);
		}, 60_000);

		/**
		 * A subagent whose transcript of over 1 MiB ends in a compaction with its record, parked with the store going
		 * away once the park found everything stored: its close fails, and it is parked with its last entry unsaved.
		 */
		async function parkInOutage(
			layout: (typeof LAYOUTS)[number],
			kind: (typeof KINDS)[number],
			exclusive: boolean,
		): Promise<Rig> {
			restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive ? "1" : undefined);
			const db = await openLeaseDb(adapter, url ?? "");
			const link = new RefusingLink(adapter);
			const storage = await db.open({ lease: STILL, wrap: link.wrap });
			setDefaultSessionStorage(storage);
			const env = await openReviveEnv();
			const root = env.createLiveParent();
			env.installColdReviver(root);
			const stem = path.join(env.root, "sessions", "-work-", `2026-12-29T00-00-00-000Z_${PARENT_ID}`);
			const parentFile = `${stem}.jsonl`;
			let parent: SessionManager | undefined;
			if (layout === LAYOUTS[0]) {
				await storage.writeText(parentFile, transcript(PARENT_ID, "the parent's request", env.cwd));
				parent = await SessionManager.open(parentFile, undefined, storage, { suppressBreadcrumb: true });
				await parent.claimOpenedSession();
			}
			const { sessionFile } = await env.spawn(
				taskSpawn(env, root.toolSession, AGENT_ID, {
					sessionStorage: storage,
					...(parent ? { artifactsDir: stem } : {}),
				}),
			);
			const file = parent ? path.join(stem, `${AGENT_ID}.jsonl`) : sessionFile;
			const session = liveSession();
			const manager = session.sessionManager;
			let kept = "";
			for (let line = 0; line < 18; line++) kept = manager.appendMessage(user(`${line} ${BULK_LINE}`));
			manager.appendCompaction("The bulk rows were read.", undefined, kept, 1000);
			manager.appendMessage(user("after the compaction"));
			await manager.flush();
			const writeOwed = session.writeOwedTranscript.bind(session);
			spyOn(session, "writeOwedTranscript").mockImplementation(async () => {
				await writeOwed();
				link.refusal = "down";
			});
			rig = {
				db,
				link,
				storage,
				env,
				root,
				parent,
				parentFile,
				file,
				sessionId: manager.getSessionId(),
				held: manager,
			};
			await env.park(AGENT_ID);
			expect({ status: refOf()?.status, holds: manager.holdsTranscript() }).toEqual({
				status: "parked",
				holds: true,
			});
			if (kind === "cold") env.dropWarmReviver(AGENT_ID);
			return rig;
		}

		/** A peer's message to the subagent; its receipt comes once it is delivered, before the turn it starts ends. */
		const send = (body: string) => IrcBus.global().send({ from: MAIN_AGENT_ID, to: AGENT_ID, body });

		/** The subagent is live in its own file under its own id, with each entry stored once, the messages `bodies` too. */
		async function expectWholeInItsFile(
			{ db, parentFile, parent, file, sessionId }: Rig,
			bodies: readonly string[],
			sessionExits = 1,
		) {
			const session = liveSession();
			await until(() => knows(session, bodies) && !session.isStreaming);
			await session.sessionManager.flush();
			const stored = await storedEntries(db, file, bodies);
			expect({
				file: session.sessionManager.getSessionFile(),
				id: session.sessionManager.getSessionId(),
				paths: await db.paths(),
				exitsOfTheProcess: exit.mock.calls.length,
				exits: stored.exits,
				messages: stored.messages,
				storedTwice: stored.ids.length - new Set(stored.ids).size,
				missing: session.sessionManager
					.getBranchFromCut()
					.map(entry => entry.id)
					.filter(entryId => !stored.ids.includes(entryId)),
			}).toEqual({
				file,
				id: sessionId,
				paths: parent ? [parentFile, file].sort() : [file],
				exitsOfTheProcess: 0,
				exits: sessionExits,
				messages: bodies.map(() => 1),
				storedTwice: 0,
				missing: [],
			});
		}

		it("is opened by a switch to its transcript as by a message, in its own file", async () => {
			const { db, link, storage, env, file, parentFile, sessionId } = await parkInOutage(LAYOUTS[0], "warm", true);
			const manager = SessionManager.create(env.cwd, path.join(env.root, "other"), storage, {
				suppressBreadcrumb: true,
			});
			const own = manager.getSessionFile();
			await expect(manager.setSessionFile(file)).rejects.toThrow("the store is down");
			expect(manager.getSessionFile()).toBe(own);

			link.refusal = undefined;
			await manager.setSessionFile(file);
			manager.appendMessage(userTurn("after the switch"));
			await manager.flush();
			expect({
				file: manager.getSessionFile(),
				id: manager.getSessionId(),
				paths: await db.paths(),
				exits: (await storedEntries(db, file)).exits,
				stored: (await db.row(file))?.content.includes("after the switch"),
			}).toEqual({ file, id: sessionId, paths: [parentFile, file].sort(), exits: 1, stored: true });
			await manager.close();
		}, 120_000);

		it("is not sent by an open of another session, whose key only resolves to its file", async () => {
			const { link, storage, file, held } = await parkInOutage(LAYOUTS[0], "warm", true);
			link.refusal = undefined;
			const otherKey = path.relative(process.cwd(), file);
			await storage.writeText(otherKey, transcript(OTHER_ID, "another session"));

			const other = await SessionManager.open(otherKey, undefined, storage, { suppressBreadcrumb: true });
			expect({ id: other.getSessionId(), holds: held.holdsTranscript() }).toEqual({ id: OTHER_ID, holds: true });
			await other.close();
		}, 120_000);

		for (const layout of LAYOUTS) {
			for (const exclusive of [true, false]) {
				for (const kind of KINDS) {
					describe(`${layout}, ${kind}${exclusive ? ", OMP_SESSION_EXCLUSIVE=1" : ""}`, () => {
						it("goes on in its own file once the store is back, and a new process finds every turn", async () => {
							const parked = await parkInOutage(layout, kind, exclusive);
							parked.link.refusal = undefined;

							expect(await send("after the outage")).toEqual({ to: AGENT_ID, outcome: "revived" });
							await expectWholeInItsFile(parked, ["after the outage"]);

							if (!parked.parent) return;
							await parked.env.park(AGENT_ID);
							// As a new process: no registry, no reviver, only what the store lists under the parent.
							AgentRegistry.resetGlobalForTests();
							IrcBus.resetGlobalForTests();
							parked.env.restart(parked.root);
							await registerPersistedSubagents(AgentRegistry.global(), parked.parentFile, {
								storage: parked.storage,
							});
							expect(await send("in the new process")).toEqual({ to: AGENT_ID, outcome: "revived" });
							expect(knows(liveSession(), ["after the outage"])).toBe(true);
							await expectWholeInItsFile(parked, ["after the outage", "in the new process"], 2);
						}, 120_000);

						it("stays parked while the store is away, and goes on at a later message", async () => {
							const parked = await parkInOutage(layout, kind, exclusive);

							const refused = await send("during the outage");
							expect(refused).toEqual({ to: AGENT_ID, outcome: "failed", error: expect.any(String) });
							expect({ status: refOf()?.status, exits: exit.mock.calls.length }).toEqual({
								status: "parked",
								exits: 0,
							});

							parked.link.refusal = undefined;
							expect(await send("after the outage")).toEqual({ to: AGENT_ID, outcome: "revived" });
							await expectWholeInItsFile(parked, ["after the outage"]);
						}, 120_000);

						it("is revived once by two messages at the same time", async () => {
							const parked = await parkInOutage(layout, kind, exclusive);
							parked.link.refusal = undefined;
							const builds = () => parked.env.builds.filter(build => build.options.agentId === AGENT_ID).length;
							const before = builds();

							const receipts = await Promise.all([send("the first of two"), send("the second of two")]);
							expect(receipts.map(receipt => receipt.error)).toEqual([undefined, undefined]);
							expect(builds() - before).toBe(1);
							await expectWholeInItsFile(parked, ["the first of two", "the second of two"]);
						}, 120_000);

						// On SQLite the claim is a lock the operating system holds for this process: no other one gets it.
						it.skipIf(adapter === "sqlite")(
							"writes nothing over what another process wrote that took its lease over",
							async () => {
								const parked = await parkInOutage(layout, kind, exclusive);
								const { db, link, file, parentFile, parent, sessionId } = parked;
								await db.ageLease(parent ? PARENT_ID : sessionId, STILL.expiryMs + 60_000);
								await using other = await LeaseProcess.start(
									{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
									db.dir.join("other-home"),
								);
								if (parent) {
									await other.run({
										op: "hold",
										file: parentFile,
										sessionDir: path.dirname(parentFile),
										subagent: file,
									});
									await other.run({ op: "appendSubagent", text: "written by the other process" });
								} else await other.run({ op: "hold", file, sessionDir: path.dirname(file) });
								const theirs = (await db.row(file))?.content;
								expect(theirs).toContain(parent ? "written by the other process" : "held by");
								const warned = spyOn(logger, "warn");
								link.refusal = undefined;

								expect(await send("after the outage")).toEqual({ to: AGENT_ID, outcome: "revived" });
								// The one entry of the failed close is dropped, and the log says so.
								const drops = () =>
									warned.mock.calls.filter(([message]) => message.includes("held session transcript"));
								await until(() => drops().length > 0);
								expect(drops()).toEqual([
									[
										"Dropped a held session transcript",
										{
											sessionFile: file,
											reason: "another writer changed the file",
											entries: 1,
											holder: { host: expect.any(String), pid: other.pid },
										},
									],
								]);
								const woken = liveSession();
								await until(() => knows(woken, ["after the outage"]) && !woken.isStreaming);
								// The claim still stops an exclusive process: here the subagent's own, or its parent's, whose lease it is.
								const stopped = () => (parent ?? woken.sessionManager).isExclusiveStopped();
								await until(() =>
									exclusive ? exit.mock.calls.length > 0 : woken.sessionManager.getSessionFile() !== file,
								);
								parent?.appendMessage(userTurn("the parent goes on"));
								await Promise.allSettled([woken.sessionManager.flush(), parent?.flush()]);
								expect({
									exits: exit.mock.calls,
									stopped: stopped(),
									theirs: (await db.row(file))?.content === theirs,
								}).toEqual({ exits: exclusive ? [[1]] : [], stopped: exclusive, theirs: true });
							},
							120_000,
						);
					});
				}
			}
		}
	});
}
