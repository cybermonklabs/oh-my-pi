/**
 * A resumed transcript starts from the prompt its newest reply was sent with while its cache entry is warm, and a
 * settings change the earlier process held waits on that prompt's notices. Under Hindsight with mental models on, the
 * resumed process installs its Hindsight state after its own startup build and loads the bank's mental models in the
 * background; the load rebuilds the system prompt when it finishes. That rebuild renders the startup build with the
 * mental models the stored prompt carries already: it must not send the held change in place of the stored prompt.
 * An open of the file as it stands, with the stored resume records of its compactions, and an open of the same file
 * without them must also match hook-visible prompts, contexts and provider requests when the load finishes before
 * prompt restoration, with warm or expired cache entries.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionContext, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { systemPromptDigest } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptRecordsReducer } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, noticeDeadline, RELOAD_CALLS, reloadOverlay } from "./helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	firstPromptDifference,
	GATEWAY,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	textOf,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";
import { asGlobalFetch } from "./helpers/fetch-mock";
import {
	assistant,
	deterministic,
	FIXED_NOW,
	REOPEN_IDS,
	user,
	withoutResumeRecords,
} from "./session/resume-tail-fixture";

/** The Hindsight server the settings name; the `fetch` spy answers it, so no request leaves the process. */
const HINDSIGHT_URL = "http://127.0.0.1:1";

/** The one mental model the bank holds; a load renders it into the system prompt. */
const MENTAL_MODEL = "Deploys of bank alpha go out from host alpha-7.";

/**
 * A `--config` overlay a configuration sync rewrites under a running session: one-hour cache entries, Hindsight on one
 * shared bank with mental models loaded at start and no recall, retain or seeding, and `personality`.
 */
function overlayWith(personality: "default" | "pragmatic"): string {
	return `providers:\n  cacheRetention: long\nmemory:\n  backend: hindsight\nhindsight:\n  apiUrl: ${HINDSIGHT_URL}\n  bankId: alpha\n  scoping: global\n  autoRecall: false\n  autoRetain: false\n  mentalModelsEnabled: true\n  mentalModelAutoSeed: false\npersonality: ${personality}\n`;
}

interface PromptObservations {
	starts: { prompt: string[]; base: string[]; cacheKey: string | undefined }[];
	contexts: string[];
	cacheKey(): string | undefined;
}

const promptObservers = new WeakMap<ExtensionContext["sessionManager"], PromptObservations>();

/** Read the complete prompts at the real hooks without reading transcript history or changing the request. */
const observePrompts: ExtensionFactory = pi => {
	pi.on("before_agent_start", (event, ctx) => {
		const observer = promptObservers.get(ctx.sessionManager);
		observer?.starts.push({
			prompt: [...event.systemPrompt],
			base: [...ctx.getSystemPrompt()],
			cacheKey: observer.cacheKey(),
		});
	});
	pi.on("context", (event, ctx) => {
		promptObservers.get(ctx.sessionManager)?.contexts.push(JSON.stringify(event.messages));
	});
};

