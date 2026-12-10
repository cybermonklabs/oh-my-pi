/** Faults for a full rewrite's synchronous or asynchronous spool, plus its warnings. */
import { vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TempDir } from "@oh-my-pi/pi-utils";

/** The warnings among `calls` that concern the spool. */
export function spoolWarnings(calls: ReadonlyArray<readonly unknown[]>): ReadonlyArray<readonly unknown[]> {
	return calls.filter(([message]) => String(message).includes("spool"));
}

/** A path beneath a regular file, where no spool directory can be made. */
export function pathUnderRegularFile(tmp: TempDir): string {
	fs.writeFileSync(tmp.join("not-a-directory"), "a regular file\n");
	return tmp.join("not-a-directory", "tmp");
}

/** Track spool descriptors until close, so a reused descriptor never faults an unrelated file. */
function descriptorsOpenedUnder(dir: string): Set<number> {
	const { closeSync, open, openSync } = fs;
	const prefix = `${dir}${path.sep}`;
	const fds = new Set<number>();
	vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]): number => {
		const fd: number = Reflect.apply(openSync, fs, [file, ...rest]);
		if (String(file).startsWith(prefix)) fds.add(fd);
		return fd;
	}) as typeof fs.openSync);
	vi.spyOn(fs, "closeSync").mockImplementation(((fd: number): void => {
		fds.delete(fd);
		Reflect.apply(closeSync, fs, [fd]);
	}) as typeof fs.closeSync);
	vi.spyOn(fs, "open").mockImplementation(((file: fs.PathLike, ...rest: unknown[]): void => {
		const callback = rest.pop() as (err: NodeJS.ErrnoException | null, fd: number) => void;
		Reflect.apply(open, fs, [
			file,
			...rest,
			(err: NodeJS.ErrnoException | null, fd: number) => {
				if (!err && String(file).startsWith(prefix)) fds.add(fd);
				callback(err, fd);
			},
		]);
	}) as typeof fs.open);
	return fds;
}

function enospc(): Error {
	return Object.assign(new Error("ENOSPC: no space left on device, write"), {
		code: "ENOSPC",
		errno: -28,
		syscall: "write",
	});
}

/** The first write to each spool descriptor lands half its bytes, then fails with ENOSPC. */
export function fillDiskUnder(dir: string): { refused: () => number } {
	const { write, writeFileSync } = fs;
	const spoolFds = descriptorsOpenedUnder(dir);
	let refused = 0;
	const refuses = (fd: unknown): boolean => {
		if (typeof fd !== "number" || !spoolFds.delete(fd)) return false;
		refused++;
		return true;
	};
	vi.spyOn(fs, "writeFileSync").mockImplementation(((
		file: fs.PathOrFileDescriptor,
		data: string | NodeJS.ArrayBufferView,
		...rest: unknown[]
	): void => {
		if (!refuses(file)) {
			Reflect.apply(writeFileSync, fs, [file, data, ...rest]);
			return;
		}
		const bytes =
			typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
		writeFileSync(file as number, bytes.subarray(0, bytes.byteLength >> 1));
		throw enospc();
	}) as typeof fs.writeFileSync);
	vi.spyOn(fs, "write").mockImplementation(((fd: number, buffer: Uint8Array, ...rest: unknown[]): void => {
		if (!refuses(fd)) {
			Reflect.apply(write, fs, [fd, buffer, ...rest]);
			return;
		}
		const callback = rest.pop() as (err: NodeJS.ErrnoException | null, written: number) => void;
		const position = rest[2] as number | null | undefined;
		write(fd, buffer.subarray(0, buffer.byteLength >> 1), 0, buffer.byteLength >> 1, position ?? null, () => {
			callback(enospc(), 0);
		});
	}) as typeof fs.write);
	return { refused: () => refused };
}

/** Hold the first async spool write until released; teardown must release a held call too. */
export function holdFirstSpoolWrite(dir: string): { reached: Promise<void>; release: () => void } {
	const { write } = fs;
	const spoolFds = descriptorsOpenedUnder(dir);
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let held = false;
	vi.spyOn(fs, "write").mockImplementation(((fd: number, ...rest: unknown[]): void => {
		if (held || !spoolFds.has(fd)) {
			Reflect.apply(write, fs, [fd, ...rest]);
			return;
		}
		held = true;
		reached.resolve();
		void gate.promise.then(() => Reflect.apply(write, fs, [fd, ...rest]));
	}) as typeof fs.write);
	return { reached: reached.promise, release: () => gate.resolve() };
}

/** End spool reads at `bytes`, counting each read cut short. Restoring mocks undoes the fault. */
export function endSpoolReadsAt(dir: string, bytes: number): { cut: () => number } {
	const { read } = fs;
	const spoolFds = descriptorsOpenedUnder(dir);
	let cut = 0;
	vi.spyOn(fs, "read").mockImplementation(((fd: number, ...rest: unknown[]): void => {
		const [buffer, offset, length, position, callback] = rest as [
			NodeJS.ArrayBufferView,
			number,
			number,
			number | bigint | null,
			(err: NodeJS.ErrnoException | null, bytesRead: number, buffer: NodeJS.ArrayBufferView) => void,
		];
		if (rest.length !== 5 || !spoolFds.has(fd) || typeof position !== "number" || position + length <= bytes) {
			Reflect.apply(read, fs, [fd, ...rest]);
			return;
		}
		cut++;
		const before = bytes - position;
		if (before > 0) Reflect.apply(read, fs, [fd, buffer, offset, before, position, callback]);
		else process.nextTick(() => callback(null, 0, buffer));
	}) as typeof fs.read);
	return { cut: () => cut };
}
