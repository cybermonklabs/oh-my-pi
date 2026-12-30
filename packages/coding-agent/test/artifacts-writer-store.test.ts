/**
 * Round 14 rows for artifact ids and the stores `artifact://<n>` resolves against.
 *
 * I1: an id is unique across every artifact name form. A file `<n>.json` (or any `<n>.<ext>`) holds id n, so neither
 *     a session's own save nor a seance fork's save takes it, and the inherited `artifact://<n>` keeps reading it.
 * I3: no path hands out an artifact id before the scans of the session's own and every reserved directory.
 * I5: `artifact://<n>` in a seance's inherited transcript resolves against the store of the session that wrote it: a
 *     subagent's transcript names its spawner's store (the store it shares), and a seance of a seance names the
 *     stores its source inherited.
 * G2: a session move merges artifact files by the same id rule as I1: a file `<n>.<ext>` of any form at the
 *     destination keeps id n, so a moved file never shadows it, and a moved `<n>.<ext>` never lands beside it.
 * G4: a fork (not a seance) of a subagent's transcript, or of a seance's, copies the artifacts its transcript names
 *     from the stores that hold them, so the fork reads them and allocates past them.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { findArtifactUrlFilename } from "@oh-my-pi/pi-coding-agent/session/artifact-filenames";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ArtifactProtocolHandler } from "../src/internal-urls/artifact-protocol";
import { parseInternalUrl } from "../src/internal-urls/parse";
import { ArtifactManager } from "../src/session/artifacts";
import { RemoteArtifactManager } from "../src/thread/services/runtime-remote";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifacts-writer-store-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** The tool session a seance's `artifact://` resolution reads: its pinned own store and its inherited stores. */
function seanceSession(manager: SessionManager): ToolSession {
	const lineage = Reflect.get(manager, "getSeanceArtifactsDirs");
	return {
		seanceSourceArtifactsDir: manager.getSeanceSourceArtifactsDir() ?? undefined,
		seanceArtifactsDirs: typeof lineage === "function" ? lineage.call(manager) : undefined,
	} as Partial<ToolSession> as ToolSession;
}

/** What `url` reads in `manager`'s session, or the error it fails with. */
async function read(manager: SessionManager, url: string): Promise<string> {
	return new ArtifactProtocolHandler()
		.resolve(parseInternalUrl(url), {
			localProtocolOptions: { getArtifactsDir: () => manager.getArtifactsDir() },
			session: seanceSession(manager),
		})
		.then(
			resource => resource.content,
			(error: Error) => `error: ${error.message}`,
		);
}

/** A one-message transcript at `file` that names `artifact://0`. */
function transcript(file: string, cwd: string, id: string): void {
	const timestamp = new Date().toISOString();
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd };
	const message = {
		type: "message",
		id: `${id}-message`,
		parentId: null,
		timestamp,
		message: { role: "user", content: "the output is at artifact://0", timestamp: 1 },
	};
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
}

async function seanceOf(sourceFile: string, cwd: string, sessionFile: string): Promise<SessionManager> {
	return SessionManager.forkFrom(sourceFile, cwd, path.dirname(sessionFile), new FileSessionStorage(), {
		seance: true,
		suppressBreadcrumb: true,
		sessionFile,
	});
}

const MARKER = "I1-GREP-FIXTURE";
const GREP_SETTINGS = Settings.isolated({
	"tools.approvalMode": "yolo",
	"tools.artifactSpillThreshold": 4,
	"tools.artifactHeadBytes": 0,
	"tools.artifactTailBytes": 1,
});

/** A real grep through the spill wrapper in `manager`'s session; returns its `artifact://` hint. */
async function spillingGrep(manager: SessionManager, cwd: string): Promise<{ hint?: string; totalBytes?: number }> {
	const matches = path.join(cwd, "matches.txt");
	fs.writeFileSync(
		matches,
		`${Array.from({ length: 80 }, (_, i) => `${MARKER} ${i} ${"a".repeat(130)}`).join("\n")}\n`,
	);
	const session = {
		cwd,
		hasUI: false,
		settings: GREP_SETTINGS,
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionSpawns: () => "",
		getArtifactsDir: () => manager.getArtifactsDir(),
	} as ToolSession;
	const context = {
		sessionManager: manager,
		settings: GREP_SETTINGS,
		toolNames: ["grep"],
	} as unknown as AgentToolContext;
	const result = await wrapToolWithMetaNotice(new GrepTool(session)).execute(
		"grep",
		{ pattern: MARKER, path: matches },
		undefined,
		undefined,
		context,
	);
	const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	return { hint: /artifact:\/\/\d+/.exec(text)?.[0], totalBytes: result.details?.meta?.truncation?.totalBytes };
}

