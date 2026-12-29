import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { shellMounts } from "@oh-my-pi/pi-coding-agent/exec/shell-process";
import { copyLocalArtifacts, readyLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import {
	type ArtifactCopy,
	artifactDirectoryCopyPending,
	awaitArtifactDirectoryCopied,
	PARENT_MOVE_WAIT_MS,
	reserveArtifactCopy,
} from "@oh-my-pi/pi-coding-agent/session/artifact-copies";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { copySessionArtifacts, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SPILL_RECORD, spillFileIdentity } from "@oh-my-pi/pi-coding-agent/session/spill-record";
import * as fsPublication from "@oh-my-pi/pi-natives/fs-publication";
import { TempDir } from "@oh-my-pi/pi-utils";
import { userMsg } from "../utilities";

it.each(["indexed", "missing source"] as const)(
	"a later process can read artifacts and run a shell command after an abandoned copy with %s",
	async scenario => {
		using dir = TempDir.createSync("@omp-abandoned-copy-");
		const source = dir.join("source");
		const destination = dir.join("destination");
		await Bun.write(dir.join("source", "worker.md"), "source output");
		await Bun.write(dir.join("destination", "local", "0.log"), "existing spill\n");
		const src = (file: string) => JSON.stringify(new URL(`../../src/${file}.ts`, import.meta.url).href);
		const copier = dir.join("copier.ts");
		await Bun.write(
			copier,
			`import { reserveArtifactCopy } from ${src("session/artifact-copies")};
const [source, destination, scenario] = process.argv.slice(2);
reserveArtifactCopy(source, destination, scenario === "indexed" ? { copyIndexed: async () => {} } : {});`,
		);
		const abandoned = Bun.spawnSync([process.execPath, copier, source, destination, scenario], { timeout: 5_000 });
		expect(abandoned.exitCode, abandoned.stderr.toString()).toBe(0);
		const record = dir.join(".destination.artifact-copy.json");
		expect(await Bun.file(record).exists()).toBe(true);
		if (scenario === "missing source") await fs.promises.rm(source, { recursive: true });

		const reader = dir.join("reader.ts");
		await Bun.write(
			reader,
			`import { shellMounts } from ${src("exec/shell-process")};
import { ArtifactManager } from ${src("session/artifacts")};
import { Shell } from ${JSON.stringify(import.meta.resolve("@oh-my-pi/pi-natives"))};
const [destination, local] = process.argv.slice(2);
const artifacts = new ArtifactManager(local, destination);
const read = async () => (await Bun.file(await artifacts.getPath("0")).text()).trim();
const run = async () => {
	const mounts = await shellMounts({ skills: [], localProtocolOptions: { getArtifactsDir: () => destination } }, "exec");
	let output = "";
	const result = await new Shell().run({ command: mounts + "cat local://0.log" }, (_err, chunk) => { output += chunk; });
	return { status: result.exitCode, output: output.trim() };
};
const results = await Promise.allSettled([read(), run()]);
console.log(JSON.stringify(results.map(result => result.status === "fulfilled" ? result.value : String(result.reason))));`,
		);
		const resumed = Bun.spawnSync([process.execPath, reader, destination, dir.join("destination", "local")], {
			timeout: 5_000,
		});
		expect(resumed.exitCode, resumed.stderr.toString()).toBe(0);
		expect(JSON.parse(resumed.stdout.toString())).toEqual([
			"existing spill",
			{ status: 0, output: "existing spill" },
		]);
		expect(await Bun.file(record).exists()).toBe(false);

		await Bun.write(dir.join("source", "fresh.md"), "new copy");
		await copySessionArtifacts(dir.join("source.jsonl"), dir.join("destination.jsonl"), new FileSessionStorage());
		expect(await Bun.file(dir.join("destination", "fresh.md")).text()).toBe("new copy");
	},
);

function holdCopyFrom(source: string) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const cp = fs.promises.cp;
	const spy = spyOn(fs.promises, "cp").mockImplementation(async (...args) => {
		if (args[0] === source) {
			started.resolve();
			await release.promise;
		}
		await cp(...args);
	});
	return { started: started.promise, release: release.resolve, restore: () => spy.mockRestore() };
}

