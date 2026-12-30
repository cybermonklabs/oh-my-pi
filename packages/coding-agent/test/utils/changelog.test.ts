/**
 * Startup changelog contracts:
 *
 * - First-run/untrusted marker states persist the current version without
 *   replaying historical markdown.
 * - Returning users only see a bounded startup slice (latest unseen releases,
 *   capped by source bytes), while explicit full changelog rendering remains
 *   unbounded.
 * - The last-seen marker is a plain file in the agent dir.
 */

import { afterAll, describe, expect, test, vi } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import type { Subprocess } from "bun";
import { Buffer } from "node:buffer";
import { type PathLike, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries, VERSION } from "@oh-my-pi/pi-utils";
import { lookup } from "../../src/config/registry";
import { Settings } from "../../src/config/settings";
import {
	CHANGELOG_COMMAND_USAGE,
	type ChangelogEntry,
	DEFAULT_LAST_CHANGELOG_COUNT,
	formatStartupChangelogSummary,
	getNewEntries,
	parseChangelog,
	parseChangelogView,
	RECENT_CHANGELOG_ENTRY_LIMIT,
	readLastChangelogVersion,
	renderChangelogEntries,
	resolveStartupChangelogForDisplay,
	selectChangelogEntries,
	STARTUP_CHANGELOG_FULL_HINT,
	STARTUP_CHANGELOG_MAX_BYTES,
	selectStartupChangelog,
	writeLastChangelogVersion,
} from "../../src/utils/changelog";

import { cfgStartupChangelogMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { CURRENT_SETUP_VERSION } from "@oh-my-pi/pi-tui/setup/setup-version";

/**
 * One signal this file sent to a process, or a handle's `.kill()` it did not
 * send: through a pidfd; to a number by `process.kill`; for a handle whose pidfd
 * could not be taken in its spawn's turn (`unpinned`, not sent); or for a handle
 * spawned around this file's wrapper (`unwrapped`, not sent).
 */
interface PtySend {
	readonly via: "pidfd" | "number" | "unpinned" | "unwrapped";
	readonly pid: number;
	readonly signal: number | string | undefined;
}

/**
 * Every signal this file sends, in order. The PTY teardown rows read this log
 * rather than a spy: a spy sees only a name resolved while it is installed, so a
 * `process.kill` bound before it, at module scope say, reaches a number unseen.
 */
const ptySends: PtySend[] = [];

/**
 * Pid numbers a row made up and answers for in /proc itself. A send to one is
 * logged and goes no further: the kernel could hand that number to a real
 * process while the row runs.
 */
const fixturePids = new Set<number>();

// Wrapped before any line of this file can bind it, so a send to a number is
// logged under whatever name it is later called by.
const realProcessKill = process.kill;
process.kill = ((pid: number, signal?: number | string) => {
	ptySends.push({ via: "number", pid: Number(pid), signal });
	if (fixturePids.has(Number(pid))) return true;
	return realProcessKill.call(process, pid, signal);
}) as typeof process.kill;
afterAll(() => {
	process.kill = realProcessKill;
});

/** A handle's child, held by the pidfd taken in the turn its spawn returned, and the calls that took it. */
interface HandlePin {
	readonly pid: number;
	readonly fd: number;
	readonly calls: PidfdCalls;
}

/** Each handle this file spawned: its pin, or `null` where no pidfd could be taken in time. */
const handlePins = new WeakMap<object, HandlePin | null>();

/** `/proc/<pid>/stat` after the comm field, read in this turn. */
function statFieldsNow(pid: number): string[] | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	} catch {
		return undefined;
	}
}

/**
 * Takes a pidfd for `handle`'s child in the turn its spawn returned.
 *
 * Bun reaps an exited child only when its event loop runs, not while this turn
 * holds the thread (the handle pins row measures it), so here the number still
 * names this file's own child, exited or not, and `pidfd_open` pins that child.
 * The parent is read after the open as a check: a number handed on before the
 * open reads another parent, since nothing else here spawns in this turn, and
 * its descriptor is not kept.
 */
function pinHandle(handle: Subprocess): void {
	const calls = libcPidfd();
	const fd = calls ? calls.open(handle.pid) : -1;
	if (calls && fd >= 0 && statFieldsNow(handle.pid)?.[1] === String(process.pid)) {
		handlePins.set(handle, { pid: handle.pid, fd, calls });
		const close = (): void => calls.close(fd);
		void handle.exited.then(close, close);
		return;
	}
	if (calls && fd >= 0) calls.close(fd);
	handlePins.set(handle, null);
}

/**
 * `.kill()` for every handle: through the pidfd its spawn took, and logged.
 *
 * A handle with no pidfd is sent nothing, as a number is not sent to; the log
 * says so, and says when a handle was spawned around the wrapper. Once Bun has
 * reaped the child, its own `.kill()` sends nothing either.
 */
function killThroughPin(this: Subprocess, signal?: number | NodeJS.Signals): void {
	const number = typeof signal === "number" ? signal : (os.constants.signals[signal ?? "SIGTERM"] ?? SIGTERM_NUMBER);
	const pin = handlePins.get(this);
	if (pin === undefined) {
		ptySends.push({ via: "unwrapped", pid: this.pid, signal: number });
		return;
	}
	if (this.exitCode !== null || this.signalCode !== null) return;
	if (pin === null) {
		ptySends.push({ via: "unpinned", pid: this.pid, signal: number });
		return;
	}
	signalPinned(pin, number, pin.calls);
}

/** The handle prototypes whose `.kill()` this file replaced, with the one each had. */
const handleKills = new Map<{ kill: unknown }, unknown>();

function wrapHandleKill(handle: object): void {
	const prototype = Object.getPrototypeOf(handle) as { kill: unknown };
	if (handleKills.has(prototype)) return;
	handleKills.set(prototype, prototype.kill);
	prototype.kill = killThroughPin;
}

// Every handle this file spawns is pinned in the turn its spawn returns, and its
// `.kill()` goes through that pin; set before any line of this file spawns.
const realSpawn = Bun.spawn;
Bun.spawn = ((...args: unknown[]) => {
	const handle = (realSpawn as (...spawnArgs: unknown[]) => Subprocess).apply(Bun, args);
	pinHandle(handle);
	wrapHandleKill(handle);
	return handle;
}) as typeof Bun.spawn;
if (process.platform === "linux") {
	// The prototype is wrapped now too, so a handle spawned around the wrapper
	// meets it however early it is killed.
	try {
		const probe = realSpawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		wrapHandleKill(probe);
		await probe.exited;
	} catch {} // No `true` here: the first spawn below wraps the prototype.
}
afterAll(() => {
	Bun.spawn = realSpawn;
	for (const [prototype, kill] of handleKills) prototype.kill = kill;
});

/** The sends logged since `mark` to any of `pids`. */
function sendsTo(pids: readonly number[], mark: number): PtySend[] {
	return ptySends.slice(mark).filter(send => pids.includes(send.pid));
}

const CURRENT_VERSION = "2.0.0";
const repoRoot = path.resolve(import.meta.dir, "..", "..", "..", "..");
const cliEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
const packageDir = path.join(repoRoot, "packages", "coding-agent");
const hasPtyHarness = process.platform === "linux" && (await Bun.file("/usr/bin/script").exists());
const PTY_STARTUP_OUTPUT_CEILING = 512 * 1024;
/**
 * Upper bound for a cold `bun src/cli.ts` to persist the first-run marker. Only
 * a hang reaches it: the test proceeds as soon as the marker lands, so a slow or
 * loaded runner costs time, not a failure.
 */
const PTY_MARKER_DEADLINE_MS = 60_000;
/** How long the CLI keeps running after the marker, so a startup changelog render would reach the PTY. */
const PTY_POST_MARKER_OBSERVE_MS = 5_000;
/** Marker deadline plus observation window, with slack for spawn and `script` teardown. */
const PTY_TEST_TIMEOUT_MS = PTY_MARKER_DEADLINE_MS + PTY_POST_MARKER_OBSERVE_MS + 30_000;
/**
 * Environment variable carrying this run's private marker into the PTY child
 * tree, so the teardown below and its row count this spawn's processes and
 * never another file's `bun src/cli.ts`.
 */
const PTY_CHILD_MARKER_VAR = "PI_TEST_CHANGELOG_PTY_MARKER";
/** How long the teardown waits for the marked processes to end after SIGTERM. */
const PTY_CHILD_TERM_GRACE_MS = 5_000;
/** How long it then waits after SIGKILL before it reports what is still running. */
const PTY_CHILD_KILL_GRACE_MS = 2_000;
/** How long the smoke case then waits for `script` itself to exit and its output to drain. */
const PTY_EXIT_BOUND_MS = 15_000;
/** How often the scope below re-reads /proc while `script` lives. */
const PTY_SCOPE_LEARN_INTERVAL_MS = 250;
/**
 * How long each teardown pass retries `pidfd_open` for a process of this spawn it
 * could not pin. One still unpinned after that is sent nothing, and reported.
 */
const PTY_PIN_RETRY_MS = 500;
/** How often it retries within that bound. */
const PTY_PIN_RETRY_INTERVAL_MS = 25;

function release(major: number, minor: number, patch: number, body: string): ChangelogEntry {
	const heading = `## [${major}.${minor}.${patch}] - 2026-07-11`;
	const content = `${heading}\n\n${body.trimEnd()}`;
	return { major, minor, patch, content };
}

describe("startup changelog mode settings", () => {
	test("keeps the legacy key out of the public schema while migrating raw config", async () => {
		expect(lookup("collapseChangelog")).toBeUndefined();

		await withTempAgentDir(async agentDir => {
			const configPath = path.join(agentDir, "config.yml");
			for (const [legacyValue, expectedMode] of [
				[true, "summary"],
				[false, "expanded"],
			] as const) {
				await Bun.write(configPath, `collapseChangelog: ${legacyValue}\n`);
				const settings = await Settings.loadReadOnly({ cwd: agentDir, agentDir });
				expect(cfgStartupChangelogMode.get(settings)).toBe(expectedMode);
			}
		});
	});

	test("lets an explicit new mode win over the legacy raw config key", async () => {
		await withTempAgentDir(async agentDir => {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"collapseChangelog: false\nstartup:\n  changelogMode: hidden\n",
			);
			const settings = await Settings.loadReadOnly({ cwd: agentDir, agentDir });
			expect(cfgStartupChangelogMode.get(settings)).toBe("hidden");
		});
	});
});
describe("parseChangelogView", () => {
	const entries = [release(1, 0, 3, "c"), release(1, 0, 2, "b"), release(1, 0, 1, "a")];

	test("maps bare, full, and last counts", () => {
		expect(parseChangelogView("")).toEqual({ kind: "recent", count: RECENT_CHANGELOG_ENTRY_LIMIT });
		expect(parseChangelogView("full")).toEqual({ kind: "full" });
		expect(parseChangelogView("last")).toEqual({ kind: "last", count: DEFAULT_LAST_CHANGELOG_COUNT });
		expect(parseChangelogView("LAST 2")).toEqual({ kind: "last", count: 2 });
	});

	test("rejects unknown args and a zero count with one usage string", () => {
		expect(parseChangelogView("yesterday")).toEqual({ error: CHANGELOG_COMMAND_USAGE });
		expect(parseChangelogView("last 0")).toEqual({
			error: `${CHANGELOG_COMMAND_USAGE} (N must be a positive integer)`,
		});
	});

	test("slices last N and leaves an oversized count to the caller title", () => {
		const last = parseChangelogView("last 2");
		if ("error" in last) throw new Error(last.error);
		expect(selectChangelogEntries(entries, last).map(entry => entry.patch)).toEqual([3, 2]);
		const oversized = parseChangelogView("last 999999");
		if ("error" in oversized) throw new Error(oversized.error);
		expect(selectChangelogEntries(entries, oversized)).toHaveLength(entries.length);
	});
});

async function withTempAgentDir<T>(callback: (agentDir: string) => Promise<T>): Promise<T> {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-changelog-marker-"));
	try {
		const result = await callback(agentDir);
		return result;
	} finally {
		await removeWithRetries(agentDir);
	}
}

