import { spyOn } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as fsPublication from "@oh-my-pi/pi-natives/fs-publication";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { restoreArchivedSession } from "../../src/session/session-archive";
import { SessionManager } from "../../src/session/session-manager";

const [archiveFile, agentDir, trigger, boundary = "copy", publication = "native"] = process.argv.slice(2);
if (!archiveFile || !agentDir || !trigger || !process.send) {
	throw new Error("Missing restore crash fixture arguments or IPC");
}

// Keep this real consumer alive at its filesystem boundary until its owner
// SIGKILLs it. Restore finally blocks must not repair the interrupted state.
process.on("message", () => {});
let publishedExclusively = false;

/** Signal the reached filesystem boundary, then let the parent kill this process. */
async function holdAt(destination: string): Promise<never> {
	process.send!({ pid: process.pid, destination });
	return Promise.withResolvers<never>().promise;
}

/** A synchronous publisher cannot yield between its proof and body publication. */
function holdSynchronously(destination: string): never {
	// A blocking fd write reaches the parent even while this thread cannot flush IPC.
	fsSync.writeFileSync(process.stdout.fd, `${JSON.stringify({ pid: process.pid, destination })}\n`);
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
	throw new Error("Synchronous crash barrier unexpectedly resumed");
}

if (
	boundary === "pending-link" ||
	boundary === "pending-linked" ||
	boundary === "location-link" ||
	boundary === "location-linked" ||
	boundary === "complete-link" ||
	boundary === "complete-linked"
) {
	const link = fs.link.bind(fs);
	const matches = (destination: string): boolean =>
		boundary.startsWith("complete-")
			? path.dirname(destination) === trigger && destination.endsWith(".restore-complete.json")
			: destination.startsWith(trigger);
	spyOn(fs, "link").mockImplementation(async (source, destination) => {
		if (matches(String(destination)) && boundary.endsWith("-link")) await holdAt(String(destination));
		await link(source, destination);
		if (matches(String(destination)) && boundary.endsWith("-linked")) await holdAt(String(destination));
	});
} else if (boundary === "pending-unlinked") {
	const unlink = fs.unlink.bind(fs);
	spyOn(fs, "unlink").mockImplementation(async file => {
		await unlink(file);
		if (String(file) === trigger) await holdAt(String(file));
	});
} else if (boundary === "rewrite-link" || boundary === "rewrite-linked") {
	const link = fsSync.linkSync.bind(fsSync);
	spyOn(fsSync, "linkSync").mockImplementation((source, destination) => {
		if (String(destination).startsWith(trigger) && boundary === "rewrite-link")
			holdSynchronously(String(destination));
		link(source, destination);
		if (String(destination).startsWith(trigger) && boundary === "rewrite-linked")
			holdSynchronously(String(destination));
	});
} else if (boundary === "rewrite-publish" || boundary === "move-header") {
	const rename = fsSync.renameSync.bind(fsSync);
	spyOn(fsSync, "renameSync").mockImplementation((source, destination) => {
		rename(source, destination);
		if (String(destination) === trigger) holdSynchronously(String(destination));
	});
} else if (boundary === "move-transcript" || boundary === "move-artifacts") {
	// SessionManager.moveTo and artifact relocation publish through node:fs's promises object,
	// not through the node:fs/promises module namespace.
	const rename = fsSync.promises.rename.bind(fsSync.promises);
	spyOn(fsSync.promises, "rename").mockImplementation(async (source, destination) => {
		await rename(source, destination);
		if (String(destination) === trigger) await holdAt(String(destination));
	});
} else if (boundary === "recovery-open") {
	const open = fs.open.bind(fs);
	spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		const handle = await open(file, flags, mode);
		if (flags === "wx" && String(file).startsWith(trigger)) {
			await holdAt(String(file));
		}
		return handle;
	});
} else if (boundary === "transcript-publish") {
	const publish = fsPublication.renameNoReplace;
	spyOn(fsPublication, "renameNoReplace").mockImplementation(async (source, destination) => {
		if (String(destination) === trigger) await holdAt(String(destination));
		return publish(source, destination);
	});
} else if (boundary === "archive-cleanup") {
	const rm = fs.rm.bind(fs);
	spyOn(fs, "rm").mockImplementation(async (target, options) => {
		if (String(target) === trigger) {
			await holdAt(String(target));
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
			await holdAt(String(directory));
		}
		await mkdir(directory, options);
		if (String(directory) === trigger && boundary === "directory-mkdir") {
			await holdAt(String(directory));
		}
		return undefined;
	});
} else {
	const copyFile = fs.copyFile.bind(fs);
	spyOn(fs, "copyFile").mockImplementation(async (source, destination, flags) => {
		if (String(source) === trigger) {
			await holdAt(String(destination));
		}
		return copyFile(source, destination, flags);
	});
}

if (boundary.startsWith("rewrite-") || boundary.startsWith("move-") || boundary.startsWith("location-")) {
	setAgentDir(agentDir);
	const manager = await SessionManager.open(archiveFile, undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	if (boundary.startsWith("rewrite-")) await manager.setSessionName("crash title", "user");
	else await manager.moveTo(path.join(agentDir, "moved-project"), path.join(agentDir, "moved-sessions"));
	throw new Error(`Session mutation finished without reaching crash barrier: ${boundary}`);
}

const restored = await restoreArchivedSession(archiveFile, agentDir);
if (publishedExclusively && restored.artifactsRestored && restored.notRestored.length === 0) {
	process.send!({ pid: process.pid, completed: true });
	await Promise.withResolvers<never>().promise;
}
throw new Error(`Restore finished without reaching the crash barrier: ${JSON.stringify(restored)}`);
