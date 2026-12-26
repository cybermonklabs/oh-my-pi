/**
 * Startup changelog: first-run/untrusted markers persist the current version without replaying
 * history; returning users see a bounded slice (latest unseen releases, byte-capped); explicit
 * full rendering stays unbounded; the last-seen marker is a plain file in the agent dir.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { cfgStartupChangelogMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { TempDir, VERSION } from "@oh-my-pi/pi-utils";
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
	STARTUP_CHANGELOG_FULL_HINT,
	STARTUP_CHANGELOG_MAX_BYTES,
	selectChangelogEntries,
	selectStartupChangelog,
	writeLastChangelogVersion,
} from "../../src/utils/changelog";

const CURRENT_VERSION = "2.0.0";

function release(version: string, body: string): ChangelogEntry {
	const [major, minor, patch] = version.split(".").map(Number);
	return { major: major!, minor: minor!, patch: patch!, content: `## [${version}] - 2026-07-11\n\n${body.trimEnd()}` };
}
const added = (version: string, text: string) => release(version, `### Added\n\n- ${text}`);
const firstHeading = (markdown: string | undefined) => markdown?.match(/## \[(\d+\.\d+\.\d+)\]/)?.[1];

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});
function agentDir(): string {
	const dir = TempDir.createSync("@omp-changelog-marker-");
	dirs.push(dir);
	return dir.path();
}

/** A fork build's section: `## [<major.minor.patch>-sami.<stamp>] - <date>`, read as its base version. */
function forkRelease(version: string, stamp: string, body: string): ChangelogEntry {
	const [major, minor, patch] = version.split(".").map(Number) as [number, number, number];
	return { major, minor, patch, content: `## [${version}-sami.${stamp}] - 2026-12-16\n\n${body.trimEnd()}` };
}

/** Four fork builds of 18.18.6 above upstream's 18.18.6 and an already-seen 18.18.5. */
const FORK_BUILDS = [
	forkRelease("18.18.6", "20261216-034156", "### Fixed\n\n- Fork four."),
	forkRelease("18.18.6", "20261215-120000", "### Fixed\n\n- Fork three."),
	forkRelease("18.18.6", "20261214-120000", "### Added\n\n- Fork two."),
	forkRelease("18.18.6", "20261213-120000", "### Fixed\n\n- Fork one."),
	release("18.18.6", "### Fixed\n\n- Upstream six."),
	release("18.18.5", "### Fixed\n\n- Already seen."),
];

/** Two fork builds of 18.18.6: the newer ends in a Fixed bullet, the older opens with an uncategorized bullet. */
const FORK_BUILDS_UNCATEGORIZED = [
	forkRelease("18.18.6", "20261216-034156", "### Fixed\n\n- Fork fix."),
	forkRelease("18.18.6", "20261215-120000", "- Loose fork note.\n\n### Added\n\n- Fork feature."),
	release("18.18.5", "### Fixed\n\n- Already seen."),
];

describe("startup changelog mode settings", () => {
	test.each([
		["collapseChangelog: true\n", "summary"],
		["collapseChangelog: false\n", "expanded"],
		// An explicit new mode wins over the legacy key.
		["collapseChangelog: false\nstartup:\n  changelogMode: hidden\n", "hidden"],
	] as const)("migrates the legacy raw key out of the public schema: %p → %p", async (config, mode) => {
		expect(lookup("collapseChangelog")).toBeUndefined();
		const dir = agentDir();
		await Bun.write(`${dir}/config.yml`, config);
		const settings = await Settings.loadReadOnly({ cwd: dir, agentDir: dir });
		expect(cfgStartupChangelogMode.get(settings)).toBe(mode);
	});
});

