import { expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import * as requestDebug from "@oh-my-pi/pi-ai/utils/request-debug";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry, createAgentSession, Settings } from "@oh-my-pi/pi-coding-agent/sdk";
import { UserSecretStore } from "@oh-my-pi/pi-coding-agent/secrets";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { type AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { captureInputLifetime, runWithExtensionInput } from "@oh-my-pi/pi-coding-agent/session/input-lifetime";
import { ModelRouter, type RouteCandidate, type RouteRequest } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { SYSTEM_PROMPT_REPLACED_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/system-prompt-replacement";
import { logger, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const MODEL = "claude-opus-5-5";

// The local Anthropic endpoint answers a complete turn. Retain only safe observations in each test.
function gateway(observe: (body: string) => void) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages") {
				return new Response("Unknown fixture route", { status: 404 });
			}
			observe(await request.text());
			const events = [
				{
					type: "message_start",
					message: {
						id: "msg_admission_probe",
						type: "message",
						role: "assistant",
						content: [],
						model: MODEL,
						stop_reason: null,
						stop_sequence: null,
						usage: {
							input_tokens: 10,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Admission fixture reply" } },
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 3 },
				},
				{ type: "message_stop" },
			];
			return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
}

async function createSdk(
	dir: TempDir,
	manager: SessionManager,
	origin: string,
	authStorage: AuthStorage,
	extensions: ExtensionFactory[] = [],
	providerSessionId?: string,
	// A second model of the provider, set as the fixture model's fallback chain.
	fallback?: string,
	settings: Readonly<Record<string, unknown>> = {},
): Promise<AgentSession> {
	const modelsPath = dir.join("models.yml");
	const fallbackRow = fallback
		? `\n      - {id: ${fallback}, name: Fallback Fixture, reasoning: true, input: [text], contextWindow: 200000, maxTokens: 16384}`
		: "";
	await Bun.write(
		modelsPath,
		`providers:
  anthropic:
    baseUrl: ${origin}
    api: anthropic-messages
    auth: apiKey
    apiKey: local-admission-fixture
    models:
      - {id: ${MODEL}, name: Admission Fixture, reasoning: true, input: [text], contextWindow: 200000, maxTokens: 16384}${fallbackRow}
`,
	);
	const modelRegistry = new ModelRegistry(authStorage, modelsPath);
	const model = modelRegistry.find("anthropic", MODEL);
	if (!model) throw new Error("Expected the local fixture model");
	const { session } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		disableExtensionDiscovery: true,
		enableLsp: false,
		enableMCP: false,
		skipPythonPreflight: true,
		agentRegistry: new AgentRegistry(),
		sessionManager: manager,
		providerSessionId,
		authStorage,
		modelRegistry,
		model,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"providers.cacheWarming": "off",
			"secrets.enabled": "auto",
			...(fallback
				? {
						"retry.modelFallback": true,
						"retry.fallbackChains": { [`anthropic/${MODEL}`]: [`anthropic/${fallback}`] },
					}
				: {}),
			...settings,
		}),
		contextFiles: [],
		skills: [],
		extensions,
	});
	return session;
}

function selectedFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a durable journal");
	return file;
}

// The exact parent predates journal identity objects. Both versions expose the durable ID and path.
function selectedIdentity(manager: SessionManager): object | undefined {
	return (manager as SessionManager & { getJournalIdentity?: () => object }).getJournalIdentity?.();
}

async function seedJournal(cwd: string, sessions: string, user: string): Promise<{ file: string; id: string }> {
	const holder = SessionManager.create(cwd, sessions, new FileSessionStorage());
	try {
		holder.appendMessage({ role: "user", content: user, timestamp: Date.now() });
		holder.appendMessage({ ...createAssistantMessage("Earlier fixture answer"), model: MODEL });
		await holder.ensureOnDisk();
		return { file: selectedFile(holder), id: holder.getSessionId() };
	} finally {
		await holder.close();
	}
}

function userRows(entries: readonly SessionEntry[]): UserMessage[] {
	return entries.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []));
}

function diskUserRows(text: string): UserMessage[] {
	return userRows(Bun.JSONL.parse(text) as SessionEntry[]);
}

async function reached(gate: Promise<void>, task: Promise<unknown>, label: string): Promise<void> {
	await withTimeout(
		Promise.race([
			gate,
			task.then(() => {
				throw new Error(`Task settled before ${label}`);
			}),
		]),
		5_000,
		label,
	);
}

async function settle(session: AgentSession, manager: SessionManager): Promise<void> {
	await session.waitForIdle();
	await session.settleInFlightMessagePersistence();
	await manager.flush();
}

