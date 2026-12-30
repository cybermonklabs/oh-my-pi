/**
 * Offline initialization (D.9): a journal link the inventory cannot follow — dangling, circular, a link to a link,
 * one removed while it is read — is reported under `blocked`, never skipped and never thrown, and a rerun on a ready
 * directory validates it (a raw journal added after ready, and a link, are reported as the first pass reports them).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	acquireOfflineMigration,
	appendOwned,
	bindWriter,
	initializeExistingDirectory,
	isRefusal,
	type NsRefusal,
	type OfflineMigration,
	releaseWriter,
	type Unknown,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { nsPath } from "../../../src/session/journal-ns/names";
import {
	decisionRecordOf,
	reserved,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

describe("journal-ns offline initialization", () => {
	let scratch: TmpDomain;
	let never: string;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
		never = path.join(scratch.root, "never");
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	function migration(): OfflineMigration {
		const held = acquireOfflineMigration();
		if (isRefusal(held)) throw new Error(JSON.stringify(held));
		cleanups.push(() => held.release());
		return held;
	}

	function releaseMigrations(): void {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	}

	function legacy(name: string, files: Record<string, string>): string {
		const dir = path.join(scratch.root, name);
		fs.mkdirSync(dir);
		for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
		return dir;
	}

	function recordText(file: string): string {
		return fs.readFileSync(decisionRecordOf(path.dirname(file), path.basename(file)).file, "utf8");
	}

	/** The race of an unlink: `link` is removed after the inventory's `lstat` saw a link and before it reads the link. */
	function unlinkAtReadlink(link: string): { readonly removed: () => boolean; readonly restore: () => void } {
		const readlinkSync = fs.readlinkSync;
		let removed = false;
		const spy = spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
			if (file === link && !removed) {
				removed = true;
				fs.unlinkSync(link);
			}
			return Reflect.apply(readlinkSync, fs, [file, ...rest]);
		}) as typeof fs.readlinkSync);
		return { removed: () => removed, restore: () => spy.mockRestore() };
	}

	it("a dangling journal link and a link to a link are reported, not silently skipped", async () => {
		const a = randomUUID();
		const dir = legacy("links", { "a.jsonl": sessionHeader(a) });
		fs.symlinkSync("missing.jsonl", path.join(dir, "dangling.jsonl"));
		fs.symlinkSync("a.jsonl", path.join(dir, "a-link.jsonl"));
		fs.symlinkSync("a-link.jsonl", path.join(dir, "chain.jsonl"));
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		expect(report.registered).toEqual([path.join(dir, "a.jsonl")]);
		// N1.1 "Record unreadable, dangling or unsupported paths separately"; N1.2 "Keep unsupported or unresolved slots
		// blocked": the report names them.
		expect(report.blocked.map(entry => entry.path)).toEqual(
			expect.arrayContaining([path.join(dir, "dangling.jsonl"), path.join(dir, "chain.jsonl")]),
		);
	});

	it("blocks a journal-kind alias that resolves to a directory", async () => {
		const id = randomUUID();
		const dir = legacy("link-to-directory", { "body.jsonl": sessionHeader(id) });
		const target = path.join(dir, "folder");
		const link = path.join(dir, "z-link.jsonl");
		fs.mkdirSync(target);
		fs.symlinkSync(target, link, "dir");
		// The link's own `stat` answers for the directory: the referent's entry is what proves it is no journal.
		expect(fs.statSync(link).isDirectory()).toBe(true);
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		expect(report.registered).toEqual([path.join(dir, "body.jsonl")]);
		expect({ state: report.state, blocked: report.blocked.map(entry => entry.path) }).toEqual({
			state: "initializing",
			blocked: [link],
		});
	});

	it("a journal-kind alias to a regular journal leaves the directory ready (control)", async () => {
		const id = randomUUID();
		const dir = legacy("link-to-file", { "body.jsonl": sessionHeader(id) });
		const link = path.join(dir, "z-link.jsonl");
		fs.symlinkSync("body.jsonl", link);
		expect(fs.statSync(link).isFile()).toBe(true);
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		expect({ state: report.state, registered: report.registered, blocked: report.blocked }).toEqual({
			state: "ready",
			registered: [path.join(dir, "body.jsonl")],
			blocked: [],
		});
	});

	it("reports a target removed between following the alias and checking the target entry", async () => {
		const id = randomUUID();
		const dir = legacy("referent-race", { "body.jsonl": sessionHeader(id) });
		const target = path.join(dir, "body.jsonl");
		const link = path.join(dir, "z-link.jsonl");
		fs.symlinkSync("body.jsonl", link);
		const stat = fs.statSync;
		let removed = false;
		const spy = spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
			const actual = Reflect.apply(stat, fs, [file, ...args]);
			if (!removed && file === link && actual?.isFile()) {
				fs.unlinkSync(target);
				removed = true;
			}
			return actual;
		}) as typeof fs.statSync);
		let report;
		try {
			report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		} finally {
			spy.mockRestore();
		}
		expect(removed).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
		expect({ state: report.state, blocked: report.blocked.map(entry => entry.path) }).toEqual({
			state: "initializing",
			blocked: [link],
		});
	});

	it("a circular journal link is reported, never thrown", async () => {
		const a = randomUUID();
		const dir = legacy("loop", { "a.jsonl": sessionHeader(a) });
		fs.symlinkSync("loop-b.jsonl", path.join(dir, "loop-a.jsonl"));
		fs.symlinkSync("loop-a.jsonl", path.join(dir, "loop-b.jsonl"));
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		// A link the inventory cannot follow keeps the directory `initializing`; the journal beside it is registered.
		expect(report.state).toBe("initializing");
		expect(report.registered).toEqual([path.join(dir, "a.jsonl")]);
		expect(report.blocked).toEqual([
			{ path: path.join(dir, "loop-a.jsonl"), reason: "the journal link cannot be followed (ELOOP)" },
			{ path: path.join(dir, "loop-b.jsonl"), reason: "the journal link cannot be followed (ELOOP)" },
		]);
	});

	it("a journal link removed between its lstat and its readlink is reported, never thrown", async () => {
		const a = randomUUID();
		const dir = legacy("vanish", { "a.jsonl": sessionHeader(a) });
		const link = path.join(dir, "b.jsonl");
		fs.symlinkSync("a.jsonl", link);
		const race = unlinkAtReadlink(link);
		try {
			const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
			// The instrument: the inventory did read that name, and the name was gone when it did.
			expect(race.removed()).toBe(true);
			expect(report.registered).toEqual([path.join(dir, "a.jsonl")]);
			expect(report.blocked).toEqual([{ path: link, reason: "a journal link removed during the inventory" }]);
		} finally {
			race.restore();
		}
	});

	it("a journal link to an uninitialized directory stays unwritable; a link to a registered journal writes it", async () => {
		const [x, real] = [randomUUID(), randomUUID()];
		const plain = legacy("plain", { "x.jsonl": sessionHeader(x) });
		const dir = legacy("aliases", { "real.jsonl": sessionHeader(real) });
		fs.symlinkSync(path.join(plain, "x.jsonl"), path.join(dir, "x.jsonl"));
		fs.symlinkSync("real.jsonl", path.join(dir, "alias.jsonl"));
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		releaseMigrations();
		expect(report.state).toBe("ready");
		const xReservation = reserved(x);
		cleanups.push(() => xReservation.release());
		const viaX = await bindWriter({
			path: path.join(dir, "x.jsonl"),
			sessionId: x,
			reservation: xReservation,
			mode: "owner",
		});
		expect(isRefusal(viaX)).toBe(true);
		expect(fs.readFileSync(path.join(plain, "x.jsonl"), "utf8")).toBe(sessionHeader(x));
		const realReservation = reserved(real);
		cleanups.push(() => realReservation.release());
		const viaAlias = ok(
			await bindWriter({
				path: path.join(dir, "alias.jsonl"),
				sessionId: real,
				reservation: realReservation,
				mode: "owner",
			}),
		);
		cleanups.push(() => releaseWriter(viaAlias));
		ok(appendOwned(viaAlias, Buffer.from(message(1))));
		expect(fs.readFileSync(path.join(dir, "real.jsonl"), "utf8")).toBe(sessionHeader(real) + message(1));
	});

	it("a crash after the first first-installation commit resumes the same inventory on the rerun", async () => {
		const [a, b] = [randomUUID(), randomUUID()];
		const texts = { "a.jsonl": sessionHeader(a) + message(1), "b.jsonl": sessionHeader(b) };
		const dir = legacy("crash", texts);
		const child = spawnNsChild(`
const migration = ns.acquireOfflineMigration();
if (ns.isRefusal(migration)) { say({ refused: migration }); process.exit(0); }
nsHooks.__setJournalNsHooksForTests({ afterDecisionCommit: () => { say("committed"); holdUntilFile(${JSON.stringify(never)}); } });
await ns.initializeExistingDirectory(${JSON.stringify(dir)}, "sessions", migration);
say("finished");`);
		expect(await child.next()).toBe("committed");
		await child.kill();
		const registry = JSON.parse(fs.readFileSync(nsPath(dir, "registry"), "utf8"));
		expect(registry.state).toBe("initializing");
		const recordA = recordText(path.join(dir, "a.jsonl"));
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		expect(report).toEqual({
			dir,
			state: "ready",
			registered: [path.join(dir, "a.jsonl"), path.join(dir, "b.jsonl")],
			blocked: [],
		});
		expect(JSON.parse(fs.readFileSync(nsPath(dir, "registry"), "utf8")).registryId).toBe(registry.registryId);
		expect(recordText(path.join(dir, "a.jsonl"))).toBe(recordA);
		expect(fs.readFileSync(path.join(dir, "a.jsonl"), "utf8")).toBe(texts["a.jsonl"]);
		expect(fs.readFileSync(path.join(dir, "b.jsonl"), "utf8")).toBe(texts["b.jsonl"]);
	});

	it("a journal that grows after its registration and before ready fails closed at its next bind", async () => {
		const a = randomUUID();
		const text = sessionHeader(a) + message(1);
		const dir = legacy("grow-late", { "a.jsonl": text });
		const file = path.join(dir, "a.jsonl");
		__setJournalNsHooksForTests({ afterDecisionCommit: () => fs.appendFileSync(file, message(2)) });
		ok(await initializeExistingDirectory(dir, "sessions", migration()));
		__setJournalNsHooksForTests(undefined);
		releaseMigrations();
		const reservation = reserved(a);
		cleanups.push(() => reservation.release());
		const bound = await bindWriter({ path: file, sessionId: a, reservation, mode: "owner" });
		if (!isRefusal(bound)) cleanups.push(() => releaseWriter(bound));
		expect(bound).toMatchObject({ kind: "needs-recovery" });
		expect(fs.readFileSync(file, "utf8")).toBe(text + message(2));
	});

	it("a rerun on a ready directory validates it: a journal outside the inventory is reported", async () => {
		const a = randomUUID();
		const dir = legacy("rerun", { "a.jsonl": sessionHeader(a) });
		expect(ok(await initializeExistingDirectory(dir, "sessions", migration())).state).toBe("ready");
		releaseMigrations();
		// A journal written later without the module (an old binary, a raw copy): W1.2 "a live journal outside the
		// completed inventory without a matching create intent, refuses mutation".
		const b = randomUUID();
		fs.writeFileSync(path.join(dir, "b.jsonl"), sessionHeader(b));
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		const named = [...report.registered, ...report.blocked.map(entry => entry.path)];
		expect(named).toContain(path.join(dir, "b.jsonl"));
	});

	for (const namePolicy of ["exact", "ascii-fold"] as const) {
		it(
			namePolicy === "ascii-fold"
				? "a rerun names why a journal whose name selects no slot under the directory's policy is blocked"
				: "control: a rerun reports the same raw journal under an exact policy as outside the inventory",
			async () => {
				const dir = legacy(`rerun-${namePolicy}`, { "a.jsonl": sessionHeader(randomUUID()) });
				expect(ok(await initializeExistingDirectory(dir, "sessions", migration())).state).toBe("ready");
				releaseMigrations();
				const registry = nsPath(dir, "registry");
				const fields = JSON.parse(fs.readFileSync(registry, "utf8"));
				fs.writeFileSync(registry, `${JSON.stringify({ ...fields, namePolicy })}\n`);
				// A DOS short-name spelling, written raw: a folding volume could alias it to another name.
				const file = path.join(dir, "b~1.jsonl");
				fs.writeFileSync(file, sessionHeader(randomUUID()));
				const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
				expect(report.blocked).toEqual([
					{
						path: file,
						reason:
							namePolicy === "ascii-fold"
								? `a journal whose name selects no slot (unsupported at ${file}: a DOS short-name spelling)`
								: "a journal outside the completed inventory",
					},
				]);
			},
		);
	}

	it("a dangling or circular journal link added after ready is reported by the rerun", async () => {
		const a = randomUUID();
		const dir = legacy("rerun-dangling", { "a.jsonl": sessionHeader(a) });
		expect(ok(await initializeExistingDirectory(dir, "sessions", migration())).state).toBe("ready");
		releaseMigrations();
		fs.symlinkSync("missing.jsonl", path.join(dir, "dangling.jsonl"));
		fs.symlinkSync("loop.jsonl", path.join(dir, "loop.jsonl"));
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		expect(report.blocked).toEqual([
			{ path: path.join(dir, "dangling.jsonl"), reason: "a dangling journal link" },
			{ path: path.join(dir, "loop.jsonl"), reason: "the journal link cannot be followed (ELOOP)" },
		]);
	});

	it("a journal link to a link added after ready is reported by the rerun", async () => {
		const a = randomUUID();
		const dir = legacy("rerun-chain", { "a.jsonl": sessionHeader(a) });
		expect(ok(await initializeExistingDirectory(dir, "sessions", migration())).state).toBe("ready");
		releaseMigrations();
		fs.symlinkSync("a.jsonl", path.join(dir, "a-link.jsonl"));
		fs.symlinkSync("a-link.jsonl", path.join(dir, "chain.jsonl"));
		const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
		// The leaf link is proved through its referent in its own directory; the chain is not proved at all.
		expect(report.blocked).toEqual([
			{ path: path.join(dir, "chain.jsonl"), reason: "a link to a link cannot be proved" },
		]);
	});

	it("a journal link removed while the rerun reads it is reported, never thrown", async () => {
		const a = randomUUID();
		const dir = legacy("rerun-vanish", { "a.jsonl": sessionHeader(a) });
		expect(ok(await initializeExistingDirectory(dir, "sessions", migration())).state).toBe("ready");
		releaseMigrations();
		const link = path.join(dir, "b.jsonl");
		fs.symlinkSync("a.jsonl", link);
		const race = unlinkAtReadlink(link);
		try {
			const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
			expect(race.removed()).toBe(true);
			expect(report.blocked).toEqual([{ path: link, reason: "a journal link removed during the inventory" }]);
		} finally {
			race.restore();
		}
	});

	// A legacy journal is opened read-only twice: for its header's session ID, then to pin it for its registration.
	for (const [open, what] of [
		[1, "its session ID"],
		[2, "its pin"],
	] as const) {
		it(`a legacy journal that cannot be opened for ${what} is blocked with the open's error`, async () => {
			const a = randomUUID();
			const dir = legacy(`unopened-${open}`, { "a.jsonl": sessionHeader(a) });
			const file = path.join(dir, "a.jsonl");
			const realOpen = fs.openSync;
			let opens = 0;
			let faults = 0;
			const spy = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
				const flags = rest[0];
				const readOnly = typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0;
				if (faults === 0 && readOnly && path.resolve(target.toString()) === file && ++opens === open) {
					faults++;
					throw Object.assign(new Error("the fixture's open failed"), { code: "EIO" });
				}
				return Reflect.apply(realOpen, fs, [target, ...rest]);
			}) as typeof fs.openSync);
			let report: Awaited<ReturnType<typeof initializeExistingDirectory>>;
			try {
				report = await initializeExistingDirectory(dir, "sessions", migration());
			} finally {
				spy.mockRestore();
			}
			expect({ faults, report }).toMatchObject({
				faults: 1,
				report: {
					state: "initializing",
					registered: [],
					blocked: [{ path: file, reason: `io at ${file}: EIO the fixture's open failed` }],
				},
			});
		});
	}
});
