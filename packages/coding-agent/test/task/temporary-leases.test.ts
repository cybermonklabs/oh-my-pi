import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	callerTemporaryLeases,
	createTemporaryLease,
	reportLeaseSizes,
	resetTemporaryLeasesForTests,
	temporaryLeasesForTests,
} from "@oh-my-pi/pi-coding-agent/task/temporary-leases";
import { logger, Snowflake } from "@oh-my-pi/pi-utils";

let root: string;
let savedTmpdir: string | undefined;

beforeEach(() => {
	// Other files in the same run leave their leases in this thread's table.
	resetTemporaryLeasesForTests();
	resetRegisteredArtifactDirsForTests();
	root = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-leases-test-"));
	savedTmpdir = process.env.TMPDIR;
	// Leases go to `os.tmpdir()`: a private root per test.
	process.env.TMPDIR = root;
});

afterEach(() => {
	resetTemporaryLeasesForTests();
	resetRegisteredArtifactDirsForTests();
	AgentRegistry.resetGlobalForTests();
	vi.restoreAllMocks();
	if (savedTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = savedTmpdir;
	fs.rmSync(root, { recursive: true, force: true });
});

function registerSub(id: string, sessionFile: string): void {
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session: null, sessionFile, status: "parked" });
}

describe("lease creation", () => {
	it("makes the lease under the temporary root and registers it for lookups", () => {
		const dir = createTemporaryLease("omp-eval-agent");
		expect(path.dirname(dir)).toBe(root);
		expect(path.basename(dir)).toMatch(/^omp-eval-agent-[0-9a-f]{16}$/);
		expect(fs.statSync(dir).isDirectory()).toBe(true);
		expect(fs.readdirSync(dir)).toEqual([]);
		expect(artifactsDirsFromRegistry()).toContain(dir);
		expect(temporaryLeasesForTests()).toEqual([dir]);
	});

	it("takes another name when the first one is already there", () => {
		// If this regresses, two processes whose Snowflakes meet share one lease, and each reads and revives the
		// other's agents.
		const taken = "00000000000abcde";
		const next = vi.spyOn(Snowflake, "next");
		next.mockReturnValueOnce(taken as Snowflake).mockReturnValueOnce("00000000000abcdf" as Snowflake);
		fs.mkdirSync(path.join(root, `omp-task-${taken}`));
		fs.writeFileSync(path.join(root, `omp-task-${taken}`, "theirs"), "x");
		const dir = createTemporaryLease("omp-task");
		expect(path.basename(dir)).toBe("omp-task-00000000000abcdf");
		expect(fs.readdirSync(path.join(root, `omp-task-${taken}`))).toEqual(["theirs"]);
		expect(artifactsDirsFromRegistry()).not.toContain(path.join(root, `omp-task-${taken}`));
	});

	it("puts a caller's leases, and the registered dirs below them, before another caller's", () => {
		const theirs = createTemporaryLease("omp-task", { ownerSessionId: "A" });
		const mine = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		registerSub("Helper", path.join(theirs, "Helper.jsonl"));
		registerSub("Lead", path.join(mine, "Lead.jsonl"));
		// Control: without a caller, registration order holds.
		const global = artifactsDirsFromRegistry();
		expect(global.indexOf(path.join(theirs, "Helper"))).toBeLessThan(global.indexOf(path.join(mine, "Lead")));
		expect(global.indexOf(theirs)).toBeLessThan(global.indexOf(mine));

		expect(callerTemporaryLeases({ sessionId: "B" })).toEqual([mine]);
		const scoped = artifactsDirsFromRegistry({ leaseDirs: callerTemporaryLeases({ sessionId: "B" }) });
		expect(scoped.slice(0, 2)).toEqual([mine, path.join(mine, "Lead")]);
		expect(scoped.indexOf(path.join(theirs, "Helper"))).toBeGreaterThan(1);
	});

	it("finds the lease a subagent's root transcript sits in by its name, on a thread that did not make it", () => {
		const lease = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		resetTemporaryLeasesForTests();
		resetRegisteredArtifactDirsForTests();
		expect(callerTemporaryLeases({ rootSessionFile: path.join(lease, "Worker.jsonl") })).toEqual([lease]);
		// Control: a root transcript in an ordinary directory has no lease.
		expect(callerTemporaryLeases({ rootSessionFile: path.join(root, "sessions", "main.jsonl") })).toEqual([]);
		expect(callerTemporaryLeases({ rootSessionFile: path.join(root, "omp-task-notahexname", "W.jsonl") })).toEqual(
			[],
		);
	});
});

