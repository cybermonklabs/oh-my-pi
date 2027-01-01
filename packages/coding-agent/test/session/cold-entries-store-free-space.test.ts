/**
 * The store of older entries shares its filesystem with the session journal
 * and with what the agent's tools write, and a full filesystem stops them. So
 * the store writes its file only while 5% of the filesystem, and at least
 * 512 MiB, stays free; before a write would leave less, it keeps its records
 * compressed in memory, as after a failed write, and still reads every record.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { ColdEntryStore, type ColdRecord } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { TempDir } from "@oh-my-pi/pi-utils";
import { coldDirIn } from "../helpers/account-id";
import { HAS_PROC_FD, isUnder } from "../helpers/open-descriptors";

const MIB = 1024 * 1024;
const BLOCK = 4096;
const RECORDS = 32;

/**
 * A filesystem of `total` bytes under `dir` with `free` bytes free at first:
 * `fs.statfsSync` of a path under `dir` reports what the writes to the store's
 * files there left free. Returns the bytes those writes took. Only the store's
 * directory is counted: the test logger also writes under `os.tmpdir()`.
 */
function filesystemUnder(dir: string, total: number, free: number): { written: () => number } {
	let written = 0;
	const storeDir = coldDirIn(dir);
	const writeSync = fs.writeSync;
	vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
		const done = Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
		if (isUnder(fd, storeDir)) written += done;
		return done;
	}) as typeof fs.writeSync);
	const statfsSync = fs.statfsSync;
	vi.spyOn(fs, "statfsSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
		if (!String(target).startsWith(dir)) return Reflect.apply(statfsSync, fs, [target, options]);
		const available = Math.floor((free - written) / BLOCK);
		return { type: 0, bsize: BLOCK, blocks: total / BLOCK, bfree: available, bavail: available, files: 0, ffree: 0 };
	}) as typeof fs.statfsSync);
	return { written: () => written };
}

/** Append {@link RECORDS} records of 1 MiB each, every one distinct, and return them with their bytes. */
function appendRecords(store: ColdEntryStore): Array<{ record: ColdRecord; data: Buffer }> {
	const appended: Array<{ record: ColdRecord; data: Buffer }> = [];
	for (let index = 0; index < RECORDS; index++) {
		const data = Buffer.alloc(MIB, String.fromCharCode(97 + (index % 26)));
		appended.push({ record: store.append(data), data });
	}
	return appended;
}

/**
 * Whether `target`, a file a descriptor is open on, is in this account's store directory under `tmp` or in a fresh
 * sibling of it (`omp-cold-<uid>-XXXXXX`), which holds the store's file when the usual directory cannot be used.
 */
function inStoreDir(target: string, tmp: string): boolean {
	const dir = path.dirname(target);
	return dir === coldDirIn(tmp) || dir.startsWith(`${coldDirIn(tmp)}-`);
}

/** The files under the store directories of `tmp` ({@link inStoreDir}) that this process has open. */
function openStoreFiles(tmp: string): string[] {
	return fs.readdirSync("/proc/self/fd").flatMap(fd => {
		try {
			const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
			return inStoreDir(target, tmp) ? [path.relative(tmp, target)] : [];
		} catch {
			return [];
		}
	});
}

/**
 * Count the bytes written to files in store directories, the usual one and its fresh siblings ({@link inStoreDir}):
 * `written()` those under `tmp`, `written(dir)` those under `dir`. Answer `fs.statfsSync` of a path under `statfsRoot`
 * (by default `tmp`), resolved against the working directory of the call, with `statfs` of that absolute path, after
 * the real call on that path: a path that cannot be read, as a dangling symlink, throws as it does on the host.
 */