for (const { moveOff, providerSessionId, followUp } of [
	{ moveOff: false, providerSessionId: undefined, followUp: false },
	{ moveOff: true, providerSessionId: undefined, followUp: false },
	{ moveOff: false, providerSessionId: "fixture-pinned-provider", followUp: false },
	{ moveOff: true, providerSessionId: "fixture-pinned-provider", followUp: false },
	{ moveOff: false, providerSessionId: "fixture-pinned-provider", followUp: true },
	{ moveOff: true, providerSessionId: "fixture-pinned-provider", followUp: true },
]) {
	it(`review 5: unbound saved-secret ${followUp ? "follow-up" : "prompt"} survives ${moveOff ? "journal move-off" : "an unchanged journal"} with ${providerSessionId ? "a pinned" : "the default"} provider identity`, async () => {
		using dir = TempDir.createSync("@pi-admission-secret-");
		const fixtureValue = `synthetic-admission-${randomUUID()}`;
		const requests: { prompt: boolean; originalHistory: boolean; replacedHistory: boolean; valueLeaked: boolean }[] =
			[];
		using server = gateway(body =>
			requests.push({
				prompt: body.includes("Open the saved ledger credential"),
				originalHistory: body.includes("Original secret-probe history"),
				replacedHistory: body.includes("Unrelated replacement history"),
				valueLeaked: body.includes(fixtureValue),
			}),
		);
		const sessions = dir.join("sessions");
		const original = await seedJournal(dir.path(), sessions, "Original secret-probe history");
		const foreign = await seedJournal(dir.path(), sessions, "Unrelated replacement history");
		const cipher = new CredentialCipher(Buffer.alloc(32, 7));
		const openVault = UserSecretStore.open.bind(UserSecretStore);
		const seed = await openVault(dir.path(), { cipher });
		try {
			seed.set("admission-saved", fixtureValue);
		} finally {
			seed.close();
		}
		const manager = await SessionManager.open(original.file, sessions, new FileSessionStorage());
		const auth = createInMemoryAuthStorage();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const notices: string[] = [];
		const unsubscribe = manager.onPersistenceNotice(notice => notices.push(notice.reason));
		let session: AgentSession | undefined;
		let running: Promise<boolean | string> | undefined;
		let restoreVault: (() => void) | undefined;
		try {
			session = await createSdk(dir, manager, server.url.origin, auth, [], providerSessionId);
			const originalIdentity = selectedIdentity(manager);
			expect(selectedFile(manager)).toBe(original.file);
			expect(manager.getSessionId()).toBe(original.id);
			expect(session.sessionId).toBe(providerSessionId ?? original.id);
			expect(session.obfuscator?.describeNamedSecret("admission-saved") !== undefined).toBe(false);
			const vault = spyOn(UserSecretStore, "open").mockImplementation(async agentDir => {
				if (agentDir !== dir.path()) throw new Error("Expected the private fixture vault");
				entered.resolve();
				await release.promise;
				return openVault(dir.path(), { cipher });
			});
			restoreVault = () => vault.mockRestore();
			const input = "Open the saved ledger credential @s:admission-saved";
			const submitted = followUp ? session.followUp(input).then(() => true) : session.prompt(input);
			running = submitted.catch((error: unknown) => {
				if (error instanceof PromptDroppedError) return "prompt dropped";
				if (error instanceof DOMException && error.name === "AbortError") return "activation aborted";
				return "unexpected prompt error";
			});
			await reached(entered.promise, running, "unbound prompt reaching saved-secret activation");
			expect(requests).toEqual([]);
			expect(selectedFile(manager)).toBe(original.file);
			expect(manager.getSessionId()).toBe(original.id);
			if (moveOff) {
				await fs.rename(foreign.file, original.file);
				manager.appendCustomEntry("admission-force-move-off", { fixture: true });
				await manager.flush();
				expect(manager.getSessionId()).not.toBe(original.id);
				expect(selectedFile(manager)).not.toBe(original.file);
				// Release 5's move-off names the old id as `parentSession` and writes no `continuationOf`.
				expect(manager.getHeader()?.parentSession).toBe(original.id);
				expect(manager.continuesSession(original.id)).toBe(true);
				if (providerSessionId) expect(session.sessionId).toBe(providerSessionId);
				if (originalIdentity) expect(selectedIdentity(manager) === originalIdentity).toBe(false);
			}
			const deliveryFile = selectedFile(manager);
			const deliveryId = manager.getSessionId();
			// Release 5 names a move-off from a journal another file replaced "replaced".
			expect(notices).toEqual(moveOff ? ["replaced"] : []);
			expect(requests).toEqual([]);
			release.resolve();
			const outcome = await running;
			await settle(session, manager);
			expect(selectedFile(manager)).toBe(deliveryFile);
			expect(manager.getSessionId()).toBe(deliveryId);

			const active = await Bun.file(deliveryFile).text();
			const replacement = await Bun.file(moveOff ? original.file : foreign.file).text();
			const records = (rows: readonly UserMessage[]) =>
				rows.map(row => ({
					history: JSON.stringify(row.content).includes("Original secret-probe history"),
					prompt: JSON.stringify(row.content).includes("Open the saved ledger credential"),
					savedAtom:
						row.richText?.some(
							part =>
								typeof part !== "string" &&
								part.type === "secret" &&
								part.id === "admission-saved" &&
								!part.ephemeral,
						) ?? false,
				}));
			const expectedRecords = [
				{ history: true, prompt: false, savedAtom: false },
				{ history: false, prompt: true, savedAtom: true },
			];
			expect({
				outcome,
				requests,
				activeSecret: session.obfuscator?.describeNamedSecret("admission-saved") !== undefined,
				liveRows: records(userRows(manager.getEntries())),
				diskRows: records(diskUserRows(active)),
				replacementRows: diskUserRows(replacement).map(row => ({
					foreign: JSON.stringify(row.content).includes("Unrelated replacement history"),
					prompt: JSON.stringify(row.content).includes("Open the saved ledger credential"),
				})),
				valueOnDisk: active.includes(fixtureValue) || replacement.includes(fixtureValue),
			}).toEqual({
				outcome: true,
				requests: [{ prompt: true, originalHistory: true, replacedHistory: false, valueLeaked: false }],
				activeSecret: true,
				liveRows: expectedRecords,
				diskRows: expectedRecords,
				replacementRows: [{ foreign: true, prompt: false }],
				valueOnDisk: false,
			});
		} finally {
			release.resolve();
			await Promise.allSettled([running]);
			restoreVault?.();
			unsubscribe();
			try {
				if (session) await session.dispose();
				else await manager.close();
			} finally {
				auth.close();
			}
		}
	}, 30_000);
}

