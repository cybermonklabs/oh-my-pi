import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, reloadOverlay } from "./helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	instructionSectionNotices,
	type MessagesRequest,
	mockGatewayFetch,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

/** The `--config` overlay every process loads: one-hour cache entries, so requests a minute apart keep them warm. */
const OVERLAY = "providers:\n  cacheRetention: long\n";

const ROLE = "You review the parser changes of this repository.";

const MINUTE_MS = 60_000;

/** The real clock, read before any test moves it. */
const realNow = Date.now.bind(Date);

/** Moves the clock `offsetMs` ahead of real time from now on. */
function setClock(offsetMs: number): void {
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
}

/** The system prompt a request sends, without its cache breakpoints. */
function systemOf(request: MessagesRequest | undefined): string {
	if (!request) throw new Error("Expected a request");
	return withoutCacheControl(request.system);
}

interface ProcessStep {
	session: AgentSession;
	sessionManager: SessionManager;
	/** Rewrites the overlay and reloads it as the config watcher does, then waits for the rebuilds it starts. */
	reload(content: string): Promise<void>;
}

/** The id of the branch's newest message entry with `role`. */
function newestMessageId(sessionManager: SessionManager, role: "user" | "assistant"): string {
	const entry = sessionManager
		.getBranchView()
		.findLast(candidate => candidate.type === "message" && candidate.message.role === role);
	if (!entry) throw new Error(`Expected a ${role} message on the branch`);
	return entry.id;
}