describe("I1: an artifact id is unique across every name form", () => {
	it("I1-own: a session's save takes no id a `<n>.json` or other `<n>.<ext>` file in its store holds", async () => {
		// Control: a store holding only a tool log allocates past it, as before.
		const controlDir = fs.mkdtempSync(path.join(root, "i1-control-"));
		fs.writeFileSync(path.join(controlDir, "0.bash.log"), "LOG-0");
		const control = await new ArtifactManager(controlDir).save("NEW", "bash");

		const dir = fs.mkdtempSync(path.join(root, "i1-own-"));
		fs.writeFileSync(path.join(dir, "0.json"), '{"held":0}');
		fs.writeFileSync(path.join(dir, "1.md"), "HELD-1");
		const saved = await new ArtifactManager(dir).save("NEW", "bash");
		const observed = { control, saved, files: fs.readdirSync(dir).sort() };
		console.log("R14_I1_OWN", JSON.stringify(observed));
		expect(observed).toEqual({ control: "1", saved: "2", files: ["0.json", "1.md", "2.bash.log"] });
	});

	it("I1-grep: a seance fork's grep spill takes no id the source's `0.json` holds, and artifact://0 still reads it", async () => {
		const cwd = fs.mkdtempSync(path.join(root, "i1-grep-"));
		const sourceFile = path.join(cwd, "source.jsonl");
		transcript(sourceFile, cwd, "i1-source");
		const source = sourceFile.slice(0, -".jsonl".length);
		fs.mkdirSync(source);
		const historical = '{"source":"historical"}';
		fs.writeFileSync(path.join(source, "0.json"), historical);
		const fork = await seanceOf(sourceFile, cwd, path.join(cwd, "fork.jsonl"));
		try {
			const before = await read(fork, "artifact://0");
			// Control: the inherited JSON reads before the fork saves anything.
			expect(before).toBe(historical);
			const spill = await spillingGrep(fork, cwd);
			if (!spill.hint || !spill.totalBytes) throw new Error("UNKNOWN: the grep did not reach the artifact spill");
			const after = await read(fork, "artifact://0");
			const observed = { hint: spill.hint, after, own: fs.readdirSync(path.join(cwd, "fork")).sort() };
			console.log("R14_I1_GREP", JSON.stringify(observed));
			expect(observed).toEqual({ hint: "artifact://1", after: historical, own: ["1.grep.log"] });
		} finally {
			await fork.close();
		}
	}, 60_000);
});

describe("I3: no id before the scans", () => {
	it("I3: neither a seance fork's manager nor its worker-side proxy hands out an id without the scans", async () => {
		const cwd = fs.mkdtempSync(path.join(root, "i3-cwd-"));
		const sourceFile = path.join(cwd, "source.jsonl");
		transcript(sourceFile, cwd, "i3-source");
		fs.mkdirSync(sourceFile.slice(0, -".jsonl".length));
		fs.writeFileSync(path.join(sourceFile.slice(0, -".jsonl".length), "0.bash.log"), "SOURCE-0");
		const seance = await seanceOf(sourceFile, cwd, path.join(cwd, "fork.jsonl"));
		try {
			const manager = seance.getArtifactManager();
			if (!manager) throw new Error("UNKNOWN: the seance fork has no artifact manager");
			// A sync id allocator cannot scan first; one that still exists hands out the source's id 0 here.
			const raw = Reflect.get(manager, "allocateId");
			const rawId = typeof raw === "function" ? raw.call(manager) : undefined;
			const proxied = "allocateId" in RemoteArtifactManager.prototype;
			const allocated = (await manager.allocatePath("bash")).id;
			const observed = { rawId, proxied, allocated };
			console.log("R14_I3", JSON.stringify(observed));
			// Control: the scanned path allocates past the source.
			expect(allocated).not.toBe("0");
			expect(observed).toEqual({ rawId: undefined, proxied: false, allocated: "1" });
		} finally {
			await seance.close();
		}
	});
});