for (const rollback of [false, true]) {
	it(`review 6: extension hook chain delivers to A after ${rollback ? "a refused provisional switch" : "no session switch"}`, async () => {
		using dir = TempDir.createSync("@pi-admission-rollback-");
		const requests: { a: boolean; b: boolean; final: boolean; raw: boolean }[] = [];
		using server = gateway(body =>
			requests.push({
				a: body.includes("Selected A history"),
				b: body.includes("Provisional B history"),
				final: body.includes("Both admission hooks applied"),
				raw: body.includes("Original extension input"),
			}),
		);
		const sessions = dir.join("sessions");
		const cwdB = dir.join("cwd-b");
		await fs.mkdir(cwdB);
		const a = await seedJournal(dir.path(), sessions, "Selected A history");
		const b = await seedJournal(cwdB, sessions, "Provisional B history");
		const manager = await SessionManager.open(a.file, sessions, new FileSessionStorage());
		const auth = createInMemoryAuthStorage();
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const firstReturning = Promise.withResolvers<string>();
		const enteredCwdCallback = Promise.withResolvers<void>();
		const refuseCwd = Promise.withResolvers<void>();
		const releaseSecond = Promise.withResolvers<void>();
		const hooks: { source: string; text: string }[] = [];
		let api: ExtensionAPI | undefined;
		let session: AgentSession | undefined;
		let sending: Promise<string> | undefined;
		let switching: Promise<boolean> | undefined;
		let sendSettled = false;
		let cwdChange: { from: string; to: string } | undefined;
		try {
			session = await createSdk(dir, manager, server.url.origin, auth, [
				pi => {
					api = pi;
					pi.on("input", async event => {
						hooks.push({ source: event.source, text: event.text });
						firstEntered.resolve();
						await releaseFirst.promise;
						firstReturning.resolve(selectedFile(manager));
						return { text: "First admission hook applied" };
					});
					pi.on("input", async event => {
						hooks.push({ source: event.source, text: event.text });
						// Even if this hook runs during the provisional selection, it can deliver only after A is restored.
						await releaseSecond.promise;
						return { text: "Both admission hooks applied" };
					});
				},
			]);
			await initializeExtensions(session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(error.error);
				},
			});
			if (!api) throw new Error("The SDK did not initialize the inline extension");
			const identityA = selectedIdentity(manager);
			expect(selectedFile(manager)).toBe(a.file);
			expect(manager.getSessionId()).toBe(a.id);
			sending = api
				.sendUserInput("Original extension input", { tag: "admission-rollback-probe" })
				.then(
					result => result.handled,
					(error: unknown) =>
						error instanceof Error && error.message === "The session changed while processing extension input."
							? "session changed"
							: "unexpected send error",
				)
				.finally(() => {
					sendSettled = true;
				});
			await reached(firstEntered.promise, sending, "first extension input hook");
			if (rollback) {
				switching = session.switchSession(b.file, {
					async onCwdChange(to, from) {
						cwdChange = { from, to };
						enteredCwdCallback.resolve();
						await refuseCwd.promise;
						return false;
					},
				});
				await reached(enteredCwdCallback.promise, switching, "staged B cwd callback");
				expect(cwdChange).toEqual({ from: dir.path(), to: cwdB });
				expect(manager.getSessionId()).toBe(b.id);
				expect(selectedFile(manager)).toBe(b.file);
				if (identityA) expect(selectedIdentity(manager) === identityA).toBe(false);
			}
			releaseFirst.resolve();
			expect(await firstReturning.promise).toBe(rollback ? b.file : a.file);
			// Let the hook result and the runner's promise continuations drain while B is staged.
			// A second hook may start or wait for selection. Its own gate keeps it from sending early.
			await setImmediate();
			const settledBeforeRollback = sendSettled;
			expect(requests).toEqual([]);
			refuseCwd.resolve();
			if (switching) expect(await switching).toBe(false);
			expect(selectedFile(manager)).toBe(a.file);
			expect(manager.getSessionId()).toBe(a.id);
			expect(manager.getCwd()).toBe(dir.path());
			if (identityA) expect(selectedIdentity(manager) === identityA).toBe(true);

			releaseSecond.resolve();
			const outcome = await sending;
			await settle(session, manager);
			const records = (rows: readonly UserMessage[]) =>
				rows.map(row => ({
					a: JSON.stringify(row.content).includes("Selected A history"),
					b: JSON.stringify(row.content).includes("Provisional B history"),
					final: JSON.stringify(row.content).includes("Both admission hooks applied"),
					tag: "tag" in row ? row.tag : undefined,
				}));
			const expectedA = [
				{ a: true, b: false, final: false, tag: undefined },
				{ a: false, b: false, final: true, tag: "admission-rollback-probe" },
			];
			expect({
				outcome,
				settledBeforeRollback,
				hooks,
				requests,
				selected: selectedFile(manager) === a.file && manager.getSessionId() === a.id,
				liveA: records(userRows(manager.getEntries())),
				diskA: records(diskUserRows(await Bun.file(a.file).text())),
				diskB: records(diskUserRows(await Bun.file(b.file).text())),
			}).toEqual({
				outcome: "prompt",
				settledBeforeRollback: false,
				hooks: [
					{ source: "extension", text: "Original extension input" },
					{ source: "extension", text: "First admission hook applied" },
				],
				requests: [{ a: true, b: false, final: true, raw: false }],
				selected: true,
				liveA: expectedA,
				diskA: expectedA,
				diskB: [{ a: false, b: true, final: false, tag: undefined }],
			});
		} finally {
			releaseFirst.resolve();
			refuseCwd.resolve();
			releaseSecond.resolve();
			await Promise.allSettled([switching, sending]);
			try {
				if (session) await session.dispose();
				else await manager.close();
			} finally {
				auth.close();
			}
		}
	}, 30_000);
}