it("keeps shell mounts and spill lookups waiting past the parent-move deadline", async () => {
	using dir = TempDir.createSync("@omp-slow-copy-");
	const destination = dir.join("destination");
	const file = dir.join("destination", "local", "0.log");
	await Bun.write(dir.join("source", "local", "0.log"), "inherited spill");
	const hold = holdCopyFrom(dir.join("source"));
	const copy = copySessionArtifacts(dir.join("source.jsonl"), dir.join("destination.jsonl"), new FileSessionStorage());
	try {
		await hold.started;
		const artifacts = new ArtifactManager(dir.join("destination", "local"), destination);
		const context = { skills: [], localProtocolOptions: { getArtifactsDir: () => destination } };
		const readers = Promise.all([shellMounts(context, "exec"), artifacts.getPath("0"), artifacts.getPath("1")]);
		const outcome = readers.then(() => "resolved", String);
		try {
			// The real parent-move timer must expire while publication is held.
			expect(await Promise.race([outcome, Bun.sleep(PARENT_MOVE_WAIT_MS + 250).then(() => "waiting")])).toBe(
				"waiting",
			);
		} finally {
			hold.release();
		}
		const [mounts, inherited, missing] = await readers;
		expect(mounts).toContain(artifacts.dir);
		expect(inherited).toBe(file);
		expect(await Bun.file(file).text()).toBe("inherited spill");
		expect(missing).toBeNull();
	} finally {
		hold.release();
		await copy.finally(hold.restore);
	}
});

it("a chained copy completes only after its slow source copy publishes", async () => {
	using dir = TempDir.createSync("@omp-chained-copy-");
	const intermediate = dir.join("intermediate.jsonl");
	const final = dir.join("final.jsonl");
	const storage = new FileSessionStorage();
	await Bun.write(dir.join("source", "worker.md"), "inherited bytes");
	const hold = holdCopyFrom(dir.join("source"));
	const first = copySessionArtifacts(dir.join("source.jsonl"), intermediate, storage);
	let second: Promise<void> | undefined;
	try {
		await hold.started;
		second = copySessionArtifacts(intermediate, final, storage);
		const outcome = second.then(() => "resolved", String);
		// Keep publication held across the real deadline for waiting on the source.
		expect(await Promise.race([outcome, Bun.sleep(PARENT_MOVE_WAIT_MS + 250).then(() => "waiting")])).toBe("waiting");
		hold.release();
		await second;
		expect(await Bun.file(dir.join("final", "worker.md")).text()).toBe("inherited bytes");
	} finally {
		hold.release();
		await Promise.allSettled([first, second]);
		hold.restore();
	}
});

it("rejects a copy that cannot publish and lets the next copy into the same session finish", async () => {
	using dir = TempDir.createSync("@omp-failed-copy-");
	const source = dir.join("source.jsonl");
	const destination = dir.join("destination.jsonl");
	const storage = new FileSessionStorage();
	await Bun.write(dir.join("source", "worker.md"), "source output");
	await Bun.write(dir.join("destination"), "a file in place of the artifacts directory");
	await expect(copySessionArtifacts(source, destination, storage)).rejects.toThrow(/not a directory|ENOTDIR/);
	expect(await Bun.file(dir.join("destination")).text()).toBe("a file in place of the artifacts directory");
	await fs.promises.unlink(dir.join("destination"));
	await copySessionArtifacts(source, destination, storage);
	expect(await Bun.file(dir.join("destination", "worker.md")).text()).toBe("source output");
});

it("opens a fork whose artifacts could not be published, and leaves what blocked them", async () => {
	using dir = TempDir.createSync("@omp-failed-fork-copy-");
	const session = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage());
	try {
		session.appendMessage(userMsg("keep this session"));
		await session.ensureOnDisk();
		await session.flush();
		const source = session.getSessionFile()!;
		await Bun.write(`${source.slice(0, -".jsonl".length)}/worker.md`, "source output");

		const destination = dir.join("fork.jsonl");
		await Bun.write(dir.join("fork"), "a file in place of the artifacts directory");
		const fork = await SessionManager.forkFrom(source, dir.path(), dir.path(), undefined, {
			suppressBreadcrumb: true,
			sessionFile: destination,
		});
		await fork.close();
		expect(await Bun.file(destination).exists()).toBe(true);
		expect(await Bun.file(dir.join("fork")).text()).toBe("a file in place of the artifacts directory");
		expect(await Bun.file(dir.join(".fork.artifact-copy.json")).exists()).toBe(false);
	} finally {
		await session.close();
	}
});

