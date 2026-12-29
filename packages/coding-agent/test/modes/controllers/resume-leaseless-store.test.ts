/**
 * The TUI's `/resume` on a session store that takes no ownership lease (Redis) asks the person first: another
 * process may write the session while this one does. A yes resumes that one session, with an opt-in scoped to its
 * id; a no keeps the current session and writes nothing. A store that leases never asks.
 *
 * `/restart` relaunches this process with the launch argv, and the launch's `--allow-unleased-resume` is the
 * person's consent to one session, not a setting of the process: the relaunch carries it only when the session it
 * reopens is the one it was given for.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as core from "@oh-my-pi/pi-agent-core";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import * as natives from "@oh-my-pi/pi-natives";
import { getConfigRootDir, postmortem, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { RedisClient } from "bun";
import { cleanupRedisPrefix } from "../../helpers/redis-session-fixture";
import { transcript } from "../../session/sql-session-lease-fixture";

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
const storageBefore = defaultSessionStorage();
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
	await initTheme();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	setDefaultSessionStorage(storageBefore);
	resetSettingsForTest();
});

/** An interactive mode on a fresh session in `storage`, beside a stored session `id` at `target` it can resume. */
async function pickerOn(storage: SessionStorage, tempDir: TempDir) {
	setDefaultSessionStorage(storage);
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	const settings = Settings.isolated({ "compaction.enabled": false });
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	cleanups.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");

	const sessionDir = tempDir.join("sessions");
	const id = Bun.randomUUIDv7();
	const target = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	storage.ensureDirSync(sessionDir);
	await storage.writeText(target, transcript(id, "stored", tempDir.path()));
	await storage.drain();

	const session = new AgentSession({
		agent: new core.Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.create(tempDir.path(), sessionDir, storage),
		settings,
		modelRegistry,
		toolRegistry: new Map(),
		rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
	});
	cleanups.push(() => session.dispose());
	const mode = new InteractiveMode(session, "test");
	vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
	vi.spyOn(mode, "ensureLoadingAnimation").mockImplementation(() => {});
	vi.spyOn(mode.settings, "flush").mockResolvedValue(undefined);
	mode.ui.requestRender = vi.fn();
	const showError = vi.spyOn(mode, "showError");
	const switches = vi.spyOn(session, "switchSession");
	return { session, mode, showError, switches, id, target, body: transcript(id, "stored", tempDir.path()) };
}

describe.skipIf(!REDIS_URL)("/resume on a store that takes no ownership lease", () => {
	async function redisPicker() {
		const tempDir = TempDir.createSync("@pi-resume-leaseless-");
		cleanups.push(() => tempDir.remove());
		const client = new RedisClient(REDIS_URL);
		const prefix = `omp-resume-leaseless:${crypto.randomUUID()}:`;
		const storage = await RedisSessionStorage.create({ client, prefix });
		cleanups.push(async () => {
			await storage.drain().catch(() => undefined);
			await cleanupRedisPrefix(client, prefix);
		});
		return { storage, ...(await pickerOn(storage, tempDir)) };
	}

	it("asks first, and a no keeps the current session and writes nothing", async () => {
		const { session, mode, showError, switches, id, target, body, storage } = await redisPicker();
		const confirm = vi.spyOn(mode, "showHookConfirm").mockResolvedValue(false);
		const before = { id: session.sessionManager.getSessionId(), file: session.sessionFile };

		expect(await executeBuiltinSlashCommand(`/resume ${id}`, { ctx: mode })).toBe(true);

		expect(confirm).toHaveBeenCalledTimes(1);
		expect(confirm.mock.calls[0]?.[0]).toBe("Resume Session");
		expect(confirm.mock.calls[0]?.[1]).toContain(
			`Session ${id} is kept in a session store that takes no ownership lease`,
		);
		expect(confirm.mock.calls[0]?.[1]).toContain("another omp process may write to it");
		expect(switches).not.toHaveBeenCalled();
		expect(showError).not.toHaveBeenCalled();
		expect({ id: session.sessionManager.getSessionId(), file: session.sessionFile }).toEqual(before);
		expect(await storage.readText(target)).toBe(body);
	});

	it("resumes on a yes, with an opt-in for that one session", async () => {
		const { session, mode, showError, switches, id, target } = await redisPicker();
		const confirm = vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);

		expect(await executeBuiltinSlashCommand(`/resume ${id}`, { ctx: mode })).toBe(true);

		expect(confirm).toHaveBeenCalledTimes(1);
		expect(showError).not.toHaveBeenCalled();
		// `switchSession` enters a session transition by calling itself again, so a switch is one or two calls.
		expect(switches).toHaveBeenCalled();
		for (const [sessionPath, options] of switches.mock.calls) {
			expect(sessionPath).toBe(target);
			expect(options?.allowUnleasedResume).toBe(id);
		}
		expect({ id: session.sessionManager.getSessionId(), file: session.sessionFile }).toEqual({ id, file: target });
		expect(session.sessionManager.resumedWithUnleasedConsent()).toBe(true);
	});
});

