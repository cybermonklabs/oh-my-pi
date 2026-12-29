/**
 * A session SQL storage holds under the relative key `target.jsonl`, beside another session under the absolute key
 * that path resolves to. The store keeps the two keys apart, as `SessionManager.open` and the store's claims do: a
 * move never writes over the absolute key's session, not even with an append that lands while the move waits at its
 * rename, and once its rename has landed an append goes to the new key, never to a session another client writes at
 * the key the rename vacated; a move to a free key carries the session and its claim, and a move to the absolute key
 * itself, from the same cwd and directory, carries the session's subagent transcripts and draft to the absolute key's
 * names without renaming the one directory on disk both keys name; and a write that a lease takeover made stale is
 * refused by the claim held under the relative key. Runs against SQLite always, and against PostgreSQL
 * (`en_US.UTF-8` and `C`) and MySQL or MariaDB when `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_POSTGRES_C_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name a database. A lease takeover needs a lease row, so that case skips SQLite, whose claim
 * is an OS lock.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager, SessionMoveRefusedError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionLeaseLostError, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, STILL } from "./sql-session-lease-fixture";
import { configs, header, transcript, turn, X, Y } from "./sol8-fixture";

/** The relative key session X is stored under. */
const REL = "target.jsonl";

/**
 * A database of its own on `kind`'s server, with two stores on it that claim sessions (two lease holders, as two
 * processes are), and the process in a new directory, `here`: X stored under {@link REL}, and, unless `heldAbsolute`
 * is false, Y under `abs`, the absolute key {@link REL} resolves to there. A store that claims sessions writes no
 * id-less session it holds no claim on, so `seed` stores those sessions, and any a case adds, with a writer that
 * claims nothing (another process, an older build), and both stores read them in.
 */
async function aliasedKeys(scope: AsyncDisposableStack, kind: string, url: string, heldAbsolute = true) {
	const tmp = scope.adopt(TempDir.createSync("@sql-relative-key-"), dir => dir.remove());
	useAgentDir(scope, tmp.join("agent"));
	const cwd = process.cwd();
	scope.defer(() => process.chdir(cwd));
	process.chdir(tmp.path());
	const here = process.cwd();
	const db = scope.use(
		await openLeaseDb(kind === "postgres C" ? "postgres" : (kind as "sqlite" | "postgres" | "mysql"), url),
	);
	const storage = await db.open({ claims: true, lease: STILL });
	const other = await db.open({ claims: true, lease: STILL });
	const seeder = await db.open({ claims: false });
	const seed = async (file: string, content: string): Promise<void> => {
		await seeder.writeText(file, content);
		await seeder.drain();
		await storage.refresh();
		await other.refresh();
	};
	const abs = path.resolve(REL);
	await seed(REL, transcript(X, here));
	if (heldAbsolute) await seed(abs, transcript(Y, here));
	return { tmp, here, db, storage, other, abs, seed };
}

/** Append the user turn `text` to `file` through a writer of `storage`, as a session's writer appends. */
async function append(storage: SessionStorage, file: string, text: string): Promise<void> {
	const writer = storage.openWriter(file);
	try {
		await writer.append(turn(text));
	} finally {
		await writer.close().catch(() => undefined);
	}
}