describe("parseChangelogView", () => {
	test.each([
		["", { kind: "recent", count: RECENT_CHANGELOG_ENTRY_LIMIT }],
		["full", { kind: "full" }],
		["last", { kind: "last", count: DEFAULT_LAST_CHANGELOG_COUNT }],
		["LAST 2", { kind: "last", count: 2 }],
		["yesterday", { error: CHANGELOG_COMMAND_USAGE }],
		["last 0", { error: `${CHANGELOG_COMMAND_USAGE} (N must be a positive integer)` }],
	] as const)("maps %p", (args, view) => {
		expect(parseChangelogView(args)).toEqual(view);
	});

	test("slices last N and leaves an oversized count to the caller title", () => {
		const entries = [release("1.0.3", "c"), release("1.0.2", "b"), release("1.0.1", "a")];
		const select = (args: string) => {
			const view = parseChangelogView(args);
			if ("error" in view) throw new Error(view.error);
			return selectChangelogEntries(entries, view).map(entry => entry.patch);
		};
		expect(select("last 2")).toEqual([3, 2]);
		expect(select("last 999999")).toEqual([3, 2, 1]);
	});
});

describe("selectStartupChangelog", () => {
	const history = [added("2.0.0", "Current."), added("1.9.0", "Previous."), added("1.8.0", "Older.")];

	test.each([
		// Missing, empty, malformed or unreadable-equivalent markers are a first run.
		[undefined, true],
		["", true],
		["not-a-semver", true],
		["1.9", true],
		[" 1.9.0 ", true],
		// Already at the current version: nothing to render or rewrite.
		[CURRENT_VERSION, false],
	])("renders nothing for marker %p (persists the version: %p)", (marker, persist) => {
		const selection = selectStartupChangelog(history, marker, CURRENT_VERSION);
		expect(selection).toMatchObject({
			markdown: undefined,
			persistCurrentVersion: persist,
			truncated: false,
			selectedEntries: 0,
		});
	});

	test("selects at most the three newest unseen releases for an older marker", () => {
		const unseen = [5, 4, 3, 2, 1].map(patch => added(`1.0.${patch}`, `Unseen ${patch}.`));
		const selection = selectStartupChangelog([...unseen, added("1.0.0", "Already seen.")], "1.0.0", "1.0.5");
		expect(selection).toMatchObject({
			persistCurrentVersion: true,
			truncated: false,
			selectedEntries: RECENT_CHANGELOG_ENTRY_LIMIT,
			totalUnseenEntries: 5,
			latestVersion: "1.0.5",
			groups: [{ name: "Added", items: ["- Unseen 5.", "- Unseen 4.", "- Unseen 3."] }],
		});
		expect(firstHeading(selection.markdown)).toBe("1.0.5");
		for (const shown of ["1.0.4", "1.0.3"]) expect(selection.markdown).toContain(`## [${shown}]`);
		for (const hidden of ["1.0.2", "1.0.1", "1.0.0"]) expect(selection.markdown).not.toContain(`## [${hidden}]`);
	});

	test("reads consecutive sections of one version, a fork's builds of it, as one release", () => {
		const selection = selectStartupChangelog(FORK_BUILDS, "18.18.5", "18.18.6");

		expect(selection.totalUnseenEntries).toBe(1);
		expect(selection.selectedEntries).toBe(1);
		expect(selection.latestVersion).toBe("18.18.6");
		expect(selection.groups.flatMap(group => group.items)).toHaveLength(5);
		for (const text of ["Fork four.", "Fork three.", "Fork two.", "Fork one.", "Upstream six."]) {
			expect(selection.markdown).toContain(text);
		}
		expect(selection.markdown).not.toContain("Already seen.");
		expect(formatStartupChangelogSummary(selection)).toStartWith("Updated to v18.18.6 · 5 changes in 1 release\n");
	});

	test("counts each grouped section's bullets above its first category heading as Other", () => {
		const selection = selectStartupChangelog(FORK_BUILDS_UNCATEGORIZED, "18.18.5", "18.18.6");

		expect(selection.totalUnseenEntries).toBe(1);
		const counts = Object.fromEntries(selection.groups.map(group => [group.name, group.items.length]));
		expect(counts).toEqual({ Fixed: 1, Other: 1, Added: 1 });
	});

	const half = "x".repeat(Math.ceil(STARTUP_CHANGELOG_MAX_BYTES / 2));
	test.each([
		["one oversized release", [added("1.0.4", `${"x".repeat(STARTUP_CHANGELOG_MAX_BYTES * 2)}\nTAIL`)], 1],
		[
			"aggregate releases past the byte budget",
			[
				added("1.0.4", `Four ${half}`),
				added("1.0.3", `Three ${half}\nTAIL`),
				added("1.0.2", `Two ${half}`),
				added("1.0.1", "Seen."),
			],
			RECENT_CHANGELOG_ENTRY_LIMIT,
		],
	])("caps %s and appends the full-changelog hint", (_name, entries, selected) => {
		const selection = selectStartupChangelog(entries, "1.0.1", "1.0.4");
		expect(selection).toMatchObject({ persistCurrentVersion: true, selectedEntries: selected, truncated: true });
		expect(firstHeading(selection.markdown)).toBe("1.0.4");
		expect(selection.markdown).toContain(STARTUP_CHANGELOG_FULL_HINT);
		expect(selection.markdown).not.toContain("TAIL");
		expect(Buffer.byteLength(selection.markdown ?? "")).toBeLessThanOrEqual(STARTUP_CHANGELOG_MAX_BYTES);
	});
});

