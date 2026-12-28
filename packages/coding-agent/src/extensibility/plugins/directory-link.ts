import * as fs from "@oh-my-pi/pi-utils/fs-promises";
import * as path from "node:path";

/** Link a plugin directory without requiring Windows symlink privileges. */
export async function linkPluginDirectory(target: string, linkPath: string): Promise<void> {
	await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

/** Publish over an owned POSIX symlink, retaining the legacy non-link and Windows paths. */
export async function publishPluginDirectoryLink(
	target: string,
	linkPath: string,
	replaceDirectory: boolean,
): Promise<void> {
	if (process.platform === "win32" || replaceDirectory) {
		await fs.rm(linkPath, { recursive: true, force: true });
		await linkPluginDirectory(target, linkPath);
		return;
	}

	// A suffix on the package name can exceed the filesystem's name limit.
	const stagedLink = path.join(path.dirname(linkPath), `.link-${crypto.randomUUID()}`);
	await linkPluginDirectory(target, stagedLink);
	try {
		await fs.rename(stagedLink, linkPath);
	} catch (error) {
		await fs.unlink(stagedLink).catch(() => {});
		throw error;
	}
}
