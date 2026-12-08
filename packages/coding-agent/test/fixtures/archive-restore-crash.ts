import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as fsPublication from "@oh-my-pi/pi-natives/fs-publication";
import { restoreArchivedSession } from "../../src/session/session-archive";

const [archiveFile, agentDir, trigger, boundary = "copy", publication = "native"] = process.argv.slice(2);
if (!archiveFile || !agentDir || !trigger || !process.send) {
	throw new Error("Missing restore crash fixture arguments or IPC");
}

// Keep this real consumer alive at its filesystem boundary until its owner
// SIGKILLs it. Restore finally blocks must not repair the interrupted state.
process.on("message", () => {});
let publishedExclusively = false;
if (boundary === "recovery-open") {
	const open = fs.open.bind(fs);
	spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		const handle = await open(file, flags, mode);
		if (flags === "wx" && String(file).startsWith(trigger)) {
			process.send!({ pid: process.pid, destination: String(file) });
			await Promise.withResolvers<never>().promise;
		}
		return handle;
	});
} else if (boundary === "transcript-publish") {
	const rename = fs.rename.bind(fs);
	spyOn(fs, "rename").mockImplementation(async (source, destination) => {
		if (String(destination) === trigger) {
			process.send!({ pid: process.pid, destination: String(destination) });
			await Promise.withResolvers<never>().promise;
		}
		return rename(source, destination);
	});
} else if (boundary === "archive-cleanup") {
	const rm = fs.rm.bind(fs);
	spyOn(fs, "rm").mockImplementation(async (target, options) => {
		if (String(target) === trigger) {
			process.send!({ pid: process.pid, destination: String(target) });
			await Promise.withResolvers<never>().promise;
		}
		return rm(target, options);
	});
} else if (boundary === "directory-mkdir" || boundary === "directory-before-mkdir") {
	const renameNoReplace = fsPublication.renameNoReplace;
	spyOn(fsPublication, "renameNoReplace").mockImplementation(async (source, destination) => {
		if (publication === "unsupported") return { outcome: "unsupported" };
		const result = await renameNoReplace(source, destination);
		if (String(destination) === trigger && result.outcome === "moved") publishedExclusively = true;
		return result;
	});
	const mkdir = fs.mkdir.bind(fs);
	spyOn(fs, "mkdir").mockImplementation(async (directory, options): Promise<undefined> => {
		if (String(directory) === trigger && boundary === "directory-before-mkdir") {
			process.send!({ pid: process.pid, destination: String(directory) });
			await Promise.withResolvers<never>().promise;
		}
		await mkdir(directory, options);
		if (String(directory) === trigger && boundary === "directory-mkdir") {
			process.send!({ pid: process.pid, destination: String(directory) });
			await Promise.withResolvers<never>().promise;
		}
		return undefined;
	});
} else {
	const copyFile = fs.copyFile.bind(fs);
	spyOn(fs, "copyFile").mockImplementation(async (source, destination, flags) => {
		if (String(source) === trigger) {
			process.send!({ pid: process.pid, destination: String(destination) });
			await Promise.withResolvers<never>().promise;
		}
		return copyFile(source, destination, flags);
	});
}

const restored = await restoreArchivedSession(archiveFile, agentDir);
if (publishedExclusively && restored.artifactsRestored && restored.notRestored.length === 0) {
	process.send!({ pid: process.pid, completed: true });
	await Promise.withResolvers<never>().promise;
}
throw new Error(`Restore finished without reaching the crash barrier: ${JSON.stringify(restored)}`);
