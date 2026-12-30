import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { answer, gatewayModelsYml, gatewaySessionOptions, mockGatewayFetch } from "../helpers/anthropic-gateway";

/**
 * A stored session in which the provider refused five turns after each had begun a tool call. A refused turn is not
 * stored; the placeholder of its call is, with the provider's refusal quoted in its text. The quote is replaced by this
 * stand-in: the real text gets a request refused.
 */
const STUCK_SESSION = path.join(import.meta.dir, "../fixtures/refusal-orphans/stuck-session.jsonl");
const REFUSAL = "STANDIN-REFUSAL-TEXT";

it("never sends the refusal a stored placeholder quotes, nor a note for its call that never ran", async () => {
	using dir = TempDir.createSync("@refused-turn-placeholders-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const file = dir.join("sessions", "stuck.jsonl");
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.copyFile(STUCK_SESSION, file);
	expect(await Bun.file(file).text()).toContain(REFUSAL);

	const authStorage = createInMemoryAuthStorage();
	const { requests, restore } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: await SessionManager.open(file),
			authStorage,
			modelRegistry,
			model: modelRegistry.find("anthropic", "claude-opus-5-5"),
			settings: Settings.isolated({
				"retry.enabled": false,
				"compaction.enabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
			}),
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("Next prompt");
			await session.waitForIdle();
			expect(requests).toHaveLength(1);
			await session.runEphemeralTurn({ promptText: "Side question" });
			expect(requests).toHaveLength(2);
			await session.compact();
			expect(requests.length).toBeGreaterThan(2);
		} finally {
			await session.dispose();
		}
		const sent = requests.map(request => JSON.stringify(request));
		expect(sent.filter(body => body.includes(REFUSAL))).toEqual([]);
		expect(sent.filter(body => body.includes("<stale-tool-result"))).toEqual([]);
	} finally {
		restore();
		authStorage.close();
	}
}, 60_000);
