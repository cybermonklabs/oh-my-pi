import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TempDir } from "@oh-my-pi/pi-utils";

async function writeChild(dir: string, file: string, id: string, parentSession: string): Promise<void> {
	const timestamp = new Date().toISOString();
	const header = { type: "session", version: 3, id, parentSession, timestamp, cwd: dir };
	const entry = { type: "model_change", id: "m1", parentId: null, timestamp, model: "test/model" };
	const body = `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
	await Bun.write(path.join(dir, file), file.endsWith(".gz") ? Bun.gzipSync(body) : body);
}

async function exportedJournals(
	file: string,
	storage: FileSessionStorage,
): Promise<Record<string, string | undefined>> {
	const subSessions = await collectSubSessions(file, { storage, includeCompressed: true, includeAdvisors: true });
	return Object.fromEntries(Object.entries(subSessions).map(([key, sub]) => [key, sub.header?.id]));
}

it.each([
	{ scenario: "keeps a source grandchild out of a foreign worker's export", collision: true },
	{ scenario: "moves the full transcript tree into a destination without a name collision", collision: false },
])("/move $scenario", async ({ collision }) => {
	using dir = TempDir.createSync("@omp-move-transcript-ownership-");
	const sourceCwd = path.join(dir.path(), "source-cwd");
	const destinationCwd = path.join(dir.path(), "destination-cwd");
	const destinationDir = path.join(dir.path(), "destination-sessions");
	await fs.promises.mkdir(sourceCwd);
	await fs.promises.mkdir(destinationCwd);
	const storage = new FileSessionStorage();
	const session = SessionManager.create(sourceCwd, path.join(dir.path(), "source-sessions"), storage);
	try {
		await session.ensureOnDisk();
		const sourceFile = session.getSessionFile()!;
		const destinationFile = path.join(destinationDir, path.basename(sourceFile));
		const sourceTree = sourceFile.slice(0, -".jsonl".length);
		const destinationTree = destinationFile.slice(0, -".jsonl".length);
		await writeChild(sourceTree, "Worker.jsonl", "source-worker", session.getSessionId());
		await writeChild(sourceTree, "Worker/Helper.jsonl", "source-helper", "source-worker");
		// Force the directory merge even in the case with no journal collisions.
		await Bun.write(path.join(destinationTree, "existing.log"), "a destination artifact");
		const sourceJournals: Record<string, string> = { Worker: "source-worker", "Worker/Helper": "source-helper" };
		const destinationJournals: Record<string, string> = {};
		if (collision) {
			await writeChild(destinationTree, "Worker.jsonl", "foreign-worker", "foreign-root");
			// Live and archived journals of the same stem also share one directory.
			await writeChild(sourceTree, "Archived.jsonl.gz", "source-archive", session.getSessionId());
			await writeChild(sourceTree, "Archived/Helper.jsonl", "archive-helper", "source-archive");
			await writeChild(destinationTree, "Archived.jsonl", "foreign-live", "foreign-root");
			await writeChild(sourceTree, "Live.jsonl", "source-live", session.getSessionId());
			await writeChild(sourceTree, "Live/Helper.jsonl", "live-helper", "source-live");
			await writeChild(destinationTree, "Live.jsonl.gz", "foreign-archive", "foreign-root");
			await writeChild(destinationTree, "Live/Existing.jsonl", "foreign-helper", "foreign-archive");
			Object.assign(sourceJournals, {
				Archived: "source-archive",
				"Archived/Helper": "archive-helper",
				Live: "source-live",
				"Live/Helper": "live-helper",
			});
			Object.assign(destinationJournals, {
				Worker: "foreign-worker",
				Archived: "foreign-live",
				Live: "foreign-archive",
				"Live/Existing": "foreign-helper",
			});
		} else {
			// A numeric parent gives its children the same numeric prefix. Force a
			// recursive merge so their distinct transcript names must both move.
			await writeChild(sourceTree, "1.jsonl", "numeric-parent", session.getSessionId());
			await writeChild(sourceTree, "1/1.First.jsonl", "first-child", "numeric-parent");
			await writeChild(sourceTree, "1/1.Second.jsonl", "second-child", "numeric-parent");
			Object.assign(sourceJournals, {
				"1": "numeric-parent",
				"1/1.First": "first-child",
				"1/1.Second": "second-child",
			});
		}
		expect(await exportedJournals(sourceFile, storage)).toEqual(sourceJournals);
		expect(await exportedJournals(destinationFile, storage)).toEqual(destinationJournals);

		if (collision) {
			await session.moveTo(destinationCwd, destinationDir);
		} else {
			const readdir = fs.promises.readdir.bind(fs.promises);
			let repopulated = false;
			const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
				const entries = await readdir(target, options);
				if (!repopulated && target.toString() === destinationTree) {
					repopulated = true;
					await Bun.write(path.join(destinationTree, "1/existing.log"), "a late destination artifact");
				}
				return entries;
			};
			const readdirSpy = spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
			try {
				await session.moveTo(destinationCwd, destinationDir);
			} finally {
				readdirSpy.mockRestore();
			}
			expect(repopulated).toBe(true);
		}

		expect(session.getSessionFile()).toBe(destinationFile);
		expect(await exportedJournals(destinationFile, storage)).toEqual(
			collision ? destinationJournals : sourceJournals,
		);
		expect(await exportedJournals(sourceFile, storage)).toEqual(collision ? sourceJournals : {});
	} finally {
		await session.close();
	}
});

it.each(["Worker.jsonl", "Worker.jsonl.gz"])(
	"/move merges descendants of an existing copy of %s",
	async journalName => {
		using dir = TempDir.createSync("@omp-move-same-journal-");
		const cwd = dir.join("source");
		const newCwd = dir.join("destination");
		const destinationDir = dir.join("destination-sessions");
		await fs.promises.mkdir(cwd);
		await fs.promises.mkdir(newCwd);
		const storage = new FileSessionStorage();
		const session = SessionManager.create(cwd, dir.join("source-sessions"), storage);
		try {
			await session.ensureOnDisk();
			const sourceFile = session.getSessionFile()!;
			const destinationFile = path.join(destinationDir, path.basename(sourceFile));
			const sourceTree = sourceFile.slice(0, -".jsonl".length);
			const destinationTree = destinationFile.slice(0, -".jsonl".length);
			await writeChild(sourceTree, journalName, "same-worker", session.getSessionId());
			await writeChild(destinationTree, journalName, "same-worker", session.getSessionId());
			await writeChild(sourceTree, "Worker/Helper.jsonl", "source-helper", "same-worker");
			await writeChild(destinationTree, "Worker/Kept.jsonl", "destination-helper", "same-worker");
			expect(await exportedJournals(sourceFile, storage)).toEqual({
				Worker: "same-worker",
				"Worker/Helper": "source-helper",
			});
			expect(await exportedJournals(destinationFile, storage)).toEqual({
				Worker: "same-worker",
				"Worker/Kept": "destination-helper",
			});

			await session.moveTo(newCwd, destinationDir);

			expect(await exportedJournals(destinationFile, storage)).toEqual({
				Worker: "same-worker",
				"Worker/Helper": "source-helper",
				"Worker/Kept": "destination-helper",
			});
		} finally {
			await session.close();
		}
	},
);

it("/move treats JSONL and its namesake directory under local:// as ordinary files", async () => {
	using dir = TempDir.createSync("@omp-move-local-artifacts-");
	const cwd = dir.join("source");
	const newCwd = dir.join("destination");
	const destinationDir = dir.join("destination-sessions");
	await fs.promises.mkdir(cwd);
	await fs.promises.mkdir(newCwd);
	const session = SessionManager.create(cwd, dir.join("source-sessions"), new FileSessionStorage());
	try {
		await session.ensureOnDisk();
		const sourceFile = session.getSessionFile()!;
		const destinationFile = path.join(destinationDir, path.basename(sourceFile));
		const source = path.join(sourceFile.slice(0, -".jsonl".length), "local");
		const destination = path.join(destinationFile.slice(0, -".jsonl".length), "local");
		await Bun.write(path.join(source, "notes.jsonl"), "source notes");
		await Bun.write(path.join(destination, "notes.jsonl.gz"), "destination notes archive");
		await Bun.write(path.join(source, "data.jsonl"), "source metadata");
		await Bun.write(path.join(destination, "data.jsonl"), "destination metadata");
		await Bun.write(path.join(source, "data/payload.txt"), "source payload");

		await session.moveTo(newCwd, destinationDir);

		expect(await Bun.file(path.join(destination, "notes.jsonl")).text()).toBe("source notes");
		expect(await Bun.file(path.join(destination, "notes.jsonl.gz")).text()).toBe("destination notes archive");
		expect(await Bun.file(path.join(destination, "data.jsonl")).text()).toBe("destination metadata");
		expect(await Bun.file(path.join(destination, "data/payload.txt")).text()).toBe("source payload");
	} finally {
		await session.close();
	}
});