for (const [kind, url] of configs) {
	if (kind === "file" || kind === "redis") continue;
	// If this regresses, the move takes the relative key and the absolute key it resolves to for one file: it finds
	// the session already in place, renames nothing and writes X over the session Y the absolute key holds.
	it.skipIf(!url)(
		`a move on ${kind} refuses the absolute key a relative key resolves to, which holds another session`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, db, storage, abs } = await aliasedKeys(scope, kind, url!);
			const manager = await SessionManager.open(REL, tmp.path(), storage, { suppressBreadcrumb: true });
			scope.defer(() => manager.close());
			const [relative, absolute] = [await db.row(REL), await db.row(abs)];
			const error = await manager.moveTo(tmp.join("moved"), path.dirname(abs)).then(
				() => undefined,
				(err: unknown) => err,
			);
			const actual = {
				refused: error instanceof SessionMoveRefusedError,
				file: manager.getSessionFile(),
				relative: Bun.deepEquals(await db.row(REL), relative),
				absolute: Bun.deepEquals(await db.row(abs), absolute),
			};
			console.log("RELATIVE_KEY_MOVE_REFUSED", JSON.stringify({ kind, ...actual, error: String(error) }));
			expect(actual).toEqual({ refused: true, file: REL, relative: true, absolute: true });
		},
		60_000,
	);
	// If this regresses, a session under a relative key no longer moves to a free key, or its claim stays on the key
	// it left: the move fails, its later entries miss the new key, or no other process can take it once it ends.
	it.skipIf(!url)(
		`a move on ${kind} carries a relative key's session and its claim to a free key`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, db, storage, other, abs } = await aliasedKeys(scope, kind, url!);
			const absolute = await db.row(abs);
			const manager = await SessionManager.open(REL, tmp.path(), storage, { suppressBreadcrumb: true });
			scope.defer(() => manager.close());
			await manager.moveTo(tmp.join("moved"), tmp.join("destination"));
			const moved = manager.getSessionFile() ?? "";
			manager.appendMessage({ role: "user", content: "after the move", timestamp: 2 });
			await manager.flush();
			const appended = (await db.row(moved))?.content.includes("after the move");
			await manager.close();
			const claim = await other.acquireSessionClaim?.(X, moved, { writer: true, waitMs: 1000 });
			claim?.();
			const actual = {
				id: manager.getSessionId(),
				moved,
				relative: await db.row(REL),
				appended,
				absolute: Bun.deepEquals(await db.row(abs), absolute),
				claimed: typeof claim === "function",
			};
			console.log("RELATIVE_KEY_MOVE_FREE", JSON.stringify({ kind, ...actual }));
			expect(actual).toEqual({
				id: X,
				moved: path.join(tmp.join("destination"), REL),
				relative: undefined,
				appended: true,
				absolute: true,
				claimed: true,
			});
		},
		60_000,
	);
	// If this regresses, an append and a synchronous flush that land while the move waits at its rename write the
	// session's whole body to the destination key, as if the rename had landed, though that key holds another session
	// the rename then refuses to replace: Y is overwritten by a move that was refused.
	it.skipIf(!url)(
		`a refused move on ${kind} writes what lands at its rename to the session's own key, never to the destination`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, db, storage, abs } = await aliasedKeys(scope, kind, url!);
			const manager = await SessionManager.open(REL, tmp.path(), storage, { suppressBreadcrumb: true });
			scope.defer(() => manager.close());
			const absolute = await db.row(abs);
			// Hold the move at its rename of the session, after its checks; once released, the real rename runs.
			const atRename = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			scope.defer(() => release.resolve());
			const renameNoReplace = storage.renameNoReplace.bind(storage);
			const renameSpy = spyOn(storage, "renameNoReplace").mockImplementation(async (from: string, to: string) => {
				if (from === REL) {
					atRename.resolve();
					await release.promise;
				}
				return renameNoReplace(from, to);
			});
			scope.defer(() => renameSpy.mockRestore());
			const move = manager.moveTo(tmp.join("moved"), path.dirname(abs)).then(
				() => undefined,
				(err: unknown) => err,
			);
			const held = await Promise.race([atRename.promise.then(() => true), move.then(() => false)]);
			manager.appendMessage({ role: "user", content: "during the refused move", timestamp: 2 });
			manager.flushSync();
			release.resolve();
			const error = await move;
			await manager.flush();
			const actual = {
				held,
				refused: error instanceof SessionMoveRefusedError,
				file: manager.getSessionFile(),
				kept: (await db.row(REL))?.content.includes("during the refused move"),
				absolute: Bun.deepEquals(await db.row(abs), absolute),
			};
			console.log("RELATIVE_KEY_MOVE_RACE", JSON.stringify({ kind, ...actual, error: String(error) }));
			expect(actual).toEqual({ held: true, refused: true, file: REL, kept: true, absolute: true });
		},
		60_000,
	);
	// If this regresses, an append and a synchronous flush that land once the move's rename has landed, but before the
	// move returns, go to the key the rename vacated when another client has written a session there again: the moving
	// session's whole body replaces that client's session.
	it.skipIf(!url)(
		`a landed move on ${kind} writes what lands after its rename to the new key, never to a session written at the old key`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, db, storage, other } = await aliasedKeys(scope, kind, url!, false);
			const manager = await SessionManager.open(REL, tmp.path(), storage, { suppressBreadcrumb: true });
			scope.defer(() => manager.close());
			// Hold the move once its rename of the session landed, before the move hears of it.
			const landed = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			scope.defer(() => release.resolve());
			const renameNoReplace = storage.renameNoReplace.bind(storage);
			const renameSpy = spyOn(storage, "renameNoReplace").mockImplementation(async (from: string, to: string) => {
				await renameNoReplace(from, to);
				if (from === REL) {
					landed.resolve();
					await release.promise;
				}
			});
			scope.defer(() => renameSpy.mockRestore());
			const destination = tmp.join("destination");
			const move = manager.moveTo(tmp.join("moved"), destination).then(
				() => undefined,
				(err: unknown) => err,
			);
			const held = await Promise.race([landed.promise.then(() => true), move.then(() => false)]);
			// Another client claims a session of its own at the vacated key and writes it there, and this store sees it.
			expect(typeof (await other.acquireSessionClaim?.(Y, REL))).toBe("function");
			await other.writeText(REL, transcript(Y, tmp.path()));
			await other.drain();
			await storage.refresh();
			const recreated = await db.row(REL);
			manager.appendMessage({ role: "user", content: "after the rename", timestamp: 2 });
			manager.flushSync();
			await storage.drain();
			release.resolve();
			const error = await move;
			await manager.flush();
			const moved = path.join(destination, REL);
			const actual = {
				held,
				error,
				file: manager.getSessionFile(),
				oldKey: Bun.deepEquals(await db.row(REL), recreated),
				moved: (await db.row(moved))?.content.includes("after the rename"),
			};
			console.log("RELATIVE_KEY_MOVE_LANDED", JSON.stringify({ kind, ...actual, error: String(error) }));
			expect(actual).toEqual({ held: true, error: undefined, file: moved, oldKey: true, moved: true });
		},
		60_000,
	);
	// If this regresses, a move from a relative key to the absolute key it resolves to, in the same cwd and session
	// directory, does nothing, as if the two keys were one; or it moves the session and strands its subagent
	// transcripts and draft under the relative key's names, where the session no longer finds them; or it renames the
	// one directory on disk both keys name onto itself.
	it.skipIf(!url)(
		`a move on ${kind} from a relative key to its own absolute key in the same cwd and directory carries its stored tree`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { here, db, storage, abs, seed } = await aliasedKeys(scope, kind, url!, false);
			// The absolute key's artifacts directory, which the relative key's (`target`) resolves to.
			const artifacts = abs.slice(0, -".jsonl".length);
			const subagent = header("subagent", here) + turn("subagent turn");
			const nested = header("nested", here) + turn("nested turn");
			await seed(path.join("target", "Sub.jsonl"), subagent);
			await seed(path.join("target", "Sub", "Grand.jsonl"), nested);
			await storage.drain();
			fs.mkdirSync(artifacts);
			fs.writeFileSync(path.join(artifacts, "1.bash.log"), "tool output");
			const manager = await SessionManager.open(REL, here, storage, { suppressBreadcrumb: true });
			scope.defer(() => manager.close());
			await manager.saveDraft("unsent user work");
			const renamedOnDisk: string[] = [];
			const rename = fs.promises.rename.bind(fs.promises);
			const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
				const from = source.toString();
				if (path.resolve(from) === artifacts) renamedOnDisk.push(`${from} -> ${target.toString()}`);
				await rename(source, target);
			});
			scope.defer(() => renameSpy.mockRestore());
			await manager.moveTo(here, here);
			const file = manager.getSessionFile();
			const draft = await manager.consumeDraft();
			manager.appendMessage({ role: "user", content: "after the move", timestamp: 2 });
			await manager.flush();
			await manager.saveDraft("later draft");
			await append(storage, path.join(artifacts, "Sub.jsonl"), "later subagent turn");
			await storage.drain();
			const actual = {
				file,
				draft,
				keys: (await db.paths()).sort(),
				session: (await db.row(abs))?.content.includes("after the move"),
				subagent: (await db.row(path.join(artifacts, "Sub.jsonl")))?.content,
				nested: (await db.row(path.join(artifacts, "Sub", "Grand.jsonl")))?.content,
				laterDraft: (await db.row(path.join(artifacts, "draft.txt")))?.content,
				renamedOnDisk,
				toolArtifact: fs.readFileSync(path.join(manager.getArtifactsDir() ?? "", "1.bash.log"), "utf8"),
			};
			console.log("RELATIVE_KEY_MOVE_SAME_PLACE", JSON.stringify({ kind, ...actual }));
			expect(actual).toEqual({
				file: abs,
				draft: "unsent user work",
				keys: [
					abs,
					path.join(artifacts, "Sub.jsonl"),
					path.join(artifacts, "Sub", "Grand.jsonl"),
					path.join(artifacts, "draft.txt"),
				].sort(),
				session: true,
				subagent: subagent + turn("later subagent turn"),
				nested,
				laterDraft: "later draft",
				renamedOnDisk: [],
				toolArtifact: "tool output",
			});
		},
		60_000,
	);
	if (kind === "sqlite") continue;
	// If this regresses, a write's fence looks this store's claim up under the absolute key the relative key resolves
	// to, finds none there and fences nothing: a store whose lease another process took over still writes the session.
	it.skipIf(!url)(
		`a write on ${kind} under a relative key whose lease another store took over is refused`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { db, storage, other, abs } = await aliasedKeys(scope, kind, url!);
			const absolute = await db.row(abs);
			const held = await storage.acquireSessionClaim?.(X, REL, { writer: true });
			scope.defer(() => held?.());
			await db.ageLease(X, STILL.expiryMs + 1000);
			const taken = await other.acquireSessionClaim?.(X, REL, { writer: true, waitMs: 1000 });
			scope.defer(() => taken?.());
			const stale = await append(storage, REL, "stale writer").then(
				() => undefined,
				(err: unknown) => err,
			);
			const refusal = {
				claims: [typeof held, typeof taken],
				lost: stale instanceof SessionLeaseLostError ? { path: stale.path, sessionId: stale.sessionId } : stale,
				landed: (await db.row(REL))?.content.includes("stale writer"),
			};
			console.log("RELATIVE_KEY_FENCE", JSON.stringify({ kind, ...refusal, error: String(stale) }));
			// Judged before the new holder writes: a stale write that landed fails here, not as the new holder's
			// append meeting a size the stale write changed.
			expect(refusal).toEqual({
				claims: ["function", "function"],
				lost: { path: REL, sessionId: X },
				landed: false,
			});
			await append(other, REL, "new holder");
			expect({
				appended: (await db.row(REL))?.content.includes("new holder"),
				absolute: Bun.deepEquals(await db.row(abs), absolute),
			}).toEqual({ appended: true, absolute: true });
		},
		60_000,
	);
}