describe("selectStartupChangelog", () => {
	const currentVersion = CURRENT_VERSION;
	const history = [
		release(2, 0, 0, "### Added\n\n- Current release."),
		release(1, 9, 0, "### Added\n\n- Previous release."),
		release(1, 8, 0, "### Added\n\n- Older release."),
	];

	test("treats missing, empty, malformed, and unreadable-equivalent markers as first run", () => {
		const invalidMarkers: Array<{ name: string; value: string | undefined }> = [
			{ name: "missing or unreadable marker", value: undefined },
			{ name: "empty marker", value: "" },
			{ name: "malformed marker", value: "not-a-semver" },
			{ name: "incomplete marker", value: "1.9" },
			{ name: "whitespace-padded marker", value: " 1.9.0 " },
		];

		for (const marker of invalidMarkers) {
			const selection = selectStartupChangelog(history, marker.value, currentVersion);
			expect(selection.markdown).toBeUndefined();
			expect(selection.persistCurrentVersion).toBe(true);
			expect(selection.truncated).toBe(false);
			expect(selection.selectedEntries).toBe(0);
		}
	});

	test("does not render or rewrite when the marker already matches the current version", () => {
		const selection = selectStartupChangelog(history, currentVersion, currentVersion);

		expect(selection.markdown).toBeUndefined();
		expect(selection.persistCurrentVersion).toBe(false);
		expect(selection.truncated).toBe(false);
		expect(selection.selectedEntries).toBe(0);
	});

	test("selects at most the three newest unseen releases for an older marker", () => {
		const selection = selectStartupChangelog(
			[
				release(1, 0, 5, "### Added\n\n- Unseen five."),
				release(1, 0, 4, "### Added\n\n- Unseen four."),
				release(1, 0, 3, "### Added\n\n- Unseen three."),
				release(1, 0, 2, "### Added\n\n- Unseen two."),
				release(1, 0, 1, "### Added\n\n- Unseen one."),
				release(1, 0, 0, "### Added\n\n- Already seen."),
			],
			"1.0.0",
			"1.0.5",
		);

		expect(selection.persistCurrentVersion).toBe(true);
		expect(selection.truncated).toBe(false);
		expect(selection.selectedEntries).toBe(RECENT_CHANGELOG_ENTRY_LIMIT);
		expect(selection.totalUnseenEntries).toBe(5);
		expect(selection.latestVersion).toBe("1.0.5");
		expect(selection.changeCount).toBe(3);
		expect(selection.categoryCounts).toEqual({ Added: 3 });
		expect(selection.markdown?.match(/## \[(\d+\.\d+\.\d+)\]/)?.[1]).toBe("1.0.5");
		expect(selection.markdown).toContain("## [1.0.5]");
		expect(selection.markdown).toContain("## [1.0.4]");
		expect(selection.markdown).toContain("## [1.0.3]");
		expect(selection.markdown).not.toContain("## [1.0.2]");
		expect(selection.markdown).not.toContain("## [1.0.1]");
		expect(selection.markdown).not.toContain("## [1.0.0]");
	});

	test("caps one oversized startup release and appends the full-changelog hint", () => {
		const selection = selectStartupChangelog(
			[release(2, 0, 0, `### Added\n\n- ${"x".repeat(STARTUP_CHANGELOG_MAX_BYTES * 2)}\nTAIL-ONE-RELEASE`)],
			"1.0.0",
			"2.0.0",
		);

		expect(selection.persistCurrentVersion).toBe(true);
		expect(selection.selectedEntries).toBe(1);
		expect(selection.truncated).toBe(true);
		expect(selection.markdown).toContain(STARTUP_CHANGELOG_FULL_HINT);
		expect(selection.markdown).not.toContain("TAIL-ONE-RELEASE");
		expect(Buffer.byteLength(selection.markdown ?? "")).toBeLessThanOrEqual(STARTUP_CHANGELOG_MAX_BYTES);
	});

	test("caps aggregate startup releases that exceed the byte budget and appends the full-changelog hint", () => {
		const halfBudgetBody = "x".repeat(Math.ceil(STARTUP_CHANGELOG_MAX_BYTES / 2));
		const selection = selectStartupChangelog(
			[
				release(1, 0, 4, `### Added\n\n- Four ${halfBudgetBody}\nTAIL-FOUR`),
				release(1, 0, 3, `### Added\n\n- Three ${halfBudgetBody}\nTAIL-THREE`),
				release(1, 0, 2, `### Added\n\n- Two ${halfBudgetBody}\nTAIL-TWO`),
				release(1, 0, 1, "### Added\n\n- Already seen."),
			],
			"1.0.1",
			"1.0.4",
		);

		expect(selection.persistCurrentVersion).toBe(true);
		expect(selection.selectedEntries).toBe(RECENT_CHANGELOG_ENTRY_LIMIT);
		expect(selection.truncated).toBe(true);
		expect(selection.markdown?.match(/## \[(\d+\.\d+\.\d+)\]/)?.[1]).toBe("1.0.4");
		expect(selection.markdown).toContain(STARTUP_CHANGELOG_FULL_HINT);
		expect(selection.markdown).not.toContain("TAIL-THREE");
		expect(Buffer.byteLength(selection.markdown ?? "")).toBeLessThanOrEqual(STARTUP_CHANGELOG_MAX_BYTES);
	});
});

describe("formatStartupChangelogSummary", () => {
	test("summarizes selected releases and points to omitted history", () => {
		const selection = selectStartupChangelog(
			[
				release(2, 0, 0, "### Added\n\n- First addition.\n- Second addition.\n\n### Fixed\n\n- A fix."),
				release(1, 9, 0, "### Changed\n\n- A behavior change."),
				release(1, 8, 0, "### Security\n\n- A security improvement."),
				release(1, 7, 0, "### Fixed\n\n- An earlier fix."),
				release(1, 6, 0, "### Added\n\n- Already seen."),
			],
			"1.6.0",
			"2.0.0",
		);

		expect(formatStartupChangelogSummary(selection)).toBe(
			[
				"Updated to v2.0.0 · 5 changes across 3 releases",
				"2 added · 1 changed · 1 fixed · 1 security · +1 earlier release · Use /changelog full for history.",
			].join("\n"),
		);
	});

	test("uses the recent-details hint when every unseen release is represented", () => {
		const selection = selectStartupChangelog(
			[release(2, 0, 0, "### Breaking Changes\n\n- Removed the old wire format.")],
			"1.0.0",
			"2.0.0",
		);

		expect(formatStartupChangelogSummary(selection)).toBe(
			["Updated to v2.0.0 · 1 change in 1 release", "1 breaking change · Use /changelog for details."].join("\n"),
		);
	});
});

describe("parseChangelog", () => {
	test("reads current source release data and filters versions newer than the previous release", async () => {
		const entries = await parseChangelog(undefined);
		const latest = entries[0];
		const previous = entries[1];

		// A release with no user-facing coding-agent changes gets no changelog
		// section (scripts/release.ts skips empty [Unreleased]), so the newest
		// section may lag VERSION — but it must never be ahead of it.
		expect(latest).toBeDefined();
		const latestVersion = `${latest?.major}.${latest?.minor}.${latest?.patch}`;
		expect(latest?.content).toContain(`## [${latestVersion}]`);
		expect(getNewEntries(entries, VERSION)).toEqual([]);
		expect(previous).toBeDefined();

		const previousVersion = `${previous?.major}.${previous?.minor}.${previous?.patch}`;
		expect(getNewEntries(entries, previousVersion)).toEqual([latest]);
	});
});

describe("renderChangelogEntries", () => {
	test("renders complete history when no maxBytes cap is passed", () => {
		const largeBody = "y".repeat(STARTUP_CHANGELOG_MAX_BYTES);
		const rendered = renderChangelogEntries([
			release(3, 0, 0, `### Added\n\n- Third ${largeBody}\nEND-THIRD`),
			release(2, 0, 0, `### Added\n\n- Second ${largeBody}\nEND-SECOND`),
			release(1, 0, 0, `### Added\n\n- First ${largeBody}\nEND-FIRST`),
		]);

		expect(rendered.markdown.match(/## \[(\d+\.\d+\.\d+)\]/)?.[1]).toBe("1.0.0");
		expect(rendered.truncated).toBe(false);
		expect(rendered.markdown).toContain("END-FIRST");
		expect(rendered.markdown).toContain("END-SECOND");
		expect(rendered.markdown).toContain("END-THIRD");
		expect(rendered.markdown).not.toContain(STARTUP_CHANGELOG_FULL_HINT);
		expect(Buffer.byteLength(rendered.markdown)).toBeGreaterThan(STARTUP_CHANGELOG_MAX_BYTES);
	});
});

describe("last changelog marker", () => {
	test("reads a missing marker as undefined and writes the current version in the supplied agent dir", async () => {
		await withTempAgentDir(async agentDir => {
			expect(await readLastChangelogVersion(agentDir)).toBeUndefined();

			await writeLastChangelogVersion(CURRENT_VERSION, agentDir);

			expect(await readLastChangelogVersion(agentDir)).toBe(CURRENT_VERSION);
			expect(await Bun.file(path.join(agentDir, "last-changelog-version")).text()).toBe(CURRENT_VERSION);
		});
	});

	test("hidden mode suppresses display and advances the marker only for upgrades", async () => {
		await withTempAgentDir(async agentDir => {
			await writeLastChangelogVersion("1.0.0", agentDir);

			const upgradeDisplay = await resolveStartupChangelogForDisplay({
				mode: "hidden",
				currentVersion: CURRENT_VERSION,
				lastVersion: "1.0.0",
				agentDir,
			});

			expect(upgradeDisplay).toBeUndefined();
			expect(await readLastChangelogVersion(agentDir)).toBe(CURRENT_VERSION);

			await writeLastChangelogVersion("3.0.0", agentDir);
			const downgradeDisplay = await resolveStartupChangelogForDisplay({
				mode: "hidden",
				currentVersion: CURRENT_VERSION,
				lastVersion: "3.0.0",
				agentDir,
			});

			expect(downgradeDisplay).toBeUndefined();
			expect(await readLastChangelogVersion(agentDir)).toBe("3.0.0");
		});
	});

	test("summary mode keeps the last unseen release of a changelog that ends in a newline", async () => {
		await withTempAgentDir(async agentDir => {
			const changelogPath = path.join(agentDir, "CHANGELOG.md");
			const history = [release(2, 0, 0, "### Added\n\n- Newest."), release(1, 5, 0, "### Fixed\n\n- Last section.")];
			await Bun.write(changelogPath, `# Changelog\n\n${history.map(entry => entry.content).join("\n\n")}\n`);

			const selection = await resolveStartupChangelogForDisplay({
				mode: "summary",
				currentVersion: CURRENT_VERSION,
				lastVersion: "1.0.0",
				changelogPath,
				agentDir,
			});

			expect(selection?.totalUnseenEntries).toBe(2);
			expect(selection?.markdown).toContain("## [1.5.0]");
			expect(selection?.markdown).toContain("- Last section.");
		});
	});
});

/**
 * Resolve the changelog marker a spawned CLI persists in `agentDir`, re-reading
 * on each directory change event. Resolves `undefined` once `exited` settles or
 * `deadline` aborts without a marker (a crashed or hung startup).
 */
async function waitForChangelogMarker(
	agentDir: string,
	exited: Promise<unknown>,
	deadline: AbortSignal,
): Promise<string | undefined> {
	const stop = new AbortController();
	void exited.then(() => stop.abort());
	const signal = AbortSignal.any([stop.signal, deadline]);
	const events = fs.watch(agentDir, { signal });
	try {
		let marker = await readLastChangelogVersion(agentDir);
		if (marker !== undefined) return marker;
		for await (const _ of events) {
			marker = await readLastChangelogVersion(agentDir);
			if (marker !== undefined) return marker;
		}
	} catch (error) {
		if (!signal.aborted) throw error;
	} finally {
		stop.abort();
	}
	return await readLastChangelogVersion(agentDir);
}

/* This spawn's processes: naming them, pinning them, ending them. */

const SIGTERM_NUMBER = 15;
const SIGKILL_NUMBER = 9;

/** `pidfd_open`, `pidfd_send_signal` and `close`, the three libc calls this teardown needs. */
interface PidfdCalls {
	/** A descriptor for `pid`, or a negative number when it cannot be pinned. */
	open(pid: number): number;
	/** Sends `signal` to the process the descriptor names, whatever its pid reads as by then. */
	send(fd: number, signal: number): boolean;
	close(fd: number): void;
}

let pidfdCalls: PidfdCalls | null | undefined;

/**
 * libc's pidfd calls, or `null` where they cannot be bound.
 *
 * The fork pins a process this way in Rust already — `crates/pi-shell/src/proctree.rs`
 * signals "through its pidfd, which can never reach a recycled pid", and
 * `.github/sami-checks/subagent-memory.sh` sweeps the same way — but the addon's
 * JavaScript surface offers only `killTree`, which also signals descendants this
 * test never started. Binding libc in a test is the fork's own idiom
 * (`test/helpers/older-build-lock.ts`).
 */
function libcPidfd(): PidfdCalls | null {
	if (pidfdCalls !== undefined) return pidfdCalls;
	pidfdCalls = null;
	if (process.platform !== "linux") return pidfdCalls;
	for (const soname of ["libc.so.6", "libc.so"]) {
		try {
			const libc = dlopen(soname, {
				pidfd_open: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
				pidfd_send_signal: {
					args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32],
					returns: FFIType.i32,
				},
				close: { args: [FFIType.i32], returns: FFIType.i32 },
			});
			pidfdCalls = {
				open: pid => libc.symbols.pidfd_open(pid, 0),
				// A null `siginfo_t *`, which has the kernel fill one in as for `kill`.
				send: (fd, signal) => libc.symbols.pidfd_send_signal(fd, signal, 0, 0) === 0,
				close: fd => {
					libc.symbols.close(fd);
				},
			};
			return pidfdCalls;
		} catch {} // No such soname, or a libc without the calls: try the next.
	}
	return pidfdCalls;
}

/** A failed read of a file under `/proc/<pid>`: the error code it failed with. */
interface ProcRefusal {
	readonly error: string;
}

/** The code a failed read threw, or the failure itself when it carries none. */
function errorCode(error: unknown): string {
	return String((error as NodeJS.ErrnoException).code ?? error);
}

/**
 * `/proc/<pid>/stat` after the comm field, which may itself hold spaces and
 * parentheses, or the code its read failed with: `ENOENT` or `ESRCH` when no
 * process holds the number, any other when /proc would not say.
 */
async function readStat(pid: number): Promise<string[] | ProcRefusal> {
	let stat: string;
	try {
		stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		return { error: errorCode(error) };
	}
	return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

/** `/proc/<pid>/stat` after the comm field, or `undefined` when it cannot be read, whatever the reason. */
async function statFields(pid: number): Promise<string[] | undefined> {
	const fields = await readStat(pid);
	return Array.isArray(fields) ? fields : undefined;
}

/**
 * Whether `fields` reads as a process that still holds its program. A zombie
 * holds none, but it is not always gone: see {@link running}.
 */
function liveFields(fields: string[] | undefined): fields is string[] {
	return fields !== undefined && fields[0] !== "Z" && fields[0] !== "X";
}

/**
 * When `fields`, read for `pid`, is a zombie whose process may still run, what
 * says so; `undefined` for any other reading. A thread-group leader that exits
 * while other threads of its process run reads `Z` until the last of them
 * ends, and `/proc/<pid>/task` lists those threads. A listing that fails for
 * any reason but the process going says nothing, so it is never read as gone.
 */
async function exitedLeader(pid: number, fields: readonly string[]): Promise<string | undefined> {
	if (fields[0] !== "Z") return undefined;
	let threads: unknown[];
	try {
		threads = await fs.readdir(`/proc/${pid}/task`);
	} catch (error) {
		const refusal = { error: errorCode(error) };
		return vanished(refusal) ? undefined : `leader exited, task ${refusal.error}`;
	}
	return threads.some(thread => String(thread) !== String(pid)) ? "leader exited, threads run" : undefined;
}

/** Whether `fields`, read for `pid`, is a process that still runs: live, or an exited leader whose threads run. */
async function running(pid: number, fields: string[]): Promise<boolean> {
	return liveFields(fields) || (await exitedLeader(pid, fields)) !== undefined;
}

/**
 * The NUL-separated entries of `/proc/<pid>/environ`, or the code its read
 * failed with: `EACCES` for another user's process or one that is not
 * dumpable, `ENOENT` or `ESRCH` when the process went. None says whose it is.
 */
async function readEnviron(pid: number): Promise<string[] | ProcRefusal> {
	try {
		return (await fs.readFile(`/proc/${pid}/environ`)).toString("utf8").split("\0");
	} catch (error) {
		return { error: errorCode(error) };
	}
}

/** Whether `refusal` says the process went before its file was read. */
function vanished(refusal: ProcRefusal): boolean {
	return refusal.error === "ENOENT" || refusal.error === "ESRCH";
}

/** The NUL-separated entries of `/proc/<pid>/environ`, or `undefined` when they cannot be read. */
async function environEntries(pid: number): Promise<string[] | undefined> {
	const entries = await readEnviron(pid);
	return Array.isArray(entries) ? entries : undefined;
}

/**
 * Whether this spawn's marker is an environment entry of `entries` in its own right.
 *
 * An entry, never a substring: a process that only names the marker inside
 * another variable's value — a diagnostic line, a command it was told to run —
 * is some other program, and a teardown that signals it signals a stranger.
 */
function carriesMarker(entries: readonly string[] | undefined, marker: string): boolean {
	return entries?.includes(`${PTY_CHILD_MARKER_VAR}=${marker}`) === true;
}

/**
 * Where this spawn's processes may be: `script` itself, whatever ran below it
 * while that could be read, and the sessions those live in.
 *
 * `script` puts the shell and the CLI in a session of its own. Neither a
 * session id nor a start mark changes when the kernel reparents a process, so
 * a scope learned while `script` was alive still names the CLI once `script`
 * has exited and the parent chain no longer can.
 */
interface PtyScope {
	readonly scriptPid: number;
	/** This test's own session: never an ownership key, as the whole runner is in it. */
	readonly selfSid: string;
	readonly sessions: Set<string>;
	/** Marked processes seen below `script` while it lived: pid to start mark. */
	readonly known: Map<number, string>;
	/** Ends the learning pass and waits for it. */
	stop(): Promise<void>;
}

/**
 * Learns this spawn's scope from the spawn on, while `script` still links it.
 *
 * A teardown's own first scan is too late to learn anything about a child that
 * was reparented before it runs: that child's chain no longer reaches `script`,
 * and a scope learned only then would neither name it nor report it. This pass
 * records the session and the identity — pid and start mark — of every marked
 * process below `script` while `script` is still there to link them, so the
 * teardown names the CLI however the chain below it has changed since.
 */
async function watchPtyScope(scriptPid: number, marker: string): Promise<PtyScope> {
	const self = await statFields(process.pid);
	const selfSid = String(self?.[3] ?? "");
	const sessions = new Set<string>();
	const known = new Map<number, string>();
	let stopped = false;
	const learn = async (): Promise<void> => {
		for (const entry of await fs.readdir("/proc")) {
			if (stopped) return;
			if (!/^\d+$/.test(entry)) continue;
			const pid = Number(entry);
			if (pid === scriptPid || known.has(pid)) continue;
			const fields = await statFields(pid);
			if (!liveFields(fields)) continue;
			const sid = String(fields[3]);
			if (!sessions.has(sid) && !(await isDescendantOf(Number(fields[1]), scriptPid))) continue;
			if (!carriesMarker(await environEntries(pid), marker)) continue;
			if (sid !== selfSid) sessions.add(sid);
			known.set(pid, String(fields[19]));
		}
	};
	const pass = (async () => {
		// Integration setup: the event is a process appearing below `script`,
		// which only /proc reports.
		while (!stopped && liveFields(await statFields(scriptPid))) {
			await learn();
			for (let waited = 0; waited < PTY_SCOPE_LEARN_INTERVAL_MS && !stopped; waited += 25) await Bun.sleep(25);
		}
	})();
	return {
		scriptPid,
		selfSid,
		sessions,
		known,
		stop: async () => {
			stopped = true;
			await pass;
		},
	};
}

/** Whether `ancestor` is on `pid`'s parent chain, as far as /proc can still be read. */
async function isDescendantOf(pid: number, ancestor: number): Promise<boolean> {
	let current = pid;
	for (let step = 0; step < 64; step++) {
		if (current === ancestor) return true;
		if (!Number.isInteger(current) || current <= 1) return false;
		const fields = await statFields(current);
		if (!fields) return false;
		current = Number(fields[1]);
	}
	return false;
}

/**
 * Whether something links the process `fields` describes to {@link PtyScope}:
 * `script` itself, an identity learned below it, a session learned from such a
 * process, or a live parent chain to it.
 */
async function linkedToScope(pid: number, fields: readonly string[], scope: PtyScope): Promise<boolean> {
	if (pid === scope.scriptPid) return true;
	// Learned below `script` while it lived. The start mark ties the number to
	// the process that was seen there, and outlives the chain that named it.
	if (scope.known.get(pid) === String(fields[19])) return true;
	const sid = String(fields[3]);
	if (scope.sessions.has(sid)) return true;
	if (!(await isDescendantOf(Number(fields[1]), scope.scriptPid))) return false;
	if (sid !== scope.selfSid) scope.sessions.add(sid);
	return true;
}

/**
 * Whether the marked process `fields` describes is inside {@link PtyScope}.
 *
 * The last rule is the marker itself. Every link above it needs something to
 * have linked the process while that link could be read, and a child
 * reparented before any of that happens has none of them. The marker is a uuid
 * made after this test started, so only this spawn's own children carry it as
 * a whole entry, wherever they have since been moved. The one exception is this
 * test's own session: the runner and the children this file starts itself live
 * there, and the teardown signals none of them.
 *
 * Only for a reading the marker was read against; {@link pinOwned} says which.
 */
async function withinScope(pid: number, fields: readonly string[], scope: PtyScope): Promise<boolean> {
	if (await linkedToScope(pid, fields, scope)) return true;
	// Nothing links it, and it carries this spawn's marker: a stray of this
	// spawn. Learn no session from it — it was placed by nothing.
	return String(fields[3]) !== scope.selfSid;
}

/** A process of this spawn, as a scan judged it. */
interface PtyIdentity {
	readonly pid: number;
	/** `/proc/<pid>/stat` field 22, the 20th after the comm field: the start in clock ticks. */
	readonly start: string;
}

/** A process of this spawn, held by an open pidfd for as long as this entry lives. */
interface PtyProcess extends PtyIdentity {
	/** The pidfd that pins it: a signal sent here reaches that process, or nobody. */
	readonly fd: number;
}

/** A pid and the code a read of one of its /proc files failed with: its environment, unless named otherwise. */
interface PtyUnread {
	readonly pid: number;
	readonly error: string;
}

/**
 * One refused read of a process's environment: its pid, the start the stats
 * read on both sides of the refusal agree on, and the code.
 */
interface PtyRefusal extends PtyUnread, PtyIdentity {}

/** A refused read of an environment that no start places, and what the stats around it read. */
interface PtyUnattributed extends PtyUnread {
	/**
	 * `read between start <s1> and start <s2>` when the stats on either side of
	 * the refusal read two starts, or `the stat after it failed with <code>`.
	 */
	readonly why: string;
}

/**
 * An identity this teardown held as this spawn's that its final scan did not
 * find, and that its pid does not read as gone.
 */
interface PtyUnconfirmed extends PtyIdentity {
	/**
	 * Why it does not read as gone: `stat <code>` when its stat could not be
	 * read, or `not found by the final scan` when its pid still reads live with
	 * that start: the listing left the pid out, or the scan judged it otherwise.
	 */
	readonly why: string;
	/** The code of the first refused read of its environment, when a scan of this teardown had one. */
	readonly error?: string;
}

/** What one read of /proc found. */
interface PtyScan {
	/** This spawn's processes, each pinned by a descriptor the caller closes. */
	readonly owned: PtyProcess[];
	/** This spawn's processes no descriptor pinned on this read. */
	readonly unpinned: PtyIdentity[];
	/**
	 * Numbers that read differently on either side of their environment, and
	 * that nothing placed inside this spawn, then or as they read now: another
	 * process holds the number, or the one that does was never this spawn's.
	 */
	readonly strangers: number[];
	/**
	 * Live pids of this spawn whose environment this scan could not read, each
	 * with the start it read under and the code its read failed with. One whose
	 * pid and start this teardown learned is in `owned` or `unpinned` too, and is
	 * signalled like any other; one that only the scope's links place is sent
	 * nothing, as nothing read its marker.
	 */
	readonly unreadPlaced: PtyRefusal[];
	/** Live pids whose environment could not be read and that nothing places, so nothing says whose they are. */
	readonly unread: number[];
	/**
	 * Refused reads of an environment that no start places: the stats on either
	 * side of the refusal read two starts, or the one after it could not be
	 * read. Each is named by its pid, its code and which of those it was, and
	 * belongs to no process. The pid is judged once more on reads of its own,
	 * unless the stat after the refusal reads a process that has ended.
	 */
	readonly unattributed: PtyUnattributed[];
	/**
	 * Pids nothing learned whose stat this scan could not read, each with the
	 * code: nothing else would record them. A pid the teardown learned is read
	 * again after the final scan instead (see {@link PtyTeardown.unconfirmed}).
	 */
	readonly statRefused: PtyUnread[];
}

/** Whether two reads of one pid describe one process in one place: its start, parent and session. */
function sameReading(first: readonly string[], second: readonly string[]): boolean {
	return first[19] === second[19] && first[1] === second[1] && first[3] === second[3];
}

/**
 * Whether `fields` reads as a process this teardown learned: the pid and the
 * start under which the scope's pass, or an earlier scan of this teardown,
 * read this spawn's marker. A pid and a start name one process, wherever it
 * has moved since and whatever its environment reads now.
 */
function learnedIdentity(
	pid: number,
	fields: readonly string[],
	scope: PtyScope,
	seen: ReadonlyMap<number, string>,
): boolean {
	const start = String(fields[19]);
	return scope.known.get(pid) === start || seen.get(pid) === start;
}

/**
 * The start a refused read of `pid`'s environment was read under: the one the
 * stats on both sides of it agree on. When they read two starts, the number
 * may have changed hands while it was read; when the one after it cannot be
 * read, nothing says which process the refusal was. Either way it belongs to
 * no process: it is named in `scan.unattributed` by its pid, its code and
 * which of the two it was, unless the code says the process it was read for
 * went.
 */
function refusedUnder(
	pid: number,
	before: readonly string[],
	refusal: ProcRefusal,
	after: string[] | ProcRefusal,
	scan: PtyScan,
): string | undefined {
	if (Array.isArray(after) && after[19] === before[19]) return String(after[19]);
	if (!vanished(refusal)) {
		const why = Array.isArray(after)
			? `read between start ${before[19]} and start ${after[19]}`
			: `the stat after it failed with ${after.error}`;
		scan.unattributed.push({ pid, error: refusal.error, why });
	}
	return undefined;
}

/**
 * Judges `pid` and, when it is one of this spawn's processes, pins it.
 *
 * The descriptor comes first, and the signal later goes to it rather than to a
 * number: a pidfd names the process it was opened on, so a number the kernel
 * has since handed to another process cannot be reached through it. The number
 * itself is not reserved — `free_pid()` drops it from the namespace's idr when
 * the process is reaped, whatever holds a descriptor — so the pid is read on
 * both sides of its environment.
 *
 * A process this teardown learned, by its pid and start, stays this spawn's
 * whatever its environment reads now: the marker, a fresh environment after an
 * exec, or a refusal. It is pinned and signalled like any other, and a refused
 * read is named with it.
 *
 * Any other pid is judged by its marker. When the reads on both sides of it
 * agree, the marker belongs to the process they describe, and that reading is
 * judged by every rule of {@link withinScope}. When they differ, the number may
 * have changed hands while the environment was read. A process that was this
 * spawn's at that first reading, and still has the start the marker was read
 * under, is the process that carried it: this spawn's, however its parent has
 * changed and whatever its environment reads again. Any other is another
 * process, judged only by what links it to this spawn, on its own marker read
 * again between two reads that agree, never by the marker alone. One that
 * fails that is a stranger: named, and never signalled.
 *
 * A pid whose environment cannot be read, and that nothing learned, is never
 * pinned: nothing can read its marker. The teardown fails on it when the scope
 * places it, naming the read's error; any other is only named.
 *
 * A refusal belongs only to the process whose start the stats on both sides of
 * it read (see {@link refusedUnder}). One they do not place, as they read two
 * starts or the one after it could not be read, is given to no process, and
 * the pid is judged once more on reads of its own, unless that stat reads a
 * process that has ended. So is a pid whose stat after a readable environment
 * could not be read. A pid nothing learned whose stat a judgement could not
 * read is named with the code (see {@link PtyScan.statRefused}).
 *
 * A thread-group leader that has exited while other threads of its process
 * run reads `Z` and still runs (see {@link exitedLeader}). Its environment
 * cannot be read then, so it is judged as a refused read: held when this
 * teardown learned it, named otherwise.
 */
async function pinOwned(
	pid: number,
	marker: string,
	scope: PtyScope,
	scan: PtyScan,
	seen: ReadonlyMap<number, string>,
): Promise<void> {
	// Once more at most: a pid still unjudged then is the next scan's to read,
	// and each refusal or refused stat on the way is named.
	if (await judgeOnce(pid, marker, scope, scan, seen)) await judgeOnce(pid, marker, scope, scan, seen);
}

/**
 * One judgement of {@link pinOwned}. True when a read that says nothing either
 * way leaves the pid unjudged: a refused environment no start places while the
 * stat after it reads a running process or cannot be read, or a stat after a
 * readable environment that cannot be read.
 */
async function judgeOnce(
	pid: number,
	marker: string,
	scope: PtyScope,
	scan: PtyScan,
	seen: ReadonlyMap<number, string>,
): Promise<boolean> {
	const calls = libcPidfd();
	const fd = calls ? calls.open(pid) : -1;
	let kept = false;
	// A refused stat of a pid nothing learned: nothing else would record it.
	const noteStat = (read: string[] | ProcRefusal): void => {
		if (Array.isArray(read) || vanished(read) || scope.known.has(pid) || seen.has(pid)) return;
		scan.statRefused.push({ pid, error: read.error });
	};
	try {
		const firstRead = await readStat(pid);
		if (!Array.isArray(firstRead)) {
			noteStat(firstRead);
			return false;
		}
		const first = firstRead;
		const exited = await exitedLeader(pid, first);
		if (!liveFields(first) && exited === undefined) return false;
		// An exited leader's environment cannot be read while its threads run
		// (EACCES on Linux 6.6), so no read can find its marker: it is judged as
		// a refused read, by what its task list said.
		const entries = exited === undefined ? await readEnviron(pid) : { error: exited };
		const secondRead = await readStat(pid);
		const second = Array.isArray(secondRead) ? secondRead : undefined;
		if (!Array.isArray(entries) && refusedUnder(pid, first, entries, secondRead, scan) === undefined) {
			// A stat that could not be read says nothing either way: judge the pid again.
			return second === undefined || (await running(pid, second));
		}
		if (second === undefined) {
			noteStat(secondRead);
			return true;
		}
		if (!(await running(pid, second))) return false;
		if (second[19] === first[19] && learnedIdentity(pid, second, scope, seen)) {
			const start = String(second[19]);
			if (!Array.isArray(entries)) scan.unreadPlaced.push({ pid, start, error: entries.error });
			// The descriptor was opened before the first read, and this process
			// held the number since it was learned, so the descriptor names it.
			if (fd < 0) {
				scan.unpinned.push({ pid, start });
				return false;
			}
			scan.owned.push({ pid, start, fd });
			kept = true;
			return false;
		}
		if (!Array.isArray(entries)) {
			// Both stats read one start, so the refusal is that process's.
			if (await linkedToScope(pid, second, scope)) {
				scan.unreadPlaced.push({ pid, start: String(second[19]), error: entries.error });
			} else scan.unread.push(pid);
			return false;
		}
		if (!carriesMarker(entries, marker)) return false;
		if (sameReading(first, second)) {
			if (!(await withinScope(pid, first, scope))) return false;
			const start = String(first[19]);
			if (fd < 0) {
				scan.unpinned.push({ pid, start });
				return false;
			}
			scan.owned.push({ pid, start, fd });
			kept = true;
			return false;
		}
		const again = await readEnviron(pid);
		const thirdRead = await readStat(pid);
		const third = Array.isArray(thirdRead) ? thirdRead : undefined;
		// The re-read is bracketed by the second and third stats, not the first.
		const againStart = Array.isArray(again) ? undefined : refusedUnder(pid, second, again, thirdRead, scan);
		if (third === undefined) {
			// A refused re-read is named above. A stat that could not be read says
			// nothing either way: judge the pid again.
			if (Array.isArray(again)) noteStat(thirdRead);
			return true;
		}
		if (!(await running(pid, third))) return false;
		if (third[19] === first[19] && (await withinScope(pid, first, scope))) {
			if (!Array.isArray(again) && againStart !== undefined) {
				scan.unreadPlaced.push({ pid, start: againStart, error: again.error });
			}
			// Any descriptor above was opened before the change, so the teardown
			// pins this process again before it signals it.
			scan.unpinned.push({ pid, start: String(third[19]) });
			return false;
		}
		if (!Array.isArray(again)) {
			if (againStart === undefined) return true;
			if (await linkedToScope(pid, third, scope)) {
				scan.unreadPlaced.push({ pid, start: againStart, error: again.error });
			} else scan.strangers.push(pid);
			return false;
		}
		if (!sameReading(second, third) || !carriesMarker(again, marker) || !(await linkedToScope(pid, second, scope))) {
			scan.strangers.push(pid);
			return false;
		}
		scan.unpinned.push({ pid, start: String(second[19]) });
		return false;
	} finally {
		if (!kept && fd >= 0) calls?.close(fd);
	}
}

/**
 * One read of /proc: every process of this spawn, pinned where a descriptor
 * could be had. `seen` holds the identities earlier scans read with the marker.
 * With `pids`, only those numbers are judged, and /proc is not listed.
 */
async function scanOwned(
	marker: string,
	scope: PtyScope,
	seen: ReadonlyMap<number, string> = new Map(),
	pids?: readonly number[],
): Promise<PtyScan> {
	const scan: PtyScan = {
		owned: [],
		unpinned: [],
		strangers: [],
		unreadPlaced: [],
		unread: [],
		unattributed: [],
		statRefused: [],
	};
	const listed = pids ?? (await fs.readdir("/proc")).filter(entry => /^\d+$/.test(entry)).map(Number);
	for (const pid of listed) await pinOwned(pid, marker, scope, scan, seen);
	scan.owned.sort((left, right) => left.pid - right.pid);
	scan.unpinned.sort((left, right) => left.pid - right.pid);
	return scan;
}

/** The judged processes that still run, each by the start mark it was judged with. */
async function stillRunning(judged: readonly PtyIdentity[]): Promise<PtyIdentity[]> {
	const alive: PtyIdentity[] = [];
	for (const entry of judged) {
		const fields = await statFields(entry.pid);
		if (fields !== undefined && String(fields[19]) === entry.start && (await running(entry.pid, fields))) {
			alive.push(entry);
		}
	}
	return alive;
}

/**
 * Why `judged`, which the final scan did not find, does not read as gone, or
 * `undefined` when it does: its number is free, holds a process that has
 * ended, or holds one with another start. Read by its pid alone, never through
 * a listing of /proc, so a pid the listing left out is still read. A stat that
 * cannot be read for another reason says nothing of the process, so it is
 * never gone, and neither is an exited leader whose threads run.
 */
async function notGone(judged: PtyIdentity): Promise<string | undefined> {
	const fields = await readStat(judged.pid);
	if (!Array.isArray(fields)) return vanished(fields) ? undefined : `stat ${fields.error}`;
	if (String(fields[19]) !== judged.start || !(await running(judged.pid, fields))) return undefined;
	return "not found by the final scan";
}

/**
 * One more `pidfd_open` for a process a scan judged and could not pin, kept
 * only while its number still names that process.
 *
 * The descriptor is opened first and the process read after: the descriptor
 * names whatever held the number when it was opened, and the judged process
 * held it before then, so a start that still reads the same is that process,
 * whatever its environment reads by now.
 */
async function pinJudged(judged: PtyIdentity): Promise<PtyProcess | undefined> {
	const calls = libcPidfd();
	const fd = calls ? calls.open(judged.pid) : -1;
	if (fd < 0) return undefined;
	if ((await stillRunning([judged])).length > 0) return { ...judged, fd };
	calls?.close(fd);
	return undefined;
}

/**
 * The one sender: `signal` to `pinned` through its descriptor, never to its
 * number, and logged in {@link ptySends} first. Rows inject the descriptor
 * calls through `pidfdCalls` and read the log; a handle's pin brings the calls
 * that opened it.
 */
function signalPinned(
	pinned: Pick<PtyProcess, "pid" | "fd">,
	signal: number,
	calls: PidfdCalls | null = libcPidfd(),
): void {
	ptySends.push({ via: "pidfd", pid: pinned.pid, signal });
	calls?.send(pinned.fd, signal);
}

function closePins(pinned: readonly PtyProcess[]): void {
	const calls = libcPidfd();
	for (const entry of pinned) calls?.close(entry.fd);
}

/** What a teardown left behind, and what it could not read or place. */
interface PtyTeardown {
	/** Processes of this spawn still running when the teardown returned. */
	readonly left: number[];
	/**
	 * Processes of this spawn no descriptor pinned within a pass's retries. None
	 * was sent anything; one still running at the end is in `left` too.
	 */
	readonly reported: number[];
	/**
	 * Pids of this spawn whose environment some scan of this teardown could not
	 * read (see {@link PtyScan}), while the final scan still finds them, held or
	 * refused, or their pid still reads the start the refusal was read under.
	 * Each carries the code of the first read refused for that pid and start: a
	 * later read that finds the marker, or none, does not clear it, and an
	 * identity that has ended by then, or whose number another process has
	 * taken, is not named. One this teardown learned by its pid and start
	 * was signalled, and is in `left` too; one only the scope's links place was
	 * sent nothing.
	 */
	readonly unreadPlaced: PtyUnread[];
	/** Numbers that changed hands while a scan read them, and that no scan placed. Never signalled. */
	readonly strangers: number[];
	/** Live pids whose environment could not be read and that nothing places: most likely another user's. */
	readonly unread: number[];
	/**
	 * Identities this teardown held as this spawn's — learned by the scope, or
	 * judged or refused under their start by a scan — that the final scan did
	 * not find and that their pid, read directly, does not show gone: the
	 * listing left the pid out, or its stat could not be read. Each is UNKNOWN,
	 * never gone, and fails the verdict. Absent means none.
	 */
	readonly unconfirmed?: PtyUnconfirmed[];
	/**
	 * Refused reads that no start places (see {@link PtyScan}), by pid, code
	 * and what the stats around each read, each once. They belong to no
	 * process, so nothing is signalled or failed for them; the verdict names
	 * them. Absent means none.
	 */
	readonly unattributed?: PtyUnattributed[];
	/**
	 * Pids nothing learned whose stat a scan could not read, by pid and code,
	 * each pair once (see {@link PtyScan}). Nothing places them, so nothing is
	 * signalled or failed for them; the verdict names them. Absent means none.
	 */
	readonly statRefused?: PtyUnread[];
}

/** A teardown that found nothing: the report the smoke verdict passes without a line. */
const cleanTeardown: PtyTeardown = { left: [], reported: [], unreadPlaced: [], strangers: [], unread: [] };

/**
 * Ends every process this spawn started and reports what is left.
 *
 * Polite first, then hard: the CLI answers SIGHUP and SIGTERM with its own
 * asynchronous shutdown, which has taken more than a minute on a loaded runner
 * (`postmortem.ts`), while `proc.kill()` alone waits for nothing under
 * `script`. Each pass reads /proc again, so a process forked between the
 * passes is signalled too, and one an earlier pass judged this spawn's is held
 * by its pid and start, however it has moved or changed its environment since.
 * A process of this spawn no descriptor pins is tried again for
 * {@link PTY_PIN_RETRY_MS}. One still unpinned after that is sent nothing — a
 * number names a process only until the kernel hands it on — and is reported,
 * and in `left` while it runs. A process a scan could not read is named with
 * its first refused read for as long as it runs, whatever a later read finds.
 * A refused read that no start places — the stats around it read two starts,
 * or the one after it could not be read — is named with its pid, its code and
 * which of those it was, and given to no process; the pid is judged again on
 * reads of its own unless the stat after it reads a process that has ended. A
 * pid nothing learned whose stat could not be read is named with its code. An
 * exited thread-group leader whose threads run is read as running, never as
 * gone.
 *
 * Gone is read, never assumed: an identity this teardown held that its final
 * scan does not find is read again by its pid, and one that does not read as
 * gone is reported as unconfirmed. One that reads gone leaves its number to
 * whatever holds it now, which no scan judged: that process is judged on
 * reads of its own, and one of this spawn's is sent SIGKILL through its pin.
 */
async function endPtyProcessTree(marker: string, scope: PtyScope): Promise<PtyTeardown> {
	// The teardown is this scope's last reader: nothing it learns after this can
	// change what this pass signals.
	await scope.stop();
	const reported: number[] = [];
	const strangers: number[] = [];
	const unread: number[] = [];
	const note = (into: number[], pids: readonly number[]): void => {
		for (const pid of pids) if (!into.includes(pid)) into.push(pid);
	};
	// The identities this teardown's scans judged this spawn's: each stays this
	// spawn's, through to SIGKILL, while its pid reads the same start.
	const seen = new Map<number, string>();
	// The first refused read of each identity, kept for the rest of the
	// teardown: a later read that finds the marker does not undo it.
	const refusals = new Map<string, PtyRefusal>();
	const unattributed: PtyUnattributed[] = [];
	const statRefused: PtyUnread[] = [];
	const identity = (entry: PtyIdentity): string => `${entry.pid}:${entry.start}`;
	// Every identity this teardown held as this spawn's, whatever pid now
	// holds the number: the final scan finds each, or it is read gone.
	const ours = new Map<string, PtyIdentity>();
	const own = (pid: number, start: string): void => {
		if (!ours.has(identity({ pid, start }))) ours.set(identity({ pid, start }), { pid, start });
	};
	for (const [pid, start] of scope.known) own(pid, start);
	const rescan = async (pids?: readonly number[]): Promise<PtyScan> => {
		const found = await scanOwned(marker, scope, seen, pids);
		for (const entry of [...found.owned, ...found.unpinned]) {
			seen.set(entry.pid, entry.start);
			own(entry.pid, entry.start);
		}
		for (const refusal of found.unreadPlaced) {
			const key = identity(refusal);
			if (!refusals.has(key)) refusals.set(key, refusal);
			own(refusal.pid, refusal.start);
		}
		for (const refusal of found.unattributed) {
			const same = (entry: PtyUnattributed): boolean =>
				entry.pid === refusal.pid && entry.error === refusal.error && entry.why === refusal.why;
			if (!unattributed.some(same)) unattributed.push(refusal);
		}
		for (const refusal of found.statRefused) {
			if (!statRefused.some(entry => entry.pid === refusal.pid && entry.error === refusal.error)) {
				statRefused.push(refusal);
			}
		}
		note(strangers, found.strangers);
		note(unread, found.unread);
		return found;
	};
	let scan = await rescan();
	for (const [signal, graceMs] of [
		[SIGTERM_NUMBER, PTY_CHILD_TERM_GRACE_MS],
		[SIGKILL_NUMBER, PTY_CHILD_KILL_GRACE_MS],
	] as const) {
		if (scan.owned.length === 0 && scan.unpinned.length === 0) break;
		const held = [...scan.owned];
		for (const entry of held) signalPinned(entry, signal);
		// Integration wait: the event is the kernel granting a descriptor it
		// refused a moment ago, which nothing announces.
		const retryUntil = Date.now() + PTY_PIN_RETRY_MS;
		let unpinned = scan.unpinned;
		while (unpinned.length > 0) {
			const refused: PtyIdentity[] = [];
			for (const judged of unpinned) {
				const late = await pinJudged(judged);
				if (late) {
					signalPinned(late, signal);
					held.push(late);
				} else if ((await stillRunning([judged])).length > 0) {
					// Gone since the scan is no finding: only one that still runs is tried again.
					refused.push(judged);
				}
			}
			unpinned = refused;
			if (unpinned.length === 0 || Date.now() >= retryUntil) break;
			await Bun.sleep(PTY_PIN_RETRY_INTERVAL_MS);
		}
		note(
			reported,
			unpinned.map(judged => judged.pid),
		);
		// Integration teardown: the event here is the kernel reaping a process in
		// another session, which no fake clock produces.
		const deadline = Date.now() + graceMs;
		while (Date.now() < deadline && (await stillRunning(held)).length > 0) await Bun.sleep(50);
		closePins(held);
		scan = await rescan();
	}
	const byPid = (first: number, second: number): number => first - second;
	const found = [...scan.owned, ...scan.unpinned, ...scan.unreadPlaced];
	// Each identity the final scan still finds, held or refused, is named with
	// the first refusal any scan of this teardown read for it.
	const alive = new Set(found.map(identity));
	// The numbers the final scan placed or named. A number it read without the
	// marker is kept in no list, so a freed one of those is read once more.
	const judgedLast = new Set([...found.map(entry => entry.pid), ...scan.strangers, ...scan.unread]);
	// Each identity it does not find is read by its pid: one that does not read
	// as gone is UNKNOWN, never gone.
	const unconfirmed: PtyUnconfirmed[] = [];
	const freed: number[] = [];
	for (const [key, judged] of ours) {
		if (alive.has(key)) continue;
		const why = await notGone(judged);
		if (why === undefined) {
			// Gone, but its number may hold a process no scan judged.
			if (!judgedLast.has(judged.pid)) note(freed, [judged.pid]);
			continue;
		}
		const error = refusals.get(key)?.error;
		unconfirmed.push(error === undefined ? { ...judged, why } : { ...judged, why, error });
	}
	unconfirmed.sort((first, second) => byPid(first.pid, second.pid));
	// A process that took such a number after the final scan read it, or whose
	// stat that scan read as gone, was judged by no scan. Each is judged now on
	// reads of its own; one of this spawn's is sent SIGKILL through its pin, and
	// is in `left` while it runs.
	const taken = await rescan(freed);
	const takenHeld = [...taken.owned];
	for (const judged of taken.unpinned) {
		const pinned = await pinJudged(judged);
		if (pinned) takenHeld.push(pinned);
		else if ((await stillRunning([judged])).length > 0) note(reported, [judged.pid]);
	}
	for (const entry of takenHeld) signalPinned(entry, SIGKILL_NUMBER);
	// Integration teardown, as above: the event is the kernel reaping the process.
	const takenDeadline = Date.now() + PTY_CHILD_KILL_GRACE_MS;
	while (Date.now() < takenDeadline && (await stillRunning(takenHeld)).length > 0) await Bun.sleep(50);
	closePins(takenHeld);
	const takenLeft = await stillRunning([...takenHeld, ...taken.unpinned]);
	const left = [...new Set([...scan.owned, ...scan.unpinned, ...takenLeft].map(entry => entry.pid))].sort(byPid);
	// So is each refused identity whose pid still reads the start it was refused
	// under, whatever the final scan read of it: one only the scope's links
	// placed is not held, so a later read without the marker leaves it out.
	const stillRefused = new Set((await stillRunning([...refusals.values()])).map(identity));
	const unreadPlaced = [...refusals]
		.filter(([key]) => alive.has(key) || stillRefused.has(key))
		.map(([, refusal]) => ({ pid: refusal.pid, error: refusal.error }))
		.sort((first, second) => byPid(first.pid, second.pid));
	closePins(scan.owned);
	const placed = new Set(unreadPlaced.map(entry => entry.pid));
	return {
		left,
		reported,
		unreadPlaced,
		strangers,
		unread: unread.filter(pid => !placed.has(pid)),
		...(unconfirmed.length > 0 ? { unconfirmed } : {}),
		...(unattributed.length > 0 ? { unattributed } : {}),
		...(statRefused.length > 0 ? { statRefused } : {}),
	};
}

describe.skipIf(!hasPtyHarness)("interactive startup changelog PTY smoke", () => {
	test(
		"does not dump packaged changelog history on first install with uncollapsed notes",
		async () => {
			await withTempAgentDir(async agentDir => {
				const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-changelog-pty-"));
				try {
					await fs.mkdir(path.join(root, "xdg-config"), { recursive: true });
					await fs.mkdir(path.join(root, "xdg-state"), { recursive: true });
					await fs.mkdir(path.join(root, "xdg-data"), { recursive: true });
					// Setup already completed, so the interactive transcript (where the startup
					// changelog renders) comes up instead of the animated setup wizard.
					await Bun.write(
						path.join(agentDir, "config.yml"),
						`setupVersion: ${CURRENT_SETUP_VERSION}\ncollapseChangelog: false\n`,
					);

					// A marker private to this spawn, so the teardown and its row below
					// name these processes and nothing else on the runner.
					const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;

					const proc = Bun.spawn(
						[
							"script",
							"-q",
							"-c",
							`${JSON.stringify(process.execPath)} ${JSON.stringify(cliEntry)}`,
							"/dev/null",
						],
						{
							cwd: repoRoot,
							stdout: "pipe",
							stderr: "pipe",
							env: {
								...process.env,
								// ci-test-ts children inherit PI_TEST_RUNTIME=1, which makes the CLI
								// headless: it paints nothing and exits once startup drains. Clear it so
								// CI runs the same painting interactive startup as a local `bun test`.
								PI_TEST_RUNTIME: undefined,
								// Running as production, the CLI would use the auth broker the developer's
								// shell names, with their token, and export its telemetry to the collector
								// their `OTEL_*` names; HOME below already hides their config.
								OMP_AUTH_BROKER_URL: undefined,
								OMP_AUTH_BROKER_TOKEN: undefined,
								OTEL_SDK_DISABLED: "true",
								HOME: root,
								XDG_CONFIG_HOME: path.join(root, "xdg-config"),
								XDG_STATE_HOME: path.join(root, "xdg-state"),
								XDG_DATA_HOME: path.join(root, "xdg-data"),
								PI_CODING_AGENT_DIR: agentDir,
								PI_PACKAGE_DIR: packageDir,
								PI_NO_TITLE: "1",
								NO_COLOR: "1",
								TERM: "xterm-256color",
								[PTY_CHILD_MARKER_VAR]: childMarker,
							},
						},
					);
					let exited = false;
					void proc.exited.then(() => {
						exited = true;
					});
					const outputs = Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text()]);

					// Where this spawn's processes may be, learned from here on, while
					// `script` still links them.
					const scope = await watchPtyScope(proc.pid, childMarker);
					let marker: string | undefined;
					let exitedBeforeStop: boolean;
					let settled: PtySettled = {
						report: { left: [], reported: [], unreadPlaced: [], strangers: [], unread: [] },
						exitWait: "ended",
					};
					try {
						// Cold-start time tracks runner load, so wait for the marker the first-run
						// path persists rather than racing it against a fixed window.
						marker = await waitForChangelogMarker(
							agentDir,
							proc.exited,
							AbortSignal.timeout(PTY_MARKER_DEADLINE_MS),
						);
						if (marker !== undefined) {
							// Genuine delay: asserting the startup changelog is absent has no event to
							// await, so give the first frames time to reach the PTY.
							await Promise.race([proc.exited, Bun.sleep(PTY_POST_MARKER_OBSERVE_MS)]);
						}
						exitedBeforeStop = exited;
					} finally {
						// `script` is the only process this test can name by its pid, and it
						// is not the one that outlives the test: it starts the shell, and the
						// CLI under it, in a session of its own. End every process of this
						// spawn, each through the descriptor that pins it, and read the
						// report before waiting on anything the teardown could not end.
						settled = await settlePtyTeardown(
							async () => await endPtyProcessTree(childMarker, scope),
							async () => {
								await outputs;
								await proc.exited;
							},
							PTY_EXIT_BOUND_MS,
						);
					}

					// The row for the leak: the teardown above returns only once every
					// process it started is gone, each through a descriptor, so a
					// `bun src/cli.ts` of this spawn can never outlive the test unnamed.
					assertPtySettled(settled, line => console.warn(line));
					expect(exitedBeforeStop).toBe(false);

					const [stdout, stderr] = await outputs;
					const output = Buffer.from(stdout).toString("utf8");
					expect(Buffer.byteLength(output)).toBeLessThan(PTY_STARTUP_OUTPUT_CEILING);
					expect(output).not.toContain("## [");
					expect(output).not.toContain(STARTUP_CHANGELOG_FULL_HINT);
					expect(stderr).not.toContain("Cannot find module");
					expect(marker).toBe(VERSION);
				} finally {
					await removeWithRetries(root);
				}
			});
		},
		PTY_TEST_TIMEOUT_MS,
	);
});

/** The rows' own instrument: live pids whose environment holds exactly `entry`. */
async function pidsWithEnvEntry(entry: string): Promise<number[]> {
	const found: number[] = [];
	for (const name of await fs.readdir("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		const pid = Number(name);
		const entries = await environEntries(pid);
		if (entries?.includes(entry) && liveFields(await statFields(pid))) found.push(pid);
	}
	return found.sort((left, right) => left - right);
}

/**
 * Ends every live process whose environment holds exactly `entry`, each through
 * its own descriptor and the one sender.
 *
 * The rows' own cleanup: a pid read from /proc names a process only until the
 * kernel reaps it, so a signal sent to that number can reach whatever holds it
 * next. The descriptor is opened first and the environment read again — by the
 * same numeric path, which is why the signal, not the read, is what the
 * descriptor makes safe: it reaches the pinned process or nobody.
 */
async function endPidsWithEnvEntry(entry: string): Promise<void> {
	const calls = libcPidfd();
	for (const pid of await pidsWithEnvEntry(entry)) {
		const fd = calls ? calls.open(pid) : -1;
		if (fd < 0) continue;
		try {
			if ((await environEntries(pid))?.includes(entry)) signalPinned({ pid, fd }, SIGKILL_NUMBER);
		} finally {
			calls?.close(fd);
		}
	}
}

/** A teardown's report, and whether the spawn's own exit was seen inside the bound. */
interface PtySettled {
	readonly report: PtyTeardown;
	readonly exitWait: "ended" | "bounded";
}

/**
 * Ends the tree first, then waits a bounded time for the spawn itself.
 *
 * The report has to reach the case's assertions. A teardown that could not end
 * the tree reports what is still running, and a wait for the exit of a process
 * that still runs lasts to the case's own timeout — which fails the case with a
 * timeout instead of with the report that explains it.
 */
async function settlePtyTeardown(
	end: () => Promise<PtyTeardown>,
	waitForExit: () => Promise<unknown>,
	boundMs: number,
): Promise<PtySettled> {
	const report = await end();
	const exitWait = await Promise.race([
		waitForExit().then(() => "ended" as const),
		Bun.sleep(boundMs).then(() => "bounded" as const),
	]);
	return { report, exitWait };
}

/**
 * The smoke case's verdict on its own teardown.
 *
 * It fails on a process of this spawn left running, on one no descriptor could
 * pin (each was sent nothing), on a live pid of this spawn whose environment
 * could not be read, on an identity of this spawn the final scan did not find
 * and that does not read as gone, and on a spawn that did not exit inside its
 * bound. A number that changed hands mid-read is no failure of this spawn's,
 * nor is a pid nothing places whose environment could not be read, most likely
 * another user's, nor a refused read no start places, nor a pid nothing
 * learned whose stat could not be read. But `print` names each, so a pass says
 * what it read once as this spawn's and could not tie to it at the end, and
 * what it could not see.
 */
function assertPtySettled(settled: PtySettled, print: (line: string) => void): void {
	const { unconfirmed = [], unattributed = [], statRefused = [], ...report } = settled.report;
	const { strangers, unread } = report;
	if (strangers.length > 0) {
		print(
			`changelog PTY teardown UNKNOWN, read with this spawn's marker, then as another process: ${strangers.join(", ")}`,
		);
	}
	if (unread.length > 0) print(`changelog PTY teardown could neither read nor place: ${unread.join(", ")}`);
	// Each with what the stats around it read: two starts, or a stat that failed.
	for (const entry of unattributed) {
		print(
			`changelog PTY teardown UNKNOWN, a refused read given to no process: ${entry.pid} (${entry.error}), ${entry.why}`,
		);
	}
	if (statRefused.length > 0) {
		const named = statRefused.map(entry => `${entry.pid} (${entry.error})`).join(", ");
		print(`changelog PTY teardown UNKNOWN, a pid nothing learned whose stat could not be read: ${named}`);
	}
	for (const entry of unconfirmed) {
		const refused = entry.error === undefined ? "" : `, first refused read ${entry.error}`;
		print(
			`changelog PTY teardown UNKNOWN, not read as gone: ${entry.pid} (start ${entry.start}, ${entry.why}${refused})`,
		);
	}
	expect({ ...report, unconfirmed }).toEqual({
		left: [],
		reported: [],
		unreadPlaced: [],
		strangers: expect.any(Array),
		unread: expect.any(Array),
		unconfirmed: [],
	});
	// With the tree gone, `script` has nothing left to wait for; a bound
	// reached here is the teardown leaving something behind, and the report
	// above says what.
	expect(settled.exitWait).toBe("ended");
}

/** `setsid` keeps the bystander below off the pty, so the hangup cannot end it instead. */
const hasSetsid = hasPtyHarness && (await Bun.file("/usr/bin/setsid").exists());

describe.skipIf(!hasSetsid)("changelog PTY teardown ownership", () => {
	test("ends this spawn's processes and leaves every other process alone", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		const decoyText = `omp changelog pty bystander ${childMarker}`;
		// Inside this spawn, holding the marker only inside another variable's
		// value: the first `sleep` is the bystander, the second replaces the
		// shell and is this spawn's own child, with the marker entry itself.
		const command =
			`env -u ${PTY_CHILD_MARKER_VAR} DIAGNOSTIC_TEXT='${decoyText}'` +
			" setsid sleep 300 </dev/null >/dev/null 2>&1 & exec sleep 300";
		const proc = Bun.spawn(["script", "-q", "-c", command, "/dev/null"], {
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
		});
		const outputs = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		// Outside this spawn, holding the marker entry itself: this test's own
		// child, in this test's session, which the teardown must never signal.
		const stranger = Bun.spawn(["sleep", "300"], {
			stdout: "ignore",
			stderr: "ignore",
			env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
		});
		try {
			const scope = await watchPtyScope(proc.pid, childMarker);
			let bystanders: number[] = [];
			let owned: number[] = [];
			// Integration setup: the event is a shell reaching its `exec`, which
			// only /proc reports.
			const deadline = Date.now() + 30_000;
			for (;;) {
				bystanders = await pidsWithEnvEntry(`DIAGNOSTIC_TEXT=${decoyText}`);
				const scan = await scanOwned(childMarker, scope);
				owned = scan.owned.map(pinned => pinned.pid);
				closePins(scan.owned);
				if (bystanders.length === 1 && owned.length >= 2) break;
				if (Date.now() >= deadline) break;
				await Bun.sleep(100);
			}

			// Must see them: `script` and the child that holds the marker entry.
			expect(owned).toContain(proc.pid);
			expect(owned.length).toBeGreaterThanOrEqual(2);
			// Must see one bystander inside this spawn, and not as one of its own.
			expect(bystanders.length).toBe(1);
			expect(owned).not.toContain(bystanders[0]);
			// Must not see the marked process outside this spawn.
			expect(owned).not.toContain(stranger.pid);

			expect(await endPtyProcessTree(childMarker, scope)).toEqual({
				left: [],
				reported: [],
				unreadPlaced: [],
				strangers: [],
				unread: expect.any(Array),
			});

			// The bystander inside this spawn names the marker in another
			// variable, so it is not this spawn's and still runs.
			expect(await pidsWithEnvEntry(`DIAGNOSTIC_TEXT=${decoyText}`)).toEqual(bystanders);
			// The marked process outside this spawn is this test's child and still
			// runs: once the tree is gone it is the only one left with the entry.
			expect(await pidsWithEnvEntry(`${PTY_CHILD_MARKER_VAR}=${childMarker}`)).toEqual([stranger.pid]);
		} finally {
			await endPidsWithEnvEntry(`DIAGNOSTIC_TEXT=${decoyText}`);
			stranger.kill("SIGKILL");
			await stranger.exited;
			proc.kill("SIGKILL");
			await outputs;
		}
	}, 90_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown pinning", () => {
	for (const handedOn of [false, true]) {
		const name = handedOn
			? "sends nothing to a pid no descriptor pins, and keeps the process that reads at its start tick this spawn's, reported and left"
			: "sends nothing to a pid no descriptor pins, and leaves it in the report while it runs";
		test(
			name,
			async () => {
				const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
				// A pid number no process holds, which no descriptor pins, while the
				// reads below answer as this spawn's `script`. In the handed-on arm,
				// from its second environment read on the number reads unmarked and
				// elsewhere, with the same start tick: a pid and a start name one
				// process, so it is the same process, moved and with a fresh
				// environment, and this spawn's.
				const present = new Set(await fs.readdir("/proc"));
				let absent = 900_000;
				while (present.has(String(absent))) absent += 1;
				fixturePids.add(absent);
				let environReads = 0;
				let unmarkedReads = 0;
				let opens = 0;
				const stranger = (): boolean => handedOn && environReads >= 2;
				const stat = (ppid: number, sid: number): string =>
					`${absent} (pty-probe) S ${ppid} ${sid} ${sid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100`;
				const readdir = vi
					.spyOn(fs, "readdir")
					.mockImplementation((async (): Promise<unknown[]> => [String(absent)]) as typeof fs.readdir);
				const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike) => {
					if (String(target) === `/proc/${absent}/environ`) {
						const handed = stranger();
						environReads += 1;
						if (handed) unmarkedReads += 1;
						return Buffer.from(handed ? "OTHER=1\0" : `${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
					}
					if (String(target) === `/proc/${absent}/stat`) return stranger() ? stat(1, 7777) : stat(absent, absent);
					throw Object.assign(new Error("not in this fixture"), { code: "ENOENT" });
				}) as typeof fs.readFile);
				const savedCalls = pidfdCalls;
				pidfdCalls = {
					open: () => {
						opens += 1;
						return -1;
					},
					send: () => {
						throw new Error("no descriptor was opened");
					},
					close: () => {},
				};
				const mark = ptySends.length;
				try {
					const ended = await endPtyProcessTree(childMarker, {
						scriptPid: absent,
						selfSid: "4343",
						sessions: new Set(),
						known: new Map(),
						stop: async () => {},
					});

					// Judged this spawn's and pinned by nothing, so it is reported and
					// sent nothing, and left while it runs: moved and unmarked or not,
					// it has the start this teardown judged it under.
					expect({
						sends: sendsTo([absent], mark),
						left: ended.left,
						reported: ended.reported,
						strangers: ended.strangers,
					}).toEqual({
						sends: [],
						left: [absent],
						reported: [absent],
						strangers: [],
					});
					// Control: the open was refused, retried, and the number was read
					// again after the retries; in the handed-on arm, unmarked.
					expect(opens).toBeGreaterThan(1);
					expect(environReads).toBeGreaterThanOrEqual(2);
					expect(unmarkedReads > 0).toBe(handedOn);
				} finally {
					pidfdCalls = savedCalls;
					fixturePids.delete(absent);
					readFile.mockRestore();
					readdir.mockRestore();
				}
			},
			60_000,
		);
	}
});

describe.skipIf(!hasSetsid)("changelog PTY teardown reparenting", () => {
	test("ends a marked child whose chain broke before the teardown's first scan", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		const entry = `${PTY_CHILD_MARKER_VAR}=${childMarker}`;
		// `script` starts a marked child in a session of its own and then exits,
		// so by the teardown nothing links the child to a pid this test knows.
		// Only a scope learned while `script` lived can still name it.
		const proc = Bun.spawn(
			["script", "-q", "-c", "setsid sleep 300 </dev/null >/dev/null 2>&1 & exec sleep 2", "/dev/null"],
			{
				stdout: "ignore",
				stderr: "ignore",
				env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
			},
		);
		try {
			const scope = await watchPtyScope(proc.pid, childMarker);
			// Integration setup: the events are a shell forking and then reaching
			// its `exec`, which only /proc reports.
			const deadline = Date.now() + 30_000;
			while (Date.now() < deadline && (await pidsWithEnvEntry(entry)).length < 3) await Bun.sleep(50);
			expect((await pidsWithEnvEntry(entry)).length).toBeGreaterThanOrEqual(3);
			await proc.exited;

			// Control: this is the case the row is for. One marked process is
			// left, `script` is gone, and no chain reaches it from `script`.
			const left = await pidsWithEnvEntry(entry);
			expect(left.length).toBe(1);
			const child = left[0] as number;
			expect(liveFields(await statFields(proc.pid))).toBe(false);
			expect(await isDescendantOf(child, proc.pid)).toBe(false);
			// Named by the scope, from the pass that read it while `script` lived.
			expect(scope.known.get(child)).toBe(String((await statFields(child))?.[19]));

			expect(await endPtyProcessTree(childMarker, scope)).toEqual({
				left: [],
				reported: [],
				unreadPlaced: [],
				strangers: [],
				unread: expect.any(Array),
			});
			expect(await pidsWithEnvEntry(entry)).toEqual([]);
		} finally {
			await endPidsWithEnvEntry(entry);
			proc.kill("SIGKILL");
			await proc.exited;
		}
	}, 90_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown report scope", () => {
	test("counts an unpinnable pid this spawn's only when it can place it", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// Two pid numbers no process holds, so `pidfd_open` pins neither, and
		// both answer with this spawn's marker entry: one below the pid this
		// scope calls `script`, and one in this test's own session, where the
		// runner and the children this file starts itself live.
		const present = new Set(await fs.readdir("/proc"));
		let inside = 900_000;
		while (present.has(String(inside))) inside += 1;
		let outside = inside + 1;
		while (present.has(String(outside))) outside += 1;
		const stat = (pid: number, ppid: number, sid: number): string =>
			`${pid} (pty-probe) S ${ppid} ${sid} ${sid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500`;
		const reads: string[] = [];
		const realReaddir = fs.readdir;
		const realReadFile = fs.readFile;
		const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (target: PathLike, options?: unknown) => {
			const entries = (await realReaddir(target as never, options as never)) as unknown[];
			return target === "/proc" ? [...entries, String(inside), String(outside)] : entries;
		}) as typeof fs.readdir);
		const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike, options?: unknown) => {
			const name = String(target);
			if (name === `/proc/${inside}/environ` || name === `/proc/${outside}/environ`) {
				reads.push(name);
				return Buffer.from(`${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
			}
			if (name === `/proc/${inside}/stat`) return stat(inside, process.pid, 4242);
			if (name === `/proc/${outside}/stat`) return stat(outside, 1, 4343);
			return await realReadFile(target as never, options as never);
		}) as typeof fs.readFile);
		try {
			const scope: PtyScope = {
				scriptPid: process.pid,
				selfSid: "4343",
				sessions: new Set(),
				known: new Map(),
				stop: async () => {},
			};
			const scan = await scanOwned(childMarker, scope);
			closePins(scan.owned);

			// The one below `script` is this spawn's, and with nothing to pin it a
			// teardown reports it; the one in this test's own session is the
			// runner's and no part of this spawn.
			expect({
				owned: scan.owned.map(entry => entry.pid),
				unpinned: scan.unpinned.map(entry => entry.pid),
				strangers: scan.strangers,
			}).toEqual({ owned: [], unpinned: [inside], strangers: [] });
			// Control: both environments were read, so the pid this scan leaves
			// out was judged rather than missed.
			expect(reads).toContain(`/proc/${inside}/environ`);
			expect(reads).toContain(`/proc/${outside}/environ`);
		} finally {
			readFile.mockRestore();
			readdir.mockRestore();
		}
	}, 60_000);
});

describe("changelog PTY teardown ordering", () => {
	test("reports what it could not end before it waits for the spawn to exit", async () => {
		const report: PtyTeardown = { left: [900_001], reported: [900_001], unreadPlaced: [], strangers: [], unread: [] };
		let waited = false;
		// A teardown that could not end the spawn below leaves it running, so it
		// never exits: the report still has to reach the case.
		const settled = await settlePtyTeardown(
			async () => report,
			async () => {
				waited = true;
				await new Promise(() => {});
			},
			250,
		);

		expect(settled.report).toEqual(report);
		expect(settled.exitWait).toBe("bounded");
		// Control: the wait was entered, so the bound is what ended it.
		expect(waited).toBe(true);
	}, 10_000);
});

describe.skipIf(!hasSetsid)("changelog PTY teardown strays", () => {
	test("ends a marked process nothing places, and leaves this test's own session alone", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		const entry = `${PTY_CHILD_MARKER_VAR}=${childMarker}`;
		// A marked process in a session of its own, below nothing this scope
		// knows: what a learner cannot reach however often it reads.
		const stray = Bun.spawn(["setsid", "sleep", "300"], {
			stdout: "ignore",
			stderr: "ignore",
			env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
		});
		// This test's own child, in this test's session, with the same entry.
		const sibling = Bun.spawn(["sleep", "300"], {
			stdout: "ignore",
			stderr: "ignore",
			env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
		});
		const sidOf = async (pid: number): Promise<string> => String((await statFields(pid))?.[3] ?? "");
		try {
			const selfSid = await sidOf(process.pid);
			// Integration setup: the event is `setsid` reaching its own session,
			// which only /proc reports.
			const deadline = Date.now() + 30_000;
			let strays: number[] = [];
			for (;;) {
				strays = [];
				const marked = await pidsWithEnvEntry(entry);
				for (const pid of marked) {
					if (pid !== sibling.pid && (await sidOf(pid)) !== selfSid) strays.push(pid);
				}
				if (marked.includes(sibling.pid) && strays.length === 1) break;
				if (Date.now() >= deadline) break;
				await Bun.sleep(50);
			}

			// Control: this is the case the row is for — one marked process in a
			// session of its own, and this test's own child in this test's.
			expect(strays.length).toBe(1);
			const strayPid = strays[0] as number;
			expect(await sidOf(sibling.pid)).toBe(selfSid);

			// A scope that learned nothing: its `script` is a number no process
			// holds, so no chain and no session can place anything.
			const present = new Set(await fs.readdir("/proc"));
			let gone = 900_000;
			while (present.has(String(gone))) gone += 1;
			const scope = await watchPtyScope(gone, childMarker);
			expect(scope.known.size).toBe(0);
			expect(scope.sessions.size).toBe(0);
			expect(await isDescendantOf(strayPid, gone)).toBe(false);

			expect(await endPtyProcessTree(childMarker, scope)).toEqual({
				left: [],
				reported: [],
				unreadPlaced: [],
				strangers: [],
				unread: expect.any(Array),
			});
			// The stray is gone by its marker alone; this test's own child runs on.
			expect(await pidsWithEnvEntry(entry)).toEqual([sibling.pid]);
		} finally {
			await endPidsWithEnvEntry(entry);
			sibling.kill("SIGKILL");
			await sibling.exited;
			stray.kill("SIGKILL");
			await stray.exited;
		}
	}, 90_000);
});

/** How a handed pid reads once its environment has been read the first time. */
interface HandedReading {
	readonly ppid: number;
	readonly sid: string;
	readonly start: number;
	/** Whether its environment still holds this spawn's marker entry. */
	readonly marked: boolean;
}

/**
 * One scan over two pid numbers no process holds, `stable` and `handed`.
 *
 * Both read as below `script`, in session 4242, with this spawn's marker,
 * until `handed`'s environment has been read once; from then on `handed`
 * reads as `after` says. With `pinHanded`, `pidfd_open` grants `handed` a
 * descriptor before any read, as it would for the process that held the
 * number then.
 */
async function scanHandedPid(
	after: HandedReading,
	pinHanded = false,
): Promise<{ scan: PtyScan; stable: number; handed: number; handedEnvironReads: number; closed: number[] }> {
	const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
	const present = new Set(await fs.readdir("/proc"));
	let stable = 900_000;
	while (present.has(String(stable))) stable += 1;
	let handed = stable + 1;
	while (present.has(String(handed))) handed += 1;
	const stat = (pid: number, ppid: number, sid: string, start: number): string =>
		`${pid} (pty-probe) S ${ppid} ${sid} ${sid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start}`;
	const marked = `${PTY_CHILD_MARKER_VAR}=${childMarker}\0`;
	let handedEnvironReads = 0;
	const realReaddir = fs.readdir;
	const realReadFile = fs.readFile;
	const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (target: PathLike, options?: unknown) => {
		const entries = (await realReaddir(target as never, options as never)) as unknown[];
		return target === "/proc" ? [...entries, String(stable), String(handed)] : entries;
	}) as typeof fs.readdir);
	const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike, options?: unknown) => {
		const name = String(target);
		if (name === `/proc/${stable}/environ`) return Buffer.from(marked);
		if (name === `/proc/${stable}/stat`) return stat(stable, process.pid, "4242", 500);
		if (name === `/proc/${handed}/environ`) {
			handedEnvironReads += 1;
			return Buffer.from(handedEnvironReads === 1 || after.marked ? marked : "REPLACEMENT=unmarked\0");
		}
		if (name === `/proc/${handed}/stat`) {
			return handedEnvironReads === 0
				? stat(handed, process.pid, "4242", 500)
				: stat(handed, after.ppid, after.sid, after.start);
		}
		return await realReadFile(target as never, options as never);
	}) as typeof fs.readFile);
	const savedPidfdCalls = pidfdCalls;
	const closed: number[] = [];
	if (pinHanded) {
		pidfdCalls = {
			open: pid => (pid === handed ? 73 : -1),
			send: () => true,
			close: fd => {
				closed.push(fd);
			},
		};
	}
	try {
		const scope: PtyScope = {
			scriptPid: process.pid,
			selfSid: "4343",
			sessions: new Set(),
			known: new Map(),
			stop: async () => {},
		};
		const scan = await scanOwned(childMarker, scope);
		closePins(scan.owned);
		return { scan, stable, handed, handedEnvironReads, closed };
	} finally {
		pidfdCalls = savedPidfdCalls;
		readFile.mockRestore();
		readdir.mockRestore();
	}
}