// Review core 3: a branch makes a bound input stale when its selection begins, before it bumps the prompt generation.
// A prompt whose usage check returns in that interval must not commit its preparation: a `before_agent_start`
// replacement of the system prompt would leave a durable record in the journal the input no longer owns.
it("review core 3: a prompt whose input went stale during its usage check commits no system-prompt replacement", async () => {
	using dir = TempDir.createSync("@pi-admission-commit-");
	const requests: boolean[] = [];
	using server = gateway(body => requests.push(body.includes("Stale commit probe")));
	const sessions = dir.join("sessions");
	const a = await seedJournal(dir.path(), sessions, "Selected A history");
	const manager = await SessionManager.open(a.file, sessions, new FileSessionStorage());
	const auth = createInMemoryAuthStorage();
	const preflightEntered = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	const prepared = Promise.withResolvers<void>();
	const drainEntered = Promise.withResolvers<void>();
	const releaseDrain = Promise.withResolvers<void>();
	const replacements = (entries: readonly SessionEntry[]) =>
		entries.filter(entry => entry.type === "custom" && entry.customType === SYSTEM_PROMPT_REPLACED_ENTRY_TYPE).length;
	let api: ExtensionAPI | undefined;
	let session: AgentSession | undefined;
	let sending: Promise<string> | undefined;
	let branching: Promise<unknown> | undefined;
	const time = logger.time;
	const timer = spyOn(logger, "time").mockImplementation(((
		op: string,
		fn: (...args: unknown[]) => unknown,
		...args
	) => {
		if (op === "prompt:usagePreflight") {
			preflightEntered.resolve();
			return releasePreflight.promise.then(() => fn(...args));
		}
		const result = (time as (...args: unknown[]) => unknown)(op, fn, ...args);
		if (op === "prompt:prepareAgentStart") {
			void Promise.resolve(result).finally(() => prepared.resolve());
		}
		return result;
	}) as typeof logger.time);
	const drain = SessionAdvisors.prototype.drainAndDetachRecorders;
	const drainSpy = spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async function (
		this: SessionAdvisors,
	) {
		drainEntered.resolve();
		await releaseDrain.promise;
		return drain.call(this);
	});
	try {
		session = await createSdk(dir, manager, server.url.origin, auth, [
			pi => {
				api = pi;
				pi.on("before_agent_start", () => ({
					systemPrompt: ["Stale replacement policy for the commit probe."],
					replaceSystemPromptPrefix: true,
				}));
			},
		]);
		await initializeExtensions(session, {
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(error.error);
			},
		});
		if (!api) throw new Error("The SDK did not initialize the inline extension");
		const history = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
		if (!history) throw new Error("Expected the seeded user request");
		expect(replacements(manager.getEntries())).toBe(0);
		sending = api.sendUserInput("Stale commit probe").then(
			result => result.handled,
			(error: unknown) =>
				error instanceof Error && error.message === "The session changed while processing extension input."
					? "session changed"
					: `unexpected send error: ${String(error)}`,
		);
		await reached(preflightEntered.promise, sending, "bound prompt reaching its usage check");
		branching = session.branch(history.id);
		// The branch has begun its selection change and waits before the generation bump.
		await reached(drainEntered.promise, branching, "branch waiting before its generation bump");
		expect(selectedFile(manager)).toBe(a.file);
		releasePreflight.resolve();
		await withTimeout(prepared.promise, 5_000, "prompt preparation returning");
		// Read while A is still selected: the stale input must have left no record in A.
		const replacementsInA = replacements(manager.getEntries());
		releaseDrain.resolve();
		await branching;
		const outcome = await sending;
		await settle(session, manager);
		expect({
			replacementsInA,
			replacementsOnDiskA: replacements(Bun.JSONL.parse(await Bun.file(a.file).text()) as SessionEntry[]),
			replacementsInBranch: replacements(manager.getEntries()),
			outcome,
			requests,
		}).toEqual({
			replacementsInA: 0,
			replacementsOnDiskA: 0,
			replacementsInBranch: 0,
			outcome: "session changed",
			requests: [],
		});
	} finally {
		releasePreflight.resolve();
		releaseDrain.resolve();
		await Promise.allSettled([sending, branching]);
		timer.mockRestore();
		drainSpy.mockRestore();
		try {
			if (session) await session.dispose();
			else await manager.close();
		} finally {
			auth.close();
		}
	}
}, 30_000);