interface LifetimeProbe {
	leases: string[];
	files: string[];
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** The probe's last stdout line: `{ leases, files }`. */
function parseProbe(stdout: string): LifetimeProbe {
	const value: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
	if (value && typeof value === "object" && "leases" in value && "files" in value) {
		const { leases, files } = value;
		if (isStringArray(leases) && isStringArray(files)) return { leases, files };
	}
	throw new Error(`unexpected lifetime probe output: ${stdout}`);
}

async function runLifetimeProbe(mode: "plain" | "planted"): Promise<LifetimeProbe> {
	const probe = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "../fixtures/temporary-lease-lifetime-probe.ts"), mode],
		{
			cwd: path.join(import.meta.dir, "../../../.."),
			env: { ...process.env, TMPDIR: root },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(probe.stdout).text(),
		new Response(probe.stderr).text(),
		probe.exited,
	]);
	if (code !== 0) throw new Error(`lifetime probe exited ${code}: ${stderr}`);
	return parseProbe(stdout);
}

describe("lease lifetime", () => {
	it("leaves every lease and its contents after run ends, job eviction, manager disposal and process exit", async () => {
		// If this regresses, a path in omp removes a lease that a parked agent, a published result or a reader can
		// still need: `agent://<id>` loses the output and `history://<id>` the transcript.
		const probe = await runLifetimeProbe("plain");
		expect(probe.leases.length).toBe(4);
		expect(probe.files.length).toBe(8);
		expect(probe.files.filter(file => !fs.existsSync(file))).toEqual([]);
	}, 30_000);

	it("sees a removal at exit (control: a deleter planted in the exit cleanup)", async () => {
		const probe = await runLifetimeProbe("planted");
		expect(probe.leases.length).toBe(4);
		expect(probe.leases.filter(dir => fs.existsSync(dir))).toEqual([]);
	}, 30_000);
});

