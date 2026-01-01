import { describe, expect, it } from "bun:test";
import * as natives from "@oh-my-pi/pi-natives";
import { needsNativeTeardown, startTokenCommand } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";

const { IsoBackendKind } = natives;

// The sidecar set decides which retained workspaces `omp worktree clear`
// routes through native `isoStop` instead of plain recursive `rm`.
describe("retained workspace teardown set", () => {
	it("routes mounts and subvolumes through native teardown, nothing else", () => {
		for (const kind of [IsoBackendKind.Overlayfs, IsoBackendKind.Projfs, IsoBackendKind.Btrfs]) {
			expect(needsNativeTeardown(kind)).toBe(true);
		}
		for (const kind of [
			IsoBackendKind.Apfs,
			// ZFS clones need dataset-aware teardown too, but isoStop locates
			// the dataset by its recorded mountpoint property, which no longer
			// matches after the retain rename — pi-iso mount-table support first.
			IsoBackendKind.Zfs,
			IsoBackendKind.LinuxReflink,
			IsoBackendKind.WindowsBlockClone,
			IsoBackendKind.Rcopy,
		]) {
			expect(needsNativeTeardown(kind)).toBe(false);
		}
	});

	it("rejects non-backend values", () => {
		for (const value of [undefined, null, "overlayfs", 1.5, -1, 999]) {
			expect(needsNativeTeardown(value)).toBe(false);
		}
	});
});

// Where `/proc` is not there, the start token is the text `ps` prints for the process's start time. Apple's `ps`
// takes its zone and locale from the environment, so two omp processes that differ in either would read one live
// run's token as two strings and each would take the other's slot as a recycled pid.
describe("the start-time token command", () => {
	it("fixes the zone and the locale of the ps it runs", () => {
		expect(startTokenCommand(1234).slice(0, 3)).toEqual(["env", "LC_ALL=C", "TZ=UTC0"]);
		expect(startTokenCommand(1234).slice(3)).toEqual(["ps", "-o", "lstart=", "-p", "1234"]);
	});

	it("reads one text for one process whatever zone and locale its reader runs in", async () => {
		async function tokenUnder(env: Record<string, string>, command: readonly string[]): Promise<string> {
			try {
				const read = Bun.spawn([...command], {
					env: { ...process.env, ...env },
					stdout: "pipe",
					stderr: "ignore",
					stdin: "ignore",
				});
				const [out] = await Promise.all([new Response(read.stdout).text(), read.exited]);
				return out.trim();
			} catch {
				return "";
			}
		}
		const readers: Record<string, string>[] = [
			{ TZ: "UTC0", LC_ALL: "C" },
			{ TZ: "Asia/Tokyo", LC_ALL: "C.UTF-8", LANG: "C.UTF-8" },
		];
		const bare = ["ps", "-o", "lstart=", "-p", String(process.pid)];
		const reads = await Promise.all(readers.map(env => tokenUnder(env, startTokenCommand(process.pid))));
		// A host without `ps` reads nothing at all, and says so rather than passing: liveness then falls back to
		// the pid alone, which is what this command exists to improve on.
		if (reads.every(text => text === "")) {
			expect(await tokenUnder({}, bare)).toBe("");
			return;
		}
		expect(reads[1]).toBe(reads[0]);
	});
});