// Re-review critical 3: a reload's session_switch hook runs in the open reset window, so a custom send that asks for a
// turn then is held until the window closes. It is bound to the input it was made for, in the journal the reload
// committed. A second same-file reload inside the same hook replaces that journal; the window still carries the held
// send on to the reloaded session. Its turn must not start there: a `before_agent_start` replacement of the system
// prompt would leave a durable record in a journal the input never owned. The send is dropped instead.
it("re-review 3: a bound custom send held in a reload's hook across a second reload there commits no system-prompt replacement", async () => {
	using dir = TempDir.createSync("@pi-admission-held-reload-");
	const requests: boolean[] = [];
	using server = gateway(body => requests.push(body.includes("Parked bound send")));
	const sessions = dir.join("sessions");
	const a = await seedJournal(dir.path(), sessions, "Selected A history");
	const manager = await SessionManager.open(a.file, sessions, new FileSessionStorage());
	const auth = createInMemoryAuthStorage();
	const hookEntered = Promise.withResolvers<void>();
	const parked = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	const replacements = (entries: readonly SessionEntry[]) =>
		entries.filter(entry => entry.type === "custom" && entry.customType === SYSTEM_PROMPT_REPLACED_ENTRY_TYPE).length;
	const dropped: string[] = [];
	let armed = false;
	let session: AgentSession | undefined;
	let reloading: Promise<unknown> | undefined;
	let sending: Promise<unknown> | undefined;
	try {
		session = await createSdk(dir, manager, server.url.origin, auth, [
			pi => {
				pi.on("before_agent_start", () => ({
					systemPrompt: ["Replacement policy for the parked send."],
					replaceSystemPromptPrefix: true,
				}));
				pi.on("session_switch", async () => {
					if (!armed || !session) return;
					armed = false;
					hookEntered.resolve();
					await parked.promise;
					// The second reload, inside the first one's hook: it replaces the journal the send was bound in.
					await session.reload();
				});
			},
		]);
		await initializeExtensions(session, {
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(error.error);
			},
		});
		const journalBefore = selectedIdentity(manager);
		armed = true;
		reloading = session.reload();
		await reached(hookEntered.promise, reloading, "the first reload's session_switch hook");
		const journalReloaded = selectedIdentity(manager);
		// As an input hook sends: bound to its input, captured in the journal the first reload committed.
		const input = captureInputLifetime(manager);
		const current = session;
		sending = runWithExtensionInput(input, () =>
			current.sendCustomMessage(
				{ customType: "parked-bound-send", content: "Parked bound send.", display: true },
				{
					triggerTurn: true,
					onDropped: () => dropped.push("parked-bound-send"),
					onPromptQueued: () => held.resolve(),
				},
			),
		);
		await reached(held.promise, sending, "the bound send held by the reset window");
		parked.resolve();
		await reloading;
		await sending;
		await settle(session, manager);
		expect({
			journalReplacedTwice: journalReloaded !== journalBefore && selectedIdentity(manager) !== journalReloaded,
			inputCurrent: input.isCurrent(),
		}).toEqual({ journalReplacedTwice: true, inputCurrent: false });
		expect({
			replacements: replacements(manager.getEntries()),
			replacementsOnDisk: replacements(
				Bun.JSONL.parse(await Bun.file(selectedFile(manager)).text()) as SessionEntry[],
			),
			sendInJournal: JSON.stringify(manager.getEntries()).includes("Parked bound send"),
			dropped,
			requests,
		}).toEqual({
			replacements: 0,
			replacementsOnDisk: 0,
			sendInJournal: false,
			dropped: ["parked-bound-send"],
			requests: [],
		});
	} finally {
		parked.resolve();
		await Promise.allSettled([reloading, sending]);
		try {
			if (session) await session.dispose();
			else await manager.close();
		} finally {
			auth.close();
		}
	}
}, 30_000);

