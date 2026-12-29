/**
 * A resumed process keeps its transcript's stored system prompt while the next request reads that transcript's cache
 * entry, with the skill list the previous process rendered. A skill installed or removed between the processes reaches
 * the model on a kept prompt only through the hidden skill notice, so the notice must compare the live skills with what
 * the kept prompt lists, not with what this process's own build would list.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, personalityOverlay, reloadOverlay, setClock } from "./helpers/agent-session-setup";
import {
	answer,
	copiesIn,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	instructionSectionNotices,
	type MessagesRequest,
	mockGatewayFetch,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

const MINUTE_MS = 60_000;

/** The `--config` overlay a process that holds a setting loads: `personality` as given, no compaction. */
function heldOverlay(personality: string): string {
	return `${personalityOverlay(personality)}compaction:\n  enabled: false\n`;
}

/** What a process builds its prompt from besides its skills: its settings overlay and its context files. */
interface ProcessInputs {
	/** The `--config` overlay its settings load; one-hour cache entries and no compaction without one. */
	overlay?: string;
	contextFiles?: Array<{ path: string; content: string }>;
}

const DEPLOY: Skill = {
	name: "deploy-playbook",
	description: "Deploy with blue/green switches",
	filePath: "/skills/deploy-playbook/SKILL.md",
	baseDir: "/skills/deploy-playbook",
	source: "test",
};