/** What a scan placed, by pid. */
function placed(scan: PtyScan): { owned: number[]; unpinned: number[]; strangers: number[] } {
	return {
		owned: scan.owned.map(entry => entry.pid),
		unpinned: scan.unpinned.map(entry => entry.pid),
		strangers: scan.strangers,
	};
}

describe.skipIf(process.platform !== "linux")("changelog PTY teardown report identity", () => {
	test("control: a pid that reads the same on both sides of its environment is this spawn's", async () => {
		const { scan, stable, handed, handedEnvironReads } = await scanHandedPid({
			ppid: process.pid,
			sid: "4242",
			start: 500,
			marked: true,
		});
		expect(placed(scan)).toEqual({ owned: [], unpinned: [stable, handed], strangers: [] });
		expect(handedEnvironReads).toBe(1);
	}, 60_000);

	test("a pid handed into this test's own session is a stranger, never this spawn's", async () => {
		// Another process took the number: it reads with another start, so the
		// process this scan read first, and placed, is not the one it reads now.
		const { scan, stable, handed, handedEnvironReads } = await scanHandedPid({
			ppid: 1,
			sid: "4343",
			start: 501,
			marked: true,
		});
		// What the number names now is the runner's own, and is named only as a stranger.
		expect(placed(scan)).toEqual({ owned: [], unpinned: [stable], strangers: [handed] });
		// Control: the number was judged on a second read of its environment.
		expect(handedEnvironReads).toBe(2);
		// The smoke verdict names it.
		expect(ptyPrinted({ ...cleanTeardown, strangers: scan.strangers })).toContain(String(handed));
	}, 60_000);

	test("a pid handed into a session nothing here learned is a stranger, never this spawn's", async () => {
		// Its marker was read before another process took the number, so the
		// marker alone says nothing about the process it reads as now, with
		// another start, below pid 1 in a session no link reaches.
		const { scan, stable, handed, handedEnvironReads } = await scanHandedPid({
			ppid: 1,
			sid: "7777",
			start: 501,
			marked: true,
		});
		expect(placed(scan)).toEqual({ owned: [], unpinned: [stable], strangers: [handed] });
		expect(handedEnvironReads).toBe(2);
		expect(ptyPrinted({ ...cleanTeardown, strangers: scan.strangers })).toContain(String(handed));
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown replacement marker", () => {
	// A replacement the parent chain still places — another child of the same
	// parent took the number — so only its own environment tells it apart.
	const unmarkedSibling: HandedReading = { ppid: process.pid, sid: "4242", start: 501, marked: false };

	test("an unmarked replacement after a refused open is a stranger, never this spawn's", async () => {
		const { scan, stable, handed, handedEnvironReads } = await scanHandedPid(unmarkedSibling);
		expect(placed(scan)).toEqual({ owned: [], unpinned: [stable], strangers: [handed] });
		expect(handedEnvironReads).toBe(2);
	}, 60_000);

	test("an unmarked replacement under a granted descriptor is a stranger, and the descriptor is closed", async () => {
		const { scan, stable, handed, handedEnvironReads, closed } = await scanHandedPid(unmarkedSibling, true);
		expect({ ...placed(scan), closed }).toEqual({ owned: [], unpinned: [stable], strangers: [handed], closed: [73] });
		expect(handedEnvironReads).toBe(2);
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown pinned identity", () => {
	test("judges a pinned pid that changed identity by what it can place now", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// Two live processes, so `pidfd_open` pins both, each reading as a
		// different process on the second read: one below `script`, one in the
		// runner's own session.
		const ours = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
		const stranger = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
		const selfSid = "4343";
		const statReads = new Map<number, number>();
		const stat = (pid: number, ppid: number, sid: string, start: number): string =>
			`${pid} (pty-probe) S ${ppid} ${sid} ${sid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start}`;
		const environReads: number[] = [];
		const realReadFile = fs.readFile;
		const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike, options?: unknown) => {
			const name = String(target);
			for (const [pid, ppid, sid] of [
				[ours.pid, process.pid, "4242"],
				[stranger.pid, 1, selfSid],
			] as const) {
				if (name === `/proc/${pid}/environ`) {
					environReads.push(pid);
					return Buffer.from(`${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
				}
				if (name === `/proc/${pid}/stat`) {
					const seen = (statReads.get(pid) ?? 0) + 1;
					statReads.set(pid, seen);
					return stat(pid, ppid, sid, seen === 1 ? 20 : 21);
				}
			}
			return await realReadFile(target as never, options as never);
		}) as typeof fs.readFile);
		try {
			const scope: PtyScope = {
				scriptPid: process.pid,
				selfSid,
				sessions: new Set(),
				known: new Map(),
				stop: async () => {},
			};
			const scan = await scanOwned(childMarker, scope);
			closePins(scan.owned);

			// Both stopped naming the process whose environment was read, so no
			// descriptor is kept. The one this scan can still place is this
			// spawn's, to be pinned again before it is signalled; the other is a
			// stranger.
			expect(placed(scan)).toEqual({ owned: [], unpinned: [ours.pid], strangers: [stranger.pid] });
			// Control: each identity really changed under the pin, and both
			// environments were read, so the stranger was judged rather than missed.
			expect(statReads.get(ours.pid) ?? 0).toBeGreaterThanOrEqual(2);
			expect(statReads.get(stranger.pid) ?? 0).toBeGreaterThanOrEqual(2);
			expect(environReads).toContain(ours.pid);
			expect(environReads).toContain(stranger.pid);
		} finally {
			readFile.mockRestore();
			ours.kill("SIGKILL");
			stranger.kill("SIGKILL");
			await Promise.all([ours.exited, stranger.exited]);
		}
	}, 60_000);
});

/**
 * Runs `use` beside a marked `setsid sleep 300` this file starts, and ends that
 * child by its own handle however `use` returns or throws.
 *
 * Everything after the spawn — the wait for its session, a descriptor lookup,
 * a spy, an assertion — runs inside the cleanup, so a row that fails in its
 * setup leaves nothing running.
 */
async function withMarkedChild(marker: string, use: (child: number) => Promise<void>): Promise<void> {
	const child = Bun.spawn(["setsid", "sleep", "300"], {
		stdout: "ignore",
		stderr: "ignore",
		env: { ...process.env, [PTY_CHILD_MARKER_VAR]: marker },
	});
	try {
		// Integration setup: the event is `setsid` reaching its own session,
		// which only /proc reports.
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline && (await statFields(child.pid))?.[3] !== String(child.pid)) await Bun.sleep(20);
		await use(child.pid);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
}

/** A scope whose `script` is this runner, so a child this file starts is below it. */
async function runnerScope(): Promise<PtyScope> {
	return {
		scriptPid: process.pid,
		selfSid: String((await statFields(process.pid))?.[3] ?? ""),
		sessions: new Set(),
		known: new Map(),
		stop: async () => {},
	};
}

describe.skipIf(!hasSetsid)("changelog PTY teardown signal sends", () => {
	test("ends a marked process through its descriptor and sends to no number", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		const entry = `${PTY_CHILD_MARKER_VAR}=${childMarker}`;
		// The rows' own cleanup, watched by its sends rather than by its text.
		await withMarkedChild(childMarker, async () => {
			// Control: with no descriptor calls there is nothing to send through,
			// and this row says so rather than passing quietly.
			expect(libcPidfd()).not.toBeNull();
			const marked = await pidsWithEnvEntry(entry);
			expect(marked.length).toBeGreaterThanOrEqual(1);
			const mark = ptySends.length;

			await endPidsWithEnvEntry(entry);
			// Integration wait: the event is the kernel reaping a process in
			// another session, which no fake clock produces.
			const reaped = Date.now() + PTY_CHILD_KILL_GRACE_MS;
			let left = await pidsWithEnvEntry(entry);
			while (left.length > 0 && Date.now() < reaped) {
				await Bun.sleep(50);
				left = await pidsWithEnvEntry(entry);
			}

			// One reading of the whole cleanup, so a failure names every part: it
			// ended them, and each by one SIGKILL through its descriptor, with
			// nothing sent to a number under any name, however bound.
			expect({ left, sends: sendsTo(marked, mark) }).toEqual({
				left: [],
				sends: marked.map(pid => ({ via: "pidfd", pid, signal: SIGKILL_NUMBER })),
			});
		});
	}, 60_000);
});

describe.skipIf(!hasSetsid)("changelog PTY teardown fixture cleanup", () => {
	test("a row whose descriptor setup fails leaves no marked child running", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		const entry = `${PTY_CHILD_MARKER_VAR}=${childMarker}`;
		let started = 0;
		let aliveInSetup = false;
		const savedPidfdCalls = pidfdCalls;
		try {
			const failure = await withMarkedChild(childMarker, async child => {
				// As on a host whose libc has no pidfd calls, which the signal rows
				// look up first. The child's handle took its pidfd at the spawn.
				pidfdCalls = null;
				started = child;
				aliveInSetup = liveFields(await statFields(child));
				if (!libcPidfd()) throw new Error("no pidfd calls");
			}).then(
				() => "none",
				(error: unknown) => String(error),
			);
			// Control: the setup ran beside a live child, and failed there.
			expect({ aliveInSetup, failure }).toEqual({ aliveInSetup: true, failure: "Error: no pidfd calls" });
			expect({ alive: liveFields(await statFields(started)), marked: await pidsWithEnvEntry(entry) }).toEqual({
				alive: false,
				marked: [],
			});
		} finally {
			pidfdCalls = savedPidfdCalls;
			await endPidsWithEnvEntry(entry);
		}
	}, 60_000);
});

/** What the smoke case's verdict says on `report`: "passed", or the failure that names what it found. */
function ptyVerdict(report: PtyTeardown): string {
	try {
		assertPtySettled({ report, exitWait: "ended" }, () => {});
		return "passed";
	} catch (error) {
		return String(error);
	}
}

/** What the smoke case's verdict prints on `report`, whether it passes or fails. */
function ptyPrinted(report: PtyTeardown): string {
	const printed: string[] = [];
	try {
		assertPtySettled({ report, exitWait: "ended" }, line => printed.push(line));
	} catch {} // A failing verdict prints too: the lines are what this reads.
	return printed.join("\n");
}

describe.skipIf(!hasSetsid)("changelog PTY teardown pin retries", () => {
	test("ends a child whose first descriptor open is refused through the descriptor a retry opens", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		await withMarkedChild(childMarker, async child => {
			const calls = libcPidfd();
			if (!calls) throw new Error("no pidfd calls on this host, so no open to refuse");
			const realOpen = calls.open;
			let opens = 0;
			// The first open for the child is refused, as `pidfd_open` is under
			// EMFILE or ENOMEM; every later one goes to libc.
			const open = vi.spyOn(calls, "open").mockImplementation(pid => {
				if (pid !== child) return realOpen(pid);
				opens += 1;
				return opens === 1 ? -1 : realOpen(pid);
			});
			const mark = ptySends.length;
			try {
				const ended = await endPtyProcessTree(childMarker, await runnerScope());
				// Gone, by one SIGTERM through the descriptor the retry opened, and
				// nothing sent to its number.
				expect({
					alive: liveFields(await statFields(child)),
					left: ended.left,
					reported: ended.reported,
					sends: sendsTo([child], mark),
				}).toEqual({
					alive: false,
					left: [],
					reported: [],
					sends: [{ via: "pidfd", pid: child, signal: SIGTERM_NUMBER }],
				});
				// Control: the refusal happened, and a later open is what pinned it.
				expect(opens).toBeGreaterThanOrEqual(2);
			} finally {
				open.mockRestore();
			}
		});
	}, 60_000);

	test("sends nothing to a child no descriptor can pin, and the smoke verdict names it", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		await withMarkedChild(childMarker, async child => {
			const calls = libcPidfd();
			if (!calls) throw new Error("no pidfd calls on this host, so no open to refuse");
			const realOpen = calls.open;
			// Every open for the child is refused, as on a host with no
			// `pidfd_open`: its number is all that is left, and a number is not sent to.
			const open = vi.spyOn(calls, "open").mockImplementation(pid => (pid === child ? -1 : realOpen(pid)));
			const mark = ptySends.length;
			try {
				const ended = await endPtyProcessTree(childMarker, await runnerScope());
				// Still running, reported and left, and sent nothing.
				expect({
					alive: liveFields(await statFields(child)),
					left: ended.left,
					reported: ended.reported,
					sends: sendsTo([child], mark),
				}).toEqual({ alive: true, left: [child], reported: [child], sends: [] });
				// So the smoke case fails on it, and its failure names the pid.
				expect(ptyVerdict(ended)).toContain(String(child));
			} finally {
				open.mockRestore();
			}
		});
	}, 60_000);
});

describe.skipIf(!hasSetsid)("changelog PTY teardown kill phase", () => {
	test("ends a child that ignores SIGTERM by SIGKILL through its descriptor", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		const child = Bun.spawn(["setsid", "sh", "-c", "trap '' TERM; exec sleep 300"], {
			stdout: "ignore",
			stderr: "ignore",
			env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
		});
		try {
			// Integration setup: the events are `setsid` reaching its own session
			// and the shell reaching its `exec`, which only /proc reports.
			const deadline = Date.now() + 30_000;
			let comm = "";
			for (;;) {
				const fields = await statFields(child.pid);
				comm = (await fs.readFile(`/proc/${child.pid}/comm`, "utf8").catch(() => "")).trim();
				if ((fields?.[3] === String(child.pid) && comm === "sleep") || Date.now() >= deadline) break;
				await Bun.sleep(20);
			}
			const status = await fs.readFile(`/proc/${child.pid}/status`, "utf8");
			const ignored = BigInt(`0x${/SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1] ?? "0"}`);
			// Control: the child is `sleep` in a session of its own and ignores
			// SIGTERM, so only the teardown's SIGKILL phase can end it.
			expect({ comm, ignoresTerm: ((ignored >> BigInt(SIGTERM_NUMBER - 1)) & 1n) === 1n }).toEqual({
				comm: "sleep",
				ignoresTerm: true,
			});
			const mark = ptySends.length;
			const ended = await endPtyProcessTree(childMarker, await runnerScope());
			expect({
				alive: liveFields(await statFields(child.pid)),
				left: ended.left,
				reported: ended.reported,
				sends: sendsTo([child.pid], mark),
			}).toEqual({
				alive: false,
				left: [],
				reported: [],
				sends: [
					{ via: "pidfd", pid: child.pid, signal: SIGTERM_NUMBER },
					{ via: "pidfd", pid: child.pid, signal: SIGKILL_NUMBER },
				],
			});
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown strangers", () => {
	test("names an unmarked replacement in the report and sends it nothing", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// A pid number no process holds, below `script` with this spawn's marker
		// until its environment has been read once; from then on another
		// process, unmarked, holds the number.
		const present = new Set(await fs.readdir("/proc"));
		let handed = 900_000;
		while (present.has(String(handed))) handed += 1;
		fixturePids.add(handed);
		const stat = (start: number): string =>
			`${handed} (pty-probe) S ${process.pid} 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start}`;
		let environReads = 0;
		const realReaddir = fs.readdir;
		const realReadFile = fs.readFile;
		const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (target: PathLike, options?: unknown) => {
			const entries = (await realReaddir(target as never, options as never)) as unknown[];
			return target === "/proc" ? [...entries, String(handed)] : entries;
		}) as typeof fs.readdir);
		const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike, options?: unknown) => {
			const name = String(target);
			if (name === `/proc/${handed}/environ`) {
				environReads += 1;
				return Buffer.from(
					environReads === 1 ? `${PTY_CHILD_MARKER_VAR}=${childMarker}\0` : "REPLACEMENT=unmarked\0",
				);
			}
			if (name === `/proc/${handed}/stat`) return stat(environReads === 0 ? 500 : 501);
			return await realReadFile(target as never, options as never);
		}) as typeof fs.readFile);
		const mark = ptySends.length;
		try {
			const ended = await endPtyProcessTree(childMarker, {
				scriptPid: process.pid,
				selfSid: "4343",
				sessions: new Set(),
				known: new Map(),
				stop: async () => {},
			});
			expect({
				left: ended.left,
				reported: ended.reported,
				named: ended.strangers.includes(handed),
				sends: sendsTo([handed], mark),
			}).toEqual({ left: [], reported: [], named: true, sends: [] });
			// Control: the replacement was judged on its second environment read.
			expect(environReads).toBe(2);
		} finally {
			fixturePids.delete(handed);
			readFile.mockRestore();
			readdir.mockRestore();
		}
	}, 60_000);
});

describe.skipIf(!hasSetsid)("changelog PTY teardown signal path", () => {
	test("ends a pinned child through its descriptor and sends to no number", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// The smoke case's own teardown, watched by its sends: the case itself
		// passes whichever way its children end.
		await withMarkedChild(childMarker, async child => {
			// Control: with no descriptor calls there is nothing to send through.
			expect(libcPidfd()).not.toBeNull();
			const mark = ptySends.length;
			const ended = await endPtyProcessTree(childMarker, await runnerScope());
			// One reading: the child is gone, by one SIGTERM through its
			// descriptor, and nothing reached its number under any name.
			expect({
				alive: liveFields(await statFields(child)),
				left: ended.left,
				reported: ended.reported,
				sends: sendsTo([child], mark),
			}).toEqual({
				alive: false,
				left: [],
				reported: [],
				sends: [{ via: "pidfd", pid: child, signal: SIGTERM_NUMBER }],
			});
		});
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown unread entries", () => {
	test("names a live pid nothing places whose environment it cannot read, and not one that went", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// Two pid numbers no process holds. One reads as live and refuses its
		// environment, as another user's process or one that is not dumpable
		// does; the other is gone by the time its environment is read.
		const present = new Set(await fs.readdir("/proc"));
		let refused = 900_000;
		while (present.has(String(refused))) refused += 1;
		let went = refused + 1;
		while (present.has(String(went))) went += 1;
		const stat = (pid: number): string => `${pid} (pty-probe) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500`;
		const failure = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated`), { code });
		const environReads: number[] = [];
		const realReaddir = fs.readdir;
		const realReadFile = fs.readFile;
		const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (target: PathLike, options?: unknown) => {
			const entries = (await realReaddir(target as never, options as never)) as unknown[];
			return target === "/proc" ? [...entries, String(refused), String(went)] : entries;
		}) as typeof fs.readdir);
		const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike, options?: unknown) => {
			const name = String(target);
			if (name === `/proc/${refused}/environ`) {
				environReads.push(refused);
				throw failure("EACCES");
			}
			if (name === `/proc/${went}/environ`) {
				environReads.push(went);
				throw failure("ENOENT");
			}
			if (name === `/proc/${refused}/stat`) return stat(refused);
			if (name === `/proc/${went}/stat`) {
				if (environReads.includes(went)) throw failure("ENOENT");
				return stat(went);
			}
			return await realReadFile(target as never, options as never);
		}) as typeof fs.readFile);
		try {
			const ended = await endPtyProcessTree(childMarker, await runnerScope());
			// The refused one is named, though nothing places it in this spawn;
			// the one that went is no finding.
			expect({
				left: ended.left,
				reported: ended.reported,
				unreadPlaced: ended.unreadPlaced,
				refused: ended.unread.includes(refused),
				went: ended.unread.includes(went),
			}).toEqual({ left: [], reported: [], unreadPlaced: [], refused: true, went: false });
			// Control: both environments were read, so the one left out was judged.
			expect(environReads).toEqual(expect.arrayContaining([refused, went]));
			// The smoke verdict passes on it, and says what it could not read.
			const printed: string[] = [];
			assertPtySettled({ report: ended, exitWait: "ended" }, line => printed.push(line));
			expect(printed.join("\n")).toContain(String(refused));
		} finally {
			readFile.mockRestore();
			readdir.mockRestore();
		}
	}, 60_000);
});

