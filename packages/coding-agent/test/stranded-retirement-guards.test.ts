/**
 * The file store's retirement of an abandoned journal ({@link FileSessionStorage.deleteSessionWithArtifactsIfContent}),
 * each guard measured where it alone protects an acknowledged line, and its put-back on a filesystem that makes no
 * hard links:
 * - G1: the retirement runs while another writer is between its identity check and its write: only the publish gate
 *   stops the retirement there.
 * - N1: the writer appends after the retirement removed its journal: only the writer's name check stops it there.
 * - L3: the put-back's link fails for another reason than a taken name (FAT, exFAT, FUSE): the transcript goes back
 *   to its own name, which is the name reported.
 * - L3b: the rename that falls back fails too: what is reported is the path that holds the transcript.
 * - L3c: a symbolic link whose target is gone is at the name when the link fails: the name is taken, so the link
 *   stays and the path reported is the tombstone's, which holds the transcript.
 */
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

/** A manager back on its first journal after a rolled-back `/new`, with the abandoned journal marked. */
async function abandoned(dir: string, storage: FileSessionStorage) {
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	if (!original) throw new Error("no original journal");
	const snapshot = manager.captureRestorableState();
	await manager.newSession();
	const candidate = manager.getSessionFile();
	if (!candidate || candidate === original) throw new Error("no abandoned journal");
	manager.appendMessage({ role: "user", content: "THE-NEW-CONVERSATION", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const wrote = fs.readFileSync(candidate, "utf8");
	manager.restoreState(snapshot);
	if (!manager.abandonedJournals().includes(candidate)) throw new Error("the rollback marked no journal");
	return { manager, candidate, wrote };
}

const PEER = "PEER-APPENDED-AND-ACKNOWLEDGED";
const PEER_LINE = `${JSON.stringify({ type: "custom", customType: "stranded-guards", data: PEER })}\n`;

/** Whether `needle` is in the journal or in any tombstone the retirement left beside it. */
function anywhere(candidate: string, needle: string): boolean {
	const dir = path.dirname(candidate);
	const base = path.basename(candidate);
	for (const name of fs.readdirSync(dir)) {
		if (name !== base && !(name.startsWith(`${base}.`) && name.endsWith(".retiring"))) continue;
		if (fs.readFileSync(path.join(dir, name), "utf8").includes(needle)) return true;
	}
	return false;
}

function tombstonesOf(candidate: string): string[] {
	const base = path.basename(candidate);
	return fs
		.readdirSync(path.dirname(candidate))
		.filter(name => name.startsWith(`${base}.`) && name.endsWith(".retiring"))
		.map(name => path.join(path.dirname(candidate), name));
}

for (const during of [false, true]) {
	it(`G1: a retirement that meets a writer between its identity check and its write loses no acknowledged line (inside the write: ${during})`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stranded-guards-g1-"));
		const storage = new FileSessionStorage();
		const { manager, candidate } = await abandoned(dir, storage);
		const writer = new FileSessionStorage().openWriter(candidate);
		const realWrite = fs.writeSync;
		let fired = 0;
		let retirement: Promise<readonly string[]> | undefined;
		const spy = vi.spyOn(fs, "writeSync").mockImplementation(((...args: unknown[]) => {
			const buf = args[1];
			if (during && fired === 0 && Buffer.isBuffer(buf) && buf.includes(PEER)) {
				fired++;
				retirement = manager.retireAbandonedJournals();
			}
			return Reflect.apply(realWrite, fs, args);
		}) as typeof fs.writeSync);
		let appended = false;
		let appendError: string | null = null;
		try {
			writer.appendSync?.(PEER_LINE);
			appended = true;
		} catch (error) {
			appendError = String(error);
		} finally {
			spy.mockRestore();
		}
		// Control: the append landed before the retirement starts.
		if (!during) retirement = manager.retireAbandonedJournals();
		const left = (await retirement) ?? [];
		await writer.close().catch(() => undefined);
		await manager.close();
		const facts = {
			during,
			fired,
			appended,
			appendError,
			reported: left.includes(candidate),
			atTheName: fs.existsSync(candidate),
			peerLineAnywhere: anywhere(candidate, PEER),
		};
		fs.rmSync(dir, { recursive: true, force: true });
		expect(
			{ reached: during ? fired === 1 : true, lostAnAcknowledgedLine: appended && !facts.peerLineAnywhere },
			JSON.stringify(facts),
		).toEqual({ reached: true, lostAnAcknowledgedLine: false });
	}, 30_000);
}

for (const replaced of [false, true]) {
	it(`N1: a writer that appends after the retirement removed its journal is told by name, or writes the new file (a new file at the name: ${replaced})`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stranded-guards-n1-"));
		const storage = new FileSessionStorage();
		const { manager, candidate } = await abandoned(dir, storage);
		const writer = new FileSessionStorage().openWriter(candidate);
		const left = await manager.retireAbandonedJournals();
		const retired = !fs.existsSync(candidate) && !left.includes(candidate);
		const replacement = `${JSON.stringify({ type: "custom", customType: "stranded-guards", data: "A-NEW-FILE-AT-THE-NAME" })}\n`;
		if (replaced) fs.writeFileSync(candidate, replacement);
		let appended = false;
		let appendError: string | null = null;
		try {
			writer.appendSync?.(PEER_LINE);
			appended = true;
		} catch (error) {
			appendError = String(error);
		}
		await writer.close().catch(() => undefined);
		await manager.close();
		const stored = fs.existsSync(candidate) ? fs.readFileSync(candidate, "utf8") : undefined;
		const facts = {
			replaced,
			retired,
			appended,
			appendError,
			stored:
				stored === undefined
					? null
					: stored === replacement + PEER_LINE
						? "replacement+peer"
						: `other(${stored.length})`,
			peerLineAnywhere: anywhere(candidate, PEER),
		};
		fs.rmSync(dir, { recursive: true, force: true });
		expect(
			{
				retired,
				lostAnAcknowledgedLine: appended && !facts.peerLineAnywhere,
				toldWithTheName: appended || appendError?.includes(path.basename(candidate)) === true,
				replacementTakesTheLine: replaced ? appended && facts.stored === "replacement+peer" : null,
			},
			JSON.stringify(facts),
		).toEqual({
			retired: true,
			lostAnAcknowledgedLine: false,
			toldWithTheName: true,
			replacementTakesTheLine: replaced ? true : null,
		});
	}, 30_000);
}