// Review core 4: a branch during a run's first route lookup, or while the run installs the route it chose, leaves the
// loop running with an input that lost its journal. The lookup's answer must not serve the session the branch opened:
// no fallback route installed there, and no pre-prompt compaction started there for an installed route. The lookup
// passes over the requested model with a reason, so the move to the fallback is recorded: an install held at its model
// reconciliation, inside the install, must not publish that record in the session the branch opened either.
for (const hold of ["lookup", "install", "reconciliation"] as const) {
	it(`review core 4: a run whose input lost its journal during the route ${hold === "reconciliation" ? "install's model reconciliation" : hold} publishes no route work in the new session`, async () => {
		using dir = TempDir.createSync("@pi-admission-route-");
		const fallback = "fixture-route-fallback";
		const requests: boolean[] = [];
		using server = gateway(body => requests.push(body.includes("Stale route probe")));
		const sessions = dir.join("sessions");
		const a = await seedJournal(dir.path(), sessions, "Selected A history");
		const manager = await SessionManager.open(a.file, sessions, new FileSessionStorage());
		const auth = createInMemoryAuthStorage();
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let api: ExtensionAPI | undefined;
		let session: AgentSession | undefined;
		let sending: Promise<string> | undefined;
		let branched = false;
		let compactionsInBranch = 0;
		const choose = ModelRouter.prototype.choose;
		// The run's own lookup (the agent streams) answers with the fallback, as a cooling primary would.
		const chooseSpy = spyOn(ModelRouter.prototype, "choose").mockImplementation(async function (
			this: ModelRouter,
			request: RouteRequest<RouteCandidate>,
		) {
			if (!session?.agent.state.isStreaming) return choose.call(this, request);
			if (hold === "lookup") {
				held.resolve();
				await release.promise;
			}
			const candidate = [...request.candidates].find(entry => !entry.requested);
			if (!candidate) throw new Error("Expected the fallback candidate");
			return { kind: "model", candidate, apiKey: undefined, passedOver: "usage fixture window spent" };
		} as typeof choose);
		// The install of that route: held at its first head reconcile on the fallback.
		const reconcile = SessionTools.prototype.reconcileHead;
		let reconcileHeld = false;
		const reconcileSpy = spyOn(SessionTools.prototype, "reconcileHead").mockImplementation(async function (
			this: SessionTools,
		) {
			if (
				hold === "install" &&
				!reconcileHeld &&
				session?.agent.state.isStreaming &&
				session.model?.id === fallback
			) {
				reconcileHeld = true;
				held.resolve();
				await release.promise;
			}
			return reconcile.call(this);
		});
		// The model reconciliation inside that install, before the route's notices and records are published.
		const reconcileThink = SessionTools.prototype.reconcileThinkTool;
		const reconcileThinkSpy = spyOn(SessionTools.prototype, "reconcileThinkTool").mockImplementation(async function (
			this: SessionTools,
		) {
			if (
				hold === "reconciliation" &&
				!reconcileHeld &&
				session?.agent.state.isStreaming &&
				session.model?.id === fallback
			) {
				reconcileHeld = true;
				held.resolve();
				await release.promise;
			}
			return reconcileThink.call(this);
		});
		const compact = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		const compactSpy = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(
			function (this: SessionMaintenance, ...args: Parameters<typeof compact>) {
				if (branched && args[0].length === 0) compactionsInBranch++;
				return compact.apply(this, args);
			},
		);
		try {
			session = await createSdk(
				dir,
				manager,
				server.url.origin,
				auth,
				[
					pi => {
						api = pi;
					},
				],
				undefined,
				fallback,
			);
			await initializeExtensions(session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(error.error);
				},
			});
			if (!api) throw new Error("The SDK did not initialize the inline extension");
			const history = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
			if (!history) throw new Error("Expected the seeded user request");
			expect(session.model?.id).toBe(MODEL);
			sending = api.sendUserInput("Stale route probe").then(
				result => result.handled,
				(error: unknown) => `send error: ${error instanceof Error ? error.message : String(error)}`,
			);
			await reached(held.promise, sending, `the run holding its route ${hold}`);
			const outcome = await session.branch(history.id);
			expect(outcome.cancelled).toBe(false);
			expect(manager.getSessionId()).not.toBe(a.id);
			branched = true;
			release.resolve();
			await sending;
			await settle(session, manager);
			// A route installed before the branch was A's to publish; only its compaction is the run's work after it.
			if (hold === "install") {
				expect({ compactionsInBranch, requests }).toEqual({ compactionsInBranch: 0, requests: [] });
			} else if (hold === "reconciliation") {
				// The install began in A; its record of the move is published after the branch, so not in the new session.
				const branchEntries = manager.getEntries();
				expect({
					fallbackInBranch: JSON.stringify(branchEntries).includes(fallback),
					fallbackOnDiskInBranch: (await Bun.file(selectedFile(manager)).text()).includes(fallback),
					modelChangesInBranch: branchEntries.filter(entry => entry.type === "model_change").length,
					compactionsInBranch,
					requests,
				}).toEqual({
					fallbackInBranch: false,
					fallbackOnDiskInBranch: false,
					modelChangesInBranch: 0,
					compactionsInBranch: 0,
					requests: [],
				});
			} else {
				expect({
					servingModel: session.model?.id,
					fallbackInBranch: JSON.stringify(manager.getEntries()).includes(fallback),
					fallbackInA: (await Bun.file(a.file).text()).includes(fallback),
					compactionsInBranch,
					requests,
				}).toEqual({
					servingModel: MODEL,
					fallbackInBranch: false,
					fallbackInA: false,
					compactionsInBranch: 0,
					requests: [],
				});
			}
		} finally {
			release.resolve();
			await Promise.allSettled([sending]);
			chooseSpy.mockRestore();
			reconcileSpy.mockRestore();
			reconcileThinkSpy.mockRestore();
			compactSpy.mockRestore();
			try {
				if (session) await session.dispose();
				else await manager.close();
			} finally {
				auth.close();
			}
		}
	}, 30_000);
}