function storeDirsUnder(
	tmp: string,
	statfs: (target: string) => fs.StatsFs,
	statfsRoot = tmp,
): { written: (dir?: string) => number } {
	const writes: Array<{ target: string; done: number }> = [];
	const writeSync = fs.writeSync;
	vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
		const done = Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
		try {
			writes.push({ target: fs.readlinkSync(`/proc/self/fd/${fd}`), done });
		} catch {
			// Not a descriptor this process can name.
		}
		return done;
	}) as typeof fs.writeSync);
	const statfsSync = fs.statfsSync;
	vi.spyOn(fs, "statfsSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
		const real = Reflect.apply(statfsSync, fs, [target, options]) as fs.StatsFs;
		const resolved = path.resolve(String(target));
		return resolved.startsWith(statfsRoot) ? statfs(resolved) : real;
	}) as typeof fs.statfsSync);
	return {
		written: (dir = tmp) => writes.reduce((sum, { target, done }) => sum + (inStoreDir(target, dir) ? done : 0), 0),
	};
}

/** A 4 GiB filesystem with `free` bytes free. */
function fourGiB(free: number): fs.StatsFs {
	const available = Math.floor(free / BLOCK);
	return {
		type: 0,
		bsize: BLOCK,
		frsize: BLOCK,
		blocks: (4 * 1024 * MIB) / BLOCK,
		bfree: available,
		bavail: available,
		files: 0,
		ffree: 0,
	};
}

