import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ownership from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { ISOLATION_OWNER_FILE, writeIsolationOwner } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { cleanupIsolation, ensureIsolation, taskIsolationBaseDir } from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import { removeWithRetries, setWorktreesDir } from "@oh-my-pi/pi-utils";
import { markerText } from "../helpers/isolation-marker";

async function git(repo: string, args: string[]): Promise<void> {
	const proc = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
	const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
}

/** /proc/<pid>/stat field 22, as the product reads a start token on Linux. */
async function startToken(pid: number): Promise<string> {
	const stat = await Bun.file(`/proc/${pid}/stat`).text();
	return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}

describe.skipIf(process.platform !== "linux")("a native reclaim and the marker of a run that takes no lease", () => {
	let repo: string;
	const dirs: string[] = [];

	beforeAll(async () => {
		repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reclaim-marker-repo-"));
		await git(repo, ["init", "-q", "-b", "main"]);
		await git(repo, ["config", "user.email", "t@example.com"]);
		await git(repo, ["config", "user.name", "T"]);
		await git(repo, ["config", "commit.gpgsign", "false"]);
		await Bun.write(path.join(repo, "a.txt"), "a\n");
		await git(repo, ["add", "."]);
		await git(repo, ["commit", "-q", "-m", "init"]);
	});

	afterAll(async () => {
		await removeWithRetries(repo);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setWorktreesDir(undefined);
		await Promise.all(dirs.splice(0).map(dir => removeWithRetries(dir)));
	});

	async function useCopyBackend() {
		const worktrees = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reclaim-marker-wt-"));
		dirs.push(worktrees);
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(worktrees);
		vi.spyOn(natives, "isoResolve").mockResolvedValue({
			kind: natives.IsoBackendKind.Rcopy,
			candidates: [natives.IsoBackendKind.Rcopy],
			fellBack: false,
			reason: undefined,
		});
		const starts = vi.spyOn(natives, "isoStart").mockImplementation(async (_kind, _repo, mergedDir) => {
			await fs.mkdir(mergedDir, { recursive: true });
		});
		vi.spyOn(natives, "isoStop").mockResolvedValue(undefined);
		return { starts };
	}

	function liveChild() {
		return Bun.spawn([process.execPath, "-e", "await new Response(Bun.stdin.stream()).text()"], {
			stdin: "pipe",
			stdout: "ignore",
			stderr: "ignore",
		});
	}

	/** Plant agent `id`'s slot with work, and a marker naming `marker` in this process's PID namespace. */
	async function plant(
		id: string,
		marker: Parameters<typeof markerText>[0] | undefined,
	): Promise<{ slot: string; lesson: string }> {
		const slot = taskIsolationBaseDir(repo, id);
		const lesson = path.join(slot, "m", "lesson.txt");
		await fs.mkdir(path.dirname(lesson), { recursive: true });
		await Bun.write(lesson, "work in the slot\n");
		if (marker) await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText(marker));
		return { slot, lesson };
	}

	/** Open and close a workspace of agent `id`: "opened", or the error the open threw. */
	async function open(id: string): Promise<string> {
		return ensureIsolation(repo, id).then(
			async handle => {
				await cleanupIsolation(handle);
				return "opened";
			},
			(err: unknown) => String(err),
		);
	}

	// If this regresses, a slot whose marker names a live process with its true start token is reclaimed.
	it("refuses a slot whose marker names a live process with its true start token; its work stays", async () => {
		const backend = await useCopyBackend();
		const other = liveChild();
		try {
			const id = "live-token";
			const token = await startToken(other.pid);
			const { lesson } = await plant(id, { pid: other.pid, id, startToken: token, launch: "live" });
			const outcome = await open(id);
			expect({
				refused: outcome.includes("is in use by another omp process, which does not hold the slot's lease"),
				namesPid: outcome.includes(`pid ${other.pid}, which is alive`),
				lessonKept: await Bun.file(lesson).exists(),
				starts: backend.starts.mock.calls.length,
			}).toEqual({ refused: true, namesPid: true, lessonKept: true, starts: 0 });
		} finally {
			other.stdin.end();
			await other.exited;
		}
	});

	it("reclaims a slot whose marker names a live pid with another start token (a reused pid)", async () => {
		await useCopyBackend();
		const other = liveChild();
		try {
			const id = "recycled-pid";
			const token = await startToken(other.pid);
			const { lesson } = await plant(id, { pid: other.pid, id, startToken: `${token}9`, launch: "recycled" });
			const outcome = await open(id);
			expect({ outcome, lessonKept: await Bun.file(lesson).exists() }).toEqual({
				outcome: "opened",
				lessonKept: false,
			});
		} finally {
			other.stdin.end();
			await other.exited;
		}
	});

	it("reclaims a slot whose marker this process wrote (an earlier run of it)", async () => {
		await useCopyBackend();
		const id = "own-marker";
		const { slot, lesson } = await plant(id, undefined);
		await writeIsolationOwner(slot, id);
		const outcome = await open(id);
		expect({ outcome, lessonKept: await Bun.file(lesson).exists() }).toEqual({
			outcome: "opened",
			lessonKept: false,
		});
	});

	it("reclaims a slot whose marker names a process that is gone", async () => {
		await useCopyBackend();
		const gone = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
		await gone.exited;
		const id = "gone";
		const { lesson } = await plant(id, { pid: gone.pid, id });
		const outcome = await open(id);
		expect({ outcome, lessonKept: await Bun.file(lesson).exists() }).toEqual({
			outcome: "opened",
			lessonKept: false,
		});
	});

	// If this regresses, a process that takes no lease and writes its marker after the reclaim's liveness read and
	// before its capture loses what it wrote: the capture then confirms its own read.
	it("refuses a slot whose live marker is written just before the capture; its fresh file stays", async () => {
		const backend = await useCopyBackend();
		const other = liveChild();
		try {
			const id = "before-capture";
			const { slot } = await plant(id, undefined);
			const fresh = path.join(slot, "m", "fresh.txt");
			const capture = ownership.captureSlot;
			let wrote = false;
			vi.spyOn(ownership, "captureSlot").mockImplementation(async (dir, names) => {
				if (dir === slot && !wrote) {
					wrote = true;
					const token = await startToken(other.pid);
					await Bun.write(
						path.join(slot, ISOLATION_OWNER_FILE),
						await markerText({ pid: other.pid, id, startToken: token, launch: "before-capture" }),
					);
					await Bun.write(fresh, "the live process's fresh file\n");
				}
				return capture(dir, names);
			});
			const outcome = await open(id);
			if (!wrote) throw new Error("UNKNOWN: the reclaim never captured the slot");
			expect({
				refused: outcome.includes("is in use by another omp process, which does not hold the slot's lease"),
				freshKept: await Bun.file(fresh).exists(),
				starts: backend.starts.mock.calls.length,
			}).toEqual({ refused: true, freshKept: true, starts: 0 });
		} finally {
			other.stdin.end();
			await other.exited;
		}
	});
});