describe.skipIf(!hasSetsid)("changelog PTY teardown unread child", () => {
	for (const refuse of [false, true]) {
		const name = refuse
			? "sends nothing to a child below this runner whose environment it cannot read, and fails on it"
			: "control: ends the same child when its environment reads";
		test(
			name,
			async () => {
				const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
				await withMarkedChild(childMarker, async child => {
					const environ = `/proc/${child}/environ`;
					const realReadFile = fs.readFile;
					// Control: the child carries the marker, so only the refusal below
					// hides it.
					expect((await realReadFile(environ)).toString().split("\0")).toContain(
						`${PTY_CHILD_MARKER_VAR}=${childMarker}`,
					);
					let reads = 0;
					const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (
						target: PathLike,
						options?: unknown,
					) => {
						if (String(target) === environ) {
							reads += 1;
							if (refuse) throw Object.assign(new Error("EACCES: simulated"), { code: "EACCES" });
						}
						return await realReadFile(target as never, options as never);
					}) as typeof fs.readFile);
					const mark = ptySends.length;
					try {
						const ended = await endPtyProcessTree(childMarker, await runnerScope());
						// Its parent chain reaches this scope's `script`, so it is placed
						// though its marker cannot be read: sent nothing, and named.
						expect({
							alive: liveFields(await statFields(child)),
							left: ended.left,
							unreadPlaced: ended.unreadPlaced,
							unread: ended.unread.includes(child),
							sends: sendsTo([child], mark).map(send => send.via),
						}).toEqual({
							alive: refuse,
							left: [],
							unreadPlaced: refuse ? [{ pid: child, error: "EACCES" }] : [],
							unread: false,
							sends: refuse ? [] : ["pidfd"],
						});
						expect(reads).toBeGreaterThan(0);
						const verdict = ptyVerdict(ended);
						if (refuse) expect(verdict).toContain(String(child));
						else expect(verdict).toBe("passed");
					} finally {
						readFile.mockRestore();
					}
				});
			},
			60_000,
		);
	}
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown unread placement", () => {
	/**
	 * One teardown over a pid number no process holds, live in a session
	 * nothing here learned, below pid 1. Its environment reads with this
	 * spawn's marker `markedReads` times, and is refused after that.
	 */
	async function endUnreadable(
		markedReads: number,
		known: Map<number, string> | ((pid: number) => Map<number, string>),
	): Promise<{ pid: number; ended: PtyTeardown; environReads: number; sends: PtySend[] }> {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		const present = new Set(await fs.readdir("/proc"));
		let pid = 900_000;
		while (present.has(String(pid))) pid += 1;
		fixturePids.add(pid);
		let environReads = 0;
		const readdir = vi
			.spyOn(fs, "readdir")
			.mockImplementation((async (): Promise<unknown[]> => [String(pid)]) as typeof fs.readdir);
		const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike) => {
			if (String(target) === `/proc/${pid}/environ`) {
				environReads += 1;
				if (environReads <= markedReads) return Buffer.from(`${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
				throw Object.assign(new Error("EACCES: simulated"), { code: "EACCES" });
			}
			if (String(target) === `/proc/${pid}/stat`) {
				return `${pid} (pty-probe) S 1 7777 7777 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100`;
			}
			throw Object.assign(new Error("not in this fixture"), { code: "ENOENT" });
		}) as typeof fs.readFile);
		const savedCalls = pidfdCalls;
		pidfdCalls = { open: () => -1, send: () => true, close: () => {} };
		const mark = ptySends.length;
		try {
			const ended = await endPtyProcessTree(childMarker, {
				scriptPid: process.pid,
				selfSid: "4343",
				sessions: new Set(),
				known: typeof known === "function" ? known(pid) : known,
				stop: async () => {},
			});
			return { pid, ended, environReads, sends: sendsTo([pid], mark) };
		} finally {
			pidfdCalls = savedCalls;
			fixturePids.delete(pid);
			readFile.mockRestore();
			readdir.mockRestore();
		}
	}

	test("fails on a pid a scan read with the marker once its environment turns unreadable", async () => {
		const { pid, ended, environReads, sends } = await endUnreadable(1, new Map());
		// Placed by its marker on the first scan and pinned by nothing, so
		// reported; refused on the next ones, and still this spawn's by the pid
		// and start that scan read, so held through both passes and left.
		expect({ ...ended, sends }).toEqual({
			left: [pid],
			reported: [pid],
			unreadPlaced: [{ pid, error: "EACCES" }],
			strangers: [],
			unread: [],
			sends: [],
		});
		// One read on each of the three scans.
		expect(environReads).toBe(3);
		expect(ptyVerdict(ended)).toContain(String(pid));
	}, 60_000);

	for (const sameStart of [true, false]) {
		const name = sameStart
			? "fails on an unreadable pid the scope learned with the same start"
			: "control: only names an unreadable pid the scope learned with another start";
		test(
			name,
			async () => {
				const { pid, ended, environReads, sends } = await endUnreadable(
					0,
					pid => new Map([[pid, sameStart ? "100" : "99"]]),
				);
				// Learned with this start, it is this spawn's though unreadable: held
				// through both passes, read on each of the three scans, and left.
				expect({ left: ended.left, unreadPlaced: ended.unreadPlaced, unread: ended.unread, sends }).toEqual({
					left: sameStart ? [pid] : [],
					unreadPlaced: sameStart ? [{ pid, error: "EACCES" }] : [],
					unread: sameStart ? [] : [pid],
					sends: [],
				});
				expect(environReads).toBe(sameStart ? 3 : 1);
				expect(ptyVerdict(ended) === "passed").toBe(!sameStart);
			},
			60_000,
		);
	}
});

/** One marked child as /proc reads it through a teardown. */
interface MovedChild {
	/** The first environment read that fails with `error`; every later read fails the same way. None fails when absent. */
	readonly refusedFrom?: number;
	readonly error?: "EACCES" | "EPERM" | "ESRCH" | "ENOENT";
	/** Single environment reads (1-based) that fail with the code given, ahead of `refusedFrom`; the reads around them do not. */
	readonly refusedReads?: Readonly<Record<number, "EACCES" | "EPERM" | "ESRCH" | "ENOENT">>;
	/** The first environment read that finds no marker, as after an exec with a fresh environment; no later read finds it. */
	readonly unmarkedFrom?: number;
	/** Whether the scope's learning pass saw the number under start 100. */
	readonly known: boolean;
	/** Its session: `4343` is this test's own. */
	readonly sid: string;
	/** Whether another process holds the number once its environment was read: its start reads 200, not 100. */
	readonly handedOn: boolean;
	/** How many environment reads the start reads 100 for when `handedOn`. 1 by default. */
	readonly handsOnAfter?: number;
	/**
	 * How many environment reads its parent reads 2 for, and 1 from then on,
	 * as a child reparented then. 1 by default: between the first scan's two
	 * stats, so that scan reads its environment again.
	 */
	readonly movesAfter?: number;
	/** What every `pidfd_open` answers: -1, the default, pins nothing; any other is a descriptor whose sends succeed. */
	readonly fd?: number;
	/** How many `pidfd_open` calls are refused, with -1, before `fd` is granted. None by default. */
	readonly refusedOpens?: number;
	/** Whether the first signal sent to it ends it: from then on /proc has no entry for its number. */
	readonly endsOnSignal?: boolean;
}

/** One teardown over a pid number no process holds, as `child` says /proc reads it, and the smoke verdict on it. */
async function endMoved(child: MovedChild): Promise<{
	pid: number;
	ended: PtyTeardown;
	environReads: number;
	sends: PtySend[];
	verdict: string;
	printed: string;
}> {
	const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
	const present = new Set(await fs.readdir("/proc"));
	let pid = 900_000;
	while (present.has(String(pid))) pid += 1;
	fixturePids.add(pid);
	let environReads = 0;
	const readdir = vi
		.spyOn(fs, "readdir")
		.mockImplementation((async (): Promise<unknown[]> => [String(pid)]) as typeof fs.readdir);
	let gone = false;
	const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike) => {
		if (gone && String(target).startsWith(`/proc/${pid}/`)) {
			throw Object.assign(new Error("ENOENT: simulated, the process ended"), { code: "ENOENT" });
		}
		if (String(target) === `/proc/${pid}/environ`) {
			environReads += 1;
			const refusedLater = child.refusedFrom !== undefined && environReads >= child.refusedFrom;
			const code = child.refusedReads?.[environReads] ?? (refusedLater ? (child.error ?? "EACCES") : undefined);
			if (code !== undefined) throw Object.assign(new Error(`${code}: simulated`), { code });
			if (child.unmarkedFrom !== undefined && environReads >= child.unmarkedFrom) return Buffer.from("OTHER=1\0");
			return Buffer.from(`${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
		}
		if (String(target) === `/proc/${pid}/stat`) {
			const parent = environReads >= (child.movesAfter ?? 1) ? 1 : 2;
			const start = child.handedOn && environReads >= (child.handsOnAfter ?? 1) ? 200 : 100;
			return `${pid} (pty-probe) S ${parent} ${child.sid} ${child.sid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start}`;
		}
		throw Object.assign(new Error("not in this fixture"), { code: "ENOENT" });
	}) as typeof fs.readFile);
	const savedCalls = pidfdCalls;
	let opens = 0;
	pidfdCalls = {
		open: () => {
			opens += 1;
			return opens <= (child.refusedOpens ?? 0) ? -1 : (child.fd ?? -1);
		},
		send: () => {
			if (child.endsOnSignal) gone = true;
			return true;
		},
		close: () => {},
	};
	const mark = ptySends.length;
	try {
		const ended = await endPtyProcessTree(childMarker, {
			scriptPid: process.pid,
			selfSid: "4343",
			sessions: new Set(),
			known: new Map(child.known ? [[pid, "100"]] : []),
			stop: async () => {},
		});
		return {
			pid,
			ended,
			environReads,
			sends: sendsTo([pid], mark),
			verdict: ptyVerdict(ended),
			printed: ptyPrinted(ended),
		};
	} finally {
		pidfdCalls = savedCalls;
		fixturePids.delete(pid);
		readFile.mockRestore();
		readdir.mockRestore();
	}
}

