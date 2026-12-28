import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	computeDefaultSessionDir,
	hasPositiveMovedProjectEvidence,
	readCwdIdentity,
	resetSessionMigrationStateForTests,
	writeTerminalBreadcrumb,
} from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getTerminalId } from "@oh-my-pi/pi-tui";
import {
	getAgentDir,
	getCustomSessionFilesDir,
	getSessionsDir,
	getTerminalSessionsDir,
	hashPath,
	setAgentDir,
} from "@oh-my-pi/pi-utils";
import { resolveEquivalentPath } from "@oh-my-pi/pi-utils/dirs";

const cleanup: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	cleanup.push(dir);
	return dir;
}

function legacySessionDir(sessionsRoot: string, cwd: string): string {
	const name = `--${path
		.resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
	return path.join(sessionsRoot, name);
}

afterEach(() => {
	for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("legacy session directory migration", () => {
	test.each([false, true])(
		"recovers hashed home-scoped sessions when the temp root is inside home (collision: %s)",
		withCollision => {
			const root = makeTempDir("omp-shadowed-home-");
			const home = path.join(root, "home");
			const tempRoot = path.join(home, "tmp");
			const cwd = path.join(tempRoot, "project");
			const sessionsRoot = path.join(root, "sessions");
			fs.mkdirSync(cwd, { recursive: true });
			const canonical = resolveEquivalentPath(path.resolve(cwd));
			const digest = Bun.SHA256.hash(canonical.replaceAll("\\", "/"), "hex");
			const oldDir = path.join(sessionsRoot, `home-project-${digest}`);
			const canonicalDir = path.join(sessionsRoot, "-tmp-project");
			const transcript = Buffer.from('{"type":"session","id":"saved","note":"你好"}\r\n');
			fs.mkdirSync(oldDir, { recursive: true });
			fs.writeFileSync(path.join(oldDir, "saved.jsonl"), transcript);
			if (withCollision) {
				fs.mkdirSync(canonicalDir);
				fs.writeFileSync(path.join(oldDir, "active.jsonl"), "legacy\n");
				fs.writeFileSync(path.join(canonicalDir, "active.jsonl"), "canonical\n");
			}
			const homeMock = vi.spyOn(os, "homedir").mockReturnValue(home);
			try {
				const tempMock = vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
				try {
					const destination = computeDefaultSessionDir(cwd, new FileSessionStorage(), sessionsRoot);
					expect(destination).toBe(canonicalDir);
					expect(fs.readFileSync(path.join(destination, "saved.jsonl"))).toEqual(transcript);
					if (withCollision) {
						expect(fs.readFileSync(path.join(oldDir, "active.jsonl"), "utf8")).toBe("legacy\n");
						expect(fs.readFileSync(path.join(destination, "active.jsonl"), "utf8")).toBe("canonical\n");
					} else {
						// The old name goes at the next start, once it was quiet for a start.
						resetSessionMigrationStateForTests();
						computeDefaultSessionDir(cwd, new FileSessionStorage(), sessionsRoot);
						expect(fs.existsSync(oldDir)).toBe(false);
					}
				} finally {
					tempMock.mockRestore();
				}
			} finally {
				homeMock.mockRestore();
			}
		},
	);

	test("keeps normal home and temp session directory names", () => {
		const root = makeTempDir("omp-session-scopes-");
		const home = path.join(root, "home");
		const tempRoot = path.join(root, "tmp");
		const sessionsRoot = path.join(root, "sessions");
		const homeCwd = path.join(home, "project");
		const tempCwd = path.join(tempRoot, "project");
		fs.mkdirSync(homeCwd, { recursive: true });
		fs.mkdirSync(tempCwd, { recursive: true });
		const homeMock = vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			const tempMock = vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
			try {
				const storage = new FileSessionStorage();
				expect(computeDefaultSessionDir(homeCwd, storage, sessionsRoot)).toBe(path.join(sessionsRoot, "-project"));
				expect(computeDefaultSessionDir(tempCwd, storage, sessionsRoot)).toBe(
					path.join(sessionsRoot, "-tmp-project"),
				);
			} finally {
				tempMock.mockRestore();
			}
		} finally {
			homeMock.mockRestore();
		}
	});

	test("keeps a colliding live legacy session reachable through its path", () => {
		const sessionsRoot = makeTempDir("omp-session-root-");
		const cwd = makeTempDir("omp-session-cwd-");
		const storage = new FileSessionStorage();
		const canonicalDir = computeDefaultSessionDir(cwd, storage, sessionsRoot);
		const legacyDir = legacySessionDir(sessionsRoot, cwd);
		const source = path.join(legacyDir, "active.jsonl");
		const destination = path.join(canonicalDir, "active.jsonl");
		fs.mkdirSync(legacyDir, { recursive: true });
		// A session of this cwd, so the header rule lets it reach the collision guard.
		const head = `${JSON.stringify({ type: "session", version: 3, id: "active", timestamp: "2025-01-01T00:00:00Z", cwd })}\n`;
		fs.writeFileSync(source, `${head}live-before\n`);
		fs.writeFileSync(destination, "stale\n");
		const fd = fs.openSync(source, "a");

		computeDefaultSessionDir(cwd, storage, sessionsRoot);
		fs.writeSync(fd, "live-after\n");
		fs.closeSync(fd);

		expect(fs.readFileSync(source, "utf8")).toBe(`${head}live-before\nlive-after\n`);
		expect(fs.readFileSync(destination, "utf8")).toBe("stale\n");
	});

	test("preserves writes when an older process recreates its cached legacy directory", () => {
		const sessionsRoot = makeTempDir("omp-session-root-");
		const cwd = makeTempDir("omp-session-cwd-");
		const storage = new FileSessionStorage();
		const canonicalDir = computeDefaultSessionDir(cwd, storage, sessionsRoot);
		const legacyDir = legacySessionDir(sessionsRoot, cwd);
		const destination = path.join(canonicalDir, "active.jsonl");
		fs.writeFileSync(destination, "canonical\n");

		fs.mkdirSync(legacyDir, { recursive: true });
		const recreated = path.join(legacyDir, "active.jsonl");
		// A session of this cwd, so the header rule lets it reach the collision guard.
		const head = `${JSON.stringify({ type: "session", version: 3, id: "active", timestamp: "2025-01-01T00:00:00Z", cwd })}\n`;
		fs.writeFileSync(recreated, `${head}older-process-write\n`);
		computeDefaultSessionDir(cwd, storage, sessionsRoot);

		expect(fs.readFileSync(recreated, "utf8")).toBe(`${head}older-process-write\n`);
		expect(fs.readFileSync(destination, "utf8")).toBe("canonical\n");
	});
});

/** One omp process start in a home of its own (see the fixture): `create` writes a session there, `list` lists. */
const SESSION_START_PROBE = path.join(import.meta.dir, "fixtures", "session-start-probe.ts");
/** Bun keeps transpiled modules under the home: a child given a home of its own would compile omp anew. */
const TRANSPILER_CACHE = path.join(os.homedir(), ".bun", "install", "cache", "@t@");

/**
 * A machine whose home is `<root>/u`: `<root>/u-x` lies beside home, outside it, and its session directory is the
 * absolute name `--<root>-u-x--`, which is also the name an omp from before home-relative names gave `~/x`.
 */
interface Machine {
	home: string;
	tmp: string;
	agent: string;
	sessions: string;
	/** `<root>/u-x`, beside home. */
	beside: string;
	/** `~/x`. */
	inHome: string;
}

function newMachine(): Machine {
	const root = fs.realpathSync(makeTempDir("omp-home-sweep-"));
	const home = path.join(root, "u");
	const machine = {
		home,
		tmp: path.join(root, "tmp"),
		agent: path.join(root, "agent"),
		sessions: path.join(root, "agent", "sessions"),
		beside: path.join(root, "u-x"),
		inHome: path.join(home, "x"),
	};
	for (const dir of [machine.tmp, machine.agent, machine.beside, machine.inHome])
		fs.mkdirSync(dir, { recursive: true });
	return machine;
}

/** Start omp once in `cwd` on `machine`: a new process, which sweeps the legacy buckets unless a start recorded it. */
function startOmp(machine: Machine, action: "create" | "list", cwd: string): unknown {
	const out = path.join(machine.tmp, `probe-${Bun.randomUUIDv7()}.json`);
	const child = Bun.spawnSync([process.execPath, SESSION_START_PROBE, action, cwd, out], {
		cwd,
		env: {
			...process.env,
			HOME: machine.home,
			USERPROFILE: machine.home,
			TMPDIR: machine.tmp,
			PI_CODING_AGENT_DIR: machine.agent,
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: TRANSPILER_CACHE,
		},
		stdout: "pipe",
		stderr: "pipe",
		timeout: 60_000,
	});
	if (child.exitCode !== 0) {
		throw new Error(`omp ${action} in ${cwd} exited ${child.exitCode}: ${child.stderr.toString()}`);
	}
	return JSON.parse(fs.readFileSync(out, "utf8"));
}

function createSession(machine: Machine, cwd: string): { id: string; file: string } {
	const made = startOmp(machine, "create", cwd) as { id: string; file: string };
	expect(path.dirname(path.dirname(made.file))).toBe(machine.sessions);
	return made;
}

function listedIds(machine: Machine, cwd: string): string[] {
	return startOmp(machine, "list", cwd) as string[];
}

/** Move every entry of the session directory `from` into `to`, as an omp from before home-relative names filed them. */
function fileUnderLegacyName(from: string, to: string): void {
	fs.mkdirSync(to, { recursive: true });
	for (const name of fs.readdirSync(from)) fs.renameSync(path.join(from, name), path.join(to, name));
	fs.rmdirSync(from);
}

describe("legacy home sweep at the first start", () => {
	const TIMEOUT = 180_000;

	test(
		"keeps a session of a directory beside home in its own directory at the next starts",
		() => {
			const machine = newMachine();
			const made = createSession(machine, machine.beside);
			const bucket = path.basename(path.dirname(made.file));
			const observed = {
				// The absolute name, which the legacy home prefix `--<root>-u-` matches.
				bucket,
				matchesLegacyHomePrefix: bucket.startsWith(
					path.basename(legacySessionDir(machine.sessions, machine.home)).slice(0, -1),
				),
				// The next start there still lists the session, where it was written.
				listedBeside: listedIds(machine, machine.beside),
				inPlace: fs.existsSync(made.file),
				// A start in `~/x` neither lists it nor takes it into `~/x`'s directory.
				listedInHome: listedIds(machine, machine.inHome),
				underHome: fs.existsSync(path.join(machine.sessions, "-x", path.basename(made.file))),
				listedBesideAfterHomeStart: listedIds(machine, machine.beside),
			};
			expect(observed).toEqual({
				bucket: path.basename(legacySessionDir(machine.sessions, machine.beside)),
				matchesLegacyHomePrefix: true,
				listedBeside: [made.id],
				inPlace: true,
				listedInHome: [],
				underHome: false,
				listedBesideAfterHomeStart: [made.id],
			});
		},
		TIMEOUT,
	);

	test(
		"moves a session of ~/x filed under its legacy name into ~/x's directory",
		() => {
			const machine = newMachine();
			const made = createSession(machine, machine.inHome);
			const homeDir = path.join(machine.sessions, "-x");
			expect(path.dirname(made.file)).toBe(homeDir);
			const legacy = legacySessionDir(machine.sessions, machine.inHome);
			fileUnderLegacyName(homeDir, legacy);
			const observed = {
				listedInHome: listedIds(machine, machine.inHome),
				moved: fs.existsSync(made.file),
				// A start beside home: it lists none of ~/x's sessions, and removes the old names, quiet since the start
				// in ~/x that placed the new ones.
				listedBeside: listedIds(machine, machine.beside),
				// Each entry the session left under the legacy name: none. The directory stays, as /home/u-x's own.
				legacyLeft: fs.existsSync(legacy) ? fs.readdirSync(legacy).sort() : "removed",
			};
			expect(observed).toEqual({ listedInHome: [made.id], moved: true, listedBeside: [], legacyLeft: [] });
		},
		TIMEOUT,
	);

	test(
		"parts a legacy name shared by ~/x and a directory beside home by each file's header",
		() => {
			const machine = newMachine();
			const beside = createSession(machine, machine.beside);
			const inHome = createSession(machine, machine.inHome);
			const shared = path.dirname(beside.file);
			const homeDir = path.dirname(inHome.file);
			const homeName = path.basename(inHome.file);
			// `~/x`'s session as an omp from before home-relative names filed it, in the same directory, with
			// an artifact directory of its own; and a file whose header says nothing of where it belongs.
			fileUnderLegacyName(homeDir, shared);
			const artifact = path.join(shared, homeName.slice(0, -".jsonl".length), "note.txt");
			fs.mkdirSync(path.dirname(artifact), { recursive: true });
			fs.writeFileSync(artifact, "artifact\n");
			const headerless = path.join(shared, "headerless.jsonl");
			fs.writeFileSync(headerless, "not a session header\n");
			// The starts above recorded a sweep (the done record); an omp from before home-relative names left none.
			fs.rmSync(path.join(machine.sessions, ".legacy-migration-done"));
			const observed = {
				// The first start sweeps; each start after it reads where the sessions ended up.
				sweptFromBeside: listedIds(machine, machine.beside),
				listedInHome: listedIds(machine, machine.inHome),
				listedBeside: listedIds(machine, machine.beside),
				besideInPlace: fs.existsSync(beside.file),
				homeMoved: fs.existsSync(path.join(homeDir, homeName)),
				artifactMoved: fs.existsSync(path.join(homeDir, path.relative(shared, artifact))),
				headerlessStays: fs.existsSync(headerless),
			};
			expect(observed).toEqual({
				sweptFromBeside: [beside.id],
				listedInHome: [inHome.id],
				listedBeside: [beside.id],
				besideInPlace: true,
				homeMoved: true,
				artifactMoved: true,
				headerlessStays: true,
			});
		},
		TIMEOUT,
	);
});

describe("hasPositiveMovedProjectEvidence", () => {
	test("is true only when the continue cwd is the same directory inode", () => {
		const from = makeTempDir("omp-cwd-from-");
		const sibling = makeTempDir("omp-cwd-unrelated-");
		const identity = readCwdIdentity(from);
		expect(identity).toBeDefined();
		expect(hasPositiveMovedProjectEvidence(identity, sibling)).toBe(false);

		const to = path.join(path.dirname(from), `${path.basename(from)}-renamed`);
		fs.renameSync(from, to);
		cleanup.push(to);
		expect(hasPositiveMovedProjectEvidence(identity, to)).toBe(true);
		expect(hasPositiveMovedProjectEvidence(undefined, to)).toBe(false);
	});
});

describe("custom session-file registry", () => {
	test("records an exact relocated session file and skips managed JSONL files", () => {
		const agentDir = makeTempDir("omp-agent-");
		const cwd = makeTempDir("omp-cwd-");
		const originalAgentDir = getAgentDir();
		setAgentDir(agentDir);
		try {
			// A relative extensionless --session path resolves against cwd and
			// lands in the registry as the exact file, not its parent directory.
			writeTerminalBreadcrumb(cwd, path.join(".omp-sessions", "work"));
			const expectedFile = path.join(cwd, ".omp-sessions", "work");
			const marker = path.join(getCustomSessionFilesDir(agentDir), hashPath(expectedFile));
			expect(fs.readFileSync(marker, "utf8")).toBe(expectedFile);

			// A JSONL transcript under the managed sessions root is covered by
			// the root glob scan and never registered individually.
			const managedFile = path.join(getSessionsDir(agentDir), "project", "s.jsonl");
			writeTerminalBreadcrumb(cwd, managedFile);
			const managedMarker = path.join(getCustomSessionFilesDir(agentDir), hashPath(managedFile));
			expect(fs.existsSync(managedMarker)).toBe(false);
		} finally {
			setAgentDir(originalAgentDir);
		}
	});

	test("leaves identical breadcrumb and marker files unwritten when the same session is recorded again", () => {
		const agentDir = makeTempDir("omp-agent-");
		const cwd = makeTempDir("omp-cwd-");
		const originalAgentDir = getAgentDir();
		const originalTmuxPane = process.env.TMUX_PANE;
		process.env.TMUX_PANE = "%pointer-write-test";
		setAgentDir(agentDir);
		try {
			const terminalId = getTerminalId();
			if (!terminalId) throw new Error("Expected a terminal id for breadcrumb test");
			const sessionFile = path.join(cwd, "custom.jsonl");
			writeTerminalBreadcrumb(cwd, sessionFile);
			const crumb = path.join(getTerminalSessionsDir(agentDir), terminalId);
			const marker = path.join(getCustomSessionFilesDir(agentDir), hashPath(sessionFile));
			const written = new Date(Date.now() - 60_000);
			fs.utimesSync(crumb, written, written);
			fs.utimesSync(marker, written, written);

			// Resume/re-adopt re-records the same pointer: no disk write.
			writeTerminalBreadcrumb(cwd, sessionFile);
			expect(fs.statSync(crumb).mtimeMs).toBe(written.getTime());
			expect(fs.statSync(marker).mtimeMs).toBe(written.getTime());

			// A changed pointer (fresh lazy boundary) still lands.
			writeTerminalBreadcrumb(cwd, sessionFile, true);
			expect(fs.readFileSync(crumb, "utf8").split("\n")).toContain("fresh");
		} finally {
			setAgentDir(originalAgentDir);
			if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
			else process.env.TMUX_PANE = originalTmuxPane;
		}
	});

	test("records no marker for a session on a non-filesystem storage backend", async () => {
		const globalAgentDir = makeTempDir("omp-agent-global-");
		const cwd = makeTempDir("omp-cwd-");
		const originalAgentDir = getAgentDir();
		setAgentDir(globalAgentDir);
		try {
			// A marker naming the backend's virtual path could only ever dangle:
			// gc reads markers' targets from disk.
			const remote = SessionManager.create(cwd, path.join(cwd, "virtual"), new MemorySessionStorage());
			await remote.close();
			const registry = getCustomSessionFilesDir(globalAgentDir);
			expect(fs.existsSync(registry) ? fs.readdirSync(registry) : []).toEqual([]);
		} finally {
			setAgentDir(originalAgentDir);
		}
	});
});

describe("relative session directory", () => {
	test("stores the session file under an absolute path", async () => {
		const cwd = makeTempDir("omp-cwd-");
		// `--session-dir ./sess` arrives relative to the process cwd.
		const relativeDir = path.relative(process.cwd(), path.join(cwd, "sess"));
		const manager = SessionManager.create(cwd, relativeDir, new MemorySessionStorage());
		try {
			expect(manager.getSessionDir()).toBe(path.join(cwd, "sess"));
			const file = manager.getSessionFile();
			expect(file && path.isAbsolute(file)).toBe(true);
			expect(path.dirname(file!)).toBe(path.join(cwd, "sess"));
		} finally {
			await manager.close();
		}
	});
});
