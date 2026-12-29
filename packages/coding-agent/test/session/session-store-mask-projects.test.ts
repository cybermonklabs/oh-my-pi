/**
 * A stored session stays masked by the `secrets.yml` of every project it had in this process, not by the present one
 * alone: its live entries keep the values, and a move, a branch, a rewrite or a copy it was handed to writes them
 * again. On files and SQLite; also on PostgreSQL and MySQL where `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name a server.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createSessionWorktree } from "@oh-my-pi/pi-coding-agent/session/session-worktree";
import { setWorktreesDir, TempDir } from "@oh-my-pi/pi-utils";
import type { SQL } from "bun";
import { installFullDisk, RefusingSqlClient } from "../helpers/refusing-session-stores";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, STILL, userTurn } from "./sql-session-lease-fixture";

const VALUE = "made-up-value-9f31c7d2e5";
const LATER = "made-up-later-value-77aa01";
const MARKER = "[REDACTED:secrets.yml:project#1]";
/** Longer than the marker is than the value, so that a shorter one gives a masked line the length of the plain one. */
const LEAD = "the first question ";
const times = (text: string, part: string): number => text.split(part).length - 1;

interface Store extends AsyncDisposable {
	storage: SessionStorage;
	/** Where the store keeps its sessions. */
	root: string;
	content(file: string): Promise<string>;
	/** Has the store take no write until the function it returns is called. */
	refuse(): () => void;
}

const STORES: Array<{ name: string; missing: boolean; make(dir: TempDir): Promise<Store> }> = [
	{
		name: "files",
		missing: false,
		make: async dir => ({
			storage: new FileSessionStorage(),
			root: dir.join("agent"),
			content: file => Bun.file(file).text(),
			refuse: () => {
				const disk = installFullDisk(() => true);
				return () => {
					disk.full = false;
				};
			},
			[Symbol.asyncDispose]: async () => {
				vi.restoreAllMocks();
			},
		}),
	},
	...LEASE_BACKENDS.map(({ adapter, url }) => ({
		name: adapter,
		missing: !url,
		make: async (): Promise<Store> => {
			const db = await openLeaseDb(adapter, url ?? "");
			let link: RefusingSqlClient | undefined;
			return {
				storage: await db.open({
					lease: STILL,
					wrap: client => {
						const refusing = new RefusingSqlClient(client as InstanceType<typeof SQL>);
						link = refusing;
						return Object.assign(
							refusing,
							reserveWrapped(client, connection => ({
								unsafe: (query, values) => (refusing.refusal ? refusing : connection).unsafe(query, values),
							})),
						);
					},
				}),
				root: db.dir.path(),
				content: async file => (await db.row(file))?.content ?? "",
				refuse: () => {
					if (link) link.refusal = "connection";
					return () => {
						if (link) link.refusal = undefined;
					};
				},
				[Symbol.asyncDispose]: () => db[Symbol.asyncDispose](),
			};
		},
	})),
];

