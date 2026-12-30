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

import { describe, expect, test, vi } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { Buffer } from "node:buffer";
import type { PathLike } from "node:fs";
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
 * could not pin, before it signals that process's number instead.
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

/** `/proc/<pid>/stat` after the comm field, which may itself hold spaces and parentheses. */
async function statFields(pid: number): Promise<string[] | undefined> {
	let stat: string;
	try {
		stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
	} catch {
		return undefined;
	}
	return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

/** Whether `fields` reads as a process that still holds its program; a zombie holds none. */
function liveFields(fields: string[] | undefined): fields is string[] {
	return fields !== undefined && fields[0] !== "Z" && fields[0] !== "X";
}

/**
 * The NUL-separated entries of `/proc/<pid>/environ`, or why there are none:
 * `"gone"` when the entry or the process went before the read, `"unread"` when
 * the read failed for any other reason (another user's process, or one that is
 * not dumpable), which says nothing about whose it is.
 */
async function readEnviron(pid: number): Promise<string[] | "gone" | "unread"> {
	try {
		return (await fs.readFile(`/proc/${pid}/environ`)).toString("utf8").split("\0");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ESRCH" ? "gone" : "unread";
	}
}

/** The NUL-separated entries of `/proc/<pid>/environ`, or `undefined` when they cannot be read. */
async function environEntries(pid: number): Promise<string[] | undefined> {
	const entries = await readEnviron(pid);
	return typeof entries === "string" ? undefined : entries;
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

/** What one read of /proc found. */
interface PtyScan {
	/** This spawn's processes, each pinned by a descriptor the caller closes. */
	readonly owned: PtyProcess[];
	/** This spawn's processes no descriptor pinned on this read. */
	readonly unpinned: PtyIdentity[];
	/**
	 * Numbers that read differently on either side of their environment, and
	 * that this read could not place inside this spawn as they read now.
	 */
	readonly strangers: number[];
	/** Live pids whose environment could not be read, so nothing says whose they are. */
	readonly unread: number[];
}

/** Whether two reads of one pid describe one process in one place: its start, parent and session. */
function sameReading(first: readonly string[], second: readonly string[]): boolean {
	return first[19] === second[19] && first[1] === second[1] && first[3] === second[3];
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
 * When both reads agree, the marker belongs to the process they describe, and
 * that reading is judged by every rule of {@link withinScope}. When they
 * differ, the number may have changed hands while the environment was read,
 * and the marker may be its predecessor's. What the number names now is judged
 * on its own marker, read again between two reads that agree, and only by what
 * links it to this spawn, never by the marker alone. One that fails that is a
 * stranger: named, and never signalled.
 */
async function pinOwned(pid: number, marker: string, scope: PtyScope, scan: PtyScan): Promise<void> {
	const calls = libcPidfd();
	const fd = calls ? calls.open(pid) : -1;
	let kept = false;
	try {
		const first = await statFields(pid);
		if (!liveFields(first)) return;
		const entries = await readEnviron(pid);
		if (entries === "unread") {
			if (liveFields(await statFields(pid))) scan.unread.push(pid);
			return;
		}
		if (entries === "gone" || !carriesMarker(entries, marker)) return;
		const second = await statFields(pid);
		if (!liveFields(second)) return;
		if (sameReading(first, second)) {
			if (!(await withinScope(pid, first, scope))) return;
			const start = String(first[19]);
			if (fd < 0) {
				scan.unpinned.push({ pid, start });
				return;
			}
			scan.owned.push({ pid, start, fd });
			kept = true;
			return;
		}
		const now = await environEntries(pid);
		const third = await statFields(pid);
		if (!liveFields(third)) return;
		if (!sameReading(second, third) || !carriesMarker(now, marker) || !(await linkedToScope(pid, second, scope))) {
			scan.strangers.push(pid);
			return;
		}
		// Any descriptor above was opened before the change, so the teardown
		// pins this process again before it signals it.
		scan.unpinned.push({ pid, start: String(second[19]) });
	} finally {
		if (!kept && fd >= 0) calls?.close(fd);
	}
}

/** One read of /proc: every process of this spawn, pinned where a descriptor could be had. */
async function scanOwned(marker: string, scope: PtyScope): Promise<PtyScan> {
	const scan: PtyScan = { owned: [], unpinned: [], strangers: [], unread: [] };
	for (const entry of await fs.readdir("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		await pinOwned(Number(entry), marker, scope, scan);
	}
	scan.owned.sort((left, right) => left.pid - right.pid);
	scan.unpinned.sort((left, right) => left.pid - right.pid);
	return scan;
}

/** The judged processes that still run, each by the start mark it was judged with. */
async function stillRunning(judged: readonly PtyIdentity[]): Promise<PtyIdentity[]> {
	const alive: PtyIdentity[] = [];
	for (const entry of judged) {
		const fields = await statFields(entry.pid);
		if (liveFields(fields) && String(fields[19]) === entry.start) alive.push(entry);
	}
	return alive;
}

/** Whether `judged`'s number still names the process a scan judged: one start on both sides of its marker. */
async function stillNames(judged: PtyIdentity, marker: string): Promise<boolean> {
	const before = await statFields(judged.pid);
	if (!liveFields(before) || String(before[19]) !== judged.start) return false;
	if (!carriesMarker(await environEntries(judged.pid), marker)) return false;
	const after = await statFields(judged.pid);
	return liveFields(after) && String(after[19]) === judged.start;
}

/**
 * One more `pidfd_open` for a process a scan judged and could not pin, kept
 * only while its number still names that process.
 *
 * The descriptor is opened first and the process read after: the descriptor
 * names whatever held the number when it was opened, and the judged process
 * held it before then, so a start that still reads the same is that process.
 */
async function pinJudged(judged: PtyIdentity, marker: string): Promise<PtyProcess | undefined> {
	const calls = libcPidfd();
	const fd = calls ? calls.open(judged.pid) : -1;
	if (fd < 0) return undefined;
	if (await stillNames(judged, marker)) return { ...judged, fd };
	calls?.close(fd);
	return undefined;
}

/** Sends `signal` to `pinned` through its descriptor, never to its number. */
function signalPinned(pinned: PtyProcess, signal: number): void {
	libcPidfd()?.send(pinned.fd, signal);
}

/**
 * Sends `signal` to `judged`'s number, for a process of this spawn no
 * descriptor pinned within a pass's retries.
 *
 * The start is read on both sides of the marker first, and the signal goes only
 * while both reads match the process the scan judged. That leaves the moment
 * between the second read and the send, which no read can close: a descriptor
 * closes it, and this runs only where none could be had.
 */
async function signalCheckedNumber(judged: PtyIdentity, marker: string, signal: number): Promise<void> {
	if (!(await stillNames(judged, marker))) return;
	try {
		process.kill(judged.pid, signal);
	} catch {} // Gone since the second read.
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
	 * Processes of this spawn no descriptor pinned within a pass's retries. Each
	 * was signalled by its number instead, and only while its start read the same.
	 */
	readonly reported: number[];
	/** Numbers that changed hands while a scan read them, and that no scan placed. Never signalled. */
	readonly strangers: number[];
	/** Live pids whose environment could not be read: nothing says whether they were this spawn's. */
	readonly unread: number[];
}

/**
 * Ends every process this spawn started and reports what is left.
 *
 * Polite first, then hard: the CLI answers SIGHUP and SIGTERM with its own
 * asynchronous shutdown, which has taken more than a minute on a loaded runner
 * (`postmortem.ts`), while `proc.kill()` alone waits for nothing under
 * `script`. Each pass reads the marker again, so a process forked between the
 * passes is signalled too. A process of this spawn no descriptor pins is tried
 * again for {@link PTY_PIN_RETRY_MS} before the pass signals its number, so one
 * refused `pidfd_open` neither leaves it running nor sends to a number that a
 * descriptor could have covered.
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
	const rescan = async (): Promise<PtyScan> => {
		const found = await scanOwned(marker, scope);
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
				const late = await pinJudged(judged, marker);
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
		for (const judged of unpinned) {
			note(reported, [judged.pid]);
			await signalCheckedNumber(judged, marker, signal);
		}
		// Integration teardown: the event here is the kernel reaping a process in
		// another session, which no fake clock produces.
		const signalled: PtyIdentity[] = [...held, ...unpinned];
		const deadline = Date.now() + graceMs;
		while (Date.now() < deadline && (await stillRunning(signalled)).length > 0) await Bun.sleep(50);
		closePins(held);
		scan = await rescan();
	}
	const left = [...scan.owned, ...scan.unpinned].map(entry => entry.pid).sort((first, second) => first - second);
	closePins(scan.owned);
	return { left, reported, strangers, unread };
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
						report: { left: [], reported: [], strangers: [], unread: [] },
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
					// process it started is gone, so a `bun src/cli.ts` of this spawn can
					// never outlive the test, and each went through a descriptor. A
					// number that changed hands mid-read, or a pid it could not read, is
					// named in the report and is no failure of this spawn's.
					expect(settled.report).toEqual({
						left: [],
						reported: [],
						strangers: expect.any(Array),
						unread: expect.any(Array),
					});
					// With the tree gone, `script` has nothing left to wait for; a bound
					// reached here is the teardown leaving something behind, and the
					// report above says what.
					expect(settled.exitWait).toBe("ended");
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
 * its own descriptor.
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
			if ((await environEntries(pid))?.includes(entry)) calls?.send(fd, SIGKILL_NUMBER);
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
	test("signals an unpinnable pid's number only while its start reads the same", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// A pid number no process holds, so `pidfd_open` pins nothing, while the
		// reads below answer as this spawn's `script` until its environment has
		// been read twice: once by the scan that judges it, and once by the check
		// before its number is signalled. From then on the number reads as
		// another process, unmarked: a number checked once can belong to someone
		// else by the time it is signalled.
		const present = new Set(await fs.readdir("/proc"));
		let absent = 900_000;
		while (present.has(String(absent))) absent += 1;
		let environReads = 0;
		const handedOn = (): boolean => environReads >= 2;
		const stat = (start: number, ppid: number, sid: number): string =>
			`${absent} (pty-probe) S ${ppid} ${sid} ${sid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start}`;
		const realReaddir = fs.readdir;
		const realReadFile = fs.readFile;
		const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (target: PathLike, options?: unknown) => {
			const entries = (await realReaddir(target as never, options as never)) as unknown[];
			return target === "/proc" ? [...entries, String(absent)] : entries;
		}) as typeof fs.readdir);
		const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike, options?: unknown) => {
			if (target === `/proc/${absent}/environ`) {
				const handed = handedOn();
				environReads += 1;
				return Buffer.from(handed ? "OTHER=1\0" : `${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
			}
			if (target === `/proc/${absent}/stat`) return handedOn() ? stat(201, 1, 7777) : stat(100, 1, absent);
			return await realReadFile(target as never, options as never);
		}) as typeof fs.readFile);
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
		try {
			const scope: PtyScope = {
				scriptPid: absent,
				selfSid: "",
				sessions: new Set(),
				known: new Map(),
				stop: async () => {},
			};
			const ended = await endPtyProcessTree(childMarker, scope);

			// Judged this spawn's and pinned by nothing, so it is reported; its
			// start changed across the check, so its number was never signalled.
			expect({
				left: ended.left,
				reported: ended.reported,
				numericSends: kill.mock.calls.filter(call => Number(call[0]) === absent),
			}).toEqual({ left: [], reported: [absent], numericSends: [] });
			// Control: the reads the teardown made are the ones this row injected,
			// past the one that hands the number on.
			expect(readFile).toHaveBeenCalledWith(`/proc/${absent}/environ`);
			expect(environReads).toBeGreaterThanOrEqual(2);
		} finally {
			kill.mockRestore();
			readFile.mockRestore();
			readdir.mockRestore();
		}
	}, 60_000);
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
		const report: PtyTeardown = { left: [900_001], reported: [900_001], strangers: [], unread: [] };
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
		const { scan, stable, handed, handedEnvironReads } = await scanHandedPid({
			ppid: 1,
			sid: "4343",
			start: 500,
			marked: true,
		});
		// What the number names now is the runner's own, and is named only as a stranger.
		expect(placed(scan)).toEqual({ owned: [], unpinned: [stable], strangers: [handed] });
		// Control: the number was judged on a second read of its environment.
		expect(handedEnvironReads).toBe(2);
	}, 60_000);

	test("a pid handed into a session nothing here learned is a stranger, never this spawn's", async () => {
		// Its marker was read before it moved, so the marker alone says nothing
		// about the process it reads as now, below pid 1 in a session no link
		// reaches.
		const { scan, stable, handed, handedEnvironReads } = await scanHandedPid({
			ppid: 1,
			sid: "7777",
			start: 500,
			marked: true,
		});
		expect(placed(scan)).toEqual({ owned: [], unpinned: [stable], strangers: [handed] });
		expect(handedEnvironReads).toBe(2);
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
			const calls = libcPidfd();
			// Control: with no descriptor calls there is nothing to watch, and this
			// row says so rather than passing quietly.
			expect(calls).not.toBeNull();
			const send = vi.spyOn(calls as PidfdCalls, "send");
			const kill = vi.spyOn(process, "kill");
			try {
				const marked = await pidsWithEnvEntry(entry);
				expect(marked.length).toBeGreaterThanOrEqual(1);

				await endPidsWithEnvEntry(entry);
				// Integration wait: the event is the kernel reaping a process in
				// another session, which no fake clock produces.
				const reaped = Date.now() + PTY_CHILD_KILL_GRACE_MS;
				let left = await pidsWithEnvEntry(entry);
				while (left.length > 0 && Date.now() < reaped) {
					await Bun.sleep(50);
					left = await pidsWithEnvEntry(entry);
				}

				// One reading of the whole cleanup, so a failure names every part:
				// - `left`: it did end them, so a quiet spy below is a descriptor doing
				//   the work rather than a cleanup that did nothing;
				// - `descriptorSends`: each went through a descriptor. A cleanup that
				//   ended them with none ended them some other way, under any name
				//   and bound at any time;
				// - `numericSends`: nothing reached one of those numbers through
				//   `process.kill`. This spy sees a name resolved while it is
				//   installed; one bound before it is caught by `descriptorSends`
				//   alone.
				expect({
					left,
					descriptorSends: send.mock.calls.length >= marked.length,
					numericSends: kill.mock.calls.filter(call => marked.includes(Number(call[0]))),
				}).toEqual({ left: [], descriptorSends: true, numericSends: [] });
			} finally {
				kill.mockRestore();
				send.mockRestore();
			}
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
			// As on a host whose libc has no pidfd calls, which the signal rows
			// look up first.
			pidfdCalls = null;
			const failure = await withMarkedChild(childMarker, async child => {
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

describe.skipIf(!hasSetsid)("changelog PTY teardown pin retries", () => {
	test("ends a child whose first descriptor open is refused through a later descriptor", async () => {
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
			try {
				const ended = await endPtyProcessTree(childMarker, await runnerScope());
				// Gone, and pinned in the end: nothing fell back to its number.
				expect({ alive: liveFields(await statFields(child)), left: ended.left, reported: ended.reported }).toEqual({
					alive: false,
					left: [],
					reported: [],
				});
				// Control: the refusal happened, and a later open is what pinned it.
				expect(opens).toBeGreaterThanOrEqual(2);
			} finally {
				open.mockRestore();
			}
		});
	}, 60_000);

	test("ends a child no descriptor can pin by its number, checked against its start", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		await withMarkedChild(childMarker, async child => {
			const calls = libcPidfd();
			if (!calls) throw new Error("no pidfd calls on this host, so no open to refuse");
			const realOpen = calls.open;
			// Every open for the child is refused, so its number is all that is left.
			const open = vi.spyOn(calls, "open").mockImplementation(pid => (pid === child ? -1 : realOpen(pid)));
			const send = vi.spyOn(calls, "send");
			const kill = vi.spyOn(process, "kill");
			try {
				const ended = await endPtyProcessTree(childMarker, await runnerScope());
				// Gone after one checked SIGTERM to its number, and reported as
				// signalled that way.
				expect({
					alive: liveFields(await statFields(child)),
					left: ended.left,
					reported: ended.reported,
					descriptorSends: send.mock.calls.length,
					numericSends: kill.mock.calls.filter(call => Number(call[0]) === child),
				}).toEqual({
					alive: false,
					left: [],
					reported: [child],
					descriptorSends: 0,
					numericSends: [[child, SIGTERM_NUMBER]],
				});
			} finally {
				kill.mockRestore();
				send.mockRestore();
				open.mockRestore();
			}
		});
	}, 60_000);
});

describe.skipIf(!hasSetsid)("changelog PTY teardown signal path", () => {
	test("ends a pinned child through its descriptor and sends to no number", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// The smoke case's own teardown, watched by its sends: the case itself
		// passes whichever way its children end.
		await withMarkedChild(childMarker, async child => {
			const calls = libcPidfd();
			if (!calls) throw new Error("no pidfd calls on this host, so no descriptor to watch");
			const send = vi.spyOn(calls, "send");
			const kill = vi.spyOn(process, "kill");
			try {
				const ended = await endPtyProcessTree(childMarker, await runnerScope());
				// One reading, as the signal-sends row reads the rows' cleanup: the
				// child is gone, a descriptor did it, and nothing reached its
				// number by a name resolved while the spy was installed.
				expect({
					alive: liveFields(await statFields(child)),
					left: ended.left,
					reported: ended.reported,
					descriptorSends: send.mock.calls.length > 0,
					numericSends: kill.mock.calls.filter(call => Number(call[0]) === child),
				}).toEqual({ alive: false, left: [], reported: [], descriptorSends: true, numericSends: [] });
			} finally {
				kill.mockRestore();
				send.mockRestore();
			}
		});
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown unread entries", () => {
	test("names a live pid whose environment it cannot read, and not one that went", async () => {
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
			// The refused one is named, since nothing says it was not this
			// spawn's; the one that went is no finding.
			expect({
				left: ended.left,
				reported: ended.reported,
				refused: ended.unread.includes(refused),
				went: ended.unread.includes(went),
			}).toEqual({ left: [], reported: [], refused: true, went: false });
			// Control: both environments were read, so the one left out was judged.
			expect(environReads).toEqual(expect.arrayContaining([refused, went]));
		} finally {
			readFile.mockRestore();
			readdir.mockRestore();
		}
	}, 60_000);
});