describe("size line", () => {
	const kib = 1024;
	const pathOf = (fields: unknown): string | undefined =>
		fields && typeof fields === "object" && "path" in fields && typeof fields.path === "string"
			? fields.path
			: undefined;
	const passed = (calls: unknown[][]) =>
		calls
			.filter(([message]) => String(message).startsWith("Temporary subagent lease passed"))
			.map(([message, fields]) => ({ message: String(message), path: pathOf(fields) }));

	it("logs a lease by its path at the threshold, then once at each doubling", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const mib = 2 ** 20;
		const big = createTemporaryLease("omp-task");
		const small = createTemporaryLease("omp-task");
		fs.writeFileSync(path.join(small, "a"), Buffer.alloc(4 * kib, 1));
		fs.writeFileSync(path.join(big, "a"), Buffer.alloc(mib + 4096, 1));
		await reportLeaseSizes({ thresholdBytes: mib });
		expect(passed(warn.mock.calls)).toEqual([{ message: "Temporary subagent lease passed 0.001 GiB", path: big }]);
		await reportLeaseSizes({ thresholdBytes: mib });
		expect(passed(warn.mock.calls)).toHaveLength(1);
		fs.writeFileSync(path.join(big, "b"), Buffer.alloc(mib + 4096, 1));
		await reportLeaseSizes({ thresholdBytes: mib });
		expect(passed(warn.mock.calls).map(line => line.message)).toEqual([
			"Temporary subagent lease passed 0.001 GiB",
			"Temporary subagent lease passed 0.002 GiB",
		]);
		expect(passed(warn.mock.calls).every(line => line.path === big)).toBe(true);
		// No line for the process's total: a lease's line does not depend on which thread holds its table.
		expect(warn.mock.calls.some(([message]) => String(message).includes("leases of this process"))).toBe(false);
	});

	it("starts the next walk at the lease the entry budget stopped in", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const first = createTemporaryLease("omp-task");
		const second = createTemporaryLease("omp-task");
		fs.writeFileSync(path.join(first, "a"), Buffer.alloc(12 * kib, 1));
		for (const name of ["a", "b", "c"]) fs.writeFileSync(path.join(second, name), Buffer.alloc(4 * kib, 1));
		// Each lease root costs a unit, as each entry does: the first walk takes 5 and stops in `second`.
		const options = { thresholdBytes: 10 * kib, entryBudget: 5 };
		await reportLeaseSizes(options);
		expect(passed(warn.mock.calls).map(line => line.path)).toEqual([first]);
		await reportLeaseSizes(options);
		expect(passed(warn.mock.calls).map(line => line.path)).toEqual([first, second]);
		expect(warn.mock.calls.some(([message]) => String(message).includes("lower bound"))).toBe(false);
	});

	it("logs a lease larger than the whole budget once as a lower bound, and moves past it", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const large = createTemporaryLease("omp-task");
		const next = createTemporaryLease("omp-task");
		// Many entries, few bytes: the budget, not the threshold, stops its walk.
		for (const name of ["a", "b", "c", "d", "e"]) fs.writeFileSync(path.join(large, name), "");
		fs.writeFileSync(path.join(next, "a"), Buffer.alloc(12 * kib, 1));
		const options = { thresholdBytes: 10 * kib, entryBudget: 3 };
		await reportLeaseSizes(options);
		await reportLeaseSizes(options);
		await reportLeaseSizes(options);
		const lowerBounds = warn.mock.calls.filter(([message]) => String(message).includes("lower bound"));
		expect(lowerBounds.map(([, fields]) => pathOf(fields))).toEqual([large]);
		expect(passed(warn.mock.calls).map(line => line.path)).toEqual([next]);
	});

	it("runs one walk at a time", async () => {
		createTemporaryLease("omp-task");
		const opendir = vi.spyOn(fs.promises, "opendir");
		const first = reportLeaseSizes();
		const second = reportLeaseSizes();
		expect(second).toBe(first);
		await first;
		expect(opendir).toHaveBeenCalledTimes(1);
	});

	/** Every listing of a directory under `dirs` the walk makes, and the entries each gives it. */
	function watchListings(dirs: readonly string[]): { opened: string[]; entries: () => number } {
		const opened: string[] = [];
		let entries = 0;
		const within = (target: unknown) =>
			dirs.some(dir => String(target) === dir || String(target).startsWith(`${dir}${path.sep}`));
		const readdir = fs.promises.readdir.bind(fs.promises);
		vi.spyOn(fs.promises, "readdir").mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
			const names = await (readdir as (...args: unknown[]) => Promise<unknown[]>)(target, ...rest);
			if (within(target)) {
				opened.push(String(target));
				entries += names.length;
			}
			return names;
		}) as never);
		const opendir = fs.promises.opendir.bind(fs.promises);
		vi.spyOn(fs.promises, "opendir").mockImplementation((async (target: fs.PathLike, options?: fs.OpenDirOptions) => {
			const listing = await opendir(target, options);
			if (!within(target)) return listing;
			opened.push(String(target));
			const read = listing.read.bind(listing);
			return Object.assign(listing, {
				read: async () => {
					const entry = await read();
					if (entry) entries++;
					return entry;
				},
			});
		}) as never);
		return { opened, entries: () => entries };
	}

	it("charges each lease it lists to the entry budget, so a walk of empty leases stops at the budget", async () => {
		// If this regresses, only entries are charged: a walk lists every empty lease, whatever the budget.
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const dirs = Array.from({ length: 9 }, () => createTemporaryLease("omp-task"));
		const listings = watchListings(dirs);
		const lstat = vi.spyOn(fs.promises, "lstat");
		await reportLeaseSizes({ entryBudget: 3 });
		expect(listings.opened).toHaveLength(3);
		expect(lstat.mock.calls.length).toBeLessThanOrEqual(3);
		expect(listings.opened).toEqual(dirs.slice(0, 3));
		// The budget ran out in the third lease before its listing was read, so the next walk starts there.
		await reportLeaseSizes({ entryBudget: 3 });
		expect(listings.opened.slice(3)).toEqual(dirs.slice(2, 5));
	});

	it("takes no more entries from one wide directory than the entry budget has left", async () => {
		// If this regresses, the walk lists a wide directory whole before it checks the budget.
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const wide = createTemporaryLease("omp-task");
		for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(wide, `f${i}`), "");
		const listings = watchListings([wide]);
		await reportLeaseSizes({ entryBudget: 10 });
		expect(listings.opened).toEqual([wide]);
		// The lease root costs a unit; each entry taken costs one.
		expect(listings.entries()).toBe(9);
	});

	it.skipIf(process.getuid?.() === 0)(
		"logs a lease with a directory it cannot read as a lower bound, and goes on to the next lease",
		async () => {
			// If this regresses, a directory the walk cannot list counts as empty, and the lease's size is logged as exact.
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const locked = createTemporaryLease("omp-task");
			const next = createTemporaryLease("omp-task");
			const hidden = path.join(locked, "hidden");
			fs.mkdirSync(hidden);
			fs.writeFileSync(path.join(hidden, "a"), Buffer.alloc(12 * kib, 1));
			fs.writeFileSync(path.join(next, "a"), Buffer.alloc(12 * kib, 1));
			fs.chmodSync(hidden, 0o000);
			try {
				await reportLeaseSizes({ thresholdBytes: 10 * kib });
			} finally {
				fs.chmodSync(hidden, 0o755);
			}
			const lowerBounds = warn.mock.calls.filter(([message]) => String(message).includes("lower bound"));
			expect(lowerBounds.map(([message, fields]) => [String(message), pathOf(fields)])).toEqual([
				[
					"Temporary subagent lease has a directory or entry the size walk could not read; its size is a lower bound",
					locked,
				],
			]);
			expect(passed(warn.mock.calls).map(line => line.path)).toEqual([next]);
		},
	);

	it.skipIf(process.getuid?.() === 0)(
		"logs a lease with an entry it can list but cannot stat as a lower bound",
		async () => {
			// If this regresses, a file the walk lists but cannot stat counts as nothing, and the lease's size is
			// logged as exact.
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const locked = createTemporaryLease("omp-task");
			const next = createTemporaryLease("omp-task");
			// Read permission without search permission: the names list, and `lstat` of each fails.
			const listedOnly = path.join(locked, "listed-only");
			fs.mkdirSync(listedOnly);
			fs.writeFileSync(path.join(listedOnly, "a"), Buffer.alloc(64 * kib, 1));
			fs.writeFileSync(path.join(next, "a"), Buffer.alloc(64 * kib, 1));
			fs.chmodSync(listedOnly, 0o400);
			let listed: string[];
			let statCode: string | undefined;
			try {
				listed = fs.readdirSync(listedOnly);
				try {
					fs.lstatSync(path.join(listedOnly, "a"));
				} catch (error) {
					statCode = (error as NodeJS.ErrnoException).code;
				}
				await reportLeaseSizes({ thresholdBytes: 32 * kib });
			} finally {
				fs.chmodSync(listedOnly, 0o755);
			}
			const lowerBounds = warn.mock.calls.filter(([message]) => String(message).includes("lower bound"));
			expect({
				listed,
				statCode,
				lowerBounds: lowerBounds.map(([, fields]) => pathOf(fields)),
				passed: passed(warn.mock.calls).map(line => line.path),
			}).toEqual({ listed: ["a"], statCode: "EACCES", lowerBounds: [locked], passed: [next] });
		},
	);
});
