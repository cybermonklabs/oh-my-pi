import * as fs from "node:fs";

/** Read-only and without waiting: a named pipe opens at once, so the type check on the open file can refuse it. */
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

/**
 * Check if a file path exists, is a regular file, and has effective execute permission.
 */
export function isExecutable(filePath: string): boolean {
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile()) return false;
		if (process.platform !== "win32") {
			fs.accessSync(filePath, fs.constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

/** Mach-O thin (32- and 64-bit, both byte orders) and fat magics. */
const MACH_O_MAGICS = [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe];

/** Whether `header` starts like an ELF, PE or Mach-O executable rather than a script. */
export function isNativeExecutableHeader(header: Uint8Array): boolean {
	if (header.length < 4) return false;
	if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) return true; // \x7fELF
	if (header[0] === 0x4d && header[1] === 0x5a) return true; // MZ
	const magic = ((header[0] << 24) | (header[1] << 16) | (header[2] << 8) | header[3]) >>> 0;
	return MACH_O_MAGICS.includes(magic);
}

/**
 * Whether `filePath` is a regular file that starts like a native executable ({@link isNativeExecutableHeader}).
 * Anything else is not, nor is a file it cannot read. It never waits on a named pipe for a writer.
 */
export async function isNativeExecutable(filePath: string): Promise<boolean> {
	try {
		const file = await fs.promises.open(filePath, READ_FLAGS);
		try {
			if (!(await file.stat()).isFile()) return false;
			const header = new Uint8Array(4);
			const { bytesRead } = await file.read(header, 0, header.length, 0);
			return isNativeExecutableHeader(header.subarray(0, bytesRead));
		} finally {
			await file.close();
		}
	} catch {
		return false;
	}
}

/** Synchronous {@link isNativeExecutable}. */
export function isNativeExecutableSync(filePath: string): boolean {
	try {
		const fd = fs.openSync(filePath, READ_FLAGS);
		try {
			if (!fs.fstatSync(fd).isFile()) return false;
			const header = new Uint8Array(4);
			return isNativeExecutableHeader(header.subarray(0, fs.readSync(fd, header, 0, header.length, 0)));
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return false;
	}
}
