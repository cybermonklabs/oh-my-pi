/**
 * The session file stores each prompt a prefix-bound model was sent with together with the settings its build read,
 * so a resumed process that sends it again names, for a change it holds, the value that prompt was built with, in the
 * hidden settings notice and in the session's records of the hold, not the value this process started with. A stored
 * prompt recorded without them behaves as before, and a credential is stored by its id alone. It stores the digest of
 * the operator's prompt inputs but the appended text too; a prompt recorded without it is sent again only under
 * unchanged operator inputs. A prompt recorded without the digest of the memory it embeds is not sent again.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	createInMemoryAuthStorage,
	personalityOverlay,
	RELOAD_CALLS,
	reloadOverlay,
	setClock,
} from "./helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	instructionSectionNotices,
	type MessagesRequest,
	mockGatewayFetch,
	mockHindsightGatewayFetch,
	textOf,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

const MINUTE_MS = 60_000;

/** The custom entries of `customType` a session file holds, by their data. */
function customEntries(sessionFile: string, customType: string): Record<string, unknown>[] {
	const entries = Bun.JSONL.parse(fs.readFileSync(sessionFile, "utf8")) as Record<string, unknown>[];
	return entries.flatMap(entry =>
		entry.type === "custom" && entry.customType === customType ? [entry.data as Record<string, unknown>] : [],
	);
}

/**
 * Rewrites the session file as a release before `field` was stored writes it: its stored prompts (`system-prompt`
 * records) carry no `field`.
 */