describe("/resume on a store that leases", () => {
	it("never asks, and resumes the session", async () => {
		const tempDir = TempDir.createSync("@pi-resume-leased-");
		cleanups.push(() => tempDir.remove());
		const { session, mode, showError, switches, id, target } = await pickerOn(new FileSessionStorage(), tempDir);
		const confirm = vi.spyOn(mode, "showHookConfirm").mockResolvedValue(false);

		expect(await executeBuiltinSlashCommand(`/resume ${id}`, { ctx: mode })).toBe(true);

		expect(confirm).not.toHaveBeenCalled();
		expect(showError).not.toHaveBeenCalled();
		expect(switches).toHaveBeenCalled();
		for (const [sessionPath, options] of switches.mock.calls) {
			expect(sessionPath).toBe(target);
			expect(options?.allowUnleasedResume).toBeUndefined();
		}
		expect({ id: session.sessionManager.getSessionId(), file: session.sessionFile }).toEqual({ id, file: target });
	});
});

function refusal(id: string): string {
	return (
		`Session ${id} cannot be resumed: its session store takes no ownership lease, so another omp process could ` +
		`write the same session. To open it anyway, pass --allow-unleased-resume to the command that opens ` +
		`it, or set allowUnleasedResume to true in the RPC command, the ACP request's _meta or the SDK call. ` +
		`Each command that opens a session names the flag in its own help.`
	);
}

interface LeaselessLaunch {
	cwd: string;
	settings: Settings;
	authStorage: AuthStorage;
	/** The session the launch resumes, as the store holds it. */
	id: string;
	file: string;
}

/** A Redis store of this case's own, holding one stored session, with the CLI's own defaults pointed at it. */
async function leaselessLaunch(): Promise<LeaselessLaunch> {
	const tempDir = TempDir.createSync("@pi-restart-leaseless-");
	cleanups.push(() => tempDir.remove());
	const client = new RedisClient(REDIS_URL);
	const prefix = `omp-restart-leaseless:${crypto.randomUUID()}:`;
	const storage = await RedisSessionStorage.create({ client, prefix });
	cleanups.push(async () => {
		await storage.drain().catch(() => undefined);
		await cleanupRedisPrefix(client, prefix);
	});
	setDefaultSessionStorage(storage);
	setAgentDir(tempDir.join("agent"));
	cleanups.push(() => setAgentDir(path.join(getConfigRootDir(), "agent")));
	const cwd = tempDir.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd });
	const settings = Settings.isolated({ "marketplace.autoUpdate": "off", "compaction.enabled": false });
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	cleanups.push(() => authStorage.close());
	const sessionDir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
	const id = Bun.randomUUIDv7();
	const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	storage.ensureDirSync(sessionDir);
	await storage.writeText(file, transcript(id, "stored", cwd));
	await storage.drain();
	return { cwd, settings, authStorage, id, file };
}

/** A turn with an answer, so the session this process is on exists in the store for the relaunch to restore. */
async function appendTurn(manager: SessionManager): Promise<void> {
	manager.appendMessage({ role: "user", content: "a turn", timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "an answer" }],
		api: "openai-completions",
		provider: "loopback",
		model: "default-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.ensureOnDisk();
	await manager.flush();
}

/**
 * The launch arguments `/restart` hands the process it starts, for a process launched with `launchArgv` and on
 * the session `manager` holds when the restart runs. Everything but the process replacement itself runs for
 * real; `beforeRestart` is what the person did in the session first.
 */
