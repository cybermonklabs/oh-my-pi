import { type BigIntStats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { artifactIdOfFileName, isArtifactId, isEexist, logger, toError } from "@oh-my-pi/pi-utils";
import { LOCAL_ROOT_DIR } from "./artifacts-dir-entries";

export const SPILL_RECORD = ".spills";

export function spillFileIdentity(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** Unbound ids cannot prove that the current file is the one the writer placed. */
export async function readSpillRecords(directory: string): Promise<Set<string>> {
	try {
		const record = await fs.open(path.join(directory, SPILL_RECORD), constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			if (!(await record.stat()).isFile()) return new Set();
			return new Set((await record.readFile("utf8")).split("\n"));
		} finally {
			await record.close();
		}
	} catch {
		return new Set();
	}
}

export function isRecordedSpill(records: ReadonlySet<string>, id: string, stat: BigIntStats): boolean {
	return stat.isFile() && stat.ino > 0n && stat.birthtimeNs > 0n && records.has(`${id}\t${spillFileIdentity(stat)}`);
}

export async function recordSpill(directory: string, id: string, stat: BigIntStats): Promise<void> {
	if (!id.includes("-") || !isArtifactId(id) || !stat.isFile() || stat.ino <= 0n || stat.birthtimeNs <= 0n) return;
	try {
		const flags =
			constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
		const record = await fs.open(path.join(directory, SPILL_RECORD), flags);
		try {
			if (!(await record.stat()).isFile()) return;
			// Lead with a newline so an interrupted append cannot consume the next complete record.
			await record.writeFile(`\n${id}\t${spillFileIdentity(stat)}\n`);
		} finally {
			await record.close();
		}
	} catch (error) {
		logger.warn("Failed to record spill ownership", { directory, error: toError(error).message });
	}
}

/** Recognize the session's local root and roots of child journals in its artifact tree. */
export async function isSessionSpillRoot(sessionDir: string, directory: string): Promise<boolean> {
	if (path.basename(directory) !== LOCAL_ROOT_DIR) return false;
	const relative = path.relative(sessionDir, path.dirname(directory));
	if (!relative) return true;
	if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return false;
	let parent = sessionDir;
	for (const component of relative.split(path.sep)) {
		if (component.toLowerCase() === LOCAL_ROOT_DIR) return false;
		parent = path.join(parent, component);
		const journal = await fs.lstat(`${parent}.jsonl`).catch(() => undefined);
		if (!journal?.isFile()) return false;
	}
	return true;
}

/** Copy `stage` to a new file at `destination`, and return the identity of the file this call created. */
export async function copySpillExclusively(
	stage: string,
	destination: string,
	staged: BigIntStats,
): Promise<BigIntStats> {
	const handle = await fs.open(destination, "wx", Number(staged.mode & 0o777n));
	try {
		const written = await Bun.write(Bun.file(handle.fd), Bun.file(stage));
		if (BigInt(written) !== staged.size) throw new Error(`Incomplete spill copy to ${destination}`);
		return await handle.stat({ bigint: true });
	} catch (error) {
		const held = await handle.stat({ bigint: true }).catch(() => undefined);
		const named = await fs.lstat(destination, { bigint: true }).catch(() => undefined);
		if (held && held.ino > 0n && named?.isFile() && spillFileIdentity(held) === spillFileIdentity(named)) {
			await fs.unlink(destination).catch(() => {});
		}
		throw error;
	} finally {
		await handle.close();
	}
}

/** Publish a copy of an owned spill exclusively, carrying the identity of the file placed. */
export async function copyRecordedSpill(
	source: string,
	destination: string,
	id: string,
	original: BigIntStats,
): Promise<void> {
	const stage = `${destination}.tmp-${crypto.randomUUID()}`;
	try {
		await fs.copyFile(source, stage, constants.COPYFILE_EXCL);
		let copied = await fs.lstat(stage, { bigint: true });
		const current = await fs.lstat(source, { bigint: true }).catch(() => undefined);
		try {
			await fs.link(stage, destination);
		} catch (error) {
			if (isEexist(error)) throw error;
			copied = await copySpillExclusively(stage, destination, copied);
		}
		if (current && spillFileIdentity(current) === spillFileIdentity(original)) {
			await recordSpill(path.dirname(destination), id, copied);
		}
	} finally {
		await fs.rm(stage, { force: true });
	}
}

/** Copy tagged files exclusively and carry ownership only for files this copy placed. */
export function spillCopyFilter(
	isLocalRoot: (directory: string) => boolean | Promise<boolean>,
): (source: string, destination: string) => Promise<boolean> {
	const roots = new Map<string, boolean | Promise<boolean>>();
	const records = new Map<string, Promise<Set<string>>>();
	return async (source, destination) => {
		const directory = path.dirname(path.resolve(source));
		const name = path.basename(source);
		const id = artifactIdOfFileName(name);
		if (name !== SPILL_RECORD && (id === undefined || !id.includes("-"))) return true;
		let root = roots.get(directory);
		if (root === undefined) {
			root = isLocalRoot(directory);
			roots.set(directory, root);
		}
		if (!(await root)) return true;
		const stat = await fs.lstat(source, { bigint: true });
		if (!stat.isFile()) return true;
		if (name === SPILL_RECORD || id === undefined) return false;
		let owners = records.get(directory);
		if (!owners) {
			owners = readSpillRecords(directory);
			records.set(directory, owners);
		}
		try {
			if (isRecordedSpill(await owners, id, stat)) await copyRecordedSpill(source, destination, id, stat);
			else await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
		return false;
	};
}
