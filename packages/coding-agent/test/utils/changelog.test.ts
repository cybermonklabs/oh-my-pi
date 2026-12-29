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

/** The NUL-separated entries of `/proc/<pid>/environ`. */
async function environEntries(pid: number): Promise<string[] | undefined> {
	try {
		return (await fs.readFile(`/proc/${pid}/environ`)).toString("utf8").split("\0");
	} catch {
		return undefined; // Gone, or another user's: neither can be this spawn's.
	}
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
 * Whether the process `fields` describes is inside {@link PtyScope}.
 *
 * The last rule is the marker itself. Everything above it — `script`, an
 * identity learned below it, a session learned from such a process, a live
 * parent chain — needs something to have linked the process while that link
 * could be read, and a child reparented before any of that happens has none of
 * them. The marker is a uuid made after this test started, so only this
 * spawn's own children carry it as a whole entry, wherever they have since
 * been moved. The one exception is this test's own session: the runner and the
 * children this file starts itself live there, and the teardown signals none
 * of them.
 */
async function withinScope(pid: number, fields: readonly string[], scope: PtyScope): Promise<boolean> {
	if (pid === scope.scriptPid) return true;
	// Learned below `script` while it lived. The start mark ties the number to
	// the process that was seen there, and outlives the chain that named it.
	if (scope.known.get(pid) === String(fields[19])) return true;
	const sid = String(fields[3]);
	if (scope.sessions.has(sid)) return true;
	if (await isDescendantOf(Number(fields[1]), scope.scriptPid)) {
		if (sid !== scope.selfSid) scope.sessions.add(sid);
		return true;
	}
	// Nothing places it, and it carries this spawn's marker: a stray of this
	// spawn. Learn no session from it — it was placed by nothing.
	return sid !== scope.selfSid;
}

/** A process of this spawn, held by an open pidfd for as long as this entry lives. */
interface PtyProcess {
	readonly pid: number;
	/** `/proc/<pid>/stat` field 22, the 20th after the comm field: the start in clock ticks. */
	readonly start: string;
	/** The pidfd that pins it: a signal sent here reaches that process, or nobody. */
	readonly fd: number;
}

interface PtyScan {
	readonly owned: PtyProcess[];
	/** Pids that read as this spawn's and could not be pinned. Nothing was sent to them. */
	readonly reported: number[];
}

/**
 * Pins `pid` and returns it when it is one of this spawn's processes.
 *
 * The descriptor comes first, and the signal later goes to it rather than to a
 * number: a pidfd names the process it was opened on, so a number the kernel
 * has since handed to another process cannot be reached through it. The number
 * itself is not reserved — `free_pid()` drops it from the namespace's idr when
 * the process is reaped, whatever holds a descriptor — so the start mark is
 * read on both sides of the environment, and a pid that stopped naming the
 * process whose environment was read is reported rather than signalled.
 *
 * Every report is of a process this teardown placed from a read of that pid as
 * it is now. Scope read before the environment describes whoever held the
 * number then, which on an unpinned pid may be another process entirely.
 */
async function pinOwned(
	pid: number,
	marker: string,
	scope: PtyScope,
	reported: number[],
): Promise<PtyProcess | undefined> {
	const calls = libcPidfd();
	const fd = calls ? calls.open(pid) : -1;
	if (fd < 0) {
		// A process that has already gone is the ordinary case and no finding.
		// One this teardown can still read, and place inside this spawn, and not
		// pin, is reported. Nothing holds this number, so scope is read again
		// after the environment: a process that took the number in between is
		// placed as it is now, not as its predecessor was.
		if (!liveFields(await statFields(pid))) return undefined;
		if (!carriesMarker(await environEntries(pid), marker)) return undefined;
		const now = await statFields(pid);
		if (liveFields(now) && (await withinScope(pid, now, scope))) reported.push(pid);
		return undefined;
	}
	let owned: PtyProcess | undefined;
	try {
		const first = await statFields(pid);
		if (!liveFields(first)) return undefined;
		if (!carriesMarker(await environEntries(pid), marker)) return undefined;
		const second = await statFields(pid);
		if (!liveFields(second) || second[19] !== first[19]) {
			// The pid stopped naming the process whose environment was read. What
			// it names now is reported only when this teardown can place it.
			if (liveFields(second) && (await withinScope(pid, second, scope))) reported.push(pid);
			return undefined;
		}
		if (!(await withinScope(pid, first, scope))) return undefined;
		owned = { pid, start: String(first[19]), fd };
		return owned;
	} finally {
		if (!owned) calls?.close(fd);
	}
}

/** Every process of this spawn, each pinned by a descriptor the caller closes. */
async function scanOwned(marker: string, scope: PtyScope): Promise<PtyScan> {
	const owned: PtyProcess[] = [];
	const reported: number[] = [];
	for (const entry of await fs.readdir("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pinned = await pinOwned(Number(entry), marker, scope, reported);
		if (pinned) owned.push(pinned);
	}
	owned.sort((left, right) => left.pid - right.pid);
	return { owned, reported };
}

/** The pinned processes that still run, each by the start mark it was pinned with. */
async function stillRunning(pinned: readonly PtyProcess[]): Promise<PtyProcess[]> {
	const alive: PtyProcess[] = [];
	for (const entry of pinned) {
		const fields = await statFields(entry.pid);
		if (liveFields(fields) && String(fields[19]) === entry.start) alive.push(entry);
	}
	return alive;
}

/** Sends `signal` to `pinned` through its descriptor, never to its number. */
function signalPinned(pinned: PtyProcess, signal: number): void {
	libcPidfd()?.send(pinned.fd, signal);
}

function closePins(pinned: readonly PtyProcess[]): void {
	const calls = libcPidfd();
	for (const entry of pinned) calls?.close(entry.fd);
}

/** What a teardown left behind. */
interface PtyTeardown {
	/** Processes of this spawn still running when the teardown returned. */
	readonly left: number[];
	/** Pids that read as this spawn's and could not be pinned, so nothing was sent to them. */
	readonly reported: number[];
}

/**
 * Ends every process this spawn started and reports what is left.
 *
 * Polite first, then hard: the CLI answers SIGHUP and SIGTERM with its own
 * asynchronous shutdown, which has taken more than a minute on a loaded runner
 * (`postmortem.ts`), while `proc.kill()` alone waits for nothing under
 * `script`. Each pass reads the marker again, so a process forked between the
 * passes is signalled too.
 */
async function endPtyProcessTree(marker: string, scope: PtyScope): Promise<PtyTeardown> {
	// The teardown is this scope's last reader: nothing it learns after this can
	// change what this pass signals.
	await scope.stop();
	const reported: number[] = [];
	const note = (pids: readonly number[]): void => {
		for (const pid of pids) if (!reported.includes(pid)) reported.push(pid);
	};
	let scan = await scanOwned(marker, scope);
	note(scan.reported);
	for (const [signal, graceMs] of [
		[SIGTERM_NUMBER, PTY_CHILD_TERM_GRACE_MS],
		[SIGKILL_NUMBER, PTY_CHILD_KILL_GRACE_MS],
	] as const) {
		if (scan.owned.length === 0) break;
		for (const pinned of scan.owned) signalPinned(pinned, signal);
		// Integration teardown: the event here is the kernel reaping a process in
		// another session, which no fake clock produces.
		const deadline = Date.now() + graceMs;
		while (Date.now() < deadline && (await stillRunning(scan.owned)).length > 0) await Bun.sleep(50);
		closePins(scan.owned);
		scan = await scanOwned(marker, scope);
		note(scan.reported);
	}
	const left = scan.owned.map(pinned => pinned.pid);
	closePins(scan.owned);
	return { left, reported };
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
					let settled: PtySettled = { report: { left: [], reported: [] }, exitWait: "ended" };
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
					// never outlive the test, and it signals nothing it could not pin.
					expect(settled.report).toEqual({ left: [], reported: [] });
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
 * The report has to reach the case's assertions. A host with no pidfds signals
 * nothing and reports every marked process it found, and a wait for the exit of
 * a process nothing signalled runs to the case's own timeout — which fails the
 * case with a timeout instead of with the report that explains it.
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

			expect(await endPtyProcessTree(childMarker, scope)).toEqual({ left: [], reported: [] });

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
	test("reports a pid it cannot pin and sends no signal to a number", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// A pid number no process holds, so `pidfd_open` can pin nothing, while
		// the reads below answer as if it were this spawn's `script` and change
		// its identity as its environment is read: the window in which a pid read
		// for its environment can belong to another process by the time it is
		// signalled.
		const present = new Set(await fs.readdir("/proc"));
		let absent = 900_000;
		while (present.has(String(absent))) absent += 1;
		let environRead = false;
		const stat = (start: number): string =>
			`${absent} (pty-probe) S 1 ${absent} ${absent} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start}`;
		const realReaddir = fs.readdir;
		const realReadFile = fs.readFile;
		const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (target: PathLike, options?: unknown) => {
			const entries = (await realReaddir(target as never, options as never)) as unknown[];
			return target === "/proc" ? [...entries, String(absent)] : entries;
		}) as typeof fs.readdir);
		const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike, options?: unknown) => {
			if (target === `/proc/${absent}/environ`) {
				environRead = true;
				return Buffer.from(`${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
			}
			if (target === `/proc/${absent}/stat`) return stat(environRead ? 201 : 100);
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

			// Nothing can pin a pid no process holds, so it is reported, never signalled.
			expect(ended).toEqual({ left: [], reported: [absent] });
			expect(kill.mock.calls.filter(call => call[0] === absent)).toEqual([]);
			// Control: the reads the teardown made are the ones this row injected.
			expect(readFile).toHaveBeenCalledWith(`/proc/${absent}/environ`);
			expect(environRead).toBe(true);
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

			expect(await endPtyProcessTree(childMarker, scope)).toEqual({ left: [], reported: [] });
			expect(await pidsWithEnvEntry(entry)).toEqual([]);
		} finally {
			await endPidsWithEnvEntry(entry);
			proc.kill("SIGKILL");
			await proc.exited;
		}
	}, 90_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown report scope", () => {
	test("reports only the unpinnable pids it can place inside this spawn", async () => {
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
			const ended = await endPtyProcessTree(childMarker, scope);

			// The one below `script` is this spawn's and is reported; the one in
			// this test's own session is the runner's and is named in no report.
			expect(ended).toEqual({ left: [], reported: [inside] });
			// Control: both environments were read, so the pid this report does
			// not name was judged rather than missed.
			expect(reads).toContain(`/proc/${inside}/environ`);
			expect(reads).toContain(`/proc/${outside}/environ`);
		} finally {
			readFile.mockRestore();
			readdir.mockRestore();
		}
	}, 60_000);
});

describe("changelog PTY teardown signals", () => {
	test("sends no signal to a pid number anywhere in this file", async () => {
		// Built from pieces, so this row is not its own first hit.
		const numericKill = `${"process"}.${"kill"}(`;
		const source = await Bun.file(import.meta.path).text();
		// Control: the instrument read this file, and it sees the shape it hunts.
		expect(source).toContain(PTY_CHILD_MARKER_VAR);
		expect(`try { ${numericKill}pid, "SIGKILL"); } catch {}`).toContain(numericKill);

		// A pid read from /proc names a process only until the kernel reaps it,
		// so every signal in this file goes through a descriptor instead.
		const hits = source
			.split("\n")
			.map((line, index) => `${index + 1}: ${line.trim()}`)
			.filter(line => line.includes(numericKill));
		expect(hits).toEqual([]);
	});
});

describe("changelog PTY teardown ordering", () => {
	test("reports what it could not end before it waits for the spawn to exit", async () => {
		const report: PtyTeardown = { left: [], reported: [900_001] };
		let waited = false;
		// A host with no pidfds signals nothing, so the spawn below never exits:
		// the report still has to reach the case.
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

			expect(await endPtyProcessTree(childMarker, scope)).toEqual({ left: [], reported: [] });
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

describe.skipIf(process.platform !== "linux")("changelog PTY teardown report identity", () => {
	test("re-reads scope after a failed open, so a pid handed on is not this spawn's", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		// Two pid numbers no process holds. Both read as below `script` until
		// their environment has been read; the second then reads as the runner's
		// own, as a pid handed to another process between the reads would.
		const present = new Set(await fs.readdir("/proc"));
		let stable = 900_000;
		while (present.has(String(stable))) stable += 1;
		let handed = stable + 1;
		while (present.has(String(handed))) handed += 1;
		const selfSid = "4343";
		const stat = (pid: number, ppid: number, sid: string): string =>
			`${pid} (pty-probe) S ${ppid} ${sid} ${sid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500`;
		const reads: string[] = [];
		let handedEnvironRead = false;
		const realReaddir = fs.readdir;
		const realReadFile = fs.readFile;
		const readdir = vi.spyOn(fs, "readdir").mockImplementation((async (target: PathLike, options?: unknown) => {
			const entries = (await realReaddir(target as never, options as never)) as unknown[];
			return target === "/proc" ? [...entries, String(stable), String(handed)] : entries;
		}) as typeof fs.readdir);
		const readFile = vi.spyOn(fs, "readFile").mockImplementation((async (target: PathLike, options?: unknown) => {
			const name = String(target);
			if (name === `/proc/${stable}/environ` || name === `/proc/${handed}/environ`) {
				reads.push(name);
				if (name === `/proc/${handed}/environ`) handedEnvironRead = true;
				return Buffer.from(`${PTY_CHILD_MARKER_VAR}=${childMarker}\0`);
			}
			if (name === `/proc/${stable}/stat`) return stat(stable, process.pid, "4242");
			if (name === `/proc/${handed}/stat`) {
				return handedEnvironRead ? stat(handed, 1, selfSid) : stat(handed, process.pid, "4242");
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
			const ended = await endPtyProcessTree(childMarker, scope);

			// The stable one is placed below `script` and reported. The other is
			// placed by what holds its number now, which is the runner's own.
			expect(ended).toEqual({ left: [], reported: [stable] });
			// Control: both environments were read, and the handed pid's own
			// reads happened, so the pid this report drops was judged.
			expect(reads).toContain(`/proc/${stable}/environ`);
			expect(reads).toContain(`/proc/${handed}/environ`);
			expect(handedEnvironRead).toBe(true);
		} finally {
			readFile.mockRestore();
			readdir.mockRestore();
		}
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("changelog PTY teardown pinned identity", () => {
	test("reports a pinned pid that changed identity only when it can place it now", async () => {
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
			const ended = await endPtyProcessTree(childMarker, scope);

			// Both stopped naming the process whose environment was read, and
			// only the one this teardown can still place is in the report.
			expect(ended).toEqual({ left: [], reported: [ours.pid] });
			// Control: each identity really changed under the pin, and both
			// environments were read, so the dropped pid was judged.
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

describe.skipIf(!hasSetsid)("changelog PTY teardown signal sends", () => {
	test("ends a marked process through its descriptor and sends to no number", async () => {
		const childMarker = `changelog-pty-${process.pid}-${crypto.randomUUID()}`;
		const entry = `${PTY_CHILD_MARKER_VAR}=${childMarker}`;
		// What the source row beside this one cannot see: a signal sent to a
		// number under any name at all. This row watches the sends themselves.
		const victim = Bun.spawn(["setsid", "sleep", "300"], {
			stdout: "ignore",
			stderr: "ignore",
			env: { ...process.env, [PTY_CHILD_MARKER_VAR]: childMarker },
		});
		const calls = libcPidfd();
		// Control: with no descriptor calls there is nothing to watch, and this
		// row says so rather than passing quietly.
		expect(calls).not.toBeNull();
		const send = vi.spyOn(calls as PidfdCalls, "send");
		const kill = vi.spyOn(process, "kill");
		try {
			// Integration setup: the event is `setsid` reaching its own session.
			const deadline = Date.now() + 30_000;
			let marked = await pidsWithEnvEntry(entry);
			while (marked.length === 0 && Date.now() < deadline) {
				await Bun.sleep(50);
				marked = await pidsWithEnvEntry(entry);
			}
			expect(marked.length).toBeGreaterThanOrEqual(1);

			await endPidsWithEnvEntry(entry);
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
			//   installed, as the reader's own alias was; one bound before it is
			//   caught by `descriptorSends` alone.
			expect({
				left,
				descriptorSends: send.mock.calls.length >= marked.length,
				numericSends: kill.mock.calls.filter(call => marked.includes(Number(call[0]))),
			}).toEqual({ left: [], descriptorSends: true, numericSends: [] });
		} finally {
			kill.mockRestore();
			send.mockRestore();
			victim.kill("SIGKILL");
			await victim.exited;
		}
	}, 60_000);
});