// The session's maintenance object, read through the getter the session forwards to it.
function maintenanceOf(session: AgentSession): SessionMaintenance {
	const descriptor = Object.getOwnPropertyDescriptor(SessionMaintenance.prototype, "isCompacting");
	const get = descriptor?.get;
	if (!descriptor || !get) throw new Error("Expected the isCompacting getter");
	let found: SessionMaintenance | undefined;
	Object.defineProperty(SessionMaintenance.prototype, "isCompacting", {
		...descriptor,
		get(this: SessionMaintenance) {
			found = this;
			return get.call(this);
		},
	});
	try {
		void session.isCompacting;
	} finally {
		Object.defineProperty(SessionMaintenance.prototype, "isCompacting", descriptor);
	}
	if (!found) throw new Error("Expected the session's maintenance");
	return found;
}

// Review core 5: a replay's compaction request passes its ownership check, then a hold keeps it from the wire. A branch
// that adopted its journal but has not settled the selection makes the replay stale while the replay's signal is still
// live. The request must not go out when the hold ends: a summary over the session's side transport, one to a
// configured remote compaction endpoint (which bypasses that transport), or a handoff document. A side request is held
// in its `PI_REQ_DEBUG` request dump, which awaits the body and the filesystem after the request's `beforeDispatch`
// passed; the remote request has no dump between its hold and its send, so /pause holds it.
for (const { request, method, gate } of [
	{ request: "side summary", method: "soft", gate: "dump" },
	{ request: "remote summary", method: "remote", gate: "pause" },
	{ request: "handoff document", method: "handoff", gate: "dump" },
] as const) {
	it(`review core 5: a replay's ${request} held ${gate === "dump" ? "in its PI_REQ_DEBUG request dump" : "by /pause"} does not go out once a branch made the replay stale`, async () => {
		using dir = TempDir.createSync("@pi-admission-replay-summary-");
		const requests: boolean[] = [];
		const requestSeen = Promise.withResolvers<void>();
		const observe = (body: string) => {
			requests.push(body.includes("Replay history"));
			requestSeen.resolve();
		};
		using server = gateway(observe);
		// The remote endpoint refuses every request it gets; only whether one reached it matters.
		using endpoint = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				observe(await request.text());
				return new Response("Remote fixture refusal", { status: 500 });
			},
		});
		const sessions = dir.join("sessions");
		const holder = SessionManager.create(dir.path(), sessions, new FileSessionStorage());
		let a: { file: string; id: string };
		try {
			// Earlier turns the summary has to cover: the pass keeps only the most recent token.
			for (let i = 0; i < 3; i++) {
				holder.appendMessage({
					role: "user",
					content: `Replay history ${i} ${"detail ".repeat(2_000)}`,
					timestamp: Date.now(),
				});
				holder.appendMessage({
					...createAssistantMessage(`Replay answer ${i} ${"finding ".repeat(2_000)}`),
					model: MODEL,
				});
			}
			await holder.ensureOnDisk();
			a = { file: selectedFile(holder), id: holder.getSessionId() };
		} finally {
			await holder.close();
		}
		const manager = await SessionManager.open(a.file, sessions, new FileSessionStorage());
		const auth = createInMemoryAuthStorage();
		const parked = Promise.withResolvers<void>();
		const adopted = Promise.withResolvers<void>();
		const releaseBranch = Promise.withResolvers<void>();
		let session: AgentSession | undefined;
		let compacting: Promise<unknown> | undefined;
		let branching: Promise<unknown> | undefined;
		const waitUntilResumed = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
		const waitSpy = spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
			if (gate === "pause") parked.resolve();
			return waitUntilResumed(signal);
		});
		// PI_REQ_DEBUG=1 for the transport; the first dump holds until the test releases it and writes no file.
		const releaseDump = Promise.withResolvers<void>();
		const debugSpies =
			gate === "dump"
				? [
						spyOn(requestDebug, "isRequestDebugEnabled").mockReturnValue(true),
						spyOn(requestDebug, "createFetchRequestDebugSession").mockImplementation(async () => {
							parked.resolve();
							await releaseDump.promise;
							return {
								id: 0,
								requestPath: "",
								responsePath: "",
								openResponseLog: async () => ({ write() {}, close: async () => {} }),
								wrapResponse: async (response: Response) => response,
							};
						}),
					]
				: [];
		const load = SessionSecrets.prototype.load;
		let loadSpy: { mockRestore(): void } | undefined;
		try {
			session = await createSdk(dir, manager, server.url.origin, auth, [], undefined, undefined, {
				"compaction.enabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": [method],
				// The remote method sends to a configured endpoint; the others use the side transport.
				...(method === "remote" ? { "compaction.remoteEndpoint": `${endpoint.url.origin}/summarize` } : {}),
			});
			const maintenance = maintenanceOf(session);
			const history = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
			if (!history) throw new Error("Expected the seeded user request");
			// The replay: input bound to A that no request has carried yet.
			const replay = captureInputLifetime(manager);
			if (gate === "pause") agentPauseGate.pause();
			compacting = maintenance.runAutoCompaction("threshold", false, { replay, autoContinue: false });
			await reached(
				parked.promise,
				compacting,
				`the replay's ${request} held ${gate === "dump" ? "in its dump" : "at /pause"}`,
			);
			expect(requests).toEqual([]);
			// The branch holds after it adopted the new journal, before its selection settles.
			loadSpy = spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
				this: SessionSecrets,
				...args: Parameters<typeof load>
			) {
				adopted.resolve();
				await releaseBranch.promise;
				return load.apply(this, args);
			});
			branching = session.branch(history.id);
			await reached(adopted.promise, branching, "the branch holding before its selection settles");
			expect({
				adopted: manager.getSessionId() !== a.id,
				replayCurrent: replay.isCurrent(),
				replaySignalAborted: replay.signal.aborted,
			}).toEqual({ adopted: true, replayCurrent: false, replaySignalAborted: false });
			if (gate === "pause") agentPauseGate.resume();
			else releaseDump.resolve();
			// The request goes out now or is refused; the branch stays held meanwhile.
			await withTimeout(
				Promise.race([Promise.allSettled([compacting]), requestSeen.promise]),
				5_000,
				"the held request going out or being refused",
			);
			const requestsWhileStale = requests.length;
			releaseBranch.resolve();
			await branching;
			await compacting.catch(() => undefined);
			await settle(session, manager);
			const diskA = Bun.JSONL.parse(await Bun.file(a.file).text()) as SessionEntry[];
			expect({
				requestsWhileStale,
				requests,
				compactionsInBranch: manager.getEntries().filter(entry => entry.type === "compaction").length,
				compactionsOnDiskA: diskA.filter(entry => entry.type === "compaction").length,
			}).toEqual({ requestsWhileStale: 0, requests: [], compactionsInBranch: 0, compactionsOnDiskA: 0 });
		} finally {
			agentPauseGate.resume();
			releaseDump.resolve();
			releaseBranch.resolve();
			await Promise.allSettled([compacting, branching]);
			waitSpy.mockRestore();
			for (const spy of debugSpies) spy.mockRestore();
			loadSpy?.mockRestore();
			try {
				if (session) await session.dispose();
				else await manager.close();
			} finally {
				auth.close();
			}
		}
	}, 30_000);
}