describe("I5: artifact://<n> resolves against the store of the session that wrote the transcript", () => {
	it("I5-subagent: a seance of a subagent transcript reads the subagent's output, not its own bytes", async () => {
		const cwd = fs.mkdtempSync(path.join(root, "i5-cwd-"));
		const storage = new FileSessionStorage();
		const parent = SessionManager.create(cwd, path.join(root, "i5-sessions"), storage);
		const parentArtifacts = parent.getArtifactsDir();
		const parentManager = parent.getArtifactManager();
		if (!parentArtifacts || !parentManager) throw new Error("UNKNOWN: the parent session has no artifact store");
		// The subagent's tool output, saved through the manager it adopted from its parent; its transcript sits in the
		// parent's store, as the task tool places it.
		const worker = SessionManager.inMemory(cwd);
		worker.adoptArtifactManager(parentManager);
		const workerId = await worker.saveArtifact("WORKER-OUT", "bash");
		const workerFile = path.join(parentArtifacts, "Worker.jsonl");
		transcript(workerFile, cwd, "i5-worker");

		// Control: a seance of a top-level transcript whose store sits beside it reads the source after its own save.
		const topFile = path.join(root, "i5-top", "top.jsonl");
		transcript(topFile, cwd, "i5-top");
		fs.mkdirSync(topFile.slice(0, -".jsonl".length));
		fs.writeFileSync(path.join(topFile.slice(0, -".jsonl".length), "0.bash.log"), "TOP-0");
		const topSeance = await seanceOf(topFile, cwd, path.join(root, "i5-top", "TopSeance.jsonl"));
		const topOwn = await topSeance.saveArtifact("TOP-SEANCE-OWN", "bash");
		const topRead = await read(topSeance, "artifact://0");

		const seance = await seanceOf(workerFile, cwd, path.join(parentArtifacts, "Seance.jsonl"));
		const before = await read(seance, "artifact://0");
		const own = await seance.saveArtifact("SEANCE-OWN", "bash");
		const after = await read(seance, "artifact://0");
		const ownRead = own === undefined ? "none" : await read(seance, `artifact://${own}`);
		const observed = { workerId, topOwn, topRead, before, own, after, ownRead };
		console.log("R14_I5_SUBAGENT", JSON.stringify(observed));
		await Promise.all([seance.close(), topSeance.close(), parent.close(), worker.close()]);
		expect({ workerId, topOwn, topRead }).toEqual({ workerId: "0", topOwn: "1", topRead: "TOP-0" });
		expect({ before, own, after, ownRead }).toEqual({
			before: "WORKER-OUT",
			own: "1",
			after: "WORKER-OUT",
			ownRead: "SEANCE-OWN",
		});
	}, 60_000);

	it("I5-nested: a seance of a seance reads each inherited id in the store that holds it, and allocates past all", async () => {
		const cwd = fs.mkdtempSync(path.join(root, "i5n-cwd-"));
		const dir = path.join(root, "i5n");
		const sourceFile = path.join(dir, "S.jsonl");
		transcript(sourceFile, cwd, "i5n-source");
		fs.mkdirSync(path.join(dir, "S"));
		fs.writeFileSync(path.join(dir, "S", "0.bash.log"), "S-0");
		const first = await seanceOf(sourceFile, cwd, path.join(dir, "A.jsonl"));
		const firstOwn = await first.saveArtifact("A-OWN", "bash");
		// Control: the first seance reads its source's 0 and its own 1.
		const firstReads = [await read(first, "artifact://0"), await read(first, `artifact://${firstOwn}`)];
		const second = await seanceOf(path.join(dir, "A.jsonl"), cwd, path.join(dir, "B.jsonl"));
		const secondOwn = await second.saveArtifact("B-OWN", "bash");
		const secondReads = await Promise.all(["0", "1", "2"].map(id => read(second, `artifact://${id}`)));
		const observed = { firstOwn, firstReads, secondOwn, secondReads };
		console.log("R14_I5_NESTED", JSON.stringify(observed));
		await Promise.all([first.close(), second.close()]);
		expect({ firstOwn, firstReads }).toEqual({ firstOwn: "1", firstReads: ["S-0", "A-OWN"] });
		expect({ secondOwn, secondReads }).toEqual({ secondOwn: "2", secondReads: ["S-0", "A-OWN", "B-OWN"] });
	}, 60_000);
});

