/**
 * Under SQL session storage the files of a session's tree (spilled tool output, subagent outputs, any file any writer
 * puts beside the transcript) are kept in `<table>_blobs`, each referenced from its own path in `<table>_refs`, by a
 * reconcile of the tree with the store (from the session's first write or claim, every 30 seconds while it is held, and
 * at every drain), so
 * a session resumed where its tree is gone (a new pod, a session moved off a dev box) reads them byte for byte. gc
 * keeps a file's reference while a transcript whose tree holds it is stored; a move takes them along.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ArtifactProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/artifact-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import type { ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { writeArtifact } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const ID = "01a1f400-0000-7000-8000-0000000000f1";
const SPILL = `${"a line of spilled bash output\n".repeat(2000)}the end\n`;
/** A PNG's signature, then every byte value and sequences that are not UTF-8: what a text column cannot hold. */
const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.from(Array.from({ length: 256 }, (_, index) => index)),
	Buffer.from([0xc3, 0x28, 0xa0, 0xa1, 0xe2, 0x28, 0xa1, 0xf0, 0x28, 0x8c, 0xbc, 0x00, 0x00, 0xff, 0xfe]),
]);

function sha256(data: Uint8Array | string): string {
	return new Bun.SHA256().update(data).digest("hex");
}

function assistant(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: 2,
	};
}

/** Store `data` as the file at `file` the way `theorem-session launch --move` does: a blob row and a reference row. */
async function storeAsMoved(db: LeaseDb, file: string, data: Buffer, createdMs = Date.now()): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5) ` +
			"ON CONFLICT (sha256) DO NOTHING",
		[sha256(data), data, data.byteLength, null, createdMs],
	);
	await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [file, sha256(data)]);
}

/** A moved session's transcript row, as the move writes it, in the pod's session directory. */
async function movedTranscript(
	db: LeaseDb,
	name = `2026-12-18T00-00-00-000Z_${ID}.jsonl`,
	text = "moved here",
): Promise<string> {
	const file = db.dir.join("sessions", "--work--", name);
	const storage = await db.open();
	await storage.writeText(file, transcript(ID, text));
	await storage.drain();
	return file;
}

function artifactContext(manager: SessionManager): ResolveContext {
	return { localProtocolOptions: { getArtifactsDir: () => manager.getArtifactsDir() } };
}

async function refRows(db: LeaseDb, under = ""): Promise<string[]> {
	return (await db.sql(`SELECT path FROM ${db.table}_refs`))
		.map(row => String(row.path))
		.filter(file => file.startsWith(under))
		.sort();
}

async function blobHashes(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs ORDER BY sha256`)).map(row => String(row.sha256));
}

/** A persisted session with one exchange, so its transcript row exists. */
async function persistedSession(db: LeaseDb) {
	const sessionDir = db.dir.join("sessions");
	const manager = SessionManager.create(db.dir.join("project"), sessionDir, await db.open());
	manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	manager.appendMessage(assistant("ran it"));
	await manager.flush();
	const sessionFile = manager.getSessionFile() ?? "";
	return { manager, sessionDir, sessionFile, tree: sessionFile.slice(0, -".jsonl".length) };
}

/** Make every DELETE on the reference table fail until the returned undo runs, as a transient database error would. */
async function failRefDeletes(db: LeaseDb): Promise<() => Promise<void>> {
	if (db.adapter === "sqlite") {
		await db.sql(
			`CREATE TRIGGER ${db.table}_fail BEFORE DELETE ON ${db.table}_refs BEGIN SELECT RAISE(ABORT, 'injected'); END`,
		);
		return async () => {
			await db.sql(`DROP TRIGGER ${db.table}_fail`);
		};
	}
	await db.sql(
		`CREATE FUNCTION ${db.table}_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`,
	);
	await db.sql(
		`CREATE TRIGGER ${db.table}_fail BEFORE DELETE ON ${db.table}_refs FOR EACH ROW EXECUTE FUNCTION ${db.table}_fail()`,
	);
	return async () => {
		await db.sql(`DROP TRIGGER ${db.table}_fail ON ${db.table}_refs`);
		await db.sql(`DROP FUNCTION ${db.table}_fail()`);
	};
}

