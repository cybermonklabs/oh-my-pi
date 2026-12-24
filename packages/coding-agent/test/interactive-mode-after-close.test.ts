/**
 * `/restart` and the quit's resume hint, for a session stored in another project's directory, on SQL storage that
 * loaded the role's own directory and opened the session by its key. Both run after the teardown closed the session,
 * and the close let go of the session's key, so both read the store again, by that key: `/restart` relaunches with
 * `--restore` of the session file, and the quit prints `omp --resume <id>`. Answered from the view the close let go
 * of, the relaunch would start a fresh session and the quit would print no hint, though the store holds the session.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { resumeCommand } from "@oh-my-pi/pi-coding-agent/utils/resume-command";
import * as natives from "@oh-my-pi/pi-natives";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { createModeTerminal } from "./helpers/mode-terminal";
import { assistant } from "./helpers/refusing-session-stores";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript, userTurn } from "./session/sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000000f8";

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`InteractiveMode after a session of another project's directory closed (${adapter})`, () => {
		let tempDir: TempDir;
		let authStorage: AuthStorage;
		let db: LeaseDb;
		let session: AgentSession | undefined;
		let originalArgv: string[];

		beforeAll(() => initTheme());
		beforeEach(async () => {
			resetSettingsForTest();
			tempDir = TempDir.createSync("@omp-after-close-");
			await Settings.init({ inMemory: true, cwd: tempDir.path() });
			authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			originalArgv = process.argv;
			db = await openLeaseDb(adapter, url!);
		});

		afterEach(async () => {
			vi.restoreAllMocks();
			process.argv = originalArgv;
			await session?.dispose();
			session = undefined;
			await db[Symbol.asyncDispose]();
			authStorage.close();
			tempDir.removeSync();
			resetSettingsForTest();
		});

		/**
		 * The interactive mode of the session stored in another project's directory, opened by its key on a store that
		 * loaded the role's own directory, with a turn written; and the session's file.
		 */
		async function openedElsewhere(): Promise<{ mode: InteractiveMode; file: string }> {
			const file = path.join(db.dir.join("sessions", "other"), `2026-12-05T00-00-00-001Z_${ID}.jsonl`);
			const writer = await db.open({ claims: false, load: false });
			await writer.writeText(file, transcript(ID, "stored turn", tempDir.path()));
			await writer.drain();
			const storage = await db.open({ load: false });
			await storage.load({ dirs: [db.dir.join("sessions", "role")] });
			const sessionManager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
			sessionManager.appendMessage(userTurn("a new turn"));
			sessionManager.appendMessage(assistant("a new reply"));
			await sessionManager.flush();
			const modelRegistry = new ModelRegistry(authStorage);
			const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("expected bundled model");
			session = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [], messages: [] } }),
				sessionManager,
				settings: Settings.isolated(),
				modelRegistry,
			});
			// The mode renders to an in-memory terminal, so it neither draws on nor drains the test process's terminal.
			const mode = new InteractiveMode(
				session,
				"test",
				undefined,
				undefined,
				undefined,
				undefined,
				createModeTerminal().frame,
			);
			return { mode, file };
		}

		it("/restart relaunches it with --restore of its file", async () => {
			const { mode, file } = await openedElsewhere();
			process.argv = [originalArgv[0], originalArgv[1], "--model", "anthropic/claude-sonnet-4-5"];
			// Stop only at the process replacement boundary; teardown and argv production run for real.
			const exec = vi.spyOn(natives, "execReplace").mockImplementation(() => undefined as never);
			const spawn = vi.spyOn(Bun, "spawn").mockReturnValue({ exited: Promise.resolve(0) } as never);
			vi.spyOn(postmortem, "cleanup").mockResolvedValue();
			vi.spyOn(postmortem, "drainStdout").mockResolvedValue();
			vi.spyOn(postmortem, "quit").mockResolvedValue();
			await mode.restart();
			// `execReplace(program, argv, env, fds)` takes the argv second.
			const command = process.platform === "win32" ? spawn.mock.calls[0]?.[0] : exec.mock.calls[0]?.[1];
			if (!Array.isArray(command)) throw new Error("expected replacement command");
			expect(command[command.indexOf("--restore") + 1]).toBe(path.resolve(file));
		});

		it("the quit prints its resume hint", async () => {
			const { mode } = await openedElsewhere();
			const written: string[] = [];
			vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
				written.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
				return true;
			});
			vi.spyOn(postmortem, "quit").mockResolvedValue();
			await mode.shutdown();
			expect(Bun.stripANSI(written.join(""))).toContain(`Resume this session with\n${resumeCommand(ID)}\n`);
		});
	});
}