for (const { name, missing, make } of STORES) {
	describe.skipIf(missing)(`a session that had several projects (${name})`, () => {
		let dir: TempDir;
		let store: Store;
		let open: SessionManager[];
		/** The one project whose `secrets.yml` names `VALUE`, and two that name nothing. */
		let naming: string;
		let plain: string;
		let third: string;

		beforeEach(async () => {
			dir = TempDir.createSync("@omp-mask-projects-");
			store = await make(dir);
			open = [];
			[naming, plain, third] = [dir.join("naming"), dir.join("plain"), dir.join("third")];
			for (const project of [plain, third]) fs.mkdirSync(project);
			await names(VALUE);
		});
		afterEach(async () => {
			setSystemTime();
			setWorktreesDir(undefined);
			for (const manager of open) await manager.close().catch(() => undefined);
			await store[Symbol.asyncDispose]();
			dir.removeSync();
		});

		const names = (value: string) =>
			Bun.write(path.join(naming, ".omp", "secrets.yml"), `- type: plain\n  content: ${value}\n`);

		/** Binds `manager` as its session does. A process of its own has its own masker, which an agent dir of its own gives. */
		function bound(manager: SessionManager, agentDir = dir.join("agent-dir")): SessionManager {
			manager.setStoreMasking({ enabled: () => true, agentDir });
			open.push(manager);
			return manager;
		}
		const create = (cwd: string) =>
			bound(
				SessionManager.create(cwd, path.join(store.root, "sessions"), store.storage, { suppressBreadcrumb: true }),
			);
		const stored = async (manager: SessionManager) => {
			await manager.flush();
			return store.content(manager.getSessionFile() ?? "");
		};
		/** Moves the session, into a directory of sessions of its own as a project has. */
		const move = (manager: SessionManager, project: string) =>
			manager.moveTo(project, path.join(store.root, `sessions-${path.basename(project)}`));

		/** A session of the naming project, stored with its value masked. */
		async function masked(): Promise<SessionManager> {
			const manager = create(naming);
			manager.appendMessage(userTurn(`first ${VALUE}`));
			await manager.setSessionName(`about ${VALUE}`, "user");
			await manager.ensureOnDisk();
			const content = await stored(manager);
			expect([times(content, VALUE), times(content, MARKER) > 0]).toEqual([0, true]);
			return manager;
		}

		const LEAVES: Record<string, (manager: SessionManager) => Promise<unknown>> = {
			"a move": manager => move(manager, plain),
			// As `/wt` moves it: Git ignores the file, so a new worktree has none.
			"a move into a new worktree of its project": async manager => {
				const git = (...args: string[]) => {
					const user = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
					expect(Bun.spawnSync(["git", ...user, ...args], { cwd: naming }).exitCode).toBe(0);
				};
				git("init", "-q");
				await Bun.write(path.join(naming, ".gitignore"), "secrets.yml\n");
				git("add", ".");
				git("commit", "-q", "-m", "start");
				setWorktreesDir(dir.join("worktrees"));
				const settings = Settings.isolated({ "ovnfs.path": "/nonexistent/ovnfs", "worktree.clone": false });
				const worktree = await createSessionWorktree(naming, settings, "side");
				expect(fs.existsSync(path.join(worktree.path, ".omp", "secrets.yml"))).toBe(false);
				await move(manager, worktree.path);
			},
			"a move there and back": async manager => {
				await move(manager, plain);
				await move(manager, naming);
			},
			"a move over two projects": async manager => {
				await move(manager, plain);
				await move(manager, third);
			},
			"a rewrite after its directory changed in place": manager => {
				manager.setCwdWithoutRelocation(plain);
				return manager.rewriteEntries();
			},
			"a branch after its directory changed in place": async manager => {
				manager.setCwdWithoutRelocation(plain);
				manager.createBranchedSession(manager.getLeafId() ?? "");
			},
			"a fork after a move": async manager => {
				await move(manager, plain);
				await manager.fork();
			},
		};
		for (const [way, leave] of Object.entries(LEAVES)) {
			it(`stays masked after ${way}, and so does what it says then`, async () => {
				const manager = await masked();
				await leave(manager);
				manager.appendMessage(userTurn(`again ${VALUE}`));
				const content = await stored(manager);
				expect({
					value: times(content, VALUE),
					first: times(content, `"first ${MARKER}`),
					again: times(content, `"again ${MARKER}`),
					live: JSON.stringify(manager.getEntries()).includes(`first ${VALUE}`),
				}).toEqual({ value: 0, first: 1, again: 1, live: true });
			}, 30_000);
		}

		it("masks what an earlier project named, though the session had stored nothing there", async () => {
			const manager = create(naming);
			manager.appendMessage(userTurn(`first ${VALUE}`));
			await move(manager, plain);
			await manager.ensureOnDisk();
			const content = await stored(manager);
			expect([times(content, VALUE), times(content, MARKER)]).toEqual([0, 1]);
		}, 30_000);

		for (const [what, change] of [
			["names another value since", () => names(LATER)],
			["is gone since", () => fs.promises.rm(path.join(naming, ".omp"), { recursive: true })],
		] as const) {
			it(`stays masked where the earlier project's file ${what}`, async () => {
				const manager = await masked();
				await move(manager, plain);
				await change();
				// Past the minute for which a masker trusts what it read.
				setSystemTime(new Date(Date.now() + 61_000));
				manager.appendMessage(userTurn(`then ${LATER}`));
				await manager.rewriteEntries();
				const content = await stored(manager);
				expect({
					value: times(content, VALUE),
					first: times(content, `"first ${MARKER}`),
					later: times(content, LATER),
				}).toEqual({ value: 0, first: 1, later: what === "names another value since" ? 0 : 1 });
			}, 30_000);
		}

		it("has nothing to bring back in the next process, which loads the marker", async () => {
			const manager = await masked();
			await move(manager, plain);
			const file = manager.getSessionFile() ?? "";
			await manager.close();
			const next = bound(
				await SessionManager.open(file, path.dirname(file), store.storage, { suppressBreadcrumb: true }),
				dir.join("agent-dir-of-the-next-process"),
			);
			await next.rewriteEntries();
			const content = await stored(next);
			expect({
				value: times(content, VALUE),
				first: times(content, `"first ${MARKER}`),
				live: JSON.stringify(next.getEntries()).includes(VALUE),
			}).toEqual({ value: 0, first: 1, live: false });
		}, 30_000);

		it("leaves another session alone, whose projects do not name the value", async () => {
			const manager = await masked();
			await move(manager, plain);
			await manager.newSession();
			manager.appendMessage(userTurn(`other ${VALUE}`));
			await manager.ensureOnDisk();
			expect(times(await stored(manager), `"other ${VALUE}`)).toBe(1);
		}, 30_000);

		/** A session that ran in the plain project, its copy with a command still running, and the host back in the naming one. */
		async function copied() {
			const host = create(naming);
			host.setCwdWithoutRelocation(plain);
			const first = host.appendMessage(userTurn(`${LEAD}${VALUE}`));
			await host.ensureOnDisk();
			const before = await stored(host);
			const file = host.getSessionFile() ?? "";
			const copy = host.cloneCurrentSession();
			open.push(copy);
			await host.newSession();
			await host.setSessionFile(file);
			expect(host.getCwd()).toBe(naming);
			const save = () => {
				copy.appendMessage({
					role: "bashExecution",
					command: "sleep 60",
					output: `the output ${VALUE}`,
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 1,
				});
				return copy.close();
			};
			return { host, copy, file, first, before, save };
		}

		it("stays masked when a command's output is saved late, after the host came back from another project", async () => {
			const { host, file, before, save } = await copied();
			await host.rewriteEntries();
			host.appendMessage(userTurn("the host goes on"));
			const masked = await stored(host);
			await host.newSession();
			await save();
			const content = await store.content(file);
			expect({
				value: [before, masked, content].map(text => times(text, VALUE)),
				output: times(content, `"the output ${MARKER}`),
			}).toEqual({ value: [1, 0, 0], output: 1 });
		}, 30_000);

		it("stays masked when a held copy sends its transcript over a file of the same length", async () => {
			const { host, copy, first, file, before, save } = await copied();
			const accept = store.refuse();
			await expect(save()).rejects.toThrow();
			expect(copy.holdsTranscript()).toBe(true);
			accept();
			host.updateEntryBody(first, entry => {
				if (entry.type !== "message" || entry.message.role !== "user") return;
				entry.message.content = `${LEAD.slice(0, LEAD.length + VALUE.length - MARKER.length)}${VALUE}`;
			});
			await host.rewriteEntries();
			const masked = await stored(host);
			await host.close();
			expect({
				length: masked.length - before.length,
				value: [before, masked, await store.content(file)].map(text => times(text, VALUE)),
			}).toEqual({ length: 0, value: [1, 0, 0] });
		}, 30_000);
	});
}