describe("the free space the store of older entries leaves on its filesystem", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const { name, total, floor } of [
		{ name: "512 MiB on a small filesystem", total: 4 * 1024 * MIB, floor: 512 * MIB },
		{ name: "5% of a large filesystem", total: 200 * 1024 * MIB, floor: 10 * 1024 * MIB },
	]) {
		it.skipIf(!HAS_PROC_FD || process.getuid === undefined)(
			`moves the records to memory before a write would leave less than ${name}`,
			() => {
				using tmp = TempDir.createSync("@omp-cold-free-space-");
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
				const free = floor + 8 * MIB;
				const disk = filesystemUnder(tmp.path(), total, free);
				const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
				try {
					const appended = appendRecords(store);
					const unreadable = appended.filter(({ record, data }) => !store.holds(record, data)).length;
					expect({
						inMemory: store.inMemory,
						wroteToFile: disk.written() >= MIB,
						leftFree: free - disk.written() >= floor,
						unreadable,
					}).toEqual({ inMemory: true, wroteToFile: true, leftFree: true, unreadable: 0 });
				} finally {
					store.close();
				}
			},
		);
	}

	// Control: with room to spare the store keeps writing its file, so the floor is not hit by mistake.
	it.skipIf(!HAS_PROC_FD || process.getuid === undefined)(
		"keeps writing its file while free space stays above the floor",
		() => {
			using tmp = TempDir.createSync("@omp-cold-free-space-");
			vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
			const disk = filesystemUnder(tmp.path(), 4 * 1024 * MIB, 3 * 1024 * MIB);
			const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
			try {
				const appended = appendRecords(store);
				const unreadable = appended.filter(({ record, data }) => !store.holds(record, data)).length;
				expect({ inMemory: store.inMemory, written: disk.written(), unreadable }).toEqual({
					inMemory: false,
					written: RECORDS * MIB,
					unreadable: 0,
				});
			} finally {
				store.close();
			}
		},
	);

	// If this regresses, a store whose usual directory cannot be used writes its file in a fresh sibling directory
	// however little space that file's filesystem has left: the floor read the usual directory's filesystem, or took a
	// directory it could not read (a dangling symlink) for room.
	for (const { free, onDisk } of [
		{ free: 100 * MIB, onDisk: false },
		{ free: 3 * 1024 * MIB, onDisk: true },
	]) {
		it.skipIf(!HAS_PROC_FD || process.getuid === undefined)(
			`${onDisk ? "keeps writing" : "moves to memory instead of writing"} its file in a fresh private directory with ${free / MIB} MiB free, where the usual directory is a dangling symlink`,
			() => {
				using tmp = TempDir.createSync("@omp-cold-free-space-");
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
				fs.symlinkSync(tmp.join("missing"), coldDirIn(tmp.path()));
				const disk = storeDirsUnder(tmp.path(), () => fourGiB(free));
				const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
				try {
					const backingAtOpen = store.backing;
					const appended = appendRecords(store);
					const unreadable = appended.filter(({ record, data }) => !store.holds(record, data)).length;
					expect({
						backingAtOpen,
						backing: store.backing,
						written: disk.written(),
						openFiles: openStoreFiles(tmp.path()).length,
						unreadable,
					}).toEqual({
						backingAtOpen: "fallback",
						backing: onDisk ? "fallback" : "memory",
						written: onDisk ? RECORDS * MIB : 0,
						openFiles: onDisk ? 1 : 0,
						unreadable: 0,
					});
				} finally {
					store.close();
				}
			},
		);
	}

	// If this regresses, a store whose temporary directory is relative checks, after the process changes its working
	// directory (a session move does), the free space of whatever that name now names, and writes to its open file on
	// the first filesystem however little space it has left. Once that file is refused, a new file opens where the
	// name now points, and the floor reads that filesystem. Control: without the change, the floor holds.
	for (const moved of [false, true]) {
		it.skipIf(!HAS_PROC_FD || process.getuid === undefined)(
			moved
				? "writes no record to its file with 100 MiB free under a relative temporary directory once the working directory changes, and writes them where that name now points, with room"
				: "moves to memory instead of writing its file in a fresh private directory with 100 MiB free under a relative temporary directory",
			() => {
				using tmp = TempDir.createSync("@omp-cold-free-space-");
				const opened = tmp.join("start");
				const other = tmp.join("next");
				const openedTemp = path.join(opened, "temp");
				const otherTemp = path.join(other, "temp");
				fs.mkdirSync(openedTemp, { recursive: true });
				fs.mkdirSync(otherTemp, { recursive: true });
				fs.symlinkSync(tmp.join("missing"), coldDirIn(openedTemp));
				const cwd = process.cwd();
				process.chdir(opened);
				try {
					vi.spyOn(os, "tmpdir").mockReturnValue("temp");
					const disk = storeDirsUnder(
						openedTemp,
						target => fourGiB(target.startsWith(openedTemp) ? 100 * MIB : 3 * 1024 * MIB),
						tmp.path(),
					);
					const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
					try {
						const backingAtOpen = store.backing;
						if (moved) process.chdir(other);
						const appended = appendRecords(store);
						const unreadable = appended.filter(({ record, data }) => !store.holds(record, data)).length;
						expect({
							backingAtOpen,
							backing: store.backing,
							writtenWhereOpened: disk.written(),
							writtenWhereMoved: disk.written(otherTemp),
							openFilesWhereOpened: openStoreFiles(openedTemp).length,
							openFilesWhereMoved: openStoreFiles(otherTemp).length,
							unreadable,
						}).toEqual({
							backingAtOpen: "fallback",
							backing: moved ? "fallback" : "memory",
							writtenWhereOpened: 0,
							writtenWhereMoved: moved ? RECORDS * MIB : 0,
							openFilesWhereOpened: 0,
							openFilesWhereMoved: moved ? 1 : 0,
							unreadable: 0,
						});
					} finally {
						store.close();
					}
				} finally {
					process.chdir(cwd);
				}
			},
		);
	}

	// If this regresses, a store writes its file on a filesystem whose free space it cannot read, taking the unknown
	// for room, and can fill that filesystem.
	it.skipIf(!HAS_PROC_FD || process.getuid === undefined)(
		"moves the records to memory when the free space of its file's filesystem cannot be read",
		() => {
			using tmp = TempDir.createSync("@omp-cold-free-space-");
			vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
			const disk = storeDirsUnder(tmp.path(), target => {
				throw Object.assign(new Error(`EIO: test cannot read the free space, statfs '${target}'`), { code: "EIO" });
			});
			const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
			try {
				const backingAtOpen = store.backing;
				const appended = appendRecords(store);
				const unreadable = appended.filter(({ record, data }) => !store.holds(record, data)).length;
				expect({
					backingAtOpen,
					backing: store.backing,
					written: disk.written(),
					openFiles: openStoreFiles(tmp.path()).length,
					notice: store.notices.at(-1),
					unreadable,
				}).toEqual({
					backingAtOpen: "primary",
					backing: "memory",
					written: 0,
					openFiles: 0,
					notice: {
						reason: "cold-store",
						backing: "memory",
						detail: expect.stringMatching(/free space .* cannot be read.*EIO/),
					},
					unreadable: 0,
				});
			} finally {
				store.close();
			}
		},
	);
});
