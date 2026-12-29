/**
 * Offline initialization (D.9): a dangling journal link and a link to a link are reported under `blocked`, never
 * skipped, and a rerun on a ready directory validates it (a raw journal added after ready is reported).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
});