// A change the system prompt withholds to keep the cached prefix goes out at the first request five minutes after the
// change at the latest, a restart included: the branch records when the change began (a `system-prompt-hold` entry),
// and a resumed process that restores the withholding prompt keeps the change no longer than that. A restored prompt
// that holds no setting withholds only instruction sections it tells the model of in full (instruction-section notices),
// so its records carry `toldInFull` and no age bounds it. `/tree` moves the session onto another branch of the same
// transcript, and the change is still withheld there, and told there.
describe("a withheld prompt change after /tree and a restart", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One process on the session file (a new session without one), its context file `agentsMd` and its settings loaded
	 * from the overlay: runs `steps`, then exits.
	 */
	async function runProcess(
		tempDir: TempDir,
		agentsMd: string,
		sessionFile: string | undefined,
		steps: (step: ProcessStep) => Promise<void>,
	): Promise<{ requests: MessagesRequest[]; sessionFile: string; holds: unknown[]; promptDigest: unknown }> {
		const overlay = tempDir.join("overlay.yml");
		const settings = await Settings.loadIsolated({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			configFiles: [overlay],
		});
		// Each reply writes the prompt cache, so a reopened transcript says what its newest reply left there.
		const { requests, restore: restoreFetch } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model,
			toolNames: ["read"],
			appendSystemPrompt: ROLE,
			contextFiles: [{ path: tempDir.join("AGENTS.md"), content: agentsMd }],
			skills: [],
		});
		try {
			await steps({
				session,
				sessionManager,
				reload: content => reloadOverlay({ session, settings, overlay }, content),
			});
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			// Every hold record of the session file, on any branch, oldest first.
			const holds = sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "custom" && entry.customType === "system-prompt-hold" ? [entry.data] : [],
				);
			// The newest `system-prompt-digest` record on the branch: the prompt the process's last reply was produced under.
			const newest = sessionManager
				.getBranchView()
				.findLast(entry => entry.type === "custom" && entry.customType === "system-prompt-digest");
			const promptDigest = newest?.type === "custom" ? newest.data : undefined;
			return { requests, sessionFile: file, holds, promptDigest };
		} finally {
			await session.dispose();
			authStorage.close();
			restoreFetch();
		}
	}

	// The context file changed while no process ran, and no setting is held: the restored prompt's change is told in
	// full, on whichever branch `/tree` moves to, and a restart resuming the other branch keeps it past five minutes.
	it("keeps a told-in-full restore past five minutes after /tree and a restart, and tells the change on both branches", async () => {
		using tempDir = TempDir.createSync("@pi-withheld-off-branch-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		await Bun.write(tempDir.join("overlay.yml"), OVERLAY);
		const live = await runProcess(tempDir, "Build with make.", undefined, async ({ session }) => {
			await session.prompt("first");
		});

		// At minute 0 a process resumes the transcript, keeps its stored prompt for the live cache entry, sends one
		// prompt, then the user rewinds to edit that prompt (`/tree` on it) and sends another at minute 1.
		setClock(0);
		const restored = await runProcess(
			tempDir,
			"Build with ninja.",
			live.sessionFile,
			async ({ session, sessionManager }) => {
				await session.prompt("run the parser tests");
				await session.navigateTree(newestMessageId(sessionManager, "user"));
				setClock(MINUTE_MS);
				await session.prompt("run the lexer tests");
			},
		);
		// The process restarts at minute 3 and sends a prompt at minutes 3 and 6, past five minutes after the restore.
		setClock(3 * MINUTE_MS);
		const restarted = await runProcess(tempDir, "Build with ninja.", restored.sessionFile, async ({ session }) => {
			await session.prompt("three minutes after the restore");
			setClock(6 * MINUTE_MS);
			await session.prompt("six minutes after the restore");
		});

		const stored = systemOf(live.requests[0]);
		// The edited context file is withheld from minute 0, on both branches, and told on each: the branch `/tree`
		// moved to does not hold the first branch's notice, so its first request carries one of its own.
		expect(restored.requests.map(systemOf)).toEqual([stored, stored]);
		for (const request of restored.requests) {
			const notices = instructionSectionNotices(request);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain(tempDir.join("AGENTS.md"));
			expect(notices[0]).toContain("Build with ninja.");
		}
		// Each branch records the change told in full, dated from the restore.
		expect(restored.holds).toEqual([
			{ digest: live.promptDigest, since: expect.any(Number), toldInFull: true },
			{ digest: live.promptDigest, since: expect.any(Number), toldInFull: true },
		]);
		const [onFirstBranch, onSecondBranch] = restored.holds as Array<{ since: number }>;
		expect(onSecondBranch?.since).toBe(onFirstBranch?.since);
		// The restart on the second branch keeps the stored prompt past five minutes after the restore, and sends no
		// second notice: the branch's own notice still tells the change. The restore ran: the replies were produced
		// under the digest the transcript recorded.
		expect(restarted.requests.map(systemOf)).toEqual([stored, stored]);
		expect(restarted.requests.map(request => instructionSectionNotices(request).length)).toEqual([1, 1]);
		expect(restarted.promptDigest).toBe(live.promptDigest);
		expect(restarted.holds).toEqual(restored.holds);
	}, 60_000);

	it("sends a held settings change five minutes after it was made when /tree left its record on another branch", async () => {
		using tempDir = TempDir.createSync("@pi-withheld-off-branch-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		await Bun.write(tempDir.join("overlay.yml"), OVERLAY);
		// At minute 0, after two replies, the personality changes under the bound prompt: the rebuild is held. The user
		// then goes back to the first reply (`/tree`) and continues from there at minute 1.
		setClock(0);
		const live = await runProcess(
			tempDir,
			"Build with make.",
			undefined,
			async ({ session, sessionManager, reload }) => {
				await session.prompt("first");
				const firstReply = newestMessageId(sessionManager, "assistant");
				await session.prompt("second");
				await reload(`${OVERLAY}personality: pragmatic\n`);
				await session.navigateTree(firstReply);
				setClock(MINUTE_MS);
				await session.prompt("third, from the first reply");
			},
		);
		// What a process started on the changed settings sends.
		const fresh = await runProcess(tempDir, "Build with make.", undefined, async ({ session }) => {
			await session.prompt("a fresh session");
		});
		// The process restarts at minute 3 and sends a prompt at minutes 3 and 5.
		setClock(3 * MINUTE_MS);
		const resumed = await runProcess(tempDir, "Build with make.", live.sessionFile, async ({ session }) => {
			await session.prompt("three minutes after the change");
			setClock(5 * MINUTE_MS);
			await session.prompt("five minutes after the change");
		});

		const bound = systemOf(live.requests[0]);
		// Precondition: the first process held the change on the bound prompt, on both branches.
		expect(live.requests.map(systemOf)).toEqual([bound, bound, bound]);
		expect(systemOf(fresh.requests[0])).not.toBe(bound);
		expect(systemOf(resumed.requests[0])).toBe(bound);
		// Five minutes after the change it goes out, as it does without the `/tree`.
		expect(systemOf(resumed.requests[1])).toBe(systemOf(fresh.requests[0]));
	}, 60_000);
});
