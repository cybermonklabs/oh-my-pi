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
});
