import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, FullReadStorage, KiB, openAgentSession, toolResult, user } from "./resume-tail-fixture";

/** A session whose newest to-do list lies before the cut of its one compaction. */
async function sessionWithTodoBeforeCut(dir: string): Promise<string> {
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-opus-5-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	manager.appendMessage(user("make a list"));
	manager.appendMessage(
		toolResult("todo", {
			op: "init",
			phases: [
				{
					name: "Build",
					tasks: [
						{ content: "Wire setup", status: "in_progress" },
						{ content: "Ship it", status: "pending" },
					],
				},
			],
		}),
	);
	let kept = "";
	for (let n = 0; storage.statSync(file).size < 1200 * KiB; n++) {
		kept = manager.appendMessage(user(`request ${n} `.repeat(320)));
		manager.appendMessage(assistant(`answer ${n} `.repeat(320), "anthropic"));
	}
	manager.appendCompaction("summary", undefined, kept, 1000);
	manager.appendMessage(user("go on"));
	manager.appendMessage(assistant("done", "anthropic"));
	await manager.close();
	return file;
}

describe("/todo as a text command after a partial resume", () => {
	for (const path of ["partial", "full"] as const) {
		it(`shows and changes the list from before the compaction's cut on a ${path} read`, async () => {
			using dir = TempDir.createSync("@omp-resume-todo-command-");
			const file = await sessionWithTodoBeforeCut(dir.path());
			const opened = await openAgentSession(
				file,
				dir.path(),
				path === "full" ? new FullReadStorage() : new FileSessionStorage(),
			);
			try {
				expect(opened.path).toBe(path);
				const { manager, session } = opened;
				const output: string[] = [];
				const run = (command: string) =>
					executeAcpBuiltinSlashCommand(command, {
						session,
						sessionManager: manager,
						settings: session.settings,
						cwd: dir.path(),
						output: text => {
							output.push(text);
						},
						refreshCommands: () => {},
						reloadPlugins: async () => {},
					});

				await run("/todo");
				await run("/todo done Wire setup");
				await run("/todo");

				expect(output[0]).toBe("# Build\n- [/] Wire setup\n- [ ] Ship it");
				expect(output.at(-1)).toContain("- [x] Wire setup");
				// The command reads the stored state: it neither needs the older entries nor loads them.
				expect(manager.isHistoryLoaded()).toBe(path === "full");
			} finally {
				await opened.close();
			}
		});
	}
});