describe("a held settings change across a restart, under Hindsight with mental models", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One process on the session file (a new session without one), its settings loaded from `overlay`: lets the
	 * Hindsight state load its mental models, runs `steps` on the session, then exits. Returns the requests and the
	 * session file.
	 */
	async function runProcess(
		dir: TempDir,
		overlay: string,
		sessionFile: string | undefined,
		steps: (session: AgentSession, settings: Settings, overlayPath: string) => Promise<void>,
		inputs: Partial<CreateAgentSessionOptions> = {},
		controls: { constructed?: (session: AgentSession) => void; replyBase?: number } = {},
	): Promise<{ requests: MessagesRequest[]; sessionFile: string }> {
		const overlayPath = dir.join("overlay.yml");
		await Bun.write(overlayPath, overlay);
		const settings = await Settings.loadIsolated({
			cwd: dir.path(),
			agentDir: dir.path(),
			configFiles: [overlayPath],
		});
		const requests: MessagesRequest[] = [];
		const mentalModelsReady = Promise.withResolvers<void>();
		const mentalModelsRequested = Promise.withResolvers<void>();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = new URL(String(input));
				if (url.href === `${GATEWAY}/v1/messages`) {
					requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
					return answer((controls.replyBase ?? 0) + requests.length, { cacheWriteTokens: 100 });
				}
				if (url.origin !== HINDSIGHT_URL) throw new Error(`Unexpected request to ${url.href}`);
				const method = init?.method ?? "GET";
				const bank = /^\/v1\/default\/banks\/([^/]+)(\/mental-models)?$/.exec(url.pathname);
				if (!bank) throw new Error(`Unexpected Hindsight call ${method} ${url.pathname}`);
				const bankId = decodeURIComponent(bank[1]);
				if (method === "PUT" && !bank[2]) return Response.json({ bank_id: bankId });
				if (method === "GET" && bank[2]) {
					mentalModelsRequested.resolve();
					await mentalModelsReady.promise;
					return Response.json({
						items: [{ id: "deploys", bank_id: bankId, name: "Deploys", content: MENTAL_MODEL }],
					});
				}
				throw new Error(`Unexpected Hindsight call ${method} ${url.pathname}`);
			}),
		);
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager =
			inputs.sessionManager ??
			(sessionFile
				? await SessionManager.open(sessionFile)
				: SessionManager.create(dir.path(), dir.join("sessions")));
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
			...inputs,
		});
		// Keep duration and ttft present and deterministic at zero; compare every context field unchanged.
		const monotonic = vi.spyOn(performance, "now").mockReturnValue(1_000);
		try {
			controls.constructed?.(session);
			// SDK startup runs in the background; settleMemoryBackend only drains settings transitions.
			await mentalModelsRequested.promise;
			mentalModelsReady.resolve();
			await session.settleMemoryBackend();
			const mentalModelsLoad = session.getHindsightSessionState()?.mentalModelsLoadPromise;
			if (!mentalModelsLoad) throw new Error("Expected Hindsight's startup mental-model load");
			await mentalModelsLoad;
			await steps(session, settings, overlayPath);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { requests, sessionFile: file };
		} finally {
			mentalModelsReady.resolve();
			await session.dispose();
			authStorage.close();
			fetchSpy.mockRestore();
			monotonic.mockRestore();
		}
	}

	it("sends the stored prompt again after the restart, with the mental models it carries", async () => {
		using dir = TempDir.createSync("@pi-settings-hold-restart-mental-models-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());

		// The first process answers once, holds a personality change and tells the model of it at its second request,
		// then exits with the change still held.
		const live = await runProcess(dir, overlayWith("default"), undefined, async (session, settings, overlay) => {
			await session.prompt("first");
			await reloadOverlay({ session, settings, overlay }, overlayWith("pragmatic"), RELOAD_CALLS);
			await session.prompt("second");
		});
		// The session is resumed at once, its cache entry warm, on the settings the first process ended with.
		const resumed = await runProcess(dir, overlayWith("pragmatic"), live.sessionFile, async session => {
			await session.prompt("third");
		});

		const [first, second] = live.requests;
		const [third] = resumed.requests;
		if (!first || !second || !third) throw new Error("Expected the two processes' requests");
		// Preconditions: the prompt was bound with the bank's mental model; the personality change was held and its
		// notice went out with the second request; the resumed process renders the mental model too.
		expect(withoutCacheControl(first.system)).toContain(MENTAL_MODEL);
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		expect(textOf(second.messages.slice(first.messages.length))).toContain("`personality`");
		expect(withoutCacheControl(third.system)).toContain(MENTAL_MODEL);

		// The resumed request continues the transcript's cached prompt, as it does with mental models off.
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(first.system));
	}, 60_000);

	/** Store S before the cut, warm it after compaction, then hold default → pragmatic on that warm prefix. */
	async function seedCompactedHeldPrompt(dir: TempDir) {
		const reset = deterministic();
		try {
			const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
				suppressBreadcrumb: true,
				providerPromptCacheKey: "held-rebuild-parent-prefix",
			});
			let stored: { digest: string; blocks: string[] } | undefined;
			const live = await runProcess(
				dir,
				overlayWith("default"),
				undefined,
				async (session, settings, overlay) => {
					await session.prompt("first");
					stored = { digest: systemPromptDigest(session.baseSystemPrompt), blocks: [...session.baseSystemPrompt] };
					// Leave S before the compaction's cut and outside the kept context.
					const body = "x".repeat(4096);
					for (let index = 0; index < 160; index++) {
						manager.appendMessage(user(`old question ${index} ${body}`));
						manager.appendMessage(assistant(`old answer ${index} ${body}`, "anthropic"));
					}
					const keep = manager.appendMessage(user("keep this request"));
					manager.appendCompaction("summary of the earlier turns", undefined, keep, 1000);
					session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
					await session.prompt("warm the compacted prefix");
					await reloadOverlay({ session, settings, overlay }, overlayWith("pragmatic"), RELOAD_CALLS);
					await session.prompt("tell the held personality change");
				},
				{
					sessionManager: manager,
					extensions: [observePrompts],
					providerPromptCacheKey: manager.getHeader()?.providerPromptCacheKey,
				},
			);
			const [first, compacted, held] = live.requests;
			if (!stored || !first || !compacted || !held) throw new Error("Expected the seeded held prompt and requests");
			expect(withoutCacheControl(first.system)).toContain(MENTAL_MODEL);
			expect(withoutCacheControl(compacted.system)).toBe(withoutCacheControl(first.system));
			expect(withoutCacheControl(held.system)).toBe(withoutCacheControl(first.system));
			expect(textOf(held.messages.slice(compacted.messages.length))).toContain(
				'`personality`: `"default"` → `"pragmatic"`',
			);
			const deadline = noticeDeadline(textOf(held.messages));
			expect(deadline).toBe(FIXED_NOW + 5 * 60_000);
			return {
				...stored,
				file: live.sessionFile,
				bytes: await Bun.file(live.sessionFile).bytes(),
				warm: held,
				deadline,
				cacheKey: manager.getHeader()?.providerPromptCacheKey,
			};
		} finally {
			reset();
		}
	}

	for (const cache of ["warm", "expired"] as const) {
		/**
		 * The mental-model load finishes before prompt restoration. Every open reads the whole session (INFRA-9191),
		 * so the resume records the compactions of this file carry must change nothing: the run on the file as it
		 * stands and the run on the same file with those records stripped must match.
		 */
		it(`matches hooks and cached requests with and without the resume records (${cache} cache)`, async () => {
			using dir = TempDir.createSync(`@pi-settings-hold-records-mental-models-${cache}-`);
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const seed = await seedCompactedHeldPrompt(dir);
			const outcomes: { starts: PromptObservations["starts"]; contexts: string[]; requests: string[] }[] = [];
			for (const records of [false, true]) {
				const reset = deterministic(REOPEN_IDS);
				try {
					if (cache === "expired") setSystemTime(new Date(FIXED_NOW + 60 * 60_000 + 1));
					await Bun.write(seed.file, records ? seed.bytes : withoutResumeRecords(seed.bytes));
					const storage = new FileSessionStorage();
					const manager = await SessionManager.open(seed.file, dir.path(), storage, { suppressBreadcrumb: true });
					// Production reads the whole transcript either way: no record chooses where the open starts reading,
					// though the reducers may still fold from a state a record saved (SessionManager.readReducer).
					expect(manager.isHistoryLoaded()).toBe(true);
					const line = manager.readReducer(promptRecordsReducer, { record: seed.digest }).storedPromptRecord?.line;
					if (!line) throw new Error("Expected S's pre-cut physical prompt range");
					const ranges = vi.spyOn(storage, "readBytesRange");
					const chunks = vi.spyOn(storage, "readChunks");
					const whole = vi.spyOn(storage, "readText");
					const loads = vi.spyOn(manager, "loadHistory");
					let initialBase: string[] | undefined;
					const observations: PromptObservations = { starts: [], contexts: [], cacheKey: () => undefined };
					const resumed = await runProcess(
						dir,
						overlayWith("pragmatic"),
						seed.file,
						async session => {
							const constructedBase = initialBase;
							if (!constructedBase)
								throw new Error("Expected the constructed prompt before the mental-model load");
							const state = session.getHindsightSessionState();
							if (!state) throw new Error("Expected the real Hindsight backend");
							// LoadedAt is published after the load's awaited refresh, not merely after the bank replies.
							expect(state.mentalModelsLoadedAt).toBe(Date.now());
							expect(state.mentalModelsSnippet).toContain(MENTAL_MODEL);
							expect(ranges).not.toHaveBeenCalled();
							expect(chunks).not.toHaveBeenCalled();
							expect(whole).not.toHaveBeenCalled();
							expect(loads).not.toHaveBeenCalled();
							if (cache === "warm") expect(session.baseSystemPrompt).toEqual(constructedBase);
							await session.prompt("first resumed request");
							// The open holds S's entry already: no reader goes back to its line in the file.
							expect(ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([]);
							if (cache === "warm") {
								expect(session.baseSystemPrompt).toEqual(seed.blocks);
								expect(session.agent.promptCacheKey).toBe(seed.cacheKey);
								setSystemTime(new Date(seed.deadline - 1));
								await session.prompt("just before the original hold deadline");
								expect(session.baseSystemPrompt).toEqual(seed.blocks);
								setSystemTime(new Date(seed.deadline));
								await session.prompt("at the original hold deadline");
							}
							expect(session.baseSystemPrompt).not.toEqual(seed.blocks);
							expect(session.baseSystemPrompt.join("\n")).toContain(MENTAL_MODEL);
							expect(session.agent.promptCacheKey).toBeUndefined();
							await session.applyPendingPrompt("stored prompt later boundary");
							expect(ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([]);
							expect(chunks).not.toHaveBeenCalled();
							expect(whole).not.toHaveBeenCalled();
							expect(loads).not.toHaveBeenCalled();
							expect(manager.isHistoryLoaded()).toBe(true);
						},
						{
							sessionManager: manager,
							extensions: [observePrompts],
							providerPromptCacheKey: seed.cacheKey,
							providerPromptCacheKeySource: "fork",
						},
						{
							// A fixed clock must not make a new reply equal a pre-cut reply with the same text and time.
							replyBase: 1000,
							constructed: session => {
								initialBase = [...session.baseSystemPrompt];
								if (cache === "warm") expect(initialBase).toEqual(seed.blocks);
								else expect(initialBase.join("\n")).not.toContain(MENTAL_MODEL);
								const hookManager = session.extensionRunner?.createContext().sessionManager;
								if (!hookManager) throw new Error("Expected the real prompt observer extension");
								observations.cacheKey = () => session.agent.promptCacheKey;
								promptObservers.set(hookManager, observations);
								expect(ranges).not.toHaveBeenCalled();
								expect(chunks).not.toHaveBeenCalled();
								expect(whole).not.toHaveBeenCalled();
								expect(loads).not.toHaveBeenCalled();
							},
						},
					);
					const first = resumed.requests[0];
					if (!first) throw new Error("Expected the first resumed provider request");
					if (cache === "warm") {
						expect(continuesCachedPrompt(seed.warm, first), firstPromptDifference(seed.warm, first)).toBe(true);
						expect(observations.starts[0]?.prompt).toEqual(seed.blocks);
						expect(observations.starts[0]?.cacheKey).toBe(seed.cacheKey);
					} else {
						expect(continuesCachedPrompt(seed.warm, first)).toBe(false);
						expect(withoutCacheControl(first.system)).not.toBe(withoutCacheControl(seed.warm.system));
						expect(observations.starts[0]?.cacheKey).toBeUndefined();
					}
					expect(observations.starts).toHaveLength(cache === "warm" ? 3 : 1);
					expect(observations.contexts).toHaveLength(resumed.requests.length);
					outcomes.push({
						starts: observations.starts,
						contexts: observations.contexts,
						requests: resumed.requests.map(request => withoutCacheControl(request)),
					});
				} finally {
					reset();
				}
			}
			// The run without the stored resume records and the run with them: complete hook-visible
			// prompts/contexts and complete first-and-later wire requests, not selected snippets.
			expect(outcomes[1]).toEqual(outcomes[0]);
		}, 120_000);
	}
});