describe.skipIf(process.platform !== "linux")("changelog PTY teardown refused re-read", () => {
	/**
	 * Each child moves between the first scan's two stats, so a scan that read
	 * its marker and learned nothing before reads its environment again. One
	 * this spawn's is pinned by nothing here, so it is reported, sent nothing,
	 * and left; a stranger is named by the verdict, which passes on it.
	 */
	const cases: readonly { name: string; child: MovedChild; ours: boolean; reads: number }[] = [
		...(["EACCES", "ESRCH", "ENOENT"] as const).map(error => ({
			name: `a child the scope learned stays this spawn's when its environment re-read fails with ${error}, and the verdict names it and the error`,
			child: { refusedFrom: 2, error, known: true, sid: "4343", handedOn: false },
			ours: true,
			reads: 3,
		})),
		{
			name: "a child only this scan's first read learned stays this spawn's when its environment re-read is refused",
			child: { refusedFrom: 2, error: "EACCES", known: false, sid: "7777", handedOn: false },
			ours: true,
			reads: 4,
		},
		{
			name: "a child this scan's first read found this spawn's stays this spawn's when its re-read after a move reads the marker",
			child: { known: false, sid: "7777", handedOn: false },
			ours: true,
			reads: 4,
		},
		{
			name: "control: a learned child refused on its first read fails the verdict, which names it and the error",
			child: { refusedFrom: 1, error: "EACCES", known: true, sid: "4343", handedOn: false },
			ours: true,
			reads: 3,
		},
		{
			name: "a learned child whose first read fails with ENOENT while its start still matches fails the verdict",
			child: { refusedFrom: 1, error: "ENOENT", known: true, sid: "4343", handedOn: false },
			ours: true,
			reads: 3,
		},
		{
			name: "control: a number another process took before the re-read is a stranger, sent nothing",
			child: { refusedFrom: 2, error: "EACCES", known: true, sid: "7777", handedOn: true },
			ours: false,
			reads: 2,
		},
		{
			name: "control: a number another process took before a readable re-read is a stranger, sent nothing",
			child: { known: true, sid: "7777", handedOn: true },
			ours: false,
			reads: 2,
		},
		{
			name: "control: a marked child of this test's own session that nothing learned is a stranger when its re-read is refused",
			child: { refusedFrom: 2, error: "EACCES", known: false, sid: "4343", handedOn: false },
			ours: false,
			reads: 2,
		},
		{
			name: "control: a marked child of this test's own session that nothing learned is a stranger when its re-read reads the marker",
			child: { known: false, sid: "4343", handedOn: false },
			ours: false,
			reads: 2,
		},
	];
	for (const { name, child, ours, reads } of cases) {
		test(
			name,
			async () => {
				const { pid, ended, environReads, sends, verdict, printed } = await endMoved(child);
				const error = child.refusedFrom === undefined ? undefined : child.error;
				expect({
					...ended,
					sends,
					environReads,
					verdict: {
						passed: verdict === "passed",
						pid: verdict.includes(String(pid)),
						error: error !== undefined && verdict.includes(error),
					},
					// Never silent: the verdict fails on it, or passes and prints it.
					named: `${verdict}\n${printed}`.includes(String(pid)),
				}).toEqual({
					left: ours ? [pid] : [],
					reported: ours ? [pid] : [],
					unreadPlaced: ours && error !== undefined ? [{ pid, error }] : [],
					strangers: ours ? [] : [pid],
					unread: [],
					sends: [],
					environReads: reads,
					verdict: { passed: !ours, pid: ours, error: ours && error !== undefined },
					named: true,
				});
			},
			60_000,
		);
	}
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown learned identity", () => {
	/** The sends a child pinned by every scan gets: SIGTERM, then SIGKILL, each through its pidfd. */
	const termThenKill = (pid: number): PtySend[] => [
		{ via: "pidfd", pid, signal: SIGTERM_NUMBER },
		{ via: "pidfd", pid, signal: SIGKILL_NUMBER },
	];

	for (const moves of [true, false]) {
		const name = moves
			? "sends SIGKILL to a child an earlier scan owned and sent SIGTERM, when its parent changes during the next scan"
			: "control: sends SIGKILL to the same child when it stays where it is";
		test(
			name,
			async () => {
				// Owned by its marker on the first scan, in a session nothing here
				// learned, and sent SIGTERM; it outlives the grace, and in the moving
				// arm its parent changes while the next scan reads its environment.
				const { pid, ended, environReads, sends, verdict } = await endMoved({
					known: false,
					sid: "7777",
					handedOn: false,
					movesAfter: moves ? 2 : 1_000,
					fd: 77,
				});
				expect({ ...ended, sends, environReads, named: verdict.includes(String(pid)) }).toEqual({
					...cleanTeardown,
					left: [pid],
					sends: termThenKill(pid),
					environReads: 3,
					named: true,
				});
			},
			60_000,
		);
	}

	test("sends SIGKILL to a child an earlier scan owned and sent SIGTERM, when its environment then refuses every read", async () => {
		const { pid, ended, environReads, sends, verdict } = await endMoved({
			refusedFrom: 2,
			error: "EACCES",
			known: false,
			sid: "7777",
			handedOn: false,
			movesAfter: 1_000,
			fd: 77,
		});
		// Still this spawn's by the pid and start the first scan owned, so held
		// through SIGKILL; left, and named with the error its reads fail with.
		expect({
			...ended,
			sends,
			environReads,
			named: { pid: verdict.includes(String(pid)), error: verdict.includes("EACCES") },
		}).toEqual({
			...cleanTeardown,
			left: [pid],
			unreadPlaced: [{ pid, error: "EACCES" }],
			sends: termThenKill(pid),
			environReads: 3,
			named: { pid: true, error: true },
		});
	}, 60_000);

	for (const unmarked of [true, false]) {
		const name = unmarked
			? "keeps a child the scope learned this spawn's when its environment reads without the marker under the same start"
			: "control: keeps the same learned child this spawn's while its environment holds the marker";
		test(
			name,
			async () => {
				// Pinned by nothing, so reported, sent nothing, and left.
				const { pid, ended, environReads, sends, verdict } = await endMoved({
					unmarkedFrom: unmarked ? 1 : undefined,
					known: true,
					sid: "7777",
					handedOn: false,
					movesAfter: 1_000,
				});
				expect({ ...ended, sends, environReads, named: verdict.includes(String(pid)) }).toEqual({
					...cleanTeardown,
					left: [pid],
					reported: [pid],
					sends: [],
					environReads: 3,
					named: true,
				});
			},
			60_000,
		);
	}

	for (const retried of [false, true]) {
		const name = retried
			? "pins a learned child whose environment reads without the marker on a retried open, and sends it SIGTERM, then SIGKILL"
			: "sends SIGTERM, then SIGKILL, through its pidfd to a learned child whose environment reads without the marker";
		test(
			name,
			async () => {
				// In the retried arm the first scan's open is refused, so the
				// descriptor that carries SIGTERM is one a retry opens.
				const { pid, ended, environReads, sends, verdict } = await endMoved({
					unmarkedFrom: 1,
					known: true,
					sid: "7777",
					handedOn: false,
					movesAfter: 1_000,
					fd: 77,
					refusedOpens: retried ? 1 : 0,
				});
				expect({ ...ended, sends, environReads, named: verdict.includes(String(pid)) }).toEqual({
					...cleanTeardown,
					left: [pid],
					sends: termThenKill(pid),
					environReads: 3,
					named: true,
				});
			},
			60_000,
		);
	}

	for (const handedOn of [false, true]) {
		const name = handedOn
			? "control: names a number another process took, unmarked, as a stranger, and sends it nothing"
			: "holds and names a child the scope learned that moves and then execs with a fresh environment";
		test(
			name,
			async () => {
				// The scope learned it; its parent changes between the first scan's
				// two stats, and every environment read after the first finds no
				// marker. In the control arm the number reads with another start.
				const { pid, ended, environReads, sends, verdict, printed } = await endMoved({
					unmarkedFrom: 2,
					known: true,
					sid: "7777",
					handedOn,
				});
				expect({
					...ended,
					sends,
					environReads,
					passed: verdict === "passed",
					named: `${verdict}\n${printed}`.includes(String(pid)),
				}).toEqual(
					handedOn
						? { ...cleanTeardown, strangers: [pid], sends: [], environReads: 2, passed: true, named: true }
						: {
								...cleanTeardown,
								left: [pid],
								reported: [pid],
								sends: [],
								environReads: 3,
								passed: false,
								named: true,
							},
				);
			},
			60_000,
		);
	}
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown first refusal", () => {
	/**
	 * Each child's environment refuses one read, and a later read finds the
	 * marker or refuses with another code. The child is pinned by nothing here,
	 * so it is reported, sent nothing, and left: while it runs at the end, the
	 * report and the verdict name it with the first refusal's code.
	 */
	const held: readonly { name: string; child: MovedChild; error: string; reads: number }[] = [
		{
			name: "names the first refusal of a learned child whose first read fails with ESRCH and whose later reads find the marker",
			child: { refusedReads: { 1: "ESRCH" }, known: true, sid: "4343", handedOn: false, movesAfter: 1_000 },
			error: "ESRCH",
			reads: 3,
		},
		{
			name: "names the first refusal of a moved child this scan's first read found this spawn's, when only its re-read is refused",
			child: { refusedReads: { 2: "EACCES" }, known: false, sid: "7777", handedOn: false },
			error: "EACCES",
			reads: 4,
		},
		{
			name: "names the first refusal's code, not a later one, when a learned child's reads fail with another code after it",
			child: {
				refusedReads: { 1: "EPERM" },
				refusedFrom: 2,
				error: "EACCES",
				known: true,
				sid: "4343",
				handedOn: false,
				movesAfter: 1_000,
			},
			error: "EPERM",
			reads: 3,
		},
	];
	for (const { name, child, error, reads } of held) {
		test(
			name,
			async () => {
				const { pid, ended, environReads, sends, verdict } = await endMoved(child);
				expect({
					...ended,
					sends,
					environReads,
					verdict: {
						passed: verdict === "passed",
						pid: verdict.includes(String(pid)),
						error: verdict.includes(error),
					},
				}).toEqual({
					...cleanTeardown,
					left: [pid],
					reported: [pid],
					unreadPlaced: [{ pid, error }],
					sends: [],
					environReads: reads,
					verdict: { passed: false, pid: true, error: true },
				});
			},
			60_000,
		);
	}

	for (const ending of ["signal", "handed on"] as const) {
		const name =
			ending === "signal"
				? "control: does not name a refused child that its SIGTERM ends before the final scan"
				: "control: does not name a refused child whose number another process, unmarked, takes before the final scan";
		test(
			name,
			async () => {
				// Learned, refused on its first read, and pinned, so sent SIGTERM.
				// Then it ends, or its number reads another start without the
				// marker: the identity the refusal was read for is gone. A number
				// handed on is read once more after the final scan, as a freed
				// number that scan placed in no list.
				const { pid, ended, environReads, sends, verdict } = await endMoved({
					refusedReads: { 1: "EACCES" },
					known: true,
					sid: "4343",
					handedOn: ending === "handed on",
					handsOnAfter: 2,
					unmarkedFrom: 2,
					movesAfter: 1_000,
					fd: 77,
					endsOnSignal: ending === "signal",
				});
				expect({ ...ended, sends, environReads, passed: verdict === "passed" }).toEqual({
					...cleanTeardown,
					sends: [{ via: "pidfd", pid, signal: SIGTERM_NUMBER }],
					environReads: ending === "signal" ? 1 : 3,
					passed: true,
				});
			},
			60_000,
		);
	}
});

