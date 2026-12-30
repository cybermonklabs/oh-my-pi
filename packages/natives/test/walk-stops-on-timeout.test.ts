/**
 * A native search that times out stops walking, frees what it collected, and
 * leaves the filesystem runtime free for the next call.
 *
 * Walks run on the `pi-fs-worker` runtime. Its walker tasks list directories
 * with syscalls that never suspend, and aborting the walk's task takes effect
 * only when a worker polls that task again. Walkers that never yield would
 * hold every worker and none would poll it: the walk would run on over the
 * whole tree after the promise rejected, holding its paths and starving every
 * later search. Each case ends with that later search: a grep of a small tree.
 *
 * A parallel grep also hands each directory's result to a bounded channel,
 * which yields, so its walk stops even where its walkers do not; its case
 * guards that path.
 *
 * Each case runs in a child with two filesystem workers (`TOKIO_WORKER_THREADS`),
 * fewer than one walk's walker tasks, as on a box with that many CPUs.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const addonUrl = new URL("../native/index.js", import.meta.url).href;

/** Directory levels of the linked tree; each level links eight times to the next. */
const LINK_LEVELS = 12;
const LINKS_PER_LEVEL = 8;
/** Long names, so a walk that keeps the paths it walks past grows fast. */
const NAME_PAD = "x".repeat(64);
/** Directories of the grep tree, each holding this many links to one 4 MiB file. */
const GREP_DIRS = 512;
const LINKS_PER_DIR = 64;

/** Run in the child: start one search, let it time out, then measure. */
const childScript = `
import * as fs from "node:fs";
import { fuzzyFind, glob, grep } from ${JSON.stringify(addonUrl)};

const { mode, root, small } = JSON.parse(process.env.WALK_STOP_CASE);

/** CPU ticks and thread count of the filesystem runtime's workers. */
function workers() {
	let ticks = 0;
	let threads = 0;
	for (const tid of fs.readdirSync("/proc/self/task")) {
		let comm, stat;
		try {
			comm = fs.readFileSync(\`/proc/self/task/\${tid}/comm\`, "utf8").trim();
			if (comm !== "pi-fs-worker") continue;
			stat = fs.readFileSync(\`/proc/self/task/\${tid}/stat\`, "utf8");
		} catch {
			continue;
		}
		// utime and stime: fields 14 and 15, counted from after the "(comm)".
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		ticks += Number(fields[11]) + Number(fields[12]);
		threads += 1;
	}
	return { ticks, threads };
}

/** Resident set size: VmRSS, in kB, of /proc/self/status. */
function residentKiB() {
	return Number(/^VmRSS:\\s+(\\d+)/m.exec(fs.readFileSync("/proc/self/status", "utf8"))?.[1]);
}

async function outcome(promise) {
	try {
		await promise;
		return "resolved";
	} catch (error) {
		return String(error?.message ?? error);
	}
}

const timeoutMs = 300;
const search = {
	glob: () => glob({ pattern: "**/never-matches.sqlite", path: root, hidden: true, gitignore: false, followLinks: true, sortByMtime: true, timeoutMs }),
	fuzzyFind: () => fuzzyFind({ query: "never-matches-anything", path: root, hidden: true, gitignore: false, timeoutMs }),
	grep: () => grep({ pattern: "never-matching-needle", path: root, hidden: true, gitignore: false, timeoutMs }),
}[mode];

const before = workers();
const timedOut = await outcome(search());
const atTimeout = workers();
// Real time on purpose: what is measured is CPU the native threads spend on
// the platform clock, which no fake timer advances. First room for the stop
// to land, then the window in which nothing may run.
await Bun.sleep(1_000);
const settled = workers();
const settledRss = residentKiB();
await Bun.sleep(2_000);
const after = workers();
const afterRss = residentKiB();
// The follow-up: a search of a small tree must still get a worker.
const followUp = await outcome(grep({ pattern: "needle", path: small, maxCount: 100, timeoutMs: 10_000 }));
console.log(JSON.stringify({
	timedOut,
	threads: after.threads,
	busyTicksBeforeTimeout: atTimeout.ticks - before.ticks,
	ticksAfterStop: after.ticks - settled.ticks,
	rssGrowthKiB: afterRss - settledRss,
	followUp,
}));
process.exit(0);
`;

