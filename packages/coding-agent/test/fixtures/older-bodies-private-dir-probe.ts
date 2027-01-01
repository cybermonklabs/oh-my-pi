/**
 * Child process for test/session/older-bodies-private-dir.test.ts, so the
 * warnings a cold store or a spool logs once are this process's first. Takes
 * the scenario, the directory that stands for `os.tmpdir()`, and a session
 * file whose compaction leaves entries before its cut. Resumes the session
 * twice with the older-entry store and rewrites one store's session twice
 * through the spool, once atomically and once synchronously, then prints, as
 * JSON, what each resume kept and read
 * back, the files opened under that directory, and the warnings logged
 * ({@link OlderBodiesProbeResult}). Two scenarios change what the process
 * reads as its account id: `no-account-id` reads none, as on Windows, and
 * `other-account` reads this account's id plus one, so the directories named
 * for that id, which this account made, are another account's. Any other
 * scenario names what the test put under the directory.
 */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatPersistenceNotice } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { type ColdStoreStats, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { withoutAccountId } from "../helpers/account-id";
import { StreamingMemoryBackend } from "../helpers/memory-session-backend";

/** What the probe prints: what each resume kept and read back, the rewrites stored, the files opened and the warnings logged. */
export interface OlderBodiesProbeResult {
	resumes: Array<{
		storeInMemory: boolean;
		storeBacking: ColdStoreStats["storeBacking"];
		coldEntries: number;
		readsBack: boolean;
		notices: string[];
	}>;
	rewritesStored: boolean[];
	/** The rewrites the backend took through its streamed write: a rewrite handed over as one string does not count. */
	streamed: number;
	/** Files opened in a directory under the directory standing for `os.tmpdir()`, relative to it. */
	opened: string[];
	/** Mode and owner of each file's parent when opened. */
	openedIn: Array<{ mode: number; uid: number }>;
	warnings: string[];
	/** The entries of that directory once the probe is done, sorted. */
	underTmp: string[];
}

const [scenario, tmp, file] = process.argv.slice(2);
if (!scenario || !tmp || !file) throw new Error("usage: older-bodies-private-dir-probe.ts <scenario> <tmp> <session>");
if (scenario === "no-account-id") withoutAccountId();
if (scenario === "other-account") {
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("other-account needs an account id");
	spyOn(process, "getuid").mockReturnValue(uid + 1);
}
spyOn(os, "tmpdir").mockReturnValue(tmp);
if (scenario === "exit-during-spool-open") {
	const exitAfterCreation = (dir: string): void => {
		if (!path.basename(dir).startsWith("omp-spool-")) return;
		// Model a process exit as soon as JavaScript can run again after creating the directory.
		queueMicrotask(() => {
			fs.writeSync(1, path.basename(dir));
			process.exit(0);
		});
	};
	const makeSync = fs.mkdtempSync;
	spyOn(fs, "mkdtempSync").mockImplementation(((...args: unknown[]) => {
		const dir = Reflect.apply(makeSync, fs, args) as string;
		exitAfterCreation(dir);
		return dir;
	}) as typeof fs.mkdtempSync);
	const makeAsync = fs.promises.mkdtemp;
	spyOn(fs.promises, "mkdtemp").mockImplementation((async (...args: unknown[]) => {
		const dir = (await Reflect.apply(makeAsync, fs.promises, args)) as string;
		exitAfterCreation(dir);
		return dir;
	}) as typeof fs.promises.mkdtemp);
}
const warnings: string[] = [];
spyOn(logger, "warn").mockImplementation(message => {
	warnings.push(message);
});
const opened: string[] = [];
const openedIn: OlderBodiesProbeResult["openedIn"] = [];
// A normal atomic rewrite opens its spool with `fs.open`. Fallbacks, synchronous rewrites and cold stores use `fs.openSync`.
// Count files opened under `tmp`, skipping the directories opened to check their owner and mode.
const noteOpen = (target: fs.PathLike): Error | undefined => {
	const name = path.relative(tmp, String(target));
	const dir = path.dirname(name);
	if (!String(target).startsWith(`${tmp}${path.sep}`) || dir === ".") return;
	if (scenario === "open-failure" && /^omp-(cold|spool)-\d+$/.test(dir)) {
		return Object.assign(new Error("EACCES: test refused to open a file in the usual directory"), { code: "EACCES" });
	}
	opened.push(name);
	const stat = fs.statSync(path.join(tmp, dir));
	openedIn.push({ mode: stat.mode & 0o777, uid: stat.uid });
};
const openSync = fs.openSync;
spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
	const refusal = noteOpen(target);
	if (refusal) throw refusal;
	return Reflect.apply(openSync, fs, [target, ...rest]);
}) as typeof fs.openSync);
const openAsync = fs.open;
spyOn(fs, "open").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
	const refusal = noteOpen(target);
	if (refusal) {
		const callback = rest.at(-1) as (error: Error) => void;
		queueMicrotask(() => callback(refusal));
		return;
	}
	return Reflect.apply(openAsync, fs, [target, ...rest]);
}) as typeof fs.open);

const open = (coldStore: boolean): Promise<SessionManager> =>
	SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true, coldStore });

const whole = await open(false);
const expected = JSON.stringify(whole.getEntries());
await whole.close();
const resumes: OlderBodiesProbeResult["resumes"] = [];
for (let resume = 0; resume < 2; resume++) {
	const manager = await open(true);
	const { storeInMemory, storeBacking, coldEntries } = manager.coldStoreStats();
	const notices: string[] = [];
	manager.onPersistenceNotice(notice => notices.push(formatPersistenceNotice(notice)), {
		includeArchive: true,
		includeColdStore: true,
	});
	resumes.push({
		storeInMemory,
		storeBacking,
		coldEntries,
		readsBack: JSON.stringify(manager.getEntries()) === expected,
		notices,
	});
	if (scenario !== "open-failure") await manager.close();
}

const lines = (await Bun.file(file).text()).split(/(?<=\n)/);
const backend = new StreamingMemoryBackend();
const storage = new IndexedSessionStorage(backend);
await storage.initialize();
// One rewrite through each opener: the atomic one opens its spool asynchronously, the synchronous one does not.
await storage.writeLinesAtomic("/sessions/one.jsonl", lines, { expectedSize: null });
if (scenario === "exit-during-spool-open") throw new Error("The atomic rewrite returned without opening a fresh spool");
storage.writeLinesSync("/sessions/two.jsonl", lines, { expectedSize: null });
await storage.drain();
const rewritesStored = [...backend.sessions.values()].map(text => text === lines.join(""));

const result: OlderBodiesProbeResult = {
	resumes,
	rewritesStored,
	streamed: backend.streamedBytes.length,
	opened,
	openedIn,
	warnings,
	underTmp: (await fs.promises.readdir(tmp)).sort(),
};
process.stdout.write(JSON.stringify(result));