describe("G2: a session move keeps every artifact id where it is", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	beforeAll(() => setAgentDir(fs.mkdtempSync(path.join(root, "g2-agent-"))));
	afterAll(() => {
		if (originalAgentDir) setAgentDir(originalAgentDir);
		else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
	});

	it("G2-move: a moved artifact neither shadows nor lands beside a destination file that holds its id", async () => {
		const cwdA = fs.mkdtempSync(path.join(root, "g2-cwd-a-"));
		const cwdB = fs.mkdtempSync(path.join(root, "g2-cwd-b-"));
		const homeDir = path.join(root, "g2-home");
		const awayDir = path.join(root, "g2-away");
		const session = SessionManager.create(cwdA, homeDir);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await session.ensureOnDisk();
		const home = session.getSessionFile()!.slice(0, -".jsonl".length);
		await session.moveTo(cwdB, awayDir);
		const away = session.getSessionFile()!.slice(0, -".jsonl".length);
		fs.mkdirSync(home, { recursive: true });
		// Saved away: id n (`<n>.bash.log`) and, for the control, id n+1 (`<n+1>.read.log`).
		const shadowed = (await session.saveArtifact("AWAY-LOG", "bash"))!;
		const control = (await session.saveArtifact("AWAY-CONTROL", "read"))!;
		// A stale writer filled the home store meanwhile: `<n>.json` holds id n; `<n+1>.bash.log` holds n+1.
		fs.writeFileSync(path.join(home, `${shadowed}.json`), "HOME-JSON");
		fs.writeFileSync(path.join(home, `${control}.bash.log`), "HOME-CONTROL");
		// The other way round: an away `<m>.json` whose id the home store's `<m>.read.log` holds.
		fs.writeFileSync(path.join(away, "70.json"), "AWAY-JSON-70");
		fs.writeFileSync(path.join(home, "70.read.log"), "HOME-LOG-70");

		await session.moveTo(cwdA, homeDir);
		const homeFiles = fs.readdirSync(home).sort();
		const awayFiles = fs.existsSync(away) ? fs.readdirSync(away).sort() : null;
		const resolves = (id: string) => findArtifactUrlFilename(homeFiles, id) ?? null;
		const observed = {
			sessionHome: session.getSessionFile()!.slice(0, -".jsonl".length) === home,
			homeFiles,
			awayFiles,
			resolved: { [shadowed]: resolves(shadowed), [control]: resolves(control), "70": resolves("70") },
		};
		console.log("R14_G2_MOVE", JSON.stringify(observed));
		await session.close();
		// Control: an id taken by a `.log` at the destination already stays at the source.
		expect({
			controlHome: homeFiles.includes(`${control}.bash.log`),
			controlAway: awayFiles?.includes(`${control}.read.log`),
		}).toEqual({
			controlHome: true,
			controlAway: true,
		});
		expect(observed).toEqual({
			sessionHome: true,
			homeFiles: [`${control}.bash.log`, `${shadowed}.json`, "70.read.log"].sort(),
			awayFiles: [`${control}.read.log`, `${shadowed}.bash.log`, "70.json"].sort(),
			resolved: { [shadowed]: `${shadowed}.json`, [control]: `${control}.bash.log`, "70": "70.read.log" },
		});
	}, 60_000);
});

async function forkOf(sourceFile: string, cwd: string, sessionFile: string): Promise<SessionManager> {
	return SessionManager.forkFrom(sourceFile, cwd, path.dirname(sessionFile), new FileSessionStorage(), {
		suppressBreadcrumb: true,
		sessionFile,
	});
}