async function restartLaunchArgv(
	launch: LeaselessLaunch,
	manager: SessionManager,
	launchArgv: string[],
	beforeRestart?: (session: AgentSession) => Promise<void>,
): Promise<string[]> {
	const modelRegistry = new ModelRegistry(launch.authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
	const session = new AgentSession({
		agent: new core.Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: manager,
		settings: launch.settings,
		modelRegistry,
		toolRegistry: new Map(),
		rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
	});
	cleanups.push(() => session.dispose());
	const mode = new InteractiveMode(session, "test");
	mode.ui.requestRender = vi.fn();
	mode.ui.terminal.drainInput = async () => {};
	await beforeRestart?.(session);
	const argvBefore = process.argv;
	cleanups.push(() => {
		process.argv = argvBefore;
	});
	process.argv = [argvBefore[0], argvBefore[1], ...launchArgv];
	// Stop only at the process replacement boundary; the teardown and the argv production run for real.
	const exec = vi.spyOn(natives, "execReplace").mockImplementation(() => undefined as never);
	const spawn = vi.spyOn(Bun, "spawn").mockReturnValue({ exited: Promise.resolve(0) } as never);
	vi.spyOn(postmortem, "cleanup").mockResolvedValue();
	vi.spyOn(postmortem, "drainStdout").mockResolvedValue();
	vi.spyOn(postmortem, "quit").mockResolvedValue();
	await mode.restart();
	const command = process.platform === "win32" ? spawn.mock.calls[0]?.[0] : exec.mock.calls[0]?.[0];
	if (!Array.isArray(command)) throw new Error("expected a replacement command");
	// The entry command (the runtime and the CLI's own path) carries no leading dash; the launch arguments start
	// at the first that does.
	return command.slice(command.findIndex((arg: unknown) => typeof arg === "string" && arg.startsWith("-")));
}

describe.skipIf(!REDIS_URL)("/restart on a store that takes no ownership lease", () => {
	it("carries no opt-in into a session it was not given for, and that relaunch is refused", async () => {
		const launch = await leaselessLaunch();
		const launchArgv = ["--resume", launch.id, "--allow-unleased-resume"];
		const manager = await createSessionManager(parseArgs(launchArgv), launch.cwd, launch.settings);
		if (!manager) throw new Error("expected the opted-in resume to open the stored session");
		expect(manager.getSessionId()).toBe(launch.id);

		const relaunch = await restartLaunchArgv(launch, manager, launchArgv, async session => {
			await session.newSession();
			await appendTurn(session.sessionManager);
		});

		const second = manager.getSessionId();
		expect(second).not.toBe(launch.id);
		expect({
			restores: relaunch[relaunch.indexOf("--restore") + 1],
			optsIn: relaunch.some(arg => arg.startsWith("--allow-unleased-resume")),
		}).toEqual({ restores: manager.getSessionFile() ?? "", optsIn: false });
		// What that command does when it runs: the session it restores is one nobody consented to.
		await expect(createSessionManager(parseArgs(relaunch), launch.cwd, launch.settings)).rejects.toThrow(
			refusal(second),
		);
	});

	it("carries the opt-in for the very session it was given for, and that relaunch opens it", async () => {
		const launch = await leaselessLaunch();
		const launchArgv = ["--resume", launch.id, "--allow-unleased-resume"];
		const manager = await createSessionManager(parseArgs(launchArgv), launch.cwd, launch.settings);
		if (!manager) throw new Error("expected the opted-in resume to open the stored session");

		const relaunch = await restartLaunchArgv(launch, manager, launchArgv);

		expect({
			restores: relaunch[relaunch.indexOf("--restore") + 1],
			optIn: relaunch.filter(arg => arg.startsWith("--allow-unleased-resume")),
		}).toEqual({ restores: launch.file, optIn: [`--allow-unleased-resume=${launch.id}`] });
		const reopened = await createSessionManager(parseArgs(relaunch), launch.cwd, launch.settings);
		cleanups.push(() => reopened?.close());
		expect(reopened?.getSessionId()).toBe(launch.id);
	});

	it("names the session its opt-in was for, so a relaunch that finds another session at the key is refused", async () => {
		const launch = await leaselessLaunch();
		const launchArgv = ["--resume", launch.id, "--allow-unleased-resume"];
		const manager = await createSessionManager(parseArgs(launchArgv), launch.cwd, launch.settings);
		if (!manager) throw new Error("expected the opted-in resume to open the stored session");
		// The store the launch configured, as the other process writes it: the manager's own view withholds the
		// journal writes (`getStorage`).
		const storage = defaultSessionStorage();

		const relaunch = await restartLaunchArgv(launch, manager, launchArgv);
		expect(relaunch).toContain(`--allow-unleased-resume=${launch.id}`);
		// A real `/restart` execs this process away, so nothing of it is a live writer when the next one opens
		// the session. The teardown ran above; this ends the manager too, and the check is the control for it.
		await manager.close();
		expect(SessionManager.holdsJournalForWriting(launch.file, storage)).toBe(false);

		// Between the teardown and the reopen another session lands at the key the relaunch names. The opt-in
		// was for the session that was there, and says so, so the new process refuses this one.
		const replacement = Bun.randomUUIDv7();
		await storage.writeText(launch.file, transcript(replacement, "replacement", launch.cwd));
		await storage.drain();

		// Named rather than asserted as a rejection, so a failure says which session was opened instead.
		const outcome = await createSessionManager(parseArgs(relaunch), launch.cwd, launch.settings).then(
			opened => `opened ${opened?.getSessionId()}`,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(outcome).toBe(refusal(replacement));
		expect(await storage.readText(launch.file)).toBe(transcript(replacement, "replacement", launch.cwd));
	});
});

describe.skipIf(!REDIS_URL)("a fork of a session resumed with the opt-in", () => {
	it("keeps no consent for the session it forked off, so a switch back to it is refused", async () => {
		const launch = await leaselessLaunch();
		const manager = await createSessionManager(
			parseArgs(["--resume", launch.id, "--allow-unleased-resume"]),
			launch.cwd,
			launch.settings,
		);
		if (!manager) throw new Error("expected the opted-in resume to open the stored session");
		const modelRegistry = new ModelRegistry(launch.authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		// A session built here, not through the SDK: the SDK's own writer takes an entry-point claim that judges
		// the switch a second time, and this is the route whose only leaseless check is the stored consent.
		const session = new AgentSession({
			agent: new core.Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: manager,
			settings: launch.settings,
			modelRegistry,
			toolRegistry: new Map(),
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
		});
		cleanups.push(() => session.dispose());
		await appendTurn(manager);
		// The control: while this session holds the one its opt-in was for, going back to it is allowed, so the
		// refusal below is the fork's doing and not a switch this session could never make.
		expect(await session.switchSession(launch.file, { keepModel: true })).toBe(true);
		expect(manager.getSessionId()).toBe(launch.id);

		// A fork mints a new session; the opt-in that opened its source was for the source alone.
		expect(await manager.fork()).toBeDefined();
		expect(manager.getSessionId()).not.toBe(launch.id);

		// Named rather than asserted as a rejection, so a failure says what the switch did instead.
		const outcome = await session.switchSession(launch.file, { keepModel: true }).then(
			switched => `switched ${switched} onto ${manager.getSessionId()}`,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(outcome).toBe(refusal(launch.id));
	});
});

describe.skipIf(!REDIS_URL)("the child a terminal /fork starts", () => {
	it("forks only the session its opt-in names, and refuses another session it finds at the key", async () => {
		const launch = await leaselessLaunch();
		const storage = defaultSessionStorage();
		// What a terminal `/fork` of session A hands its child: the key it reads, and an opt-in that names A.
		const childArgs = ["--fork", launch.file, `--allow-unleased-resume=${launch.id}`];
		// The control: while A is at the key the child forks A, so a refusal below is about the swap.
		const forked = await createSessionManager(parseArgs(childArgs), launch.cwd, launch.settings);
		cleanups.push(() => forked?.close());
		expect(forked?.getHeader()?.parentSession).toBe(launch.id);

		// Before the child reads it, session B lands at that key. The opt-in was for A, and says so.
		const other = Bun.randomUUIDv7();
		await storage.writeText(launch.file, transcript(other, "other", launch.cwd));
		await storage.drain();

		// Named rather than asserted as a rejection, so a failure says which session was forked instead.
		const outcome = await createSessionManager(parseArgs(childArgs), launch.cwd, launch.settings).then(
			opened => `forked ${opened?.getHeader()?.parentSession}`,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(outcome).toContain(`it holds session ${other}, not session ${launch.id} the fork was opened for`);
	});
});