describe("formatStartupChangelogSummary", () => {
	test("summarizes selected releases and points to omitted history", () => {
		const selection = selectStartupChangelog(
			[
				release("2.0.0", "### Added\n\n- First addition.\n- Second addition.\n\n### Fixed\n\n- A fix."),
				release("1.9.0", "### Changed\n\n- A behavior change."),
				release("1.8.0", "### Security\n\n- A security improvement."),
				release("1.7.0", "### Fixed\n\n- An earlier fix."),
				added("1.6.0", "Already seen."),
			],
			"1.6.0",
			"2.0.0",
		);
		expect(formatStartupChangelogSummary(selection)).toBe(
			"Updated to v2.0.0 · 5 changes across 3 releases\n2 added · 1 changed · 1 fixed · 1 security · +1 earlier release · Use /changelog full for history.",
		);
	});

	test("uses the recent-details hint when every unseen release is represented", () => {
		const selection = selectStartupChangelog(
			[release("2.0.0", "### Breaking Changes\n\n- Removed the old wire format.")],
			"1.0.0",
			"2.0.0",
		);
		expect(formatStartupChangelogSummary(selection)).toBe(
			"Updated to v2.0.0 · 1 change in 1 release\n1 breaking change · Use /changelog for details.",
		);
	});
});

describe("parseChangelog", () => {
	test("reads current source release data and filters versions newer than the previous release", async () => {
		const entries = await parseChangelog(undefined);
		const latest = entries[0];

		// A release without user-facing changes gets no section, so the newest may lag VERSION but never lead it.
		expect(latest).toBeDefined();
		const latestVersion = `${latest?.major}.${latest?.minor}.${latest?.patch}`;
		// A fork release's heading carries a suffix after the version it builds on:
		// `## [18.18.6-sami.20261216-034156] - 2026-12-16` reads as 18.18.6.
		expect(latest?.content).toMatch(new RegExp(`^## \\[${latestVersion.replaceAll(".", "\\.")}[\\]-]`));
		expect(getNewEntries(entries, VERSION)).toEqual([]);
		const previous = entries[1];
		expect(previous).toBeDefined();

		// Every release of the latest version, and no other, is newer than any lower version. Fork
		// releases share the version they build on, so the live file may hold no release of a lower one.
		const sameVersion = entries.filter(entry => `${entry.major}.${entry.minor}.${entry.patch}` === latestVersion);
		expect(entries.slice(0, sameVersion.length)).toEqual(sameVersion);
		const { major, minor, patch } = latest!;
		const top = Number.MAX_SAFE_INTEGER;
		const below =
			patch > 0
				? `${major}.${minor}.${patch - 1}`
				: minor > 0
					? `${major}.${minor - 1}.${top}`
					: `${major - 1}.${top}.${top}`;
		expect(getNewEntries(entries, below)).toEqual(sameVersion);
	});
});