it("ignores files that are not copy records, and reads no record above the session's tree", async () => {
	using dir = TempDir.createSync("@omp-copy-record-scope-");
	const planted = dir.join("planted");
	await Bun.write(path.join(planted, "planted.md"), "not this session's output");
	// The planted copy even names an entry like this session's folder; no copier holds its record.
	await fs.promises.mkdir(path.join(planted, "session"));
	const project = dir.join("sessions", "--project--");
	const session = path.join(project, "session");
	await Bun.write(`${session}.jsonl`, "");
	await Bun.write(path.join(session, "local", "0.log"), "spill\n");
	const sessionRecord = path.join(project, ".session.artifact-copy.json");
	await fs.promises.mkdir(sessionRecord);
	const localRecord = path.join(session, ".local.artifact-copy.json");
	await Bun.write(localRecord, "not a record");
	// Valid records beside the project folder (which has no journal) and beside the sessions folder: the
	// copies they describe bring nothing on this session's path, so nothing reads them.
	const plantedRecord = JSON.stringify([{ id: crypto.randomUUID(), source: planted, indexed: false }]);
	const projectRecord = dir.join("sessions", ".--project--.artifact-copy.json");
	await Bun.write(projectRecord, plantedRecord);
	const outerRecord = dir.join(".sessions.artifact-copy.json");
	await Bun.write(outerRecord, plantedRecord);

	const artifacts = new ArtifactManager(path.join(session, "local"), session);
	expect(await artifacts.getPath("0")).toBe(path.join(session, "local", "0.log"));
	expect(artifactDirectoryCopyPending(path.join(session, "local"))).toBe(false);
	expect(artifactDirectoryCopyPending(session)).toBe(false);
	expect(fs.statSync(sessionRecord).isDirectory()).toBe(true);
	expect(await Bun.file(localRecord).text()).toBe("not a record");
	expect(await Bun.file(projectRecord).text()).toBe(plantedRecord);
	expect(await Bun.file(outerRecord).text()).toBe(plantedRecord);
	expect(await Bun.file(path.join(project, "planted.md")).exists()).toBe(false);
	expect(await Bun.file(dir.join("sessions", "planted.md")).exists()).toBe(false);
});

/** Bind a Unix socket at `file`, by a name relative to its folder so a long path still fits. */
async function socketAt(file: string): Promise<net.Server> {
	const cwd = process.cwd();
	process.chdir(path.dirname(file));
	try {
		const server = net.createServer();
		const listening = Promise.withResolvers<void>();
		server.once("error", listening.reject).listen(path.basename(file), listening.resolve);
		await listening.promise;
		return server;
	} finally {
		process.chdir(cwd);
	}
}