describe("skill notice on a resumed process's kept transcript prompt", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		// Last in, first out: each session is disposed before the temp dir it writes to is removed.
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	/** One process on the session file (a new session without one) with `skills` loaded, and `inputs`. */
	async function runProcess(
		tempDir: TempDir,
		sessionFile: string | undefined,
		skills: Skill[],
		steps: (session: AgentSession, settings: Settings) => Promise<void>,
		inputs: ProcessInputs = {},
	): Promise<{ requests: MessagesRequest[]; sessionFile: string; promptDigest: unknown }> {
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const settings = inputs.overlay
			? await Settings.loadIsolated({ cwd: tempDir.path(), agentDir: tempDir.path(), configFiles: [inputs.overlay] })
			: Settings.isolated({ "providers.cacheRetention": "long", "compaction.enabled": false });
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model,
			// `read` serves `skill://`, so the prompt lists the skills.
			toolNames: ["read"],
			contextFiles: inputs.contextFiles ?? [],
			skills,
		});
		try {
			await steps(session, settings);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			// The newest `system-prompt-digest` record: the prompt the process's last reply was produced under.
			const promptDigest = sessionManager
				.getBranchView()
				.findLast(entry => entry.type === "custom" && entry.customType === "system-prompt-digest");
			return {
				requests: gateway.requests,
				sessionFile: file,
				promptDigest: promptDigest?.type === "custom" ? promptDigest.data : undefined,
			};
		} finally {
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}
	}

	/**
	 * A first process with no skill and no context file that builds the stored prompt under `personality: default`,
	 * holds a `personality` change on it at minute 0 and sends one more prompt at minute 1. The overlay is then set
	 * back, as a sync between the processes would: a process resumed within five minutes restores the stored prompt
	 * for the held setting, and the held change is due five minutes after it was made.
	 */
	async function holdPersonalityThenSetBack(tempDir: TempDir, overlay: string) {
		await Bun.write(overlay, heldOverlay("default"));
		setClock(0);
		const live = await runProcess(
			tempDir,
			undefined,
			[],
			async (session, settings) => {
				await session.prompt("First.");
				await reloadOverlay({ session, settings, overlay }, heldOverlay("pragmatic"));
				setClock(MINUTE_MS);
				await session.prompt("After the change.");
			},
			{ overlay },
		);
		await Bun.write(overlay, heldOverlay("default"));
		return live;
	}

	/**
	 * A process resumed at minute 2 on `live`'s transcript, which restores its stored prompt for the held setting,
	 * with `skills` and `contextFiles`: its first prompt, at minute 6, finds the held change due, so the release keeps
	 * the stored bytes. Gives its requests, with what it withholds before that prompt and after.
	 */
	async function resumeAtSetBackRelease(
		tempDir: TempDir,
		overlay: string,
		live: { sessionFile: string },
		skills: Skill[],
		contextFiles: ProcessInputs["contextFiles"] = [],
	) {
		setClock(2 * MINUTE_MS);
		const withheld: Array<string[] | undefined> = [];
		const resumed = await runProcess(
			tempDir,
			live.sessionFile,
			skills,
			async session => {
				withheld.push(session.withheldPromptBuild);
				setClock(6 * MINUTE_MS);
				await session.prompt("After the held change is due.");
				withheld.push(session.withheldPromptBuild);
			},
			{ overlay, contextFiles },
		);
		return { ...resumed, withheld };
	}

	it("announces a skill installed since the kept prompt was sent", async () => {
		const tempDir = TempDir.createSync("@pi-restored-prompt-skill-notice-");
		cleanups.push(() => tempDir.remove());
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, undefined, [], async session => {
			await session.prompt("First.");
		});
		const resumed = await runProcess(tempDir, live.sessionFile, [DEPLOY], async session => {
			await session.prompt("After the restart.");
		});

		const last = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!last || !first) throw new Error("Expected both processes' requests");
		// Precondition: the resumed request keeps the transcript's prompt, which lists no such skill.
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(last.system));
		expect(copiesIn(first.system, DEPLOY.name)).toBe(0);
		// The skill is loaded and `skill://` serves it, so the model must be told of it.
		expect(copiesIn(first.messages, `- ${DEPLOY.name}: ${DEPLOY.description}`)).toBe(1);
	}, 30_000);

	it("R4: a skill added while no process ran gives one <skills> section notice with the current list, and the system prompt stays as stored past five minutes", async () => {
		const tempDir = TempDir.createSync("@pi-restored-prompt-skill-notice-");
		cleanups.push(() => tempDir.remove());
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, undefined, [], async session => {
			await session.prompt("First.");
		});
		// A call every minute keeps the one-hour entry warm.
		const resumed = await runProcess(tempDir, live.sessionFile, [DEPLOY], async session => {
			for (let minute = 0; minute <= 6; minute++) {
				setClock(minute * MINUTE_MS);
				await session.prompt(`A call at minute ${minute}.`);
			}
		});

		const last = live.requests.at(-1);
		const [first] = resumed.requests;
		const newest = resumed.requests.at(-1);
		if (!last || !first || !newest) throw new Error("Expected both processes' requests");
		expect(resumed.requests.map(request => firstPromptDifference(last, request))).toEqual(
			Array<undefined>(7).fill(undefined),
		);
		// The restore ran: the resumed replies were produced under the digest the transcript recorded.
		expect(resumed.promptDigest).toBe(live.promptDigest);
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("<skills>");
		expect(notices[0]).toContain(`- ${DEPLOY.name}: ${DEPLOY.description}`);
		// The section notice tells the whole list, so no skill notice tells the skill again, then or later.
		expect(instructionSectionNotices(newest)).toEqual(notices);
		expect(copiesIn(newest.messages, `- ${DEPLOY.name}: ${DEPLOY.description}`)).toBe(1);
	}, 30_000);

	it("withdraws a skill the kept prompt lists that the resumed process no longer has", async () => {
		const tempDir = TempDir.createSync("@pi-restored-prompt-skill-notice-");
		cleanups.push(() => tempDir.remove());
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, undefined, [DEPLOY], async session => {
			await session.prompt("First.");
		});
		const resumed = await runProcess(tempDir, live.sessionFile, [], async session => {
			await session.prompt("After the restart.");
		});

		const last = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!last || !first) throw new Error("Expected both processes' requests");
		// Precondition: the resumed request keeps the transcript's prompt, which still lists the skill.
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(last.system));
		expect(copiesIn(first.system, DEPLOY.name)).toBeGreaterThan(0);
		// Reading it fails now, so the model must be told it is gone: the `<skills>` section's notice says the list no
		// longer applies, and no skill notice repeats it.
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("`<skills>`");
		expect(notices[0]).toContain("no longer applies");
		expect(copiesIn(first.messages, "Skills changed this session.")).toBe(0);
	}, 30_000);

	// A skill added while no process ran, where the resumed process restores the stored prompt for a setting held on it,
	// set back since, and the held change is due at its first prompt: the release keeps the stored bytes before the
	// process told anything. The `<skills>` section's live text is this process's own build's, so that request tells it.
	it("R4: a skill added while no process ran gives one <skills> section notice after a set-back release at the first prompt, and no skill notice", async () => {
		const tempDir = TempDir.createSync("@pi-restored-prompt-skill-notice-");
		cleanups.push(() => tempDir.remove());
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		const live = await holdPersonalityThenSetBack(tempDir, overlay);
		const resumed = await resumeAtSetBackRelease(tempDir, overlay, live, [DEPLOY]);

		const last = live.requests.at(-1);
		const [first] = resumed.requests;
		if (!last || !first) throw new Error("Expected both processes' requests");
		// Preconditions: the process restored the stored prompt for the held setting, and its first prompt released it,
		// keeping the stored bytes, which list no such skill.
		expect(resumed.withheld[0]).toBeDefined();
		expect(resumed.withheld[1]).toBeUndefined();
		expect(resumed.promptDigest).toBe(live.promptDigest);
		expect(copiesIn(first.system, DEPLOY.name)).toBe(0);
		expect(firstPromptDifference(last, first)).toBeUndefined();
		const notices = instructionSectionNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("`<skills>`");
		expect(notices[0]).toContain(`- ${DEPLOY.name}: ${DEPLOY.description}`);
		// The section notice tells the whole list, so no skill notice tells the skill again.
		expect(copiesIn(first.messages, "Skills changed this session.")).toBe(0);
		expect(copiesIn(first.messages, `- ${DEPLOY.name}: ${DEPLOY.description}`)).toBe(1);
	}, 30_000);

	// A context file added while no process ran is a section the stored prompt does not hold: one notice gives it as
	// new, with its text, whether the stored prompt is kept (a restore, which holds no setting) or released with its
	// bytes kept (a set-back release at the first prompt, before the process told anything).
	it("R4: a context file added while no process ran gives one added notice with its text, at a restore and after a set-back release", async () => {
		const restoreDir = TempDir.createSync("@pi-restored-prompt-skill-notice-");
		cleanups.push(() => restoreDir.remove());
		await Bun.write(restoreDir.join("models.yml"), gatewayModelsYml());
		const fileOf = (dir: TempDir) => ({ path: dir.join("AGENTS.md"), content: "Build with make." });
		const liveRestore = await runProcess(restoreDir, undefined, [], async session => {
			await session.prompt("First.");
		});
		const restored = await runProcess(
			restoreDir,
			liveRestore.sessionFile,
			[],
			async session => {
				await session.prompt("After the restart.");
			},
			{ contextFiles: [fileOf(restoreDir)] },
		);
		const setBackDir = TempDir.createSync("@pi-restored-prompt-skill-notice-");
		cleanups.push(() => setBackDir.remove());
		await Bun.write(setBackDir.join("models.yml"), gatewayModelsYml());
		const overlay = setBackDir.join("overlay.yml");
		const liveSetBack = await holdPersonalityThenSetBack(setBackDir, overlay);
		const released = await resumeAtSetBackRelease(setBackDir, overlay, liveSetBack, [], [fileOf(setBackDir)]);
		// Precondition: the set-back release ran at the first prompt and kept the stored bytes.
		expect(released.withheld[0]).toBeDefined();
		expect(released.withheld[1]).toBeUndefined();

		for (const [dir, live, resumed] of [
			[restoreDir, liveRestore, restored],
			[setBackDir, liveSetBack, released],
		] as const) {
			const last = live.requests.at(-1);
			const [first] = resumed.requests;
			if (!last || !first) throw new Error("Expected both processes' requests");
			// The stored prompt went out, continuing the transcript's last request, and holds no such file.
			expect(resumed.promptDigest).toBe(live.promptDigest);
			expect(firstPromptDifference(last, first)).toBeUndefined();
			expect(copiesIn(first.system, "Build with make.")).toBe(0);
			const notices = instructionSectionNotices(first);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain(`context file \`<file path="${dir.join("AGENTS.md")}">\``);
			expect(notices[0]).toContain("a new section of your system prompt");
			expect(notices[0]).toContain("Build with make.");
		}
	}, 60_000);
});
