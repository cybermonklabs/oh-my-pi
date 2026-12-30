import { expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry, createAgentSession, Settings } from "@oh-my-pi/pi-coding-agent/sdk";
import { UserSecretStore } from "@oh-my-pi/pi-coding-agent/secrets";
import { type AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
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
): Promise<AgentSession> {
	const modelsPath = dir.join("models.yml");
	await Bun.write(
		modelsPath,
		`providers:
  anthropic:
    baseUrl: ${origin}
    api: anthropic-messages
    auth: apiKey
    apiKey: local-admission-fixture
    models:
      - {id: ${MODEL}, name: Admission Fixture, reasoning: true, input: [text], contextWindow: 200000, maxTokens: 16384}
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
				expect(manager.getHeader()?.continuationOf).toBe(original.id);
				if (providerSessionId) expect(session.sessionId).toBe(providerSessionId);
				if (originalIdentity) expect(selectedIdentity(manager) === originalIdentity).toBe(false);
			}
			const deliveryFile = selectedFile(manager);
			const deliveryId = manager.getSessionId();
			expect(notices).toEqual(moveOff ? ["open-elsewhere"] : []);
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