/**
 * A child that answers SIGHUP and, with `0`, turns itself not dumpable once
 * the scope has had time to learn it, so its environment refuses every reader
 * but root from then on. Its ready file is renamed into place, so a reader
 * that sees it also reads its text.
 */
const UNDUMPABLE_CHILD = `import { dlopen, FFIType } from "bun:ffi";
import { renameSync } from "node:fs";
const [pidFile, dumpable] = process.argv.slice(2);
process.on("SIGHUP", () => {});
await Bun.write(pidFile, String(process.pid));
await Bun.sleep(1500);
let rc = "skipped";
if (dumpable === "0") {
	const libc = dlopen("libc.so.6", {
		prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
	});
	rc = String(libc.symbols.prctl(4, 0n, 0n, 0n, 0n));
}
await Bun.write(pidFile + ".ready.tmp", rc);
renameSync(pidFile + ".ready.tmp", pidFile + ".ready");
setInterval(() => {}, 1 << 30);
`;

describe.skipIf(!hasSetsid)("changelog PTY teardown undumpable child", () => {
	for (const dumpable of [true, false]) {
		const name = dumpable
			? "control: ends a dumpable child of the spawn"
			: "ends a child of the spawn that turned not dumpable through its pidfd, by the pid and start the scope learned";
		test(
			name,
			async () => {
				const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
				const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-changelog-undumpable-"));
				const program = path.join(dir, "child.ts");
				await Bun.write(program, UNDUMPABLE_CHILD);
				const pidFile = path.join(dir, "pid");
				const command =
					`${JSON.stringify(process.execPath)} ${JSON.stringify(program)} ${JSON.stringify(pidFile)} ${dumpable ? 1 : 0}` +
					" </dev/null >/dev/null 2>&1 & exec sleep 300";
				const proc = Bun.spawn(["script", "-q", "-c", command, "/dev/null"], {
					stdout: "ignore",
					stderr: "ignore",
					env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
				});
				let childPid = 0;
				try {
					const scope = await watchPtyScope(proc.pid, childMarker);
					// Integration setup: the event is the child's own `prctl`, which
					// only its ready file reports.
					const deadline = Date.now() + 30_000;
					while (Date.now() < deadline && !(await Bun.file(`${pidFile}.ready`).exists())) await Bun.sleep(50);
					childPid = Number(await Bun.file(pidFile).text());
					const prctl = await Bun.file(`${pidFile}.ready`).text();
					// Genuine delay: one more learning pass after the change.
					await Bun.sleep(600);
					const environ = await fs.readFile(`/proc/${childPid}/environ`).then(
						() => "read",
						(error: unknown) => String((error as NodeJS.ErrnoException).code),
					);
					// Control: the scope learned the child, and its environment now
					// reads as this arm intends.
					expect({
						known: scope.known.get(childPid) === String((await statFields(childPid))?.[19]),
						environ,
						prctl,
					}).toEqual({ known: true, environ: dumpable ? "read" : "EACCES", prctl: dumpable ? "skipped" : "0" });

					const mark = ptySends.length;
					const ended = await endPtyProcessTree(childMarker, scope);
					// In the not-dumpable arm its environment refuses the teardown, but
					// the scope learned its pid and start, so it is this spawn's: ended
					// through its pidfd, like the dumpable one.
					expect({
						alive: liveFields(await statFields(childPid)),
						left: ended.left,
						reported: ended.reported,
						unreadPlaced: ended.unreadPlaced,
						sends: sendsTo([childPid], mark).map(send => send.via),
					}).toEqual({
						alive: false,
						left: [],
						reported: [],
						unreadPlaced: [],
						sends: ["pidfd"],
					});
					expect(ptyVerdict(ended)).toBe("passed");
				} finally {
					if (childPid > 0) {
						const calls = libcPidfd();
						const fd = calls ? calls.open(childPid) : -1;
						if (fd >= 0) {
							signalPinned({ pid: childPid, fd }, SIGKILL_NUMBER);
							calls?.close(fd);
						}
					}
					proc.kill("SIGKILL");
					await proc.exited;
					await fs.rm(dir, { recursive: true, force: true });
				}
			},
			90_000,
		);
	}
});