describe("renderChangelogEntries", () => {
	test("renders complete history when no maxBytes cap is passed", () => {
		const large = "y".repeat(STARTUP_CHANGELOG_MAX_BYTES);
		const rendered = renderChangelogEntries(
			["3.0.0", "2.0.0", "1.0.0"].map(version => added(version, `${large}\nEND-${version}`)),
		);
		expect(firstHeading(rendered.markdown)).toBe("3.0.0");
		expect(rendered.truncated).toBe(false);
		for (const version of ["3.0.0", "2.0.0", "1.0.0"]) expect(rendered.markdown).toContain(`END-${version}`);
		expect(rendered.markdown).not.toContain(STARTUP_CHANGELOG_FULL_HINT);
		expect(Buffer.byteLength(rendered.markdown)).toBeGreaterThan(STARTUP_CHANGELOG_MAX_BYTES);
	});
});

describe("last changelog marker", () => {
	test("reads a missing marker as undefined and writes the current version in the supplied agent dir", async () => {
		const dir = agentDir();
		expect(await readLastChangelogVersion(dir)).toBeUndefined();
		await writeLastChangelogVersion(CURRENT_VERSION, dir);
		expect(await readLastChangelogVersion(dir)).toBe(CURRENT_VERSION);
		expect(await Bun.file(`${dir}/last-changelog-version`).text()).toBe(CURRENT_VERSION);
	});

	test.each([
		["1.0.0", CURRENT_VERSION],
		["3.0.0", "3.0.0"],
	])("hidden mode suppresses display and advances marker %p only for upgrades", async (lastVersion, after) => {
		const dir = agentDir();
		await writeLastChangelogVersion(lastVersion, dir);
		const display = await resolveStartupChangelogForDisplay({
			mode: "hidden",
			currentVersion: CURRENT_VERSION,
			lastVersion,
			agentDir: dir,
		});
		expect(display).toBeUndefined();
		expect(await readLastChangelogVersion(dir)).toBe(after);
	});

	test("summary mode keeps the last unseen release of a changelog that ends in a newline", async () => {
		const dir = agentDir();
		const changelogPath = `${dir}/CHANGELOG.md`;
		const history = [added("2.0.0", "Newest."), release("1.5.0", "### Fixed\n\n- Last section.")];
		await Bun.write(changelogPath, `# Changelog\n\n${history.map(entry => entry.content).join("\n\n")}\n`);

		const selection = await resolveStartupChangelogForDisplay({
			mode: "summary",
			currentVersion: CURRENT_VERSION,
			lastVersion: "1.0.0",
			changelogPath,
			agentDir: dir,
		});
		expect(selection?.totalUnseenEntries).toBe(2);
		expect(selection?.markdown).toContain("## [1.5.0]");
		expect(selection?.markdown).toContain("- Last section.");
	});

	test("summary mode reads a fork's consecutive builds of one version as one release", async () => {
		const dir = agentDir();
		const changelogPath = `${dir}/CHANGELOG.md`;
		await Bun.write(
			changelogPath,
			`# Changelog\n\n## [Unreleased]\n\n${FORK_BUILDS.map(entry => entry.content).join("\n\n")}\n`,
		);

		const selection = await resolveStartupChangelogForDisplay({
			mode: "summary",
			currentVersion: "18.18.6",
			lastVersion: "18.18.5",
			changelogPath,
			agentDir: dir,
		});

		expect(selection?.totalUnseenEntries).toBe(1);
		expect(selection?.selectedEntries).toBe(1);
		for (const text of ["Fork four.", "Fork one.", "Upstream six."]) expect(selection?.markdown).toContain(text);
		expect(selection?.markdown).not.toContain("Already seen.");
	});

	test("summary mode counts each grouped section's bullets above its first category heading as Other", async () => {
		const dir = agentDir();
		const changelogPath = `${dir}/CHANGELOG.md`;
		await Bun.write(
			changelogPath,
			`# Changelog\n\n## [Unreleased]\n\n${FORK_BUILDS_UNCATEGORIZED.map(entry => entry.content).join("\n\n")}\n`,
		);

		const selection = await resolveStartupChangelogForDisplay({
			mode: "summary",
			currentVersion: "18.18.6",
			lastVersion: "18.18.5",
			changelogPath,
			agentDir: dir,
		});

		expect(selection?.totalUnseenEntries).toBe(1);
		const counts = Object.fromEntries((selection?.groups ?? []).map(group => [group.name, group.items.length]));
		expect(counts).toEqual({ Fixed: 1, Other: 1, Added: 1 });
	});
});