describe("a session's tree files in the SQL session storage", () => {
	const originalAgentDir = getAgentDir();
	let agentDir: TempDir | undefined;

	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-sql-tree-files-agent-");
		setAgentDir(agentDir.path());
	});

	afterEach(() => {
		setAgentDir(originalAgentDir);
		agentDir?.removeSync();
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		describe.skipIf(!url)(adapter, () => {
			it("keeps every file any writer puts in the tree, and gives them back byte for byte where the tree is gone", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, sessionDir, sessionFile, tree } = await persistedSession(db);
				const id = await manager.saveArtifact(SPILL, "bash");
				manager.appendMessage(assistant(`Full output: artifact://${id}`));
				// Writers omp names nowhere: a tool writing beside the transcript, a binary file among them.
				await fsp.mkdir(path.join(tree, "shots"), { recursive: true });
				await fsp.writeFile(path.join(tree, "shots", "screen.png"), PNG);
				await fsp.writeFile(path.join(tree, "handoff-2026-12-18.md"), "# handoff\n");
				// Scratch, a staged write and a lock file stay out; a spill directly in the scratch is kept.
				await fsp.mkdir(path.join(tree, "local", "deep"), { recursive: true });
				await fsp.writeFile(path.join(tree, "local", "7.log"), "a spill under local\n");
				await fsp.writeFile(path.join(tree, "local", "notes.txt"), "scratch\n");
				await fsp.writeFile(path.join(tree, "local", "deep", "8.log"), "nested scratch\n");
				await fsp.writeFile(path.join(tree, `9.bash.log.tmp-${crypto.randomUUID()}`), "staged\n");
				await fsp.writeFile(path.join(tree, ".0.bash.log.lock.os"), "lock");
				await manager.flush();
				await manager.close();
				expect(await refRows(db, `${tree}${path.sep}`)).toEqual(
					[`${id}.bash.log`, "handoff-2026-12-18.md", "local/7.log", "shots/screen.png"].map(rel =>
						path.join(tree, rel),
					),
				);
				// The pod that wrote it is gone, and its disk with it.
				await fsp.rm(tree, { recursive: true, force: true });

				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(Buffer.compare(await fsp.readFile(path.join(tree, "shots", "screen.png")), PNG)).toBe(0);
				expect(await Bun.file(path.join(tree, "handoff-2026-12-18.md")).text()).toBe("# handoff\n");
				expect(await Bun.file(path.join(tree, "local", "7.log")).text()).toBe("a spill under local\n");
				expect(await Bun.file(path.join(tree, "local", "notes.txt")).exists()).toBe(false);
				const resource = await new ArtifactProtocolHandler().resolve(
					parseInternalUrl(`artifact://${id}`),
					artifactContext(resumed),
				);
				expect(resource.content).toBe(SPILL);
				// The next spill does not take the id the transcript already links.
				expect(await resumed.saveArtifact("next", "bash")).toBe(String(Number(id) + 1));
				await resumed.close();
			});

			it("brings back no file that was deleted after the store got it", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, sessionDir, sessionFile, tree } = await persistedSession(db);
				const sidecar = path.join(tree, "0-Worker.json");
				await writeArtifact(sidecar, '{"answer":"turn 1"}');
				await writeArtifact(path.join(tree, "0-Worker.md"), "turn 1");
				await manager.flush();
				expect(await refRows(db, `${tree}${path.sep}`)).toEqual([
					path.join(tree, "0-Worker.json"),
					path.join(tree, "0-Worker.md"),
				]);
				// The executor removes a stale sidecar with a plain rm, as task/executor.ts does.
				await fsp.rm(sidecar);
				await writeArtifact(path.join(tree, "0-Worker.md"), "turn 2");
				await manager.flush();
				await manager.close();
				await fsp.rm(tree, { recursive: true, force: true });

				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(await Bun.file(sidecar).exists()).toBe(false);
				expect(await Bun.file(path.join(tree, "0-Worker.md")).text()).toBe("turn 2");
				await resumed.close();
			});

			it("lists the tree at most once per 30 seconds under a burst of transcript writes, and stores every file at drain", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const sessionFile = db.dir.join("sessions", "--work--", `2026-12-18T00-00-00-000Z_${ID}.jsonl`);
				const tree = sessionFile.slice(0, -".jsonl".length);
				await fsp.mkdir(tree, { recursive: true });
				await fsp.writeFile(path.join(tree, "0.bash.log"), "first\n");
				await storage.writeText(sessionFile, transcript(ID, "write 0"));
				// The first write's reconcile runs at once.
				for (let waited = 0; (await refRows(db, `${tree}${path.sep}`)).length === 0; waited += 50) {
					if (waited > 5_000) throw new Error("the first transcript write stored no file of its tree");
					await Bun.sleep(50);
				}
				for (let index = 1; index <= 20; index++) {
					await fsp.writeFile(path.join(tree, `${index}.bash.log`), `spill ${index}\n`);
					await storage.writeText(sessionFile, transcript(ID, `write ${index}`));
				}
				await Bun.sleep(500);
				// No reconcile ran during the burst: the files it added are not stored yet.
				expect(await refRows(db, `${tree}${path.sep}`)).toEqual([path.join(tree, "0.bash.log")]);
				await storage.drain(sessionFile);
				expect((await refRows(db, `${tree}${path.sep}`)).length).toBe(21);
			}, 30_000);

			it("restores every file it can when the disk refuses one", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionFile = await movedTranscript(db);
				const tree = sessionFile.slice(0, -".jsonl".length);
				for (let index = 0; index < 5; index++) {
					await storeAsMoved(db, path.join(tree, `${index}.bash.log`), Buffer.from(`spill ${index}\n`));
				}
				// A file and a directory of one name: the disk takes one of them.
				await storeAsMoved(db, path.join(tree, "x.log"), Buffer.from("a file\n"));
				await storeAsMoved(db, path.join(tree, "x.log", "y.log"), Buffer.from("under a file\n"));

				const resumed = await SessionManager.open(sessionFile, db.dir.join("sessions"), await db.open());
				for (let index = 0; index < 5; index++) {
					expect(await Bun.file(path.join(tree, `${index}.bash.log`)).text()).toBe(`spill ${index}\n`);
				}
				await resumed.close();
			});

			it("restores no file whose stored bytes do not hash to its reference, and keeps a local change on reopen", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionFile = await movedTranscript(db);
				const tree = sessionFile.slice(0, -".jsonl".length);
				await storeAsMoved(db, path.join(tree, "0.bash.log"), Buffer.from(SPILL));
				await db.sql(`UPDATE ${db.table}_blobs SET content = @1 WHERE sha256 = @2`, [
					Buffer.from(SPILL.replace("the end", "THE END")),
					sha256(SPILL),
				]);
				await storeAsMoved(db, path.join(tree, "1.bash.log"), Buffer.from("stored\n"));

				const resumed = await SessionManager.open(sessionFile, db.dir.join("sessions"), await db.open());
				expect(await Bun.file(path.join(tree, "0.bash.log")).exists()).toBe(false);
				expect(await Bun.file(path.join(tree, "1.bash.log")).text()).toBe("stored\n");
				await resumed.close();

				await Bun.write(path.join(tree, "1.bash.log"), "written here\n");
				await storeAsMoved(db, path.join(tree, "2.bash.log"), Buffer.from("stored later\n"));
				const again = await SessionManager.open(sessionFile, db.dir.join("sessions"), await db.open());
				await again.flush();
				// The local change stays and is stored; a file stored elsewhere since comes in.
				expect(await Bun.file(path.join(tree, "1.bash.log")).text()).toBe("written here\n");
				expect(await Bun.file(path.join(tree, "2.bash.log")).text()).toBe("stored later\n");
				const rows = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [
					path.join(tree, "1.bash.log"),
				]);
				expect(rows.map(row => String(row.sha256))).toEqual([sha256("written here\n")]);
				await again.close();
			});

			it("keeps, in omp gc, the files of a stored session, and drops them once the session is deleted", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionFile = await movedTranscript(db);
				const tree = sessionFile.slice(0, -".jsonl".length);
				const old = Date.now() - 3 * 86_400_000;
				await storeAsMoved(db, path.join(tree, "0.bash.log"), Buffer.from(SPILL), old);
				await storeAsMoved(db, path.join(tree, "shots", "screen.png"), PNG, old);
				// An image reference of a subagent transcript that is gone is no tree file: it goes.
				await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [
					path.join(tree, "0-Worker.jsonl"),
					sha256(PNG),
				]);
				const storage = await db.open();
				const before = Date.now() - 60_000;

				await storage.blobTier.sweep(new Set(), before, true);
				expect(await refRows(db)).toEqual([path.join(tree, "0.bash.log"), path.join(tree, "shots", "screen.png")]);

				await storage.deleteSessionWithArtifacts(sessionFile);
				const swept = await storage.blobTier.sweep(new Set(), before, true);
				expect(swept.deleted).toBe(2);
				expect(await refRows(db)).toEqual([]);
				expect(await blobHashes(db)).toEqual([]);
			});

			it("moves a session's tree file references with its transcript", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionFile = await movedTranscript(db);
				const tree = sessionFile.slice(0, -".jsonl".length);
				await storeAsMoved(db, path.join(tree, "0.bash.log"), Buffer.from(SPILL));
				const destination = db.dir.join("sessions", "--elsewhere--", path.basename(sessionFile));
				const storage = await db.open();

				await storage.rename(sessionFile, destination);
				const moved = destination.slice(0, -".jsonl".length);
				expect(await refRows(db)).toEqual([path.join(moved, "0.bash.log")]);
				await storage.blobTier.sweep(new Set(), Date.now() + 60_000, true);
				expect(await refRows(db)).toEqual([path.join(moved, "0.bash.log")]);
			});

			it("keeps a subagent transcript's image when its session moves, root first as a session move goes", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const root = db.dir.join("sessions", "--work--", `2026-12-18T00-00-00-000Z_${ID}.jsonl`);
				const sub = path.join(root.slice(0, -".jsonl".length), "0-Worker.jsonl");
				await db.sql(
					`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
					[sha256(PNG), PNG, PNG.byteLength, "image/png", Date.now() - 3 * 86_400_000],
				);
				await storage.writeText(root, transcript(ID, "root"));
				await storage.writeText(sub, transcript(ID, `look: blob:sha256:${sha256(PNG)}`));
				await storage.drain();
				const dstRoot = db.dir.join("sessions", "--elsewhere--", path.basename(root));
				const dstSub = path.join(dstRoot.slice(0, -".jsonl".length), "0-Worker.jsonl");

				// SessionManager.moveTo's order: the session file, then each transcript under its tree.
				await storage.renameNoReplace?.(root, dstRoot);
				await storage.renameNoReplace?.(sub, dstSub);
				expect(await refRows(db)).toEqual([dstSub]);
				expect(await blobHashes(db)).toEqual([sha256(PNG)]);
			}, 60_000);

			it("drops the reference of a deleted file even when the first drop failed, and restores no deleted file", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, sessionDir, sessionFile, tree } = await persistedSession(db);
				const sidecar = path.join(tree, "0-Worker.json");
				await writeArtifact(sidecar, '{"answer":"turn 1"}');
				await manager.flush();
				expect(await refRows(db, `${tree}${path.sep}`)).toEqual([sidecar]);
				const heal = await failRefDeletes(db);
				await fsp.rm(sidecar);
				// This reconcile's drop fails: the next one drops it again.
				await manager.flush();
				await heal();
				await manager.flush();
				await manager.close();
				expect(await refRows(db, `${tree}${path.sep}`)).toEqual([]);
				await fsp.rm(tree, { recursive: true, force: true });

				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(await Bun.file(sidecar).exists()).toBe(false);
				await resumed.close();
			}, 60_000);

			it("keeps new artifact ids distinct past a huge artifact link in the transcript", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, sessionDir, sessionFile } = await persistedSession(db);
				manager.appendMessage(
					assistant(`a fetched page said: artifact://99999999999999999 and artifact://${"9".repeat(22)}`),
				);
				manager.appendMessage(assistant("Full output: artifact://41"));
				await manager.flush();
				await manager.close();

				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(await resumed.saveArtifact("first", "bash")).toBe("42");
				expect(await resumed.saveArtifact("second", "bash")).toBe("43");
				await resumed.close();
			}, 60_000);

			it("keeps new artifact ids past a linked file the store never got on every open, the tree on disk too", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// The transcript links artifact://1, whose file the store never got (written just before a kill).
				const sessionFile = await movedTranscript(db, undefined, "outputs: artifact://0 and artifact://1");
				const tree = sessionFile.slice(0, -".jsonl".length);
				await storeAsMoved(db, path.join(tree, "0.bash.log"), Buffer.from(SPILL));
				const sessionDir = db.dir.join("sessions");
				const first = await SessionManager.open(sessionFile, sessionDir, await db.open());
				await first.close();
				// The tree is on disk now: the next open restores nothing.
				const second = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(await second.saveArtifact("new output", "bash")).toBe("2");
				await second.close();
			}, 60_000);

			it("stores a file a resumed session saves before its next transcript line", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, sessionDir, sessionFile, tree } = await persistedSession(db);
				await manager.close();
				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				const id = await resumed.saveArtifact(SPILL, "bash");
				await resumed.flush();
				await resumed.close();
				expect(await refRows(db, `${tree}${path.sep}`)).toEqual([path.join(tree, `${id}.bash.log`)]);
			}, 60_000);

			it("leaves one version of a file when a session moves to a key whose deleted session left references", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const sessions = db.dir.join("sessions", "--work--");
				const old = path.join(sessions, "2026-12-17T00-00-00-000Z_01a1f400-0000-7000-8000-0000000000f2.jsonl");
				await storage.writeText(old, transcript("01a1f400-0000-7000-8000-0000000000f2", "the old session"));
				await storeAsMoved(db, path.join(old.slice(0, -".jsonl".length), "0.bash.log"), Buffer.from("old bytes\n"));
				// A delete leaves its tree files' references to gc's sweep.
				await storage.deleteSessionWithArtifacts(old);
				const src = path.join(sessions, `2026-12-18T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(src, transcript(ID, "moved here"));
				await storeAsMoved(db, path.join(src.slice(0, -".jsonl".length), "0.bash.log"), Buffer.from("new bytes\n"));

				expect(storage.renameNoReplace).toBeDefined();
				await storage.renameNoReplace?.(src, old);
				const moved = path.join(old.slice(0, -".jsonl".length), "0.bash.log");
				const rows = await db.sql(`SELECT path, sha256 FROM ${db.table}_refs WHERE path = @1`, [moved]);
				expect(rows.map(row => String(row.sha256))).toEqual([sha256("new bytes\n")]);
			}, 60_000);

			it("lets a second store on the same machine neither revert a writer's unsynced files nor bring back deleted ones", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, sessionDir, sessionFile, tree } = await persistedSession(db);
				const md = path.join(tree, "0-Worker.md");
				const json = path.join(tree, "0-Worker.json");
				await writeArtifact(md, "turn 1");
				await writeArtifact(json, "{}");
				await manager.flush();
				await writeArtifact(md, "turn 2");
				await fsp.rm(json);
				// Another store opens the session on this machine (a picker, a second omp) before the writer syncs.
				const second = await SessionManager.open(sessionFile, sessionDir, await db.open());
				await second.flush();
				await second.close();
				await manager.flush();
				expect(await Bun.file(md).text()).toBe("turn 2");
				expect(await Bun.file(json).exists()).toBe(false);
				expect(await refRows(db, `${tree}${path.sep}`)).toEqual([md]);
				const rows = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [md]);
				expect(rows.map(row => String(row.sha256))).toEqual([sha256("turn 2")]);
				await manager.close();
			}, 60_000);

			it("keeps the newer local file when the reconcile at close failed", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, sessionDir, sessionFile, tree } = await persistedSession(db);
				const md = path.join(tree, "0-Worker.md");
				await writeArtifact(md, "turn 1");
				await manager.flush();
				const heal = await failRefDeletes(db);
				await writeArtifact(md, "turn 2");
				await manager.flush();
				await manager.close();
				await heal();
				const reopened = await SessionManager.open(sessionFile, sessionDir, await db.open());
				await reopened.flush();
				expect(await Bun.file(md).text()).toBe("turn 2");
				const rows = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [md]);
				expect(rows.map(row => String(row.sha256))).toEqual([sha256("turn 2")]);
				await reopened.close();
			}, 60_000);

			it("keeps a subagent's stored files when its session moves, root first as a session move goes", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const root = db.dir.join("sessions", "--work--", `2026-12-18T00-00-00-000Z_${ID}.jsonl`);
				const sub = path.join(root.slice(0, -".jsonl".length), "0-Worker.jsonl");
				await storage.writeText(root, transcript(ID, "root"));
				await storage.writeText(sub, transcript("01a1f400-0000-7000-8000-0000000000f3", "sub"));
				await storeAsMoved(
					db,
					path.join(root.slice(0, -".jsonl".length), "0-Worker", "3.bash.log"),
					Buffer.from(SPILL),
				);
				const dstRoot = db.dir.join("sessions", "--elsewhere--", path.basename(root));
				const dstSub = path.join(dstRoot.slice(0, -".jsonl".length), "0-Worker.jsonl");

				expect(storage.renameNoReplace).toBeDefined();
				await storage.renameNoReplace?.(root, dstRoot);
				await storage.renameNoReplace?.(sub, dstSub);
				expect(await refRows(db)).toEqual([
					path.join(dstRoot.slice(0, -".jsonl".length), "0-Worker", "3.bash.log"),
				]);
				expect(await blobHashes(db)).toEqual([sha256(SPILL)]);
			}, 60_000);

			it("restores the stored files into a tree on disk that holds only scratch", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionFile = await movedTranscript(db);
				const tree = sessionFile.slice(0, -".jsonl".length);
				await storeAsMoved(db, path.join(tree, "0.bash.log"), Buffer.from(SPILL));
				await fsp.mkdir(path.join(tree, "local"), { recursive: true });
				await fsp.writeFile(path.join(tree, "local", "notes.txt"), "scratch\n");
				const resumed = await SessionManager.open(sessionFile, db.dir.join("sessions"), await db.open());
				await resumed.flush();
				expect(await Bun.file(path.join(tree, "0.bash.log")).text()).toBe(SPILL);
				await resumed.close();
			}, 60_000);

			it("gives a session back to a machine with an older copy of its tree at the versions it last stored", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, sessionDir, sessionFile, tree } = await persistedSession(db);
				const worker0 = path.join(tree, "0-Worker.md");
				const worker1 = path.join(tree, "1-Worker.md");
				await writeArtifact(worker0, "turn 1");
				await manager.flush();
				await manager.close();
				// Machine A keeps its copy of the tree; the session moves to machine B, which has none.
				const copyOnA = `${tree}.on-a`;
				await fsp.cp(tree, copyOnA, { recursive: true, preserveTimestamps: true });
				await fsp.rm(tree, { recursive: true, force: true });
				const onB = await SessionManager.open(sessionFile, sessionDir, await db.open());
				await writeArtifact(worker0, "turn 2");
				await writeArtifact(worker1, "new on B");
				await onB.flush();
				await onB.close();
				// The session comes back to machine A, whose old copy of the tree is still there.
				await fsp.rm(tree, { recursive: true, force: true });
				await fsp.cp(copyOnA, tree, { recursive: true, preserveTimestamps: true });

				const onA = await SessionManager.open(sessionFile, sessionDir, await db.open());
				await onA.flush();
				expect(await Bun.file(worker0).text()).toBe("turn 2");
				expect(await Bun.file(worker1).text()).toBe("new on B");
				const rows = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [worker0]);
				expect(rows.map(row => String(row.sha256))).toEqual([sha256("turn 2")]);
				await onA.close();
			}, 60_000);

			it("stores within 30 seconds a file no transcript write follows", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, tree } = await persistedSession(db);
				await Bun.sleep(1_000);
				// As /annotate's draft store saves a draft when its overlay closes: no transcript write follows.
				const draft = path.join(tree, "annotation-drafts", ID, `draft-${"a".repeat(64)}.json`);
				await fsp.mkdir(path.dirname(draft), { recursive: true });
				await fsp.writeFile(draft, '{"notes":"unsent"}');
				for (let waited = 0; !(await refRows(db, `${tree}${path.sep}`)).includes(draft); waited += 500) {
					if (waited > 35_000) throw new Error("a file no transcript write follows was not stored within 35 s");
					await Bun.sleep(500);
				}
				await manager.close();
			}, 90_000);
		});
	}
});
