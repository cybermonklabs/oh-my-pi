/**
 * The TUI's `/resume <id>` has no per-call opt-in: on a session store that takes no ownership lease (Redis) it is
 * refused, the current session stays, and the error says how to resume the session anyway (the CLI flag).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as core from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { RedisClient } from "bun";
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

describe.skipIf(!REDIS_URL)("/resume <id> on a store that takes no ownership lease", () => {
	it("is refused, keeps the current session, and says how to resume it with the CLI flag", async () => {
		const tempDir = TempDir.createSync("@pi-resume-leaseless-");
		cleanups.push(() => tempDir.remove());
		const client = new RedisClient(REDIS_URL);
		cleanups.push(() => client.close());
		const storage = await RedisSessionStorage.create({
			client,
			prefix: `omp-resume-leaseless:${crypto.randomUUID()}:`,
		});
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
		const showErrorSpy = vi.spyOn(mode, "showError");
		const before = { id: session.sessionManager.getSessionId(), file: session.sessionFile };

		expect(await executeBuiltinSlashCommand(`/resume ${id}`, { ctx: mode })).toBe(true);

		expect(showErrorSpy).toHaveBeenCalledWith(
			`Session ${id} cannot be resumed: its session store takes no ownership lease, so another omp process could ` +
				`write the same session. To open it anyway, pass --allow-unleased-resume to the command that opens ` +
				`it, or set allowUnleasedResume to true in the RPC command, the ACP request's _meta or the SDK call. ` +
				`Each command that opens a session names the flag in its own help.`,
		);
		expect({ id: session.sessionManager.getSessionId(), file: session.sessionFile }).toEqual(before);
		expect(await storage.readText(target)).toBe(transcript(id, "stored", tempDir.path()));
	});
});