interface ChildReport {
	timedOut: string;
	threads: number;
	busyTicksBeforeTimeout: number;
	ticksAfterStop: number;
	rssGrowthKiB: number;
	followUp: string;
}

async function runCase(mode: "glob" | "fuzzyFind" | "grep", root: string, small: string): Promise<ChildReport> {
	const child = Bun.spawn([process.execPath, "--eval", childScript], {
		env: {
			...process.env,
			TOKIO_WORKER_THREADS: "2",
			WALK_STOP_CASE: JSON.stringify({ mode, root, small }),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	// A walk that never stops keeps the child alive; bound it.
	const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0) throw new Error(`child exited ${exitCode}: ${stderr}`);
		const report = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as ChildReport;
		console.log(`${mode}: ${JSON.stringify(report)}`);
		return report;
	} finally {
		clearTimeout(timer);
		if (child.exitCode === null) child.kill("SIGKILL");
	}
}

function expectStopped(report: ChildReport) {
	expect(report.timedOut).toContain("Timeout");
	// The probe sees the runtime's workers, and sees them busy while a walk runs.
	expect(report.threads).toBe(2);
	expect(report.busyTicksBeforeTimeout).toBeGreaterThan(0);
	// After the stop: two idle workers spend no CPU (ticks are 10 ms), and the
	// walk's paths stop accumulating.
	expect(report.ticksAfterStop).toBeLessThanOrEqual(5);
	expect(report.rssGrowthKiB).toBeLessThan(2 * 1024);
	expect(report.followUp).toBe("resolved");
}

describe.skipIf(process.platform !== "linux")("a timed-out native search stops its walk", () => {
	let root = "";
	let linked = "";
	let grepRoot = "";
	let small = "";

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "natives-walk-stop-"));
		// Each level holds files and links to the next level, so following links
		// reaches LINKS_PER_LEVEL^LEVELS directories from a few hundred entries:
		// a walk no test outlasts.
		for (let level = 0; level < LINK_LEVELS; level++) {
			const dir = path.join(root, "levels", `L${level}`);
			await fs.mkdir(dir, { recursive: true });
			for (let index = 0; index < LINKS_PER_LEVEL; index++) {
				await fs.writeFile(path.join(dir, `file-${index}-${NAME_PAD}.txt`), "");
				if (level + 1 < LINK_LEVELS) {
					const link = path.join(dir, `link-${index}-${NAME_PAD}`);
					await fs.symlink(path.join(root, "levels", `L${level + 1}`), link);
				}
			}
		}
		linked = path.join(root, "levels", "L0");
		// Hard links to one file just under the grep size cap: every one is
		// read in full, and the tree costs no disk space.
		const line = "haystack line without the pattern 0123456789\n";
		const body = path.join(root, "body.txt");
		await fs.writeFile(body, line.repeat(Math.floor((4 * 1024 * 1024 - 1) / line.length)));
		grepRoot = path.join(root, "grep");
		for (let dir = 0; dir < GREP_DIRS; dir++) {
			const parent = path.join(grepRoot, `d${dir}`);
			await fs.mkdir(parent, { recursive: true });
			await Promise.all(
				Array.from({ length: LINKS_PER_DIR }, (_, index) => fs.link(body, path.join(parent, `f${index}.txt`))),
			);
		}
		small = path.join(root, "small");
		await fs.mkdir(small);
		await fs.writeFile(path.join(small, "a.txt"), "needle\n");
	}, 300_000);

	afterAll(async () => {
		if (root) await fs.rm(root, { recursive: true, force: true });
	}, 300_000);

	it("glob", async () => expectStopped(await runCase("glob", linked, small)), 120_000);
	it("fuzzyFind", async () => expectStopped(await runCase("fuzzyFind", linked, small)), 120_000);
	it("grep", async () => expectStopped(await runCase("grep", grepRoot, small)), 120_000);
});
