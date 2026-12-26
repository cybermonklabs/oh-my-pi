import { expect, it, spyOn } from "bun:test";
import type * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TempDir } from "@oh-my-pi/pi-utils";

it.each(["7.Alpha.jsonl.gz", "8.Alpha.jsonl.gz"])("keeps artifact 7 when moving %s", async journalName => {
	using root = TempDir.createSync("@omp-move-artifact-id-");
	const cwd = root.join("src-cwd");
	const destinationCwd = root.join("dest-cwd");
	const destinationDir = root.join("dest-session");
	await fsp.mkdir(cwd);
	await fsp.mkdir(destinationCwd);
	const storage = new FileSessionStorage();
	const session = SessionManager.create(cwd, root.join("src-session"), storage);
	try {
		await session.ensureOnDisk();
		const sourceFile = session.getSessionFile()!;
		const sourceTree = sourceFile.slice(0, -6);
		const destinationTree = path.join(destinationDir, path.basename(sourceTree));
		const artifact = path.join(destinationTree, "7.zzz.log");
		const timestamp = new Date().toISOString();
		const worker = {
			type: "session",
			version: 3,
			id: "source-worker",
			parentSession: session.getSessionId(),
			timestamp,
			cwd,
		};
		const entry = { type: "model_change", id: "m1", parentId: null, timestamp, model: "test/model" };
		const bytes = `${JSON.stringify(worker)}\n${JSON.stringify(entry)}\n`;
		await Bun.write(path.join(sourceTree, journalName), Bun.gzipSync(bytes));
		await Bun.write(artifact, "expected tool output");
		const [child] = Object.values(await collectSubSessions(sourceFile, { storage, includeCompressed: true }));
		expect(child.header?.id).toBe("source-worker");
		await session.moveTo(destinationCwd, destinationDir);
		const moved = await collectSubSessions(session.getSessionFile()!, { storage, includeCompressed: true });
		expect(moved[journalName.slice(0, -".jsonl.gz".length)]?.header?.id).toBe("source-worker");
		const readdir = fsp.readdir.bind(fsp);
		const names = await readdir(destinationTree);
		const sorted = async (target: fs.PathLike) =>
			target.toString() === destinationTree ? [...names].sort() : await readdir(target);
		const listing = spyOn(fsp, "readdir").mockImplementation(sorted as typeof fsp.readdir);
		let resolved: string | null;
		try {
			resolved = await session.getArtifactPath("7");
		} finally {
			listing.mockRestore();
		}
		expect(await Bun.file(artifact).text()).toBe("expected tool output");
		expect(resolved).toBe(artifact);
	} finally {
		await session.close();
	}
});
