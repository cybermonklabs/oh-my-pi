import { expect, it, spyOn } from "bun:test";
import type * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { ArtifactProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/artifact-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { registerArtifactsDir } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const logName = "7.zzz.log";
const toolOutput = "expected tool output";

async function resolveArtifact(dir: string) {
	const readdir = fsp.readdir.bind(fsp);
	const sorted = async (target: fs.PathLike) => {
		const names = await readdir(target);
		return target.toString() === dir ? names.sort() : names;
	};
	const listing = spyOn(fsp, "readdir").mockImplementation(sorted as typeof fsp.readdir);
	try {
		const handler = new ArtifactProtocolHandler();
		const url = parseInternalUrl("artifact://7");
		const context = { localProtocolOptions: { getArtifactsDir: () => dir } };
		const resource = await handler.resolve(url, context);
		return { name: path.basename(resource.sourcePath!), toolOutput: resource.content === toolOutput };
	} finally {
		listing.mockRestore();
	}
}

it("keeps a tool log addressable when a journal archive shares its numeric prefix without a move", async () => {
	using root = TempDir.createSync("@omp-artifact-prefix-control-");
	const dir = root.path();
	const archive = "7.Alpha.jsonl.gz";
	await Bun.write(path.join(dir, logName), toolOutput);
	expect(await resolveArtifact(dir)).toEqual({ name: logName, toolOutput: true });
	await Bun.write(path.join(dir, archive), Bun.gzipSync("archive bytes"));
	expect(await resolveArtifact(dir)).toEqual({ name: logName, toolOutput: true });
	await Bun.write(path.join(dir, "7.json"), '{"metadata":true}');
	expect(await resolveArtifact(dir)).toEqual({ name: logName, toolOutput: true });
	await Bun.write(path.join(dir, "8.Alpha.jsonl.gz"), Bun.gzipSync("archive bytes"));
	const unregister = registerArtifactsDir(dir);
	try {
		const handler = new ArtifactProtocolHandler();
		const context = { localProtocolOptions: { getArtifactsDir: () => dir } };
		const archiveUrl = parseInternalUrl("artifact://8");
		expect(await handler.locate(archiveUrl, context)).toBeNull();
		await expect(handler.resolve(archiveUrl, context)).rejects.toThrow(/Artifact 8 not found\. Available: 7$/);
		expect(await handler.complete()).toEqual([{ value: "7" }]);
	} finally {
		unregister();
	}
});

it.each(["7.Alpha.jsonl.gz", "8.Alpha.jsonl.gz"])(
	"keeps the existing artifact URL readable when moving %s",
	async archive => {
		using root = TempDir.createSync("@omp-move-artifact-prefix-");
		const fromCwd = root.join("src-cwd");
		const toCwd = root.join("dest-cwd");
		const toBucket = root.join("dest-session");
		await fsp.mkdir(fromCwd);
		await fsp.mkdir(toCwd);
		const session = SessionManager.create(fromCwd, root.join("src-session"), new FileSessionStorage());
		try {
			await session.ensureOnDisk();
			const source = session.getArtifactsDir()!;
			const destination = path.join(toBucket, path.basename(source));
			const timestamp = new Date().toISOString();
			const header = {
				type: "session",
				version: 3,
				id: "source-child",
				parentSession: session.getSessionId(),
				timestamp,
				cwd: fromCwd,
			};
			const entry = { type: "model_change", id: "m1", parentId: null, timestamp, model: "test/model" };
			await Bun.write(
				path.join(source, archive),
				Bun.gzipSync(`${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`),
			);
			await Bun.write(path.join(destination, logName), toolOutput);
			expect(await resolveArtifact(destination)).toEqual({ name: logName, toolOutput: true });
			await session.moveTo(toCwd, toBucket);
			expect(session.getArtifactsDir()).toBe(destination);
			expect(await Bun.file(path.join(destination, logName)).text()).toBe(toolOutput);
			expect(await Bun.file(path.join(destination, archive)).exists()).toBe(true);
			expect(await resolveArtifact(destination)).toEqual({ name: logName, toolOutput: true });
		} finally {
			await session.close();
		}
	},
);

it("resolves and lists a numeric JSON artifact without a matching tool log", async () => {
	using root = TempDir.createSync("@omp-json-artifact-");
	const file = root.join("0.json");
	const content = '{"items":[1,2]}';
	await Bun.write(file, content);
	const unregister = registerArtifactsDir(root.path());
	try {
		const handler = new ArtifactProtocolHandler();
		const context = { localProtocolOptions: { getArtifactsDir: () => root.path() } };
		const artifact = await handler.resolve(parseInternalUrl("artifact://0"), context);
		expect(artifact).toMatchObject({ content, sourcePath: file });
		await expect(handler.resolve(parseInternalUrl("artifact://1"), context)).rejects.toThrow(
			/Artifact 1 not found\. Available: 0$/,
		);
		expect(await handler.complete()).toEqual([{ value: "0" }]);
	} finally {
		unregister();
	}
});
