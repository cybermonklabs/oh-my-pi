/**
 * `omp --resume` with no value opens the picker. A session picked from a project that turns the daemon
 * off is opened and claimed after that project's settings load, so an exclusive claim dials no daemon.
 */
import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { __resetDirsFromEnvForTests, getProjectDir, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { parseArgs } from "../src/cli/args";
import { Settings } from "../src/config/settings";
import { clearOmpExtensionCliRoots } from "../src/discovery/omp-extension-roots";
import { daemonDisabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";
import { runRootCommand } from "../src/main";
import { AuthStorage } from "../src/session/auth-storage";
import type { SessionInfo } from "../src/session/session-listing";
import { SessionManager } from "../src/session/session-manager";

const SESSION_ID = "00000000-0000-7000-8000-000000000001";
const STOP = "stop after session options";
const savedEnv = [DAEMON_ENABLED_ENV, "OMP_DAEMON_DIR", "OMP_SESSION_EXCLUSIVE", "PI_CODING_AGENT_DIR"].map(
	key => [key, process.env[key]] as const,
);
const originalProject = getProjectDir();

afterEach(() => {
	vi.restoreAllMocks();
	clearOmpExtensionCliRoots();
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	setProjectDir(originalProject);
	__resetDirsFromEnvForTests();
});

/** A listening socket at the daemon endpoint of `daemonDir` that counts every connection made to it. */
function daemonSentinel(daemonDir: string) {
	fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(daemonDir, "token"), "sentinel-token", { mode: 0o600 });
	let accepted = 0;
	const listener = Bun.listen({
		unix: ipcEndpoint(daemonDir, "daemon"),
		socket: {
			open(socket) {
				accepted++;
				socket.end();
			},
			data() {},
		},
	});
	return { accepted: () => accepted, stop: () => listener.stop(true) };
}

test.skipIf(process.platform === "win32")(
	"the startup picker loads the picked session's project settings before it claims the session",
	async () => {
		const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-daemon-off-picker-"));
		const agentDir = path.join(root, "agent");
		const launch = path.join(root, "launch");
		const offProject = path.join(root, "off");
		await fsp.mkdir(launch, { recursive: true });
		await Bun.write(path.join(offProject, ".omp", "config.yml"), JSON.stringify({ daemon: { enabled: false } }));
		const sessionPath = path.join(root, "sessions", `${SESSION_ID}.jsonl`);
		await Bun.write(
			sessionPath,
			`${JSON.stringify({ type: "session", id: SESSION_ID, cwd: offProject, timestamp: new Date(0).toISOString() })}\n`,
		);
		const row: SessionInfo = {
			path: sessionPath,
			id: SESSION_ID,
			cwd: offProject,
			title: "in the off project",
			created: new Date(0),
			modified: new Date(0),
			messageCount: 0,
			size: 0,
			firstMessage: "",
			allMessagesText: "",
		};
		delete process.env[DAEMON_ENABLED_ENV];
		process.env.OMP_SESSION_EXCLUSIVE = "1";
		process.env.PI_CODING_AGENT_DIR = agentDir;
		setAgentDir(agentDir);
		setProjectDir(launch);
		const sentinel = daemonSentinel(path.join(root, "daemon"));
		process.env.OMP_DAEMON_DIR = path.join(root, "daemon");
		vi.spyOn(SessionManager, "listForPicker").mockResolvedValue({ sessions: [row], complete: true } as never);
		const settings = await Settings.loadIsolated({ cwd: launch, agentDir });
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		const rawArgs = ["--print", "--resume"];
		const parsed = parseArgs(rawArgs);
		Object.assign(parsed, { noExtensions: true, noSkills: true, noRules: true, noTools: true, noLsp: true });
		let manager: SessionManager | undefined;
		try {
			expect({ resume: parsed.resume, disabled: daemonDisabled() }).toEqual({ resume: true, disabled: false });
			await runRootCommand(parsed, rawArgs, {
				discoverAuthStorage: async () => authStorage,
				settings,
				selectSession: async () => row,
				createAgentSession: async options => {
					manager = options?.sessionManager;
					throw new Error(STOP);
				},
			}).catch((error: unknown) => {
				if (!(error instanceof Error) || error.message !== STOP) throw error;
			});
			expect({
				opened: manager?.getSessionFile(),
				accepted: sentinel.accepted(),
				disabled: daemonDisabled(),
			}).toEqual({ opened: sessionPath, accepted: 0, disabled: true });
		} finally {
			sentinel.stop();
			authStorage.close();
			await manager?.close();
			await fsp.rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);