it.skipIf(process.platform === "win32")(
	"ignores sockets and pipes where records and locks would sit, without blocking",
	async () => {
		using dir = TempDir.createSync("@omp-copy-record-special-");
		const planted = dir.join("planted");
		await Bun.write(path.join(planted, "planted.md"), "not this session's output");
		const project = dir.join("sessions", "--project--");
		const session = path.join(project, "session");
		await Bun.write(`${session}.jsonl`, "");
		await Bun.write(path.join(session, "local", "0.log"), "spill\n");
		// A valid record beside the project folder (no journal) whose lock path is a named pipe.
		const projectRecord = dir.join("sessions", ".--project--.artifact-copy.json");
		await Bun.write(projectRecord, JSON.stringify([{ id: crypto.randomUUID(), source: planted, indexed: false }]));
		expect(Bun.spawnSync(["mkfifo", `${projectRecord}.lock`]).exitCode).toBe(0);
		// Sockets where this session's own records would sit, bound one at a time since each binds from its folder.
		const servers: net.Server[] = [];
		for (const file of [
			path.join(project, ".session.artifact-copy.json"),
			path.join(session, ".local.artifact-copy.json"),
		]) {
			servers.push(await socketAt(file));
		}
		expect(fs.lstatSync(`${projectRecord}.lock`).isFIFO()).toBe(true);
		expect(fs.lstatSync(path.join(session, ".local.artifact-copy.json")).isSocket()).toBe(true);
		try {
			// A blocked open stops the whole process, so the lookups run in a child with a deadline.
			const probe = dir.join("probe.ts");
			const copies = JSON.stringify(new URL("../../src/session/artifact-copies.ts", import.meta.url).href);
			await Bun.write(
				probe,
				`import { artifactDirectoryCopyPending } from ${copies};
console.log(JSON.stringify(process.argv.slice(2).map(directory => artifactDirectoryCopyPending(directory))));`,
			);
			const result = Bun.spawnSync([process.execPath, probe, session, path.join(session, "local")], {
				timeout: 20_000,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual([false, false]);
			const artifacts = new ArtifactManager(path.join(session, "local"), session);
			expect(await artifacts.getPath("0")).toBe(path.join(session, "local", "0.log"));
		} finally {
			for (const server of servers) server.close();
		}
		expect(await Bun.file(projectRecord).exists()).toBe(true);
		expect(await Bun.file(path.join(project, "planted.md")).exists()).toBe(false);
	},
);

it("keeps a file that is not a copy record where a copy would record itself, and stops that copy", async () => {
	using dir = TempDir.createSync("@omp-copy-record-kept-");
	const source = dir.join("source");
	const destination = dir.join("destination");
	await Bun.write(path.join(source, "worker.md"), "source output");
	const recordPath = dir.join(".destination.artifact-copy.json");
	await Bun.write(recordPath, "the user's own notes");

	await expect(
		copySessionArtifacts(`${source}.jsonl`, `${destination}.jsonl`, new FileSessionStorage()),
	).rejects.toThrow("a file that is not a copy record is in its place");
	expect(await Bun.file(recordPath).text()).toBe("the user's own notes");
	expect(await Bun.file(path.join(destination, "worker.md")).exists()).toBe(false);
});

it("reads no copy record where the temporary local roots sit, by any path", async () => {
	using dir = TempDir.createSync("@omp-copy-record-tmp-");
	const planted = dir.join("planted");
	await Bun.write(path.join(planted, "planted.md"), "not this session's output");
	const tmp = dir.join("tmp");
	const base = path.join(tmp, "omp-local");
	await fs.promises.mkdir(path.join(base, "victim"), { recursive: true });
	const outside = dir.join("outside");
	await fs.promises.mkdir(outside);
	// A root that leads out of the base: its record still sits in the base.
	await fs.promises.symlink(outside, path.join(base, "leaver"));
	// Another local user can write all of these beside a shared temporary folder.
	const plantedRecord = JSON.stringify([{ id: crypto.randomUUID(), source: planted, indexed: false }]);
	await Bun.write(`${base}.jsonl`, "");
	await Bun.write(path.join(tmp, ".omp-local.artifact-copy.json"), plantedRecord);
	await Bun.write(path.join(base, ".victim.artifact-copy.json"), plantedRecord);
	await Bun.write(path.join(base, ".leaver.artifact-copy.json"), plantedRecord);
	const alias = dir.join("alias");
	await fs.promises.symlink(base, alias);

	const previous = process.env.TMPDIR;
	process.env.TMPDIR = tmp;
	try {
		const root = await readyLocalRoot({ getSessionId: () => "victim" });
		expect(root).toBe(path.join(base, "victim"));
		await awaitArtifactDirectoryCopied(path.join(alias, "victim"));
		expect(artifactDirectoryCopyPending(path.join(alias, "victim"))).toBe(false);
		for (const leaver of [path.join(base, "leaver"), path.join(alias, "leaver")]) {
			await awaitArtifactDirectoryCopied(leaver);
			expect(artifactDirectoryCopyPending(leaver)).toBe(false);
		}
		await Bun.write(path.join(root, "notes.md"), "victim notes");
		await copyLocalArtifacts(root, path.join(base, "other"));
	} finally {
		if (previous === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previous;
	}
	expect(await Bun.file(path.join(base, "other", "notes.md")).text()).toBe("victim notes");
	expect(await Bun.file(path.join(base, "planted.md")).exists()).toBe(false);
	expect(await Bun.file(path.join(base, "victim", "planted.md")).exists()).toBe(false);
	expect(await Bun.file(path.join(base, ".victim.artifact-copy.json")).exists()).toBe(true);
	expect(await Bun.file(path.join(base, ".leaver.artifact-copy.json")).text()).toBe(plantedRecord);
	expect(fs.readdirSync(outside)).toEqual([]);
});

it("finds a copy into a session whose journal is not written yet from inside that session's tree", async () => {
	using dir = TempDir.createSync("@omp-copy-before-journal-");
	const source = dir.join("source");
	const destination = dir.join("destination");
	const child = path.join(destination, "agent");
	await Bun.write(path.join(source, "agent", "local", "0.log"), "inherited spill");
	// The child's journal is there; the parent's is not written yet, as after a move off its file.
	await Bun.write(`${child}.jsonl`, "");
	const hold = holdCopyFrom(source);
	const copy = copySessionArtifacts(`${source}.jsonl`, `${destination}.jsonl`, new FileSessionStorage());
	try {
		await hold.started;
		expect(await Bun.file(`${destination}.jsonl`).exists()).toBe(false);
		expect(artifactDirectoryCopyPending(child)).toBe(true);
		const lookup = new ArtifactManager(path.join(child, "local"), child).getPath("0");
		hold.release();
		expect(await lookup).toBe(path.join(child, "local", "0.log"));
		expect(await Bun.file(path.join(child, "local", "0.log")).text()).toBe("inherited spill");
	} finally {
		hold.release();
		await copy.finally(hold.restore);
	}
});

it("finds a copy into a parent without a journal whose source is still waiting for the child", async () => {
	using dir = TempDir.createSync("@omp-copy-chain-before-journal-");
	const upstream = dir.join("upstream");
	const source = dir.join("source");
	const destination = dir.join("destination");
	const child = path.join(destination, "agent");
	await Bun.write(path.join(upstream, "agent", "local", "0.log"), "inherited spill");
	const hold = holdCopyFrom(upstream);
	const first = reserveArtifactCopy(upstream, source);
	first.start();
	let second: ArtifactCopy | undefined;
	try {
		await hold.started;
		// The second copy carries what the first publishes into its source; neither journal is written yet.
		second = reserveArtifactCopy(source, destination, { before: first.settled });
		second.start();
		expect(fs.existsSync(path.join(source, "agent"))).toBe(false);
		expect(fs.existsSync(`${destination}.jsonl`)).toBe(false);
		expect(artifactDirectoryCopyPending(child)).toBe(true);
		const lookup = new ArtifactManager(path.join(child, "local"), child).getPath("0");
		hold.release();
		expect(await lookup).toBe(path.join(child, "local", "0.log"));
		expect(await Bun.file(path.join(child, "local", "0.log")).text()).toBe("inherited spill");
	} finally {
		hold.release();
		await Promise.allSettled([first.done, second?.done]);
		hold.restore();
	}
});

it.each(["answers unsupported", "rejects"] as const)(
	"publishes into an existing session folder where rename-without-replace %s and hard links fail",
	async renameBehavior => {
		using dir = TempDir.createSync("@omp-copy-no-links-");
		const source = dir.join("source");
		const destination = dir.join("destination");
		const id = await new ArtifactManager(path.join(source, "local"), source).save("copied spill");
		await Bun.write(path.join(source, "worker.md"), "source output");
		await fs.promises.symlink("worker.md", path.join(source, "latest.md"));
		await Bun.write(path.join(destination, "local", "0.log"), "existing spill\n");

		const rename = spyOn(fsPublication, "renameNoReplace");
		if (renameBehavior === "rejects") {
			rename.mockRejectedValue(Object.assign(new Error("Operation not supported"), { code: "EOPNOTSUPP" }));
		} else {
			rename.mockResolvedValue({ outcome: "unsupported" });
		}
		const link = spyOn(fs.promises, "link").mockRejectedValue(
			Object.assign(new Error("Operation not permitted"), { code: "EPERM" }),
		);
		try {
			await copySessionArtifacts(`${source}.jsonl`, `${destination}.jsonl`, new FileSessionStorage());
			expect(rename).toHaveBeenCalled();
			expect(link).toHaveBeenCalled();
		} finally {
			rename.mockRestore();
			link.mockRestore();
		}
		const copied = path.join(destination, "local", `${id}.log`);
		expect(await Bun.file(copied).text()).toBe("copied spill");
		expect(await Bun.file(path.join(destination, "worker.md")).text()).toBe("source output");
		expect(fs.readlinkSync(path.join(destination, "latest.md"))).toBe("worker.md");
		expect(await Bun.file(path.join(destination, "local", "0.log")).text()).toBe("existing spill\n");
		const placed = fs.lstatSync(copied, { bigint: true });
		expect(placed.birthtimeNs).toBeGreaterThan(0n);
		const records = await Bun.file(path.join(destination, "local", SPILL_RECORD)).text();
		expect(records.split("\n")).toContain(`${id}\t${spillFileIdentity(placed)}`);
	},
);

it("a lock release error does not escape the background copy queue", async () => {
	using dir = TempDir.createSync("@omp-copy-lock-release-");
	const source = dir.join("source");
	const destination = dir.join("destination");
	await Bun.write(dir.join("source", "worker.md"), "source output");
	const copier = dir.join("copier.ts");
	await Bun.write(
		copier,
		`import { FileLock } from ${JSON.stringify(import.meta.resolve("@oh-my-pi/pi-natives"))};
import { reserveArtifactCopy } from ${JSON.stringify(new URL("../../src/session/artifact-copies.ts", import.meta.url).href)};
const release = FileLock.prototype.release;
FileLock.prototype.release = function () {
	release.call(this);
	throw new Error("injected lock release failure");
};
const copy = reserveArtifactCopy(process.argv[2], process.argv[3]);
copy.start();
await copy.done;`,
	);
	const child = Bun.spawnSync([process.execPath, copier, source, destination], { timeout: 5_000 });
	expect(child.exitCode, child.stderr.toString()).toBe(0);
	expect(await Bun.file(dir.join("destination", "worker.md")).text()).toBe("source output");
});
