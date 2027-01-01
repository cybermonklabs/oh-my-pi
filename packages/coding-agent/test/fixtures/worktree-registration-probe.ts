/**
 * Child process for test/task/isolation-worktree-registration.test.ts: runs isolated starts of one repository
 * (`ensureIsolation`, the rcopy backend) with the `git` the test put first on this process's PATH, and prints what
 * they did as one JSON line. The natives read this process's own environment, which is why this runs in a child.
 *
 * The isolated-start lock is watched, not changed: an attempt that finds it held writes `contended` in the state dir,
 * so the stand-in `git` knows that a start waits for another, and each release writes a `release-*` file holding how
 * many registrations the repository had as it let go. Each start writes `settled-<id>` once it ended.
 *
 * The `native-*` scenarios run bare rcopy starts (`isoStart`, and a `detachGitDir`) of one repository at once, for
 * the stand-in of the rows on the native registration lock. Just before it asks for a step, the probe writes
 * `requested-<name>` (or `detach-requested`) in the state dir: that stand-in holds a running add until every step named
 * in `barrier` has been asked for. Their trees are made in `iso/`, beside the state dir.
 *
 * usage: worktree-registration-probe.ts <scenario> <repo> <state dir> [id, for one and native-one]
 */
import { mock } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import * as utils from "@oh-my-pi/pi-utils";
import type { IsolationHandle } from "../../src/task/worktree";

const [scenario, repo, state, startId] = process.argv.slice(2);
if (!scenario || !repo || !state) throw new Error("usage: <scenario> <repo> <state dir> [id]");

const LOCK_NAME = "omp-isolated-start";
const tryAcquireFileLock = utils.tryAcquireFileLock;
mock.module("@oh-my-pi/pi-utils", () => ({
	...utils,
	tryAcquireFileLock: (file: string, options?: utils.TryAcquireFileLockOptions): utils.FileLockHandle | null => {
		const lock = tryAcquireFileLock(file, options);
		if (path.basename(file) !== LOCK_NAME) return lock;
		if (lock === null) {
			writeFileSync(path.join(state, "contended"), "");
			return lock;
		}
		return {
			release: () => {
				const registrations = existsSync(path.join(path.dirname(file), "worktrees"))
					? readdirSync(path.join(path.dirname(file), "worktrees")).length
					: 0;
				writeFileSync(path.join(state, `release-${crypto.randomUUID()}`), String(registrations));
				lock.release();
			},
		};
	},
}));
/** Whether a start's link to its registration, read against the worktree base's symlinked path, names none. */
let lexicalMisses: boolean | undefined;
if (scenario === "relative") {
	// Git 2.48 writes a tree's links relative to the real dirs that hold them (`worktree.useRelativePaths`), and a
	// worktree base reached through a symlink sits elsewhere than its real dir. The links of each start are rewritten
	// so once its add returned, as older git writes absolute ones.
	const isoStart = natives.isoStart;
	mock.module("@oh-my-pi/pi-natives", () => ({
		...natives,
		isoStart: async (kind: natives.IsoBackendKind, lower: string, merged: string): Promise<void> => {
			await isoStart(kind, lower, merged);
			const entry = path.join(merged, ".git");
			const admin = (await fs.readFile(entry, "utf8")).trim().slice("gitdir:".length).trim();
			const [realMerged, realAdmin] = await Promise.all([fs.realpath(merged), fs.realpath(admin)]);
			const link = path.relative(realMerged, realAdmin);
			lexicalMisses = !existsSync(path.join(path.resolve(merged, link), "gitdir"));
			await fs.writeFile(entry, `gitdir: ${link}\n`);
			await fs.writeFile(path.join(admin, "gitdir"), `${path.relative(realAdmin, path.join(realMerged, ".git"))}\n`);
		},
	}));
}
// Imported once the mock is in place (a static import would load first), so the start takes the watched lock. Typed
// with the signal, which a build without the lock does not take: there it never stops a start.
const ensureIsolation: (
	repo: string,
	id: string,
	backend: natives.IsoBackendKind,
	signal?: AbortSignal,
) => Promise<IsolationHandle> = (await import("../../src/task/worktree")).ensureIsolation;

