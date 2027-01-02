import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { artifactIdOfFileName, isArtifactId, isEexist, logger, toError } from "@oh-my-pi/pi-utils";

export const SPILL_RECORD = ".spills";

export async function recordedSpillIds(directory: string): Promise<Set<string>> {
	try {
		const record = await fs.open(path.join(directory, SPILL_RECORD), constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			if (!(await record.stat()).isFile()) return new Set();
			const text = await record.readFile("utf8");
			return new Set(text.split("\n").filter(isArtifactId));
		} finally {
			await record.close();
		}
	} catch {
		return new Set();
	}
}

export async function recordSpillIds(directory: string, ids: readonly string[]): Promise<void> {
	if (ids.length === 0) return;
	try {
		const flags =
			constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
		const record = await fs.open(path.join(directory, SPILL_RECORD), flags);
		try {
			if (!(await record.stat()).isFile()) return;
			await record.writeFile(`${ids.join("\n")}\n`);
		} finally {
			await record.close();
		}
	} catch (error) {
		logger.warn("Failed to record spill ownership", { directory, error: toError(error).message });
	}
}

export function spillCopyFilter(localRoot?: string): (source: string, destination: string) => Promise<boolean> {
	const records = new Map<string, Promise<Set<string>>>();
	const root = localRoot === undefined ? undefined : path.resolve(localRoot);
	return async (source, destination) => {
		const directory = path.dirname(path.resolve(source));
		if (root === undefined ? path.basename(directory) !== "local" : directory !== root) return true;
		const name = path.basename(source);
		const id = artifactIdOfFileName(name);
		if (name === SPILL_RECORD) return !(await fs.lstat(source)).isFile();
		if (id === undefined || !id.includes("-") || !(await fs.lstat(source)).isFile()) return true;

		let recordedIds = records.get(directory);
		if (!recordedIds) {
			recordedIds = recordedSpillIds(directory);
			records.set(directory, recordedIds);
		}
		try {
			await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
		} catch (error) {
			if (isEexist(error)) return false;
			throw error;
		}
		if ((await recordedIds).has(id)) await recordSpillIds(path.dirname(destination), [id]);
		return false;
	};
}