function withoutStoredPromptField(sessionFile: string, field: string): void {
	const lines = Bun.JSONL.parse(fs.readFileSync(sessionFile, "utf8")) as Record<string, unknown>[];
	for (const entry of lines) {
		if (entry.type === "custom" && entry.customType === "system-prompt") {
			delete (entry.data as Record<string, unknown>)[field];
		}
	}
	fs.writeFileSync(sessionFile, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

/** The value of `field` in each prompt the session file stores (`system-prompt` records). */
function storedPromptField(sessionFile: string, field: string): unknown[] {
	return customEntries(sessionFile, "system-prompt").map(data => data[field]);
}

describe("a resumed process that keeps the stored prompt and holds a change", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One process on the session file (a new session without one), its settings loaded from an overlay with
	 * `personality`, and `appendSystemPrompt` as the operator's appended prompt: runs `steps`, then exits.
	 */
	async function runProcess(
		dir: TempDir,
		personality: string,
		sessionFile: string | undefined,
		steps: (session: AgentSession, settings: Settings, overlay: string) => Promise<void>,
		appendSystemPrompt?: string,
	): Promise<{ requests: MessagesRequest[]; sessionFile: string; promptDigest: unknown }> {
		const overlay = dir.join("overlay.yml");
		await Bun.write(overlay, personalityOverlay(personality));
		const settings = await Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.path(), configFiles: [overlay] });
		const { requests, restore } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model,
			toolNames: ["read"],
			appendSystemPrompt,
			contextFiles: [],
			skills: [],
		});
		try {
			await steps(session, settings, overlay);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			// The newest `system-prompt-digest` record: the prompt the process's last reply was produced under.
			const newest = sessionManager
				.getBranchView()
				.findLast(entry => entry.type === "custom" && entry.customType === "system-prompt-digest");
			return { requests, sessionFile: file, promptDigest: newest?.type === "custom" ? newest.data : undefined };
		} finally {
			await session.dispose();
			authStorage.close();
			restore();
		}
	}

	/**
	 * The prompt is built under `default`; the configuration moves to `pragmatic` while no process runs; the resumed
	 * process keeps the stored prompt, and a configuration sync moves `personality` to `friendly`. `prepare` may edit
	 * the session file between the processes. Returns what the resumed request told and the hold's settings records.
	 */
	async function setForward(prepare: (sessionFile: string) => void): Promise<{ told: string; held: unknown[] }> {
		using dir = TempDir.createSync("@pi-restored-prompt-built-values-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(dir, "default", undefined, async session => {
			await session.prompt("first");
		});
		prepare(live.sessionFile);
		const resumed = await runProcess(dir, "pragmatic", live.sessionFile, async (session, settings, overlay) => {
			await reloadOverlay({ session, settings, overlay }, personalityOverlay("friendly"), RELOAD_CALLS);
			await session.prompt("second");
		});
		const [first] = live.requests;
		const [second] = resumed.requests;
		if (!first || !second) throw new Error("Expected the two processes' requests");
		// Precondition: the resumed request sends the stored prompt, built under `default`.
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		return {
			told: textOf(second.messages.slice(first.messages.length)),
			held: customEntries(resumed.sessionFile, "system-prompt-held-settings").flatMap(data =>
				Array.isArray(data.settings) ? data.settings : [],
			),
		};
	}

	it("names the value the stored prompt was built with, in the notice and the records", async () => {
		const { told, held } = await setForward(() => {});
		expect(told).toContain('`personality`: `"default"` → `"friendly"`');
		expect(told).not.toContain('`"pragmatic"`');
		expect(held).toContainEqual({ id: "personality", value: "default" });
		expect(JSON.stringify(held)).not.toContain("pragmatic");
	}, 60_000);

	it("names the value this process started with when the stored prompt has no record of its reads", async () => {
		const { told, held } = await setForward(sessionFile => withoutStoredPromptField(sessionFile, "settingsRead"));
		expect(told).toContain('`personality`: `"pragmatic"` → `"friendly"`');
		expect(held).toContainEqual({ id: "personality", value: "pragmatic" });
	}, 60_000);

	// A stored prompt recorded without its build's reads cannot show that no setting changed since (here `personality`,
	// which moved while no process ran): what it withholds is not told in full, so it goes out five minutes after the
	// restore at the latest, however warm calls keep the entry.
	it("sends this process's own build five minutes after the restore when the stored prompt has no record of its reads", async () => {
		using dir = TempDir.createSync("@pi-restored-prompt-built-values-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(dir, "default", undefined, async session => {
			await session.prompt("first");
		});
		withoutStoredPromptField(live.sessionFile, "settingsRead");
		// Precondition: the session stores one prompt, recorded without its build's reads.
		expect(storedPromptField(live.sessionFile, "settingsRead")).toEqual([undefined]);
		// What a process started on the moved setting sends.
		const fresh = await runProcess(dir, "pragmatic", undefined, async session => {
			await session.prompt("a fresh session");
		});
		// A call every minute keeps the one-hour entry warm; no setting changes while the process runs.
		setClock(0);
		const resumed = await runProcess(dir, "pragmatic", live.sessionFile, async session => {
			for (let minute = 0; minute <= 5; minute++) {
				setClock(minute * MINUTE_MS);
				await session.prompt(`a call at minute ${minute}`);
			}
		});

		const stored = withoutCacheControl(live.requests[0]?.system);
		const moved = withoutCacheControl(fresh.requests[0]?.system);
		// Precondition: the moved setting moves the prompt.
		expect(moved).not.toBe(stored);
		const sent = resumed.requests.map(request => withoutCacheControl(request.system));
		expect(sent.slice(0, 5)).toEqual(Array<string>(5).fill(stored));
		expect(sent[5]).toBe(moved);
		// The hold the restore recorded is bounded: it carries no told-in-full mark.
		expect(customEntries(resumed.sessionFile, "system-prompt-hold")).toEqual([
			{ digest: live.promptDigest, since: expect.any(Number) },
		]);
	}, 60_000);

	// A `system-prompt` record written before the frame digest was stored names only the digest of every operator
	// input: a resumed process can tell from it that none changed, but not that only the appended text did.
	describe("a stored prompt recorded without its operator frame digest", () => {
		const ROLE = "You review the parser changes of this repository.";

		it("is not sent again when the appended text changed", async () => {
			using dir = TempDir.createSync("@pi-restored-prompt-built-values-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const live = await runProcess(
				dir,
				"default",
				undefined,
				async session => {
					await session.prompt("first");
				},
				ROLE,
			);
			withoutStoredPromptField(live.sessionFile, "operatorFrameDigest");
			// Precondition: the session stores one prompt, recorded without its frame digest.
			expect(storedPromptField(live.sessionFile, "operatorFrameDigest")).toEqual([undefined]);
			const newRole = "You write the lexer of this repository.";
			const resumed = await runProcess(
				dir,
				"default",
				live.sessionFile,
				async session => {
					await session.prompt("second");
				},
				newRole,
			);

			const [first] = resumed.requests;
			if (!first) throw new Error("Expected the resumed process's request");
			const system = withoutCacheControl(first.system);
			expect(system).toContain(newRole);
			expect(system).not.toContain(ROLE);
			expect(resumed.promptDigest).not.toBe(live.promptDigest);
			expect(instructionSectionNotices(first)).toEqual([]);
		}, 60_000);

		it("is sent again when the operator inputs are unchanged", async () => {
			using dir = TempDir.createSync("@pi-restored-prompt-built-values-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const live = await runProcess(
				dir,
				"default",
				undefined,
				async session => {
					await session.prompt("first");
				},
				ROLE,
			);
			withoutStoredPromptField(live.sessionFile, "operatorFrameDigest");
			expect(storedPromptField(live.sessionFile, "operatorFrameDigest")).toEqual([undefined]);
			// The configuration moved `personality` while no process ran: this process's own build differs.
			const resumed = await runProcess(
				dir,
				"pragmatic",
				live.sessionFile,
				async session => {
					await session.prompt("second");
				},
				ROLE,
			);

			const [first] = resumed.requests;
			if (!first) throw new Error("Expected the resumed process's request");
			expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(live.requests[0]?.system));
			// The restore ran: the resumed reply was produced under the digest the transcript recorded.
			expect(resumed.promptDigest).toBe(live.promptDigest);
		}, 60_000);
	});

	// Failure mode: a resumed process sends a stored prompt whose record names no memory digest (a record written
	// before the digest was stored), so the memory it embeds may be memory this process no longer publishes.
	it("does not send again a stored prompt recorded without its memory digest", async () => {
		using dir = TempDir.createSync("@pi-restored-prompt-built-values-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(dir, "default", undefined, async session => {
			await session.prompt("first");
		});
		// Precondition: the stored prompt names the memory it embeds; the rewrite removes that.
		expect(storedPromptField(live.sessionFile, "memoryDigest")).toEqual([expect.any(String)]);
		withoutStoredPromptField(live.sessionFile, "memoryDigest");
		// The configuration moved `personality` while no process ran: this process's own build differs.
		const resumed = await runProcess(dir, "pragmatic", live.sessionFile, async session => {
			await session.prompt("second");
		});

		const [first] = resumed.requests;
		if (!first) throw new Error("Expected the resumed process's request");
		// "is sent again when the operator inputs are unchanged" above is the control: with the digest, it restores.
		expect(withoutCacheControl(first.system)).not.toBe(withoutCacheControl(live.requests[0]?.system));
		expect(resumed.promptDigest).not.toBe(live.promptDigest);
	}, 60_000);
});

describe("the stored prompt's record of its build's reads", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("names a credential the build read by its id alone", async () => {
		using dir = TempDir.createSync("@pi-stored-prompt-credential-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const token = "hs-token-7f3e9c1d2b";
		const overlay = dir.join("memory.yml");
		await Bun.write(
			overlay,
			`providers:\n  cacheRetention: long\nmemory:\n  backend: hindsight\nhindsight:\n  apiUrl: http://127.0.0.1:1\n  apiToken: ${token}\n  bankId: fleet-bank\n  mentalModelsEnabled: false\n`,
		);
		const settings = await Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.path(), configFiles: [overlay] });
		mockHindsightGatewayFetch([]);
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			await session.settleMemoryBackend();
			await session.prompt("first");
		} finally {
			await session.dispose();
			authStorage.close();
		}
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session");

		const [stored] = customEntries(sessionFile, "system-prompt");
		if (!stored) throw new Error("Expected a stored prompt");
		// The build read the credential, and its record names it by id alone.
		expect(stored.settingsRead).toContainEqual({ id: "hindsight.apiToken" });
		expect(fs.readFileSync(sessionFile, "utf8")).not.toContain(token);
	}, 60_000);
});