/**
 * A refused retirement's put-back on a filesystem that makes no hard links: another writer changed the journal, so
 * the retirement keeps it and puts it back; the link fails with EPERM, and with `renameFails` so does the rename.
 * With `danglingLink`, a symbolic link to a file that does not exist is made at the journal's name just before the
 * link fails.
 */
async function putBackWithoutLinks(renameFails: boolean, danglingLink = false) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stranded-guards-l3-"));
	const storage = new FileSessionStorage();
	const { manager, candidate, wrote } = await abandoned(dir, storage);
	const first = wrote.replace("THE-NEW-CONVERSATION", "PEER-FIRST-SAVE-XXXXX");
	fs.writeFileSync(candidate, first);
	const realRename = fs.renameSync;
	const realLink = fs.linkSync;
	let links = 0;
	let renames = 0;
	const isRestore = (source: unknown, target: unknown): boolean =>
		typeof source === "string" && source.endsWith(".retiring") && target === candidate;
	const refused = (call: string): NodeJS.ErrnoException =>
		Object.assign(new Error(`EPERM: operation not permitted, ${call}`), { code: "EPERM" });
	const linker = vi.spyOn(fs, "linkSync").mockImplementation(((source: fs.PathLike, target: fs.PathLike) => {
		if (isRestore(source, target)) {
			links++;
			if (danglingLink) fs.symlinkSync(path.join(dir, "no-such-target.jsonl"), candidate);
			throw refused("link");
		}
		return realLink(source, target);
	}) as typeof fs.linkSync);
	const mover = vi.spyOn(fs, "renameSync").mockImplementation(((source: fs.PathLike, target: fs.PathLike) => {
		if (isRestore(source, target)) {
			renames++;
			if (renameFails) throw refused("rename");
		}
		return realRename(source, target);
	}) as typeof fs.renameSync);
	let left: readonly string[] = [];
	try {
		left = await manager.retireAbandonedJournals();
	} finally {
		linker.mockRestore();
		mover.mockRestore();
		await manager.close();
	}
	const holds = (file: string): boolean => fs.existsSync(file) && fs.readFileSync(file, "utf8") === first;
	const facts = {
		renameFails,
		danglingLink,
		links,
		renames,
		left: left.map(file => (file === candidate ? "<journal>" : path.basename(file))),
		atTheName: holds(candidate),
		linkAtTheName: fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink() ?? false,
		tombstones: tombstonesOf(candidate).length,
		namedHoldIt: left.length > 0 && left.every(file => fs.existsSync(file)),
		firstAtANamedPath: left.some(holds),
	};
	fs.rmSync(dir, { recursive: true, force: true });
	return facts;
}

it("L3: on a filesystem without hard links, a refused retirement puts the transcript back at the name it reports", async () => {
	const facts = await putBackWithoutLinks(false);
	expect(
		{ reached: facts.links === 1, atTheName: facts.atTheName, reported: facts.left.includes("<journal>") },
		JSON.stringify(facts),
	).toEqual({ reached: true, atTheName: true, reported: true });
}, 30_000);

it("L3b: when neither a link nor a rename puts the transcript back, the path reported is the one that holds it", async () => {
	const facts = await putBackWithoutLinks(true);
	expect(
		{
			reached: facts.links === 1 && facts.renames === 1,
			namedHoldIt: facts.namedHoldIt,
			firstAtANamedPath: facts.firstAtANamedPath,
		},
		JSON.stringify(facts),
	).toEqual({ reached: true, namedHoldIt: true, firstAtANamedPath: true });
}, 30_000);

it("L3c: a dangling symbolic link at the name stays when the link fails, and the tombstone that holds the transcript is reported", async () => {
	const facts = await putBackWithoutLinks(false, true);
	expect(
		{
			reached: facts.links === 1,
			renames: facts.renames,
			linkAtTheName: facts.linkAtTheName,
			reportedTheJournal: facts.left.includes("<journal>"),
			firstAtANamedPath: facts.firstAtANamedPath,
		},
		JSON.stringify(facts),
	).toEqual({ reached: true, renames: 0, linkAtTheName: true, reportedTheJournal: false, firstAtANamedPath: true });
}, 30_000);
