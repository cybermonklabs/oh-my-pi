/**
 * The bind lock of the MLX tiny-model worker (`Server._bind` in src/tiny/mlx-server.py), which follows the
 * native Unix listener's `BindLock` step by step: lock `<socket>.bind.lock`, check that the path still names
 * the file it locked, bind, and remove the lock file while it still holds it. Each row runs python3 on the
 * real mlx-server.py through tiny-mlx-server-bind-driver.py, which prints one JSON report per row.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $which, TempDir } from "@oh-my-pi/pi-utils";

const DRIVER = path.join(import.meta.dir, "tiny-mlx-server-bind-driver.py");
const MLX_SERVER = path.join(import.meta.dir, "..", "src", "tiny", "mlx-server.py");

/** The wall time a child bind gets in the driver: a bind that has not settled by then loops. */
const BIND_WALL_S = 10;
/** The wall time the driver itself gets before the test kills it. */
const DRIVER_WALL_MS = 40_000;
/** mlx-server.py's bound on how many times one bind opens its lock file. */
const MAX_LOCK_OPENS = 100;

/** Whether this is a CI run (`CI` set, and not `0` or `false`), where these rows must run. */
function inCi(): boolean {
	const ci = process.env.CI?.trim().toLowerCase();
	return ci !== undefined && ci !== "" && ci !== "0" && ci !== "false";
}

// mlx-server.py needs fcntl and Unix sockets, so it runs on macOS and Linux only. Elsewhere a host without
// python3 skips these rows by name; in CI each row fails instead, so a missing python3 cannot read as a pass.
const PYTHON3 = process.platform === "win32" ? null : $which("python3");
const SKIP_WHY =
	process.platform === "win32"
		? "mlx-server.py runs on POSIX systems only"
		: PYTHON3 === null && !inCi()
			? "no python3 on PATH"
			: undefined;

function python3(): string {
	if (PYTHON3 === null) throw new Error("python3 is not on PATH, and CI must run the mlx-server.py bind rows");
	return PYTHON3;
}

/** Runs one row of the driver and returns its report. The driver's output reaches only this report or an error. */
async function drive(args: string[]): Promise<Record<string, unknown>> {
	const child = Bun.spawn([python3(), "-I", "-B", DRIVER, MLX_SERVER, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	// A watchdog, not a wait: it kills a driver that hangs and is cleared as soon as the driver exits. The
	// driver bounds each bind itself; this bounds the driver, so a hang fails the row instead of the file.
	const timer = setTimeout(() => child.kill("SIGKILL"), DRIVER_WALL_MS);
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const last = stdout.trim().split("\n").at(-1) ?? "";
		try {
			return JSON.parse(last) as Record<string, unknown>;
		} catch {
			throw new Error(
				`the driver printed no report (exit ${exitCode}, signal ${child.signalCode}): stdout ${JSON.stringify(stdout)}, stderr ${JSON.stringify(stderr)}`,
			);
		}
	} finally {
		clearTimeout(timer);
	}
}

describe.skipIf(SKIP_WHY !== undefined)(
	SKIP_WHY === undefined ? "mlx-server.py bind lock" : `mlx-server.py bind lock (skipped: ${SKIP_WHY})`,
	() => {
		it("a binder waiting on the lock does not bind while the path names another holder's file, and leaves that file", async () => {
			using dir = TempDir.createSync(path.join(os.tmpdir(), "mlxb-"));
			const report = await drive(["identity", dir.path()]);
			// The binder first waits on the first holder's file. When that holder removes its file and a
			// second holder locks a new one at the path, the binder must move to the new file and wait,
			// not bind and not remove it; once the second holder ends, it binds and removes its own lock.
			expect(report).toEqual({
				firstLockAsked: true,
				secondLockAsked: true,
				whileSecondHeld: {},
				secondStillNamed: true,
				after: { bound: true },
				lockLeft: false,
			});
		}, 60_000);

		for (const dangling of [false, true]) {
			it(`a ${dangling ? "dangling symbolic link" : "symbolic link to a file"} at the lock path fails the bind at once and stays as it was`, async () => {
				using dir = TempDir.createSync(path.join(os.tmpdir(), "mlxb-"));
				const socketPath = dir.join("s");
				const lockPath = `${socketPath}.bind.lock`;
				const target = dangling ? "missing.lock" : "target.lock";
				const targetBytes = "the link target's own bytes\n";
				if (!dangling) fs.writeFileSync(dir.join(target), targetBytes);
				fs.symlinkSync(target, lockPath);

				const report = await drive(["bind", socketPath, String(BIND_WALL_S)]);
				// A failure prints the whole report: the wall and CPU seconds of a bind that kept looping.
				expect(report).toMatchObject({
					settled: true,
					result: {
						outcome: "raised",
						type: "RuntimeError",
						message: `${lockPath} is a symbolic link; the bind lock is not followed`,
					},
				});
				expect(fs.readlinkSync(lockPath)).toBe(target);
				if (dangling) expect(fs.existsSync(dir.join(target))).toBe(false);
				else expect(fs.readFileSync(dir.join(target), "utf8")).toBe(targetBytes);
				expect(fs.existsSync(socketPath)).toBe(false);
			}, 60_000);
		}

		it(`a lock path that never names the locked file fails the bind after ${MAX_LOCK_OPENS} opens`, async () => {
			using dir = TempDir.createSync(path.join(os.tmpdir(), "mlxb-"));
			const socketPath = dir.join("s");
			const lockPath = `${socketPath}.bind.lock`;
			// The driver makes every lstat of the lock path in the child report another inode.
			const report = await drive(["bind-mismatch", socketPath, String(BIND_WALL_S)]);
			expect(report).toMatchObject({
				settled: true,
				result: {
					outcome: "raised",
					type: "RuntimeError",
					message: `${lockPath} was replaced ${MAX_LOCK_OPENS} times while this bind waited for its lock`,
					lockChecks: MAX_LOCK_OPENS,
				},
			});
			expect(fs.existsSync(socketPath)).toBe(false);
		}, 60_000);

		it("a socket in the relocation directory binds only after the native listener's check of that directory", async () => {
			using dir = TempDir.createSync(path.join(os.tmpdir(), "mlxb-"));
			// The driver points mlx-server.py's relocation directory at entries of this case's own directory, so
			// the shared /tmp/omp-<euid> is not touched.
			const report = await drive(["relocation", dir.path()]);
			const refused = (entry: string) => ({
				outcome: "raised",
				type: "PermissionError",
				errno: "EACCES",
				message: `${dir.join(entry)} is not a directory owned by uid ${process.geteuid?.()}`,
			});
			expect(report).toEqual({
				link: refused("link"),
				file: refused("file"),
				wide: { outcome: "bound" },
				madeThroughLink: [],
				wideMode: "0o700",
			});
		}, 60_000);
	},
);