describe("G4: a fork copies the artifacts its transcript names from the stores that hold them", () => {
	it("G4-subagent: a fork of a subagent transcript reads the subagent's output and allocates past it", async () => {
		const cwd = fs.mkdtempSync(path.join(root, "g4-cwd-"));
		const storage = new FileSessionStorage();
		const parent = SessionManager.create(cwd, path.join(root, "g4-sessions"), storage);
		const parentArtifacts = parent.getArtifactsDir();
		const parentManager = parent.getArtifactManager();
		if (!parentArtifacts || !parentManager) throw new Error("UNKNOWN: the parent session has no artifact store");
		const worker = SessionManager.inMemory(cwd);
		worker.adoptArtifactManager(parentManager);
		const workerId = await worker.saveArtifact("WORKER-OUT", "bash");
		const workerFile = path.join(parentArtifacts, "Worker.jsonl");
		transcript(workerFile, cwd, "g4-worker");
		// The worker's own subtree, and a sibling's transcript in the same store.
		fs.mkdirSync(path.join(parentArtifacts, "Worker"));
		fs.writeFileSync(path.join(parentArtifacts, "Worker", "note.md"), "SUBTREE");
		transcript(path.join(parentArtifacts, "Sibling.jsonl"), cwd, "g4-sibling");

		// Control: a fork of a root transcript whose store sits beside it reads that store's artifact://0.
		const topFile = path.join(root, "g4-top", "top.jsonl");
		transcript(topFile, cwd, "g4-top");
		fs.mkdirSync(topFile.slice(0, -".jsonl".length));
		fs.writeFileSync(path.join(topFile.slice(0, -".jsonl".length), "0.bash.log"), "TOP-0");
		const topFork = await forkOf(topFile, cwd, path.join(root, "g4-top", "TopFork.jsonl"));
		const topRead = await read(topFork, "artifact://0");

		const fork = await forkOf(workerFile, cwd, path.join(root, "g4-forks", "Fork.jsonl"));
		const before = await read(fork, "artifact://0");
		const own = await fork.saveArtifact("FORK-OWN", "bash");
		const after = await read(fork, "artifact://0");
		const store = fs.readdirSync(fork.getArtifactsDir()!).sort();
		const observed = {
			before,
			own,
			after,
			writerArtifact: store.includes("0.bash.log"),
			subtree: store.includes("note.md"),
			sibling: store.some(name => name.startsWith("Sibling")),
		};
		console.log("R14_G4_SUBAGENT", JSON.stringify({ workerId, topRead, ...observed, store }));
		await Promise.all([fork.close(), topFork.close(), parent.close(), worker.close()]);
		expect({ workerId, topRead }).toEqual({ workerId: "0", topRead: "TOP-0" });
		expect(observed).toEqual({
			before: "WORKER-OUT",
			own: "1",
			after: "WORKER-OUT",
			writerArtifact: true,
			subtree: true,
			sibling: false,
		});
	}, 60_000);

	it("G4-seance: a fork of a seance reads the ids its transcript names in the source's store", async () => {
		const cwd = fs.mkdtempSync(path.join(root, "g4s-cwd-"));
		const dir = path.join(root, "g4s");
		const sourceFile = path.join(dir, "S.jsonl");
		transcript(sourceFile, cwd, "g4s-source");
		fs.mkdirSync(path.join(dir, "S"));
		fs.writeFileSync(path.join(dir, "S", "0.bash.log"), "S-0");
		const seance = await seanceOf(sourceFile, cwd, path.join(dir, "A.jsonl"));
		const seanceOwn = await seance.saveArtifact("A-OWN", "bash");
		// Control: the seance itself reads its source's 0 and its own 1.
		const seanceReads = [await read(seance, "artifact://0"), await read(seance, `artifact://${seanceOwn}`)];
		await seance.close();
		const fork = await forkOf(path.join(dir, "A.jsonl"), cwd, path.join(dir, "F.jsonl"));
		const forkOwn = await fork.saveArtifact("F-OWN", "bash");
		const forkReads = await Promise.all(["0", "1", "2"].map(id => read(fork, `artifact://${id}`)));
		const observed = { seanceOwn, seanceReads, forkOwn, forkReads };
		console.log("R14_G4_SEANCE", JSON.stringify(observed));
		await fork.close();
		expect({ seanceOwn, seanceReads }).toEqual({ seanceOwn: "1", seanceReads: ["S-0", "A-OWN"] });
		expect({ forkOwn, forkReads }).toEqual({ forkOwn: "2", forkReads: ["S-0", "A-OWN", "F-OWN"] });
	}, 60_000);
});