const commonDir = vcs.requireGit(repo).info().commonDir;
const exists = (file: string): boolean => existsSync(path.join(state, file));
const mark = (file: string): Promise<void> => fs.writeFile(path.join(state, file), "");
const report = (value: unknown): void => {
	process.stdout.write(`${JSON.stringify(value)}\n`);
};
/** How many `git worktree add` calls began (the stand-in numbers them `add-<n>`). */
const adds = (): number => readdirSync(state).filter(name => /^add-\d+$/.test(name)).length;

/** Wait until one of `files` is in the state dir (a step of this process or of `git` wrote it); returns that one. */
async function until(...files: string[]): Promise<string> {
	for (;;) {
		const found = files.find(exists);
		if (found) return found;
		await Bun.sleep(5);
	}
}

function settle(work: Promise<unknown>): Promise<string> {
	return work.then(
		() => "ok",
		(error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
	);
}

/** One isolated start of `id`: "ok" when it opened a detached checkout of the repository, else what failed. */
async function start(id: string, signal?: AbortSignal): Promise<string> {
	try {
		return await settle(
			ensureIsolation(repo, id, natives.IsoBackendKind.Rcopy, signal).then(async handle => {
				const git = await fs.stat(path.join(handle.mergedDir, ".git")).catch(() => undefined);
				const tracked = await fs
					.readFile(path.join(handle.mergedDir, "tracked.txt"), "utf8")
					.catch(() => undefined);
				if (!git?.isDirectory() || tracked !== "tracked\n") {
					throw new Error(`opened ${handle.mergedDir}, which is not a checkout`);
				}
			}),
		);
	} finally {
		await mark(`settled-${id}`);
	}
}

/**
 * One bare `git worktree add` of the stand-in into the state dir, with no omp code (an rcopy start takes the native
 * registration lock and checks its registration): what it returned, and whether its tree is registered.
 */
async function bareAdd(id: string): Promise<{ result: string; registered: boolean }> {
	const merged = path.join(state, "bare", id, "m");
	await fs.mkdir(path.dirname(merged), { recursive: true });
	const add = Bun.spawn(["git", "-C", repo, "worktree", "add", "--detach", merged, "HEAD"], {
		stdout: "ignore",
		stderr: "pipe",
	});
	const [stderr, code] = await Promise.all([new Response(add.stderr).text(), add.exited]);
	const result = code === 0 ? "ok" : `failed: git worktree add (exit ${code}): ${stderr.trim()}`;
	const gitFile = await fs.readFile(path.join(merged, ".git"), "utf8").then(
		text => text.trim(),
		() => "",
	);
	const admin = gitFile.startsWith("gitdir:") ? path.resolve(merged, gitFile.slice("gitdir:".length).trim()) : "";
	return { result, registered: admin !== "" && existsSync(path.join(admin, "gitdir")) };
}

/** The tree of the native start `name`, beside the state dir. */
const nativeMerged = (name: string): string => path.join(path.dirname(state), "iso", name, "m");

/** One bare rcopy start of `name`, marked as asked for first. */
async function nativeStart(name: string): Promise<string> {
	await mark(`requested-${name}`);
	return settle(natives.isoStart(natives.IsoBackendKind.Rcopy, repo, nativeMerged(name)));
}

if (scenario.startsWith("native-")) {
	for (const name of ["a", "b"]) await fs.mkdir(path.dirname(nativeMerged(name)), { recursive: true });
}

switch (scenario) {
	case "native-adds": {
		// Both starts at once, as the task tool starts isolated subagents of one batch. The add that runs first holds
		// until both were asked for.
		await fs.writeFile(path.join(state, "barrier"), "requested-a requested-b\n");
		report({ results: await Promise.all(["a", "b"].map(nativeStart)) });
		break;
	}
	case "native-detach": {
		// `a` registered alone, then its registration is deleted (as ensureIsolation detaches it) while `b`'s add runs:
		// that add holds until the detach was asked for, and until it returned or two seconds passed.
		const first = await nativeStart("a");
		await fs.rm(path.join(state, "add-done"), { force: true });
		await fs.writeFile(path.join(state, "barrier"), "detach-requested\n");
		const second = nativeStart("b");
		while (!exists("inflight")) await Bun.sleep(10);
		await mark("detach-requested");
		const detach = await settle(vcs.detachGitDir(nativeMerged("a"), commonDir));
		// Whether `b`'s add had finished when the detach returned.
		const addDoneAtDetach = exists("add-done");
		await mark("released");
		report({ first, detach, addDoneAtDetach, second: await second });
		break;
	}
	case "native-one": {
		// One start in this process, as another omp process of the same repository starts its own: it waits for the
		// test's `go`, so the starts of every process begin together.
		if (!startId) throw new Error("scenario native-one needs a name");
		await mark(`ready-${startId}`);
		while (!exists("go")) await Bun.sleep(5);
		report({ result: await nativeStart(startId) });
		break;
	}
	case "together": {
		// Two starts at once, as the task tool starts the isolated subagents of one batch. The add that runs first
		// holds until the other start waits for the lock, or runs its own add.
		await fs.writeFile(path.join(state, "hold-before-1"), "overlap contended settled-a settled-b\n");
		report({ results: await Promise.all(["a", "b"].map(id => start(id))) });
		break;
	}
	case "one": {
		// One start, beside one in another process: it prints `ready`, and begins on the driver's `go`.
		if (!startId) throw new Error("scenario one needs an id");
		process.stdout.write("ready\n");
		const go = await Bun.stdin.stream().getReader().read();
		if (go.done || !new TextDecoder().decode(go.value).startsWith("go")) {
			throw new Error("the driver closed the barrier without go");
		}
		report({ result: await start(startId) });
		break;
	}
	case "detach": {
		// `a` registers its tree; its add returns only once `b`'s add began, or `b` waits for the lock. `a` then
		// deletes its registration (the detach) while `b`'s add may run: that add fails, as git's does, when a
		// registration it found is deleted before it ends.
		await fs.writeFile(path.join(state, "hold-after-1"), "inflight contended settled-b\n");
		await fs.writeFile(path.join(state, "watch-2"), "settled-a\n");
		const first = start("a");
		await until("added-1", "settled-a");
		const second = start("b");
		report({ results: [await first, await second] });
		break;
	}
	case "held":
	case "abort": {
		// Another holder in this process has the lock: the start waits, and runs no add, until it is let go (held),
		// or until the start's signal stops it (abort). After an abort, a start of the same id opens.
		const holder = tryAcquireFileLock(path.join(commonDir, LOCK_NAME), { removeOnRelease: true });
		if (!holder) throw new Error("the lock is not free");
		const stop = new AbortController();
		const waiting = start("a", stop.signal);
		const seen = await until("contended", "add-1", "settled-a");
		if (scenario === "abort") {
			stop.abort();
			const result = await waiting;
			const addsWhileHeld = adds();
			holder.release();
			report({ seen, result, addsWhileHeld, again: await start("a") });
		} else {
			const addsWhileHeld = adds();
			holder.release();
			report({ seen, result: await waiting, addsWhileHeld });
		}
		break;
	}
	case "fault": {
		// One start; the test wrote the faults of its adds (`fault-<n>`).
		const result = await start("a");
		report({ result, adds: adds(), lockFileLeft: existsSync(path.join(commonDir, `${LOCK_NAME}.lock`)) });
		break;
	}
	case "relative": {
		// One start under a symlinked worktree base whose links git wrote relative to the real dirs.
		report({ result: await start("a"), lexicalMisses });
		break;
	}
	case "bare-pair": {
		// Control: two bare adds at once overlap, as nothing makes them take turns.
		await fs.writeFile(path.join(state, "hold-before-1"), "overlap\n");
		report({ results: (await Promise.all(["a", "b"].map(id => bareAdd(id)))).map(added => added.result) });
		break;
	}
	case "bare": {
		// Control: one bare add with the faults the test wrote.
		report(await bareAdd("a"));
		break;
	}
	default:
		throw new Error(`unknown scenario: ${scenario}`);
}