describe("changelog PTY smoke verdict", () => {
	const clean: PtyTeardown = { left: [], reported: [], unreadPlaced: [], strangers: [], unread: [] };

	test("fails on an unreadable pid this spawn places, and names it and its error", () => {
		const verdict = ptyVerdict({ ...clean, unreadPlaced: [{ pid: 900_001, error: "EACCES" }] });
		expect({ pid: verdict.includes("900001"), error: verdict.includes("EACCES") }).toEqual({
			pid: true,
			error: true,
		});
		// Control: the same report without it passes.
		expect(ptyVerdict(clean)).toBe("passed");
	});

	test("passes on an unreadable pid nothing places, and prints it", () => {
		const printed: string[] = [];
		assertPtySettled({ report: { ...clean, unread: [900_002] }, exitWait: "ended" }, line => printed.push(line));
		expect(printed.join("\n")).toContain("900002");
		// Control: with nothing unread it prints nothing.
		const quiet: string[] = [];
		assertPtySettled({ report: clean, exitWait: "ended" }, line => quiet.push(line));
		expect(quiet).toEqual([]);
	});

	test("passes on a number that changed hands, and prints it as UNKNOWN", () => {
		const printed: string[] = [];
		assertPtySettled({ report: { ...clean, strangers: [900_003] }, exitWait: "ended" }, line => printed.push(line));
		expect(printed.join("\n")).toContain("UNKNOWN");
		expect(printed.join("\n")).toContain("900003");
	});
});

/**
 * The rows' own end for a handle's child: while Bun has not reaped it, a fresh
 * pidfd still names it, and SIGKILL goes through that.
 */
async function endHandle(handle: Subprocess): Promise<void> {
	if (handle.exitCode === null && handle.signalCode === null) {
		const calls = libcPidfd();
		const fd = calls ? calls.open(handle.pid) : -1;
		if (fd >= 0) {
			signalPinned({ pid: handle.pid, fd }, SIGKILL_NUMBER, calls);
			calls?.close(fd);
		}
	}
	await handle.exited;
}

