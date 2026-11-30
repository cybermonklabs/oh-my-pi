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
import { createInMemoryAuthStorage, setClock } from "./helpers/agent-session-setup";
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

	/** One process on the session file (a new session without one) with `skills` loaded. */
	async function runProcess(
		tempDir: TempDir,
		sessionFile: string | undefined,
		skills: Skill[],
		steps: (session: AgentSession) => Promise<void>,
	): Promise<{ requests: MessagesRequest[]; sessionFile: string; promptDigest: unknown }> {
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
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
			settings: Settings.isolated({ "providers.cacheRetention": "long", "compaction.enabled": false }),
			model,
			// `read` serves `skill://`, so the prompt lists the skills.
			toolNames: ["read"],
			contextFiles: [],
			skills,
		});
		try {
			await steps(session);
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
});