describe.skipIf(process.platform !== "linux")("changelog PTY handle sends", () => {
	test("pins a handle's child before Bun can reap it, and sends its kill through that pidfd", async () => {
		// Control: with no descriptor calls nothing could be pinned.
		expect(libcPidfd()).not.toBeNull();
		const child = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		// Holds the thread until the child has exited, and a while after. Bun
		// reaps on its event loop, so for as long as one turn runs the child
		// stays unreaped, a zombie below this runner: as it was in the turn its
		// spawn returned, when its handle took the pidfd.
		const exitedBy = Date.now() + 2_000;
		while (Date.now() < exitedBy && statFieldsNow(child.pid)?.[0] !== "Z") {
			// The measurement is that this turn holds the thread.
		}
		const exited = statFieldsNow(child.pid)?.slice(0, 2);
		const heldUntil = Date.now() + 300;
		while (Date.now() < heldUntil) {
			// As above.
		}
		const held = statFieldsNow(child.pid)?.slice(0, 2);
		const mark = ptySends.length;
		child.kill();
		await child.exited;
		expect({ exited, held, sends: sendsTo([child.pid], mark) }).toEqual({
			exited: ["Z", String(process.pid)],
			held: ["Z", String(process.pid)],
			sends: [{ via: "pidfd", pid: child.pid, signal: SIGTERM_NUMBER }],
		});
		// Control: once the event loop ran, Bun reaped it, and this reading sees that.
		expect(statFieldsNow(child.pid)?.[1]).not.toBe(String(process.pid));
	}, 30_000);

	test("ends a handle's running child by its kill, through the pidfd its spawn took", async () => {
		const child = Bun.spawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		const mark = ptySends.length;
		try {
			child.kill();
			const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
			expect({ ended, signal: child.signalCode, sends: sendsTo([child.pid], mark) }).toEqual({
				ended: true,
				signal: "SIGTERM",
				sends: [{ via: "pidfd", pid: child.pid, signal: SIGTERM_NUMBER }],
			});
		} finally {
			await endHandle(child);
		}
	}, 30_000);

	test("sends nothing for a handle whose pidfd its spawn could not take, and logs that", async () => {
		const calls = libcPidfd();
		expect(calls).not.toBeNull();
		const child = (() => {
			pidfdCalls = {
				open: () => -1,
				send: () => {
					throw new Error("no descriptor was opened");
				},
				close: () => {},
			};
			try {
				return Bun.spawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			} finally {
				pidfdCalls = calls;
			}
		})();
		const mark = ptySends.length;
		try {
			child.kill();
			// Genuine delay: a kill that was not made has no event to await.
			const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(500).then(() => false)]);
			expect({ ended, sends: sendsTo([child.pid], mark) }).toEqual({
				ended: false,
				sends: [{ via: "unpinned", pid: child.pid, signal: SIGTERM_NUMBER }],
			});
		} finally {
			await endHandle(child);
		}
	}, 30_000);

	test("keeps no pidfd for a handle whose number names a process with another parent, and sends it nothing", async () => {
		const calls = libcPidfd();
		expect(calls).not.toBeNull();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-changelog-handed-on-"));
		const pidFile = path.join(dir, "grandchild");
		const ready = JSON.stringify(pidFile);
		// `sh` is this file's child; the `sleep` it starts is not: its parent is `sh`.
		const sh = Bun.spawn(["sh", "-c", `sleep 300 & echo $! > ${ready}.tmp && mv ${ready}.tmp ${ready}; wait`], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		let grandchild = 0;
		const never = new Promise<number>(() => {});
		// Shaped as handles. `handedOn` is what a handle would hold had its number
		// been handed on before its spawn's turn took the pidfd: a live process
		// whose parent is not this runner, made without a real pid reuse.
		const handedOn = { pid: 0, exitCode: null, signalCode: null, exited: never };
		const direct = { pid: sh.pid, exitCode: null, signalCode: null, exited: never };
		try {
			// Integration setup: the event is `sh` starting its child, which only
			// its pid file reports.
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline && !(await Bun.file(pidFile).exists())) await Bun.sleep(20);
			grandchild = Number((await Bun.file(pidFile).text()).trim());
			handedOn.pid = grandchild;
			const parentOfGrandchild = statFieldsNow(grandchild)?.[1];
			pinHandle(handedOn as unknown as Subprocess);
			pinHandle(direct as unknown as Subprocess);
			const mark = ptySends.length;
			killThroughPin.call(handedOn as unknown as Subprocess, "SIGKILL");
			// Genuine delay: a kill that was not made has no event to await.
			await Bun.sleep(300);
			expect({
				// Setup control: the number names a live process whose parent is `sh`.
				parentIsSh: parentOfGrandchild === String(sh.pid),
				// Control: the same call keeps a pidfd for a number whose parent is this runner.
				directPinned: (handlePins.get(direct)?.fd ?? -1) >= 0,
				handedOnPin: handlePins.get(handedOn) === null ? "none" : "kept",
				grandchildAlive: liveFields(await statFields(grandchild)),
				sends: sendsTo([grandchild], mark),
			}).toEqual({
				parentIsSh: true,
				directPinned: true,
				handedOnPin: "none",
				grandchildAlive: true,
				sends: [{ via: "unpinned", pid: grandchild, signal: SIGKILL_NUMBER }],
			});
		} finally {
			for (const shaped of [handedOn, direct]) {
				const pin = handlePins.get(shaped);
				if (pin) pin.calls.close(pin.fd);
			}
			if (grandchild > 0 && calls) {
				const fd = calls.open(grandchild);
				if (fd >= 0) {
					signalPinned({ pid: grandchild, fd }, SIGKILL_NUMBER, calls);
					calls.close(fd);
				}
			}
			await endHandle(sh);
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("sends nothing for a reaped handle's kill, though its pin's old descriptor number now pins another child", async () => {
		const calls = libcPidfd();
		expect(calls).not.toBeNull();
		if (!calls) return;
		const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
		const old = Bun.spawn(["true"], quiet);
		const oldFd = handlePins.get(old)?.fd ?? -1;
		await old.exited;
		// The pin closes its descriptor once the handle's exit settles; that runs first.
		await Bun.sleep(0);
		// The freed number goes to the next pidfd opened: the victim's own pin,
		// taken in its spawn's turn, or one of the opens below.
		const victim = Bun.spawn(["sleep", "300"], quiet);
		const victimPinFd = handlePins.get(victim)?.fd ?? -1;
		const extra: number[] = [];
		let hit = victimPinFd === oldFd ? oldFd : -1;
		try {
			for (let opened = 0; opened < 512 && hit < 0 && oldFd >= 0; opened += 1) {
				const fd = calls.open(victim.pid);
				if (fd < 0) break;
				if (fd === oldFd) hit = fd;
				else extra.push(fd);
			}
			for (const fd of extra) calls.close(fd);
			const mark = ptySends.length;
			old.kill("SIGKILL");
			// Genuine delay: a kill that was not made has no event to await.
			await Bun.sleep(300);
			expect({
				oldPinned: oldFd >= 0,
				// Setup control: the reaped handle's old descriptor number now pins the victim.
				reused: hit >= 0 && hit === oldFd,
				victimAlive: victim.exitCode === null && victim.signalCode === null,
				sends: sendsTo([old.pid, victim.pid], mark),
			}).toEqual({ oldPinned: true, reused: true, victimAlive: true, sends: [] });
		} finally {
			if (hit >= 0 && hit !== victimPinFd) calls.close(hit);
			await endHandle(victim);
		}
	}, 30_000);
});

/** What one scripted pid has seen of a teardown so far. */
interface ScriptedProc {
	/** Reads of its environment so far. */
	reads: number;
	/** Reads of its stat so far, this one included. */
	stats: number;
	/** Whether the teardown has sent it SIGTERM. */
	term: boolean;
	/** Whether the teardown has sent it SIGKILL. */
	kill: boolean;
}

/** One pid number no process holds, as /proc reads it through one teardown. In session 7123. */
interface ScriptedChild {
	/** Whether the scope's learning pass saw the number under start 555. */
	readonly known?: boolean;
	/** Whether the scope learned its session from another process. */
	readonly sessionKnown?: boolean;
	/** What each read of its environment finds: `unmarked` is an environment without the marker. */
	readonly environ: (proc: ScriptedProc) => "marker" | "unmarked" | "EACCES" | "EPERM" | "EMFILE" | "ESRCH";
	/** Its start mark: 555 unless this says otherwise. */
	readonly start?: (proc: ScriptedProc) => string;
	/** Its parent: pid 1 unless this says otherwise. */
	readonly parent?: (proc: ScriptedProc) => number;
	/** Whether a listing of /proc names the number: always unless this says otherwise. */
	readonly listed?: (proc: ScriptedProc) => boolean;
	/** Whether a read of its stat is refused: never unless this says so. */
	readonly statRefused?: (proc: ScriptedProc) => boolean;
	/** The code a refused stat read fails with: EACCES unless this says otherwise. */
	readonly statError?: "EACCES" | "EIO" | "EMFILE" | "ENOENT" | "ESRCH";
	/** The state its stat reads: `S` unless this says otherwise. */
	readonly state?: (proc: ScriptedProc) => string;
	/**
	 * What a listing of its `task` directory finds: only its own number unless
	 * this says that another thread runs, or that the listing is refused.
	 */
	readonly threads?: (proc: ScriptedProc) => boolean | "EACCES";
	/** The signal that ends it, after which /proc has no entry for its number. None ends it when absent. */
	readonly endsOn?: "term" | "kill";
	/**
	 * Whether a second made-up pid runs beside it: learned under start 555,
	 * marked, pinned, and ended by its first signal, so the teardown scans once
	 * more though it holds nothing else.
	 */
	readonly helper?: boolean;
}

/**
 * One teardown over a pid number no process holds, as `child` says /proc reads
 * it, with every `pidfd_open` on it granted, and the smoke verdict on it.
 * `after` is its stat as /proc reads it once the teardown has returned; the
 * helper's signals are not in `signals`.
 */
async function endScripted(child: ScriptedChild): Promise<{
	pid: number;
	ended: PtyTeardown;
	signals: PtySend["signal"][];
	verdict: string;
	printed: string[];
	after: string[] | undefined;
}> {
	const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
	const present = new Set(await fs.readdir("/proc"));
	let pid = 900_000;
	while (present.has(String(pid))) pid += 1;
	fixturePids.add(pid);
	let helper = pid + 1;
	while (present.has(String(helper))) helper += 1;
	fixturePids.add(helper);
	let helperGone = !child.helper;
	const proc: ScriptedProc = { reads: 0, stats: 0, term: false, kill: false };
	const gone = (): boolean => (child.endsOn === "term" && proc.term) || (child.endsOn === "kill" && proc.kill);
	const failure = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated`), { code });
	const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (target: PathLike): Promise<unknown[]> => {
		if (String(target) === "/proc") {
			return [
				...(!gone() && (child.listed?.(proc) ?? true) ? [String(pid)] : []),
				...(helperGone ? [] : [String(helper)]),
			];
		}
		if (String(target) === `/proc/${pid}/task` && !gone()) {
			const threads = child.threads?.(proc) ?? false;
			if (threads === "EACCES") throw failure(threads);
			return threads ? [String(pid), String(pid + 500)] : [String(pid)];
		}
		if (String(target) === `/proc/${helper}/task` && !helperGone) return [String(helper)];
		throw failure("ENOENT");
	}) as typeof fs.readdir);
	const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike) => {
		if (String(target).startsWith(`/proc/${helper}/`)) {
			if (helperGone) throw failure("ENOENT");
			if (String(target).endsWith("/environ")) return Buffer.from(`${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
			return `${helper} (pty-helper) S 1 7123 7123 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555`;
		}
		if (gone() && String(target).startsWith(`/proc/${pid}/`)) throw failure("ENOENT");
		if (String(target) === `/proc/${pid}/environ`) {
			proc.reads += 1;
			const found = child.environ(proc);
			if (found === "unmarked") return Buffer.from("OTHER=1\0");
			if (found !== "marker") throw failure(found);
			return Buffer.from(`${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
		}
		if (String(target) === `/proc/${pid}/stat`) {
			proc.stats += 1;
			if (child.statRefused?.(proc)) throw failure(child.statError ?? "EACCES");
			const state = child.state?.(proc) ?? "S";
			const parent = child.parent?.(proc) ?? 1;
			const start = child.start?.(proc) ?? "555";
			return `${pid} (pty-probe) ${state} ${parent} 7123 7123 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start}`;
		}
		throw failure("ENOENT");
	}) as typeof fs.readFile);
	const savedCalls = pidfdCalls;
	pidfdCalls = {
		open: number => (number === pid && !gone() ? 172 : number === helper && !helperGone ? 173 : -1),
		send: (fd, signal) => {
			if (fd === 173) {
				helperGone = true;
				return true;
			}
			if (signal === SIGTERM_NUMBER) proc.term = true;
			if (signal === SIGKILL_NUMBER) proc.kill = true;
			return true;
		},
		close: () => {},
	};
	const mark = ptySends.length;
	try {
		const ended = await endPtyProcessTree(childMarker, {
			scriptPid: process.pid,
			selfSid: "4343",
			sessions: new Set(child.sessionKnown ? ["7123"] : []),
			known: new Map<number, string>([
				...(child.known ? [[pid, "555"] as const] : []),
				...(child.helper ? [[helper, "555"] as const] : []),
			]),
			stop: async () => {},
		});
		const printed = ptyPrinted(ended);
		return {
			pid,
			ended,
			signals: sendsTo([pid], mark).map(send => send.signal),
			verdict: ptyVerdict(ended),
			printed: printed === "" ? [] : printed.split("\n"),
			after: await statFields(pid),
		};
	} finally {
		pidfdCalls = savedCalls;
		fixturePids.delete(pid);
		fixturePids.delete(helper);
		readFile.mockRestore();
		readdir.mockRestore();
	}
}

/** Whether one printed line names `pid` as UNKNOWN, with every one of `also`. */
function namesUnknown(printed: readonly string[], pid: number, ...also: string[]): boolean {
	return printed.some(
		line => line.includes("UNKNOWN") && line.includes(String(pid)) && also.every(text => line.includes(text)),
	);
}

const termThenKillSignals = [SIGTERM_NUMBER, SIGKILL_NUMBER];

describe.skipIf(process.platform !== "linux")("changelog PTY teardown final scan gaps", () => {
	for (const refused of [true, false]) {
		const name = refused
			? "reports a held child the final listing leaves out as UNKNOWN, with its first refused read"
			: "reports a held child the final listing leaves out as UNKNOWN when no read of it was refused";
		test(
			name,
			async () => {
				// Learned, pinned and sent both signals, and still running under the
				// start it was learned with; the listing after SIGKILL leaves it out.
				const { pid, ended, signals, verdict, printed, after } = await endScripted({
					known: true,
					environ: ({ reads }) => (refused && reads === 1 ? "EACCES" : "marker"),
					listed: ({ kill }) => !kill,
				});
				// Its refusal is named too while its pid reads that start; the rows
				// on refusals say so, and this one reads the gap alone.
				expect({
					left: ended.left,
					unconfirmed: ended.unconfirmed,
					unattributed: ended.unattributed,
					signals,
					start: after?.[19],
					passed: verdict === "passed",
					named: namesUnknown(printed, pid, ...(refused ? ["EACCES"] : [])),
				}).toEqual({
					left: [],
					unconfirmed: [
						{ pid, start: "555", why: "not found by the final scan", ...(refused ? { error: "EACCES" } : {}) },
					],
					unattributed: undefined,
					signals: termThenKillSignals,
					start: "555",
					passed: false,
					named: true,
				});
			},
			30_000,
		);
	}

	test("reports a held child as UNKNOWN when its stat is refused at the end, with its first refused read", async () => {
		// Refused on every environment read, learned, so held; after SIGKILL its
		// stat is refused too, so nothing can read it gone.
		const { pid, ended, signals, verdict, printed } = await endScripted({
			known: true,
			environ: () => "EACCES",
			statRefused: ({ kill }) => kill,
		});
		expect({
			...ended,
			signals,
			passed: verdict === "passed",
			named: namesUnknown(printed, pid, "stat EACCES"),
		}).toEqual({
			...cleanTeardown,
			unconfirmed: [{ pid, start: "555", why: "stat EACCES", error: "EACCES" }],
			signals: termThenKillSignals,
			passed: false,
			named: true,
		});
	}, 30_000);

	test("reports a child the scope learned as UNKNOWN when no listing names it", async () => {
		// No scan ever finds it, so nothing is sent; its pid still reads live
		// under the start the scope learned.
		const { pid, ended, signals, verdict, printed } = await endScripted({
			known: true,
			environ: () => "marker",
			listed: () => false,
		});
		expect({ ...ended, signals, passed: verdict === "passed", named: namesUnknown(printed, pid) }).toEqual({
			...cleanTeardown,
			unconfirmed: [{ pid, start: "555", why: "not found by the final scan" }],
			signals: [],
			passed: false,
			named: true,
		});
	}, 30_000);

	for (const ending of ["exit", "handed on"] as const) {
		const name =
			ending === "exit"
				? "control: names nothing for a refused child that SIGKILL ends"
				: "control: names nothing for a child whose number another process takes while the listing leaves it out";
		test(
			name,
			async () => {
				const handedOn = ending === "handed on";
				const { ended, signals, verdict, printed } = await endScripted({
					known: true,
					// Another process, so without this spawn's marker: one that carries
					// it is this spawn's, and the taken-number rows below end it.
					environ: ({ reads, kill }) => (handedOn && kill ? "unmarked" : reads === 1 ? "EACCES" : "marker"),
					endsOn: ending === "exit" ? "kill" : undefined,
					listed: ({ kill }) => ending === "exit" || !kill,
					start: ({ kill }) => (handedOn && kill ? "556" : "555"),
				});
				expect({ ...ended, signals, passed: verdict === "passed", printed }).toEqual({
					...cleanTeardown,
					signals: termThenKillSignals,
					passed: true,
					printed: [],
				});
			},
			30_000,
		);
	}
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown refusal attribution", () => {
	/** Start 555 for the first stat only, 556 from the stat after the first environment read on. */
	const handedOnAtFirstRead = ({ reads }: ScriptedProc): string => (reads === 0 ? "555" : "556");

	test("gives a refusal read while the number changed hands to no process, and names its pid and code", async () => {
		// The stats on either side of the refused read disagree: it belongs to
		// neither process, so the one that holds the number now is not named
		// with it.
		const { pid, ended, printed } = await endScripted({
			sessionKnown: true,
			start: handedOnAtFirstRead,
			environ: ({ reads }) => (reads === 1 ? "EACCES" : "marker"),
		});
		const why = "read between start 555 and start 556";
		expect({
			unreadPlaced: ended.unreadPlaced,
			unattributed: ended.unattributed,
			named: namesUnknown(printed, pid, `${pid} (EACCES), ${why}`),
		}).toEqual({ unreadPlaced: [], unattributed: [{ pid, error: "EACCES", why }], named: true });
	}, 30_000);

	for (const code of ["EACCES", "ESRCH"] as const) {
		const name =
			code === "EACCES"
				? "judges the process that took the number during a refused read on reads of its own, and holds it"
				: "judges the process that took the number during a read that found the first one gone, and names no refusal";
		test(
			name,
			async () => {
				const { pid, ended, signals, after } = await endScripted({
					sessionKnown: true,
					start: handedOnAtFirstRead,
					environ: ({ reads }) => (reads === 1 ? code : "marker"),
				});
				expect({ ...ended, signals, start: after?.[19] }).toEqual({
					...cleanTeardown,
					left: [pid],
					...(code === "EACCES"
						? { unattributed: [{ pid, error: code, why: "read between start 555 and start 556" }] }
						: {}),
					signals: termThenKillSignals,
					start: "556",
				});
			},
			30_000,
		);
	}

	test("gives a refused re-read after a move, while the number changed hands, to no process, and holds the new one", async () => {
		// The marker is read, the parent changes, and the re-read is refused
		// while the start changes: the second and third stats disagree.
		const { pid, ended, signals, after } = await endScripted({
			sessionKnown: true,
			parent: ({ reads }) => (reads === 0 ? process.pid : 1),
			start: ({ reads }) => (reads >= 2 ? "556" : "555"),
			environ: ({ reads }) => (reads === 2 ? "EACCES" : "marker"),
		});
		expect({ ...ended, signals, start: after?.[19] }).toEqual({
			...cleanTeardown,
			left: [pid],
			unattributed: [{ pid, error: "EACCES", why: "read between start 555 and start 556" }],
			signals: termThenKillSignals,
			start: "556",
		});
	}, 30_000);

	test("gives a refusal no stat after it could read to no process, and names it", async () => {
		const { pid, ended, signals, verdict, printed } = await endScripted({
			sessionKnown: true,
			environ: ({ reads }) => (reads === 1 ? "EACCES" : "marker"),
			statRefused: ({ reads }) => reads === 1,
		});
		// The pid is judged once more, and its stat still cannot be read; the
		// refused-stat rows below read what is named for that.
		const why = "the stat after it failed with EACCES";
		expect({
			left: ended.left,
			unreadPlaced: ended.unreadPlaced,
			unattributed: ended.unattributed,
			signals,
			passed: verdict === "passed",
			named: namesUnknown(printed, pid, `${pid} (EACCES), ${why}`),
		}).toEqual({
			left: [],
			unreadPlaced: [],
			unattributed: [{ pid, error: "EACCES", why }],
			signals: [],
			passed: true,
			named: true,
		});
	}, 30_000);

	test("control: keeps a refusal both stats read one start around with that process", async () => {
		const { pid, ended, signals, verdict } = await endScripted({ sessionKnown: true, environ: () => "EACCES" });
		expect({
			...ended,
			signals,
			failed: { pid: verdict.includes(String(pid)), error: verdict.includes("EACCES") },
		}).toEqual({
			...cleanTeardown,
			unreadPlaced: [{ pid, error: "EACCES" }],
			signals: [],
			failed: { pid: true, error: true },
		});
	}, 30_000);

	test("does not give a held child's refusal to the process that takes its number between scans", async () => {
		// Refused under 555 on the first scan; after SIGTERM the number reads
		// 556 with the marker, and that process is held in its own right.
		const { pid, ended, signals, after } = await endScripted({
			known: true,
			start: ({ term }) => (term ? "556" : "555"),
			environ: ({ term }) => (term ? "marker" : "EACCES"),
		});
		expect({ ...ended, signals, start: after?.[19] }).toEqual({
			...cleanTeardown,
			left: [pid],
			signals: termThenKillSignals,
			start: "556",
		});
	}, 30_000);

	test("names the process that takes a refused child's number between scans with its own refusal, not the first one's", async () => {
		// Refused with EACCES under 555 and held; after SIGTERM the number reads
		// 556, refused with EPERM, placed by its session alone.
		const { pid, ended, signals } = await endScripted({
			known: true,
			sessionKnown: true,
			start: ({ term }) => (term ? "556" : "555"),
			environ: ({ term }) => (term ? "EPERM" : "EACCES"),
		});
		expect({ ...ended, signals }).toEqual({
			...cleanTeardown,
			unreadPlaced: [{ pid, error: "EPERM" }],
			signals: [SIGTERM_NUMBER],
		});
	}, 30_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown refusal while it runs", () => {
	// A child only its session places, refused on the first scan's read, beside
	// a learned helper whose SIGTERM ends it, so the teardown scans once more.
	// Its later reads find `later`.
	for (const later of ["unmarked", "marker"] as const) {
		const name =
			later === "unmarked"
				? "names a refused child only its session places while its pid reads that start, though later reads find no marker"
				: "control: holds the same child when later reads find the marker, and names it with the refusal";
		test(
			name,
			async () => {
				const { pid, ended, signals, verdict } = await endScripted({
					sessionKnown: true,
					helper: true,
					environ: ({ reads }) => (reads === 1 ? "EACCES" : later),
				});
				expect({
					left: ended.left,
					unreadPlaced: ended.unreadPlaced,
					signals,
					failed: { pid: verdict.includes(String(pid)), error: verdict.includes("EACCES") },
				}).toEqual({
					// Read without the marker, it is never this spawn's to signal.
					left: later === "marker" ? [pid] : [],
					unreadPlaced: [{ pid, error: "EACCES" }],
					signals: later === "marker" ? [SIGKILL_NUMBER] : [],
					failed: { pid: true, error: true },
				});
			},
			30_000,
		);
	}

	test("control: does not name that refusal once another process, unmarked, takes the number", async () => {
		const { ended, signals, verdict, printed } = await endScripted({
			sessionKnown: true,
			helper: true,
			environ: ({ reads }) => (reads === 1 ? "EACCES" : "unmarked"),
			start: ({ reads }) => (reads >= 2 ? "556" : "555"),
		});
		expect({ ...ended, signals, passed: verdict === "passed", printed }).toEqual({
			...cleanTeardown,
			signals: [],
			passed: true,
			printed: [],
		});
	}, 30_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown refused stats", () => {
	test("holds a child only its session places when its refused read and the stat after it both fail, and names the refusal", async () => {
		// The first scan's environment read and the stat right after it fail with
		// EMFILE; every later read works and finds the marker.
		const { pid, ended, signals, verdict, printed } = await endScripted({
			sessionKnown: true,
			environ: ({ reads }) => (reads === 1 ? "EMFILE" : "marker"),
			statRefused: ({ stats }) => stats === 2,
			statError: "EMFILE",
		});
		const why = "the stat after it failed with EMFILE";
		expect({
			...ended,
			signals,
			passed: verdict === "passed",
			named: namesUnknown(printed, pid, `${pid} (EMFILE), ${why}`),
		}).toEqual({
			...cleanTeardown,
			left: [pid],
			unattributed: [{ pid, error: "EMFILE", why }],
			signals: termThenKillSignals,
			passed: false,
			named: true,
		});
	}, 30_000);

	test("control: fails on the same child's refusal when the stat after it reads, and sends it nothing", async () => {
		const { pid, ended, signals, verdict } = await endScripted({
			sessionKnown: true,
			environ: ({ reads }) => (reads === 1 ? "EMFILE" : "marker"),
		});
		expect({
			...ended,
			signals,
			failed: { pid: verdict.includes(String(pid)), error: verdict.includes("EMFILE") },
		}).toEqual({
			...cleanTeardown,
			unreadPlaced: [{ pid, error: "EMFILE" }],
			signals: [],
			failed: { pid: true, error: true },
		});
	}, 30_000);

	for (const linked of [true, false]) {
		const name = linked
			? "ends a child its session places when a refused read is followed by one failed stat"
			: "control: sends nothing to an unmarked process nothing places after the same two failed reads";
		test(
			name,
			async () => {
				// The environment read fails with EPERM, then only the stat right
				// after it fails, with EIO. The child ends on its first signal.
				const { pid, ended, signals, verdict, printed } = await endScripted({
					sessionKnown: linked,
					environ: ({ reads }) => (reads === 1 ? "EPERM" : linked ? "marker" : "unmarked"),
					statRefused: ({ stats }) => stats === 2,
					statError: "EIO",
					endsOn: "term",
				});
				expect({
					left: ended.left,
					signals,
					passed: verdict === "passed",
					named: namesUnknown(printed, pid, `${pid} (EPERM)`),
				}).toEqual({ left: [], signals: linked ? [SIGTERM_NUMBER] : [], passed: true, named: true });
			},
			30_000,
		);
	}

	for (const refused of [true, false]) {
		const name = refused
			? "holds a marked child when the stat after its marker read fails, and names that stat's pid and code"
			: "control: holds the same child when every stat reads";
		test(
			name,
			async () => {
				const { pid, ended, signals, verdict, printed } = await endScripted({
					sessionKnown: true,
					environ: () => "marker",
					statRefused: ({ stats }) => refused && stats === 2,
					statError: "EMFILE",
				});
				expect({
					...ended,
					signals,
					passed: verdict === "passed",
					named: namesUnknown(printed, pid, `${pid} (EMFILE)`),
				}).toEqual({
					...cleanTeardown,
					left: [pid],
					...(refused ? { statRefused: [{ pid, error: "EMFILE" }] } : {}),
					signals: termThenKillSignals,
					passed: false,
					named: refused,
				});
			},
			30_000,
		);
	}

	for (const refused of [true, false]) {
		const name = refused
			? "holds a marked child that moved when the stat after its re-read fails, and names that stat's pid and code"
			: "control: holds the same moved child when every stat reads";
		test(
			name,
			async () => {
				// Below this runner on the first stat, below pid 1 from the second on,
				// so the first scan reads its environment again.
				const { pid, ended, signals, verdict, printed } = await endScripted({
					sessionKnown: true,
					parent: ({ reads }) => (reads === 0 ? process.pid : 1),
					environ: () => "marker",
					statRefused: ({ stats }) => refused && stats === 3,
					statError: "EMFILE",
				});
				expect({
					...ended,
					signals,
					passed: verdict === "passed",
					named: namesUnknown(printed, pid, `${pid} (EMFILE)`),
				}).toEqual({
					...cleanTeardown,
					left: [pid],
					...(refused ? { statRefused: [{ pid, error: "EMFILE" }] } : {}),
					signals: termThenKillSignals,
					passed: false,
					named: refused,
				});
			},
			30_000,
		);
	}

	test("names a pid nothing learned whose stat it cannot read, by its pid and code, and sends it nothing", async () => {
		const { pid, ended, signals, verdict, printed } = await endScripted({
			environ: () => "marker",
			statRefused: () => true,
			statError: "EMFILE",
		});
		expect({
			...ended,
			signals,
			passed: verdict === "passed",
			named: namesUnknown(printed, pid, `${pid} (EMFILE)`),
		}).toEqual({
			...cleanTeardown,
			statRefused: [{ pid, error: "EMFILE" }],
			signals: [],
			passed: true,
			named: true,
		});
	}, 30_000);

	test("control: names nothing for a pid nothing learned whose stat says it went", async () => {
		const { ended, signals, verdict, printed } = await endScripted({
			environ: () => "marker",
			statRefused: () => true,
			statError: "ESRCH",
		});
		expect({ ...ended, signals, passed: verdict === "passed", printed }).toEqual({
			...cleanTeardown,
			signals: [],
			passed: true,
			printed: [],
		});
	}, 30_000);

	test("control: reads a learned pid whose stat it cannot read as UNKNOWN after the final scan, not as unlearned", async () => {
		const { pid, ended, signals, verdict } = await endScripted({
			known: true,
			environ: () => "marker",
			statRefused: () => true,
			statError: "EMFILE",
		});
		expect({ ...ended, signals, passed: verdict === "passed" }).toEqual({
			...cleanTeardown,
			unconfirmed: [{ pid, start: "555", why: "stat EMFILE" }],
			signals: [],
			passed: false,
		});
	}, 30_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown taken number", () => {
	for (const holder of ["marked, survives", "marked, ends", "unmarked"] as const) {
		const name =
			holder === "marked, survives"
				? "judges a marked process that takes a learned child's number after the final scan read it gone, and fails on it"
				: holder === "marked, ends"
					? "ends a marked process that takes a learned child's number after the final scan read it gone"
					: "control: sends nothing to an unmarked process that takes the same number";
		test(
			name,
			async () => {
				// The only scan reads the number gone on its first stat; every later
				// read finds another process under start 556.
				const marked = holder !== "unmarked";
				const { pid, ended, signals, verdict, printed, after } = await endScripted({
					known: true,
					statRefused: ({ stats }) => stats === 1,
					statError: "ENOENT",
					start: ({ stats }) => (stats >= 2 ? "556" : "555"),
					environ: () => (marked ? "marker" : "unmarked"),
					endsOn: holder === "marked, ends" ? "kill" : undefined,
				});
				expect({ ...ended, signals, passed: verdict === "passed", printed, start: after?.[19] }).toEqual({
					...cleanTeardown,
					left: holder === "marked, survives" ? [pid] : [],
					signals: marked ? [SIGKILL_NUMBER] : [],
					passed: holder !== "marked, survives",
					printed: [],
					start: holder === "marked, ends" ? undefined : "556",
				});
			},
			30_000,
		);
	}
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown exited leader", () => {
	test("holds a learned leader that reads Z while its other threads run, until SIGKILL ends them", async () => {
		const { ended, signals, verdict } = await endScripted({
			known: true,
			environ: () => "marker",
			state: () => "Z",
			threads: () => true,
			endsOn: "kill",
		});
		expect({ ...ended, signals, passed: verdict === "passed" }).toEqual({
			...cleanTeardown,
			signals: termThenKillSignals,
			passed: true,
		});
	}, 30_000);

	for (const placed of [true, false]) {
		const name = placed
			? "fails on a leader its session places that reads Z while its other threads run, and names why"
			: "names a leader nothing places that reads Z while its other threads run";
		test(
			name,
			async () => {
				const { pid, ended, signals, verdict, printed } = await endScripted({
					sessionKnown: placed,
					environ: () => "marker",
					state: () => "Z",
					threads: () => true,
				});
				expect({
					...ended,
					signals,
					passed: verdict === "passed",
					named: (placed ? verdict : printed.join("\n")).includes(String(pid)),
				}).toEqual({
					...cleanTeardown,
					...(placed ? { unreadPlaced: [{ pid, error: "leader exited, threads run" }] } : { unread: [pid] }),
					signals: [],
					passed: !placed,
					named: true,
				});
			},
			30_000,
		);
	}

	test("holds a learned leader that reads Z when its task list cannot be read", async () => {
		const { pid, ended, signals, verdict } = await endScripted({
			known: true,
			environ: () => "marker",
			state: () => "Z",
			threads: () => "EACCES",
		});
		expect({ ...ended, signals, passed: verdict === "passed" }).toEqual({
			...cleanTeardown,
			left: [pid],
			unreadPlaced: [{ pid, error: "leader exited, task EACCES" }],
			signals: termThenKillSignals,
			passed: false,
		});
	}, 30_000);

	test("control: reads a learned zombie with no other thread as gone, and sends it nothing", async () => {
		const { ended, signals, verdict, printed } = await endScripted({
			known: true,
			environ: () => "marker",
			state: () => "Z",
			threads: () => false,
		});
		expect({ ...ended, signals, passed: verdict === "passed", printed }).toEqual({
			...cleanTeardown,
			signals: [],
			passed: true,
			printed: [],
		});
	}, 30_000);
});

describe.skipIf(!hasSetsid)("changelog PTY teardown exited leader process", () => {
	test("ends a learned child whose main thread exited while another of its threads runs", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// The main thread leaves by the exit system call alone once a Worker
		// thread runs, so the process runs on while its leader reads Z.
		const program = [
			'new Worker(URL.createObjectURL(new Blob(["setInterval(() => {}, 1000);"])));',
			"setTimeout(() => {",
			'\tconst { dlopen, FFIType } = require("bun:ffi");',
			"\tconst exit = { args: [FFIType.i64, FFIType.i64], returns: FFIType.i64 };",
			'\tdlopen("libc.so.6", { syscall: exit }).symbols.syscall(60, 0);',
			"}, 300);",
		].join("\n");
		const child = Bun.spawn(["setsid", process.execPath, "-e", program], {
			stdout: "ignore",
			stderr: "ignore",
			env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
		});
		const threads = async (): Promise<number> =>
			(await fs.readdir(`/proc/${child.pid}/task`).catch(() => [] as string[])).length;
		try {
			// Integration setup: the event is the main thread's exit while the
			// Worker runs, which only /proc reports.
			const deadline = Date.now() + 30_000;
			let fields = await statFields(child.pid);
			while (!(fields?.[0] === "Z" && (await threads()) > 1) && Date.now() < deadline) {
				await Bun.sleep(20);
				fields = await statFields(child.pid);
			}
			const environ = await readEnviron(child.pid);
			// Control: the leader reads Z while other threads run, and its
			// environment cannot be read, so no scan can find its marker.
			expect({
				state: fields?.[0],
				threadsRun: (await threads()) > 1,
				environ: Array.isArray(environ) ? "read" : environ.error,
			}).toEqual({ state: "Z", threadsRun: true, environ: "EACCES" });
			const scope = await runnerScope();
			scope.known.set(child.pid, String(fields?.[19]));
			const mark = ptySends.length;
			const ended = await endPtyProcessTree(childMarker, scope);
			expect({
				left: ended.left,
				sends: sendsTo([child.pid], mark),
				threadsRun: (await threads()) > 1,
			}).toEqual({
				left: [],
				sends: [{ via: "pidfd", pid: child.pid, signal: SIGTERM_NUMBER }],
				threadsRun: false,
			});
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	}, 60_000);
});

describe("changelog PTY send log", () => {
	// Last in the file: it reads what every row above sent.
	test("no send in this file reached a number or went around the handle wrapper", () => {
		expect(ptySends.filter(send => send.via === "number" || send.via === "unwrapped")).toEqual([]);
		// Control: on Linux the rows above sent through pidfds, so the log was live.
		if (hasSetsid) expect(ptySends.some(send => send.via === "pidfd")).toBe(true);
	});
});
