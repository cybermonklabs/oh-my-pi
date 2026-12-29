import { expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { SQL } from "bun";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { updateEvalState } from "@oh-my-pi/pi-coding-agent/eval/state";
import {
	ExtensionRunner,
	loadExtensionFromFactory,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgCompactionHandoffSaveToDisk } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, SessionReadConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { FileLock } from "@oh-my-pi/pi-natives";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

async function readCompactionIds(journal: string): Promise<string[]> {
	const entries = Bun.JSONL.parse(await Bun.file(journal).text()) as SessionEntry[];
	return entries.filter(entry => entry.type === "compaction").map(entry => entry.id);
}

it("saves handoff Markdown only after its compaction entry reaches the journal", async () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const registry = new ModelRegistry(auth);
	const document = "## Goal\nResume the handoff from the journal";
	const diskError = new Error("Injected journal append failure");
	const generate = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(document);

	async function handoff(fault: boolean) {
		const temp = TempDir.createSync("@pi-handoff-durability-");
		const storage = new FileSessionStorage();
		let refuseCompaction = false;

		const manager = SessionManager.create(temp.path(), temp.path(), storage);
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm: compaction.defaultConvertToLlm,
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": true, "compaction.keepRecentTokens": 1 }),
			modelRegistry: registry,
		});
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);
		const journal = manager.getSessionFile()!;
		const stage = fs.writeFile.bind(fs);
		const observeStage = vi.spyOn(fs, "writeFile").mockImplementation((...args) => {
			const [filename] = args;
			if (
				refuseCompaction &&
				typeof filename === "string" &&
				path.basename(filename).startsWith(`.${path.basename(journal)}.`)
			) {
				return Promise.reject(diskError);
			}
			return stage(...args);
		});
		const idsAtMarkdownWrite: string[][] = [];
		const realWrite = Bun.write.bind(Bun);
		const observeWrite = vi.spyOn(Bun, "write").mockImplementation(async (...args) => {
			const [target] = args;
			if (
				typeof target === "string" &&
				target.startsWith(temp.path() + path.sep) &&
				path.basename(target).startsWith("handoff-")
			) {
				idsAtMarkdownWrite.push(await readCompactionIds(journal));
			}
			return Reflect.apply(realWrite, Bun, args);
		});
		try {
			manager.appendMessage({ role: "user", content: "Start the conversation", timestamp: Date.now() });
			manager.appendMessage(createAssistantMessage("Continue the conversation"));
			await manager.flush();
			const before = await Bun.file(journal).text();
			refuseCompaction = fault;
			const outcome = await session.handoff(undefined, { autoTriggered: true }).then(
				result => ({ result, error: undefined }),
				(error: unknown) => ({ result: undefined, error }),
			);
			const after = await Bun.file(journal).text();
			const markdown = await Array.fromAsync(new Bun.Glob("**/handoff-*.md").scan({ cwd: temp.path() }));
			const savedPath = outcome.result?.savedPath;
			const savedText = savedPath ? await Bun.file(savedPath).text() : undefined;
			const liveEntries = manager.getBranch().filter(entry => entry.type === "compaction");
			const entryId = liveEntries[0]?.id;
			let reopenedEntry: SessionEntry | undefined;
			if (!fault && entryId) {
				const image = temp.join("reopen", path.basename(journal));
				await realWrite(image, after);
				const reopened = await SessionManager.open(image, temp.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					await reopened.loadHistory();
					reopenedEntry = reopened.getEntry(entryId);
				} finally {
					await reopened.close();
				}
			}
			return { outcome, idsAtMarkdownWrite, before, after, markdown, savedText, liveEntries, reopenedEntry };
		} finally {
			observeWrite.mockRestore();
			observeStage.mockRestore();
			try {
				await session.dispose();
			} finally {
				await temp.remove();
			}
		}
	}

	try {
		const healthy = await handoff(false);
		const faulted = await handoff(true);
		expect(healthy.liveEntries).toHaveLength(1);
		const [entry] = healthy.liveEntries as [CompactionEntry];
		expect({
			idsAtMarkdownWrite: healthy.idsAtMarkdownWrite,
			faultRejectedWithStorageError: faulted.outcome.error === diskError,
			faultMarkdownWrites: faulted.idsAtMarkdownWrite,
			faultMarkdownFiles: faulted.markdown,
			faultChangedJournal: faulted.after !== faulted.before,
		}).toEqual({
			idsAtMarkdownWrite: [[entry.id]],
			faultRejectedWithStorageError: true,
			faultMarkdownWrites: [],
			faultMarkdownFiles: [],
			faultChangedJournal: false,
		});
		expect(healthy.savedText).toBe(`${document}\n`);
		expect(healthy.reopenedEntry).toMatchObject({ type: "compaction", id: entry.id, summary: entry.summary });
	} finally {
		generate.mockRestore();
		auth.close();
	}
});

const handoffDocument = "## Goal\nHandoff durability summary marker";
const originalPrompt = "Handoff original prompt marker";

async function withHandoffJournal(
	body: (fixture: {
		storage: FileSessionStorage;
		temp: TempDir;
		session: AgentSession;
		manager: SessionManager;
		journal: string;
		mock: MockModel;
		generate: Mock<typeof compaction.generateHandoffFromContext>;
	}) => Promise<void>,
	onCompact?: () => Promise<void>,
	storage = new FileSessionStorage(),
) {
	const temp = TempDir.createSync("@pi-handoff-durability-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const manager = SessionManager.create(temp.path(), temp.path(), storage);
	manager.appendMessage({ role: "user", content: originalPrompt, timestamp: Date.now() });
	manager.appendMessage(createAssistantMessage("Original reply"));
	await manager.flush();
	const mock = createMockModel({ responses: [{ content: ["Next provider reply"] }] });
	const settings = Settings.isolated({
		"compaction.enabled": true,
		"compaction.keepRecentTokens": 1,
		"contextPromotion.enabled": false,
	});
	const modelRegistry = new ModelRegistry(auth);
	const evalToolSession = onCompact
		? {
				cwd: temp.path(),
				hasUI: false,
				settings,
				getSessionFile: () => manager.getSessionFile() ?? null,
				getSessionSpawns: () => null,
				getEvalSessionId: () => manager.getSessionId(),
			}
		: undefined;
	let extensionRunner: ExtensionRunner | undefined;
	if (onCompact) {
		const { runtime } = await loadExtensions([], temp.path());
		const extension = await loadExtensionFromFactory(
			pi => pi.on("session_compact", onCompact),
			temp.path(),
			new EventBus(),
			runtime,
			"test-handoff-adoption",
		);
		extensionRunner = new ExtensionRunner([extension], runtime, temp.path(), manager, modelRegistry);
	}
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
			convertToLlm: compaction.defaultConvertToLlm,
			getApiKey: () => "test-key",
			streamFn: mock.stream,
		}),
		sessionManager: manager,
		settings,
		modelRegistry,
		evalToolSession,
		extensionRunner,
	});
	if (evalToolSession)
		updateEvalState(evalToolSession, { language: "js", alive: true, kernelId: "handoff-test-kernel" });
	cfgCompactionHandoffSaveToDisk.set(session.settings, true);
	const generate = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(handoffDocument);
	try {
		await body({ storage, temp, session, manager, journal: manager.getSessionFile()!, mock, generate });
	} finally {
		generate.mockRestore();
		try {
			await session.dispose();
		} finally {
			auth.close();
			await temp.remove();
		}
	}
}

function handoffFiles(temp: TempDir): string[] {
	return [...new Bun.Glob("**/handoff-*.md").scanSync({ cwd: temp.path() })];
}

async function startHandoffCommand(session: AgentSession, overrides: Partial<InteractiveModeContext> = {}) {
	setThemeInstance((await getThemeByName("dark"))!);
	const status = {
		children: [] as Array<{ render(width: number): string[] }>,
		addChild(child: { render(width: number): string[] }) {
			this.children.push(child);
		},
		disposeChildren() {
			this.children = [];
		},
	};
	const ctx = {
		session,
		sessionManager: session.sessionManager,
		statusContainer: status,
		keybindings: { getKeys: () => ["escape"] },
		ui: { requestRender() {}, requestComponentRender() {} },
		clearTransientSessionUi: () => status.disposeChildren(),
		ensureLoadingAnimation() {},
		present() {},
		showStatus() {},
		showWarning() {},
		showError() {},
		statusLine: { invalidate() {} },
		updateEditorBorderColor() {},
		reloadTodos: async () => {},
		renderInitialMessages: async () => {},
		flushCompactionQueue: async () => {},
		...overrides,
	} as unknown as InteractiveModeContext;
	return { result: new CommandController(ctx).handleHandoffCommand(), status };
}

for (const stage of ["generation", "journal confirmation"] as const) {
	it(`releases Escape while handoff ${stage} is stalled`, async () => {
		await withHandoffJournal(async ({ generate, session, journal, temp, mock }) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const hold = async () => {
				entered.resolve();
				await release.promise;
			};
			let restoreStage: (() => void) | undefined;
			if (stage === "generation") {
				generate.mockImplementation(async () => {
					await hold();
					return handoffDocument;
				});
			} else {
				const stageFile = fs.writeFile.bind(fs);
				const spy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
					const [filename] = args;
					if (typeof filename === "string" && path.basename(filename).startsWith(`.${path.basename(journal)}.`)) {
						await hold();
					}
					return stageFile(...args);
				});
				restoreStage = () => spy.mockRestore();
			}
			const command = await startHandoffCommand(session);
			let stopped: Promise<void> | undefined;
			try {
				await withTimeout(entered.promise, 2_000, "handoff did not reach the held operation");
				expect(command.status.children[0]?.render(120).join(" ")).toContain(
					stage === "generation" ? "Generating handoff" : "Waiting to save handoff",
				);
				const prompt = session.prompt("Queued prompt after handoff");
				session.abortHandoff();
				stopped = session.abort();
				await withTimeout(Promise.all([command.result, stopped]), 1000, "Escape left the handoff running");
				expect(command.status.children).toEqual([]);
				await withTimeout(prompt, 1000, "Escape did not release the queued prompt");
				expect(mock.calls).toHaveLength(1);
				expect(await readCompactionIds(journal)).toEqual([]);
			} finally {
				release.resolve();
				await command.result;
				await stopped;
				await setImmediate();
				restoreStage?.();
			}
			expect(await readCompactionIds(journal)).toEqual([]);
			expect(handoffFiles(temp)).toEqual([]);
		});
	});
}

it("sends the same handoff summary a fresh resume sees when the append reply fails after publication", async () => {
	await withHandoffJournal(async ({ storage, session, journal, temp, mock }) => {
		const append = storage.appendJournal.bind(storage);
		let written = false;
		storage.appendJournal = (...args) => {
			const receipt = append(...args);
			return {
				...receipt,
				result: receipt.result.then(outcome => {
					written = outcome.kind === "committed";
					return { kind: "unresolved" };
				}),
			};
		};
		await session.handoff(undefined, { autoTriggered: true });
		expect(written).toBe(true);
		const [id] = await readCompactionIds(journal);
		expect(id).toBeDefined();
		const image = temp.join("reopen", path.basename(journal));
		await Bun.write(image, await Bun.file(journal).text());
		const reader = await SessionManager.open(image, temp.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			await reader.loadHistory();
			expect(reader.getBranch().at(-1)?.id).toBe(id);
			expect(JSON.stringify(reader.buildSessionContext().messages)).toContain(handoffDocument.replace("\n", "\\n"));
			await session.prompt("First provider request after handoff");
			expect(mock.calls).toHaveLength(1);
			const request = JSON.stringify(mock.calls[0]);
			expect(request).toContain("Handoff durability summary marker");
			expect(request).not.toContain(originalPrompt);
			expect(await readCompactionIds(journal)).toEqual([id]);
		} finally {
			await reader.close();
		}
	});
});

it("releases Escape after sending the journal append and reconciles its id before sending a prompt", async () => {
	await withHandoffJournal(async ({ storage, session, journal, temp, mock }) => {
		const sent = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const rename = fs.rename.bind(fs);
		const append = storage.appendJournal.bind(storage);
		storage.appendJournal = (file, snapshot, lines, options) =>
			append(file, snapshot, lines, {
				...options,
				beforeSubmit: () => {
					options.beforeSubmit();
					sent.resolve(options.entryId);
				},
			});
		const delay = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (to === journal) await release.promise;
			await rename(from, to);
		});
		const handoff = session.handoff(undefined, { autoTriggered: true }).catch((error: unknown) => error);
		let prompt: Promise<unknown> | undefined;
		try {
			const id = await withTimeout(sent.promise, 1000, "The handoff never submitted the journal entry");
			session.abortHandoff();
			await withTimeout(session.abort(), 1000, "Session abort waited for a write already sent");
			expect(await handoff).toBeInstanceOf(Error);
			prompt = session.prompt("First prompt after the write outcome is known");
			expect(await readCompactionIds(journal)).toEqual([]);
			expect(mock.calls).toHaveLength(0);
			release.resolve();
			await withTimeout(prompt, 1000, "Prompt waited after the journal outcome became known");
			expect(await readCompactionIds(journal)).toEqual([id]);
			expect(JSON.stringify(mock.calls[0])).toContain("Handoff durability summary marker");
			expect(handoffFiles(temp)).toEqual([]);
		} finally {
			release.resolve();
			await handoff;
			await prompt;
			delay.mockRestore();
		}
	});
});

it("close cancels the handoff wait while preserving the committed journal write", async () => {
	await withHandoffJournal(async ({ storage, manager, session, journal, temp }) => {
		const stored = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const append = storage.appendJournal.bind(storage);
		const onCommitted = vi.fn();
		storage.appendJournal = (...args) => {
			const receipt = append(...args);
			return {
				...receipt,
				result: receipt.result.then(async outcome => {
					if (outcome.kind === "committed") stored.resolve(args[3].entryId);
					await release.promise;
					return outcome;
				}),
			};
		};
		const cancelled = new Error("manager closed");
		const closeSignal = manager.closeSignal;
		const handoff = session
			.handoff(undefined, { autoTriggered: true, signal: closeSignal, onCommitted })
			.catch((error: unknown) => error);
		try {
			const id = await withTimeout(stored.promise, 2_000, "journal did not publish");
			const settled = manager.waitForHandoffJournal()!;
			expect(await readCompactionIds(journal)).toEqual([id]);
			await withTimeout(manager.close(), 1_000, "manager close waited on the receipt");
			expect(closeSignal.aborted).toBe(true);
			expect(await withTimeout(handoff, 1_000, cancelled)).toBeInstanceOf(Error);
			release.resolve();
			await withTimeout(settled, 1_000, "close stopped reconciliation");
			expect(await readCompactionIds(journal)).toEqual([id]);
			expect(onCommitted).not.toHaveBeenCalled();
			expect(handoffFiles(temp)).toEqual([]);
		} finally {
			release.resolve();
			await handoff;
		}
	});
});

it("dispose returns while a committed write waits for acknowledgement", async () => {
	await withHandoffJournal(async ({ storage, manager, session, journal, temp }) => {
		const stored = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const append = storage.appendJournal.bind(storage);
		const onCommitted = vi.fn();
		storage.appendJournal = (...args) => {
			const receipt = append(...args);
			return {
				...receipt,
				result: receipt.result.then(async outcome => {
					if (outcome.kind === "committed") stored.resolve(args[3].entryId);
					await release.promise;
					return outcome;
				}),
			};
		};
		const handoff = session.handoff(undefined, { autoTriggered: true, onCommitted }).catch((error: unknown) => error);
		try {
			const id = await withTimeout(stored.promise, 2_000, "journal did not publish");
			const settled = manager.waitForHandoffJournal()!;
			await withTimeout(session.dispose(), 1_000, "dispose waited on the receipt");
			expect(await withTimeout(handoff, 1_000, "dispose did not cancel the handoff wait")).toBeInstanceOf(Error);
			expect(await readCompactionIds(journal)).toEqual([id]);
			release.resolve();
			await withTimeout(settled, 1_000, "dispose stopped reconciliation");
			expect(await readCompactionIds(journal)).toEqual([id]);
			expect(onCommitted).not.toHaveBeenCalled();
			expect(handoffFiles(temp)).toEqual([]);
		} finally {
			release.resolve();
			await handoff;
		}
	});
});

it("releases Escape during Markdown staging and never publishes the late file", async () => {
	const hook = Promise.withResolvers<{ live: string[]; stored: string[] }>();
	const releaseHook = Promise.withResolvers<void>();
	let observeHook = async (): Promise<{ live: string[]; stored: string[] }> => ({ live: [], stored: [] });
	let hookCalls = 0;
	await withHandoffJournal(
		async ({ session, manager, journal, temp, mock, storage }) => {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const written = Promise.withResolvers<string>();
			const write = Bun.write.bind(Bun);
			observeHook = () => {
				const live = manager
					.getEntries()
					.filter(entry => entry.type === "compaction")
					.map(entry => entry.id);
				const stored = (Bun.JSONL.parse(storage.readTextSync(journal)) as SessionEntry[])
					.filter(entry => entry.type === "compaction")
					.map(entry => entry.id);
				return Promise.resolve({ live, stored });
			};
			const observe = vi.spyOn(Bun, "write").mockImplementation(async (...args) => {
				const [target] = args;
				if (typeof target !== "string" || !path.basename(target).startsWith("handoff-")) {
					return Reflect.apply(write, Bun, args);
				}
				started.resolve();
				await release.promise;
				const size = await Reflect.apply(write, Bun, args);
				written.resolve(await Bun.file(target).text());
				return size;
			});
			const emit = vi.spyOn(session.extensionRunner!, "emit");
			const handoff = session.handoff(undefined, { autoTriggered: true });
			try {
				await withTimeout(started.promise, 2_000, "the optional Markdown write did not start");
				const ids = await readCompactionIds(journal);
				expect(ids).toHaveLength(1);
				expect(await withTimeout(hook.promise, 1_000, "the published handoff did not dispatch its hook")).toEqual({
					live: ids,
					stored: ids,
				});
				expect(handoffFiles(temp)).toEqual([]);
				session.abortHandoff();
				await withTimeout(session.abort(), 1000, "Session abort waited for staged Markdown or the hook");
				const result = await withTimeout(handoff, 1000, "Handoff waited for staged Markdown or the hook");
				expect(result?.document).toBe(handoffDocument);
				expect(result?.savedPath).toBeUndefined();
				expect(await readCompactionIds(journal)).toEqual(ids);
				expect(hookCalls).toBe(1);
				expect(emit.mock.calls.filter(([event]) => event.type === "session_compact")).toHaveLength(1);
				await session.prompt("Run while Markdown is still held");
				expect(JSON.stringify(mock.calls[0])).toContain("Handoff durability summary marker");
				release.resolve();
				expect(await withTimeout(written.promise, 1_000, "the issued write did not finish")).toBe(
					`${handoffDocument}\n`,
				);
			} finally {
				release.resolve();
				releaseHook.resolve();
				await handoff;
				await withTimeout(written.promise, 1_000, "the staged write never completed");
				await setImmediate();
				observe.mockRestore();
				emit.mockRestore();
			}
			expect(handoffFiles(temp)).toEqual([]);
		},
		async () => {
			hookCalls++;
			hook.resolve(await observeHook());
			await releaseHook.promise;
		},
	);
});

it("starts reconciliation at the deadline and succeeds while the committed acknowledgement is still held", async () => {
	await withHandoffJournal(async ({ storage, session, journal, manager, mock }) => {
		const stored = Promise.withResolvers<string>();
		const ack = Promise.withResolvers<void>();
		const checking = Promise.withResolvers<void>();
		const read = Promise.withResolvers<void>();
		const append = storage.appendJournal.bind(storage);
		let writes = 0;
		let notifications = 0;
		const previousObserver = manager.onEntryAppended;
		manager.onEntryAppended = entry => {
			previousObserver?.(entry);
			if (entry.type === "compaction") notifications++;
		};
		storage.appendJournal = (...args) => {
			const receipt = append(...args);
			writes++;
			return {
				...receipt,
				result: receipt.result.then(async outcome => {
					if (outcome.kind === "committed") stored.resolve(args[3].entryId);
					await ack.promise;
					return outcome;
				}),
				reconcile: async () => {
					checking.resolve();
					await read.promise;
					return receipt.reconcile();
				},
			};
		};
		const errors: string[] = [];
		const shown = Promise.withResolvers<void>();
		const command = await startHandoffCommand(session, {
			showError: error => {
				errors.push(error);
			},
			present: () => {
				shown.resolve();
			},
		});
		try {
			const id = await withTimeout(stored.promise, 2_000, "write never committed");
			await withTimeout(checking.promise, 6_500, "soft deadline never started reconciling");
			expect(command.status.children[0]?.render(120).join(" ")).toContain("Checking whether the handoff was saved");
			expect(await readCompactionIds(journal)).toEqual([id]);
			const queued = session.prompt("Run after the original handoff reaches the active context");
			await setImmediate();
			expect(mock.calls).toHaveLength(0);
			expect(errors).toEqual([]);
			read.resolve();
			await withTimeout(
				Promise.all([command.result, queued, shown.promise]),
				2_000,
				"held reply retained the session",
			);
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0])).toContain("Handoff durability summary marker");
			expect(await readCompactionIds(journal)).toEqual([id]);
			ack.resolve();
			await setImmediate();
			expect({ writes, notifications, errors }).toEqual({ writes: 1, notifications: 1, errors: [] });
		} finally {
			ack.resolve();
			read.resolve();
			await command.result;
			manager.onEntryAppended = previousObserver;
		}
	});
}, 10_000);

it.skipIf(process.platform !== "linux")(
	"Escape wins while a separate process holds the native publication lock",
	async () => {
		await withHandoffJournal(async ({ journal, session, storage, temp, mock }) => {
			const gate = path.join(path.dirname(journal), `.${path.basename(journal)}.lock.os`);
			const child = Bun.spawn(
				[
					process.execPath,
					"-e",
					`
			import { FileLock } from "@oh-my-pi/pi-natives";
			const lock = FileLock.tryAcquire(process.argv.at(-1)!);
			if (!lock.acquired) throw new Error("child could not acquire the publication lock");
			console.log("ready");
			await Bun.stdin.text();
			lock.release();
		`,
					gate,
				],
				{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
			);
			const blocked = Promise.withResolvers<number>();
			const tryAcquire = FileLock.tryAcquire.bind(FileLock);
			const observeLock = vi.spyOn(FileLock, "tryAcquire");
			const append = storage.appendJournal.bind(storage);
			let submissions = 0;
			storage.appendJournal = (file, snapshot, lines, options) => {
				return append(file, snapshot, lines, {
					...options,
					beforeSubmit: () => {
						submissions++;
						options.beforeSubmit();
					},
				});
			};
			try {
				const ready = await withTimeout(child.stdout.getReader().read(), 2_000, "native holder did not start");
				expect(new TextDecoder().decode(ready.value)).toContain("ready");
				expect(FileLock.isHeld(gate)).toBe(true);
				const probe = FileLock.tryAcquire(gate);
				try {
					expect(probe.acquired).toBe(false);
				} finally {
					probe.release();
				}
				observeLock.mockImplementation(lockPath => {
					const lock = tryAcquire(lockPath);
					if (lockPath === gate && !lock.acquired) blocked.resolve(performance.now());
					return lock;
				});
				const command = await startHandoffCommand(session);
				const started = await withTimeout(
					blocked.promise,
					2_000,
					"handoff did not reach the held publication lock",
				);
				// A real timer proves the terminal thread can dispatch Escape while the OS lock is held.
				await Bun.sleep(20);
				expect(performance.now() - started).toBeLessThan(400);
				session.abortHandoff();
				await withTimeout(
					Promise.all([command.result, session.abort()]),
					1_000,
					"Escape waited for the native lock",
				);
				expect(FileLock.isHeld(gate)).toBe(true);
				expect(command.status.children).toHaveLength(0);
			} finally {
				observeLock.mockRestore();
				child.stdin.end();
				expect(await child.exited).toBe(0);
			}
			await session.prompt("Run after cancelling the file handoff");
			expect(mock.calls).toHaveLength(1);
			expect(submissions).toBe(0);
			expect(await readCompactionIds(journal)).toEqual([]);
			expect(handoffFiles(temp)).toEqual([]);
		});
	},
);

it("entry observers and the compaction hook see one installed eval snapshot before a reentrant prompt", async () => {
	const hook = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let observe = () => {};
	await withHandoffJournal(
		async ({ session, manager, journal, temp, mock }) => {
			const observations: Array<{ origin: string; live: number; journal: number }> = [];
			const isEval = (message: { role: string; customType?: string }) =>
				message.role === "custom" && message.customType === "eval-state-context";
			const snapshot = (origin: string) => {
				observations.push({
					origin,
					live: session.agent.state.messages.filter(isEval).length,
					journal: manager.buildSessionContext().messages.filter(isEval).length,
				});
			};
			observe = () => snapshot("hook");
			let prompt: Promise<unknown> | undefined;
			const prior = manager.onEntryAppended;
			manager.onEntryAppended = entry => {
				prior?.(entry);
				if (entry.type === "compaction") {
					snapshot("compaction");
					prompt = session.prompt("Reentrant prompt after handoff");
				}
				if (entry.type === "custom_message" && entry.customType === "eval-state-context") snapshot("eval");
			};
			const operation = session.handoff(undefined, { autoTriggered: true });
			try {
				await withTimeout(hook.promise, 2_000, "session_compact did not run");
				expect(observations).toEqual([
					{ origin: "compaction", live: 1, journal: 1 },
					{ origin: "eval", live: 1, journal: 1 },
					{ origin: "hook", live: 1, journal: 1 },
				]);
				await withTimeout(prompt!, 2_000, "extension hook held the reentrant prompt");
				expect(mock.calls).toHaveLength(1);
				expect(JSON.stringify(mock.calls[0])).toContain("Handoff durability summary marker");
				const reopened = temp.join("reopen-eval", path.basename(journal));
				await Bun.write(reopened, await Bun.file(journal).bytes());
				const reader = await SessionManager.open(reopened, temp.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					await reader.loadHistory();
					expect(reader.buildSessionContext().messages.filter(isEval)).toHaveLength(1);
				} finally {
					await reader.close();
				}
				session.abortHandoff();
				await withTimeout(Promise.all([session.abort(), operation]), 2_000, "Escape waited for the hook");
			} finally {
				release.resolve();
				await operation;
				manager.onEntryAppended = prior;
			}
		},
		async () => {
			observe();
			hook.resolve();
			await release.promise;
		},
	);
});

it("finishes the handoff while post-commit transcript rendering is held", async () => {
	await withHandoffJournal(async ({ session, journal, mock }) => {
		const rendering = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const presented = Promise.withResolvers<void>();
		const command = await startHandoffCommand(session, {
			renderInitialMessages: async () => {
				rendering.resolve();
				await release.promise;
			},
			present: () => {
				presented.resolve();
			},
		});
		try {
			await withTimeout(rendering.promise, 2_000, "transcript replay did not start");
			session.abortHandoff();
			await withTimeout(Promise.all([command.result, session.abort()]), 2_000, "transcript replay held Escape");
			await session.prompt("Send while transcript replay is held");
			expect(JSON.stringify(mock.calls[0])).toContain("Handoff durability summary marker");
			expect(await readCompactionIds(journal)).toHaveLength(1);
		} finally {
			release.resolve();
			await command.result;
			await withTimeout(presented.promise, 1_000, "the committed handoff was not presented");
		}
	});
});

for (const change of [
	"move",
	"cross-device move",
	"branch copy",
	"equal-size rewrite",
	"entry patch",
	"authoritative repair",
] as const) {
	it(`refuses a summary produced before a real session ${change}`, async () => {
		await withHandoffJournal(async ({ generate, manager, session, journal, storage, temp, mock }) => {
			const generating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			generate.mockImplementation(async () => {
				generating.resolve();
				await release.promise;
				return handoffDocument;
			});
			const result = session.handoff(undefined, { autoTriggered: true }).catch(error => error);
			let active = journal;
			try {
				await withTimeout(generating.promise, 2_000, "handoff generation never started");
				if (change === "move" || change === "cross-device move") {
					const rename =
						change === "cross-device move"
							? vi
									.spyOn(storage, "rename")
									.mockRejectedValueOnce(Object.assign(new Error("Cross-device link"), { code: "EXDEV" }))
							: undefined;
					try {
						await manager.moveTo(temp.path(), temp.join("moved"));
						if (rename) expect(rename).toHaveBeenCalledTimes(1);
					} finally {
						rename?.mockRestore();
					}
					active = manager.getSessionFile()!;
					expect(active).not.toBe(journal);
					expect(await Bun.file(journal).exists()).toBe(false);
				} else if (change === "branch copy") {
					active = manager.createBranchedSession(manager.getLeafId()!)!;
					await manager.flush();
					expect(active).not.toBe(journal);
					expect(await readCompactionIds(journal)).toEqual([]);
				} else if (change === "entry patch") {
					await manager.patchEntries([
						{ entryId: manager.getLeafId()!, message: { content: [{ type: "text", text: "Changed! reply" }] } },
					]);
					expect(await Bun.file(journal).text()).toContain('"customType":"entry_patch"');
				} else if (change === "authoritative repair") {
					const before = await storage.readJournalSnapshot(journal);
					await manager.recoverPersistenceFromCurrentState();
					expect((await storage.readJournalSnapshot(journal))?.identity).not.toBe(before?.identity);
				} else {
					const size = (await fs.stat(journal)).size;
					const id = manager.getLeafId()!;
					manager.updateEntryBody(id, item => {
						if (item.type === "message" && item.message.role === "assistant") {
							const text = item.message.content.find(block => block.type === "text")!;
							text.text = "Changed! reply";
						}
					});
					await manager.rewriteEntries();
					expect((await fs.stat(journal)).size).toBe(size);
					expect(await Bun.file(journal).text()).toContain("Changed! reply");
				}
			} finally {
				release.resolve();
				expect(await result).toBeInstanceOf(Error);
			}
			expect(await readCompactionIds(active)).toEqual([]);
			expect(handoffFiles(temp)).toEqual([]);
			await session.prompt("Continue from the authoritative branch");
			expect(mock.calls).toHaveLength(1);
			const payload = JSON.stringify(mock.calls[0]);
			expect(payload).toContain(
				change === "entry patch" || change === "equal-size rewrite" ? "Changed! reply" : "Original reply",
			);
			expect(payload).not.toContain("Handoff durability summary marker");
		});
	});
}

it("refuses a handoff generated before the writer lease was lost", async () => {
	const storage = new FileSessionStorage();
	const claim = storage.claimSession.bind(storage);
	let loseClaim: (() => void) | undefined;
	storage.claimSession = (id, file, options) => {
		const release = claim(id, file, options);
		if (release && options?.onLost) loseClaim = options.onLost;
		return release;
	};
	await withHandoffJournal(
		async ({ generate, manager, session, journal, temp, mock }) => {
			const generating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			generate.mockImplementation(async () => {
				generating.resolve();
				await release.promise;
				return handoffDocument;
			});
			const notices: string[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice.reason));
			const handoff = session.handoff(undefined, { autoTriggered: true }).catch((error: unknown) => error);
			try {
				await withTimeout(generating.promise, 2_000, "handoff generation did not start");
				if (!loseClaim) throw new Error("session did not take a writer claim");
				loseClaim();
				await manager.flush();
				expect(notices).toEqual(["open-elsewhere"]);
				expect(manager.getSessionFile()).not.toBe(journal);
			} finally {
				release.resolve();
			}
			expect(await handoff).toBeInstanceOf(Error);
			expect(await readCompactionIds(journal)).toEqual([]);
			expect(await readCompactionIds(manager.getSessionFile()!)).toEqual([]);
			expect(handoffFiles(temp)).toEqual([]);
			await session.prompt("Continue in the sibling journal");
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0])).toContain("Original reply");
		},
		undefined,
		storage,
	);
});

for (const reason of ["replaced", "contested"] as const) {
	it(`refuses a captured handoff after queued SQLite recovery moves a ${reason} journal`, async () => {
		await using temp = TempDir.createSync("@pi-handoff-queued-conflict-");
		const filename = temp.join("sessions.db");
		await using db = new SQL({ adapter: "sqlite", filename });
		await using peerDb = new SQL({ adapter: "sqlite", filename });
		const storage = await SqlSessionStorage.create({ client: db, claims: true });
		const peer = await SqlSessionStorage.create({ client: peerDb });
		const manager = SessionManager.create(temp.path(), temp.path(), storage, { suppressBreadcrumb: true });
		const file = manager.getSessionFile()!;
		const add = (content: string) => manager.appendMessage({ role: "user", content, timestamp: Date.now() });
		const notices: string[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice.reason));
		try {
			const first = add("original conversation");
			await manager.ensureOnDisk();
			await manager.flush();
			const source = await manager.captureHandoffJournal();
			expect(source?.file).toBe(file);
			if (reason === "replaced") {
				const replacement = SessionManager.create(temp.path(), temp.path(), peer, { suppressBreadcrumb: true });
				try {
					replacement.appendMessage({
						role: "user",
						content: "another session took this path",
						timestamp: Date.now(),
					});
					await replacement.ensureOnDisk();
					await replacement.flush();
					await peer.rename(replacement.getSessionFile()!, file);
				} finally {
					await replacement.close();
				}
			} else {
				await peer.load({ paths: [file] });
				const writer = peer.openWriter(file);
				await writer.append(
					`{"type":"custom","id":"peer-row","parentId":"${first}","customType":"competing-writer"}\n`,
				);
				await writer.close();
			}
			const original = await peer.readJournalSnapshot(file);
			const chunks = storage.readChunks!;
			let interruptedReads = 0;
			const interrupted =
				reason === "contested"
					? vi.spyOn(storage, "readChunks").mockImplementation(
							new Proxy(chunks, {
								apply(read, receiver, args) {
									if (args[0] === file) {
										interruptedReads++;
										throw new SessionReadConflictError(file);
									}
									return Reflect.apply(read, receiver, args);
								},
							}),
						)
					: undefined;
			try {
				add("continue after competing writer");
				await manager.flush();
			} finally {
				interrupted?.mockRestore();
			}
			if (reason === "contested") expect(interruptedReads).toBeGreaterThan(1);
			expect(notices).toEqual([reason]);
			const sibling = manager.getSessionFile()!;
			expect(sibling).not.toBe(file);
			const adopt = vi.fn();
			await expect(
				manager.appendConfirmedCompaction(
					"stale handoff",
					undefined,
					first,
					100,
					{},
					{
						source,
						prepare: () => ({ install: adopt }),
						committed() {},
					},
				),
			).rejects.toThrow("The active handoff journal changed");
			expect(adopt).not.toHaveBeenCalled();
			expect((await peer.readJournalSnapshot(file))?.bytes).toEqual(original?.bytes);
			const output = (await storage.readJournalSnapshot(sibling))?.bytes.toString();
			expect(output).toContain("continue after competing writer");
			expect(output).not.toContain("stale handoff");
		} finally {
			await manager.close();
		}
	});
}

for (const action of ["control", "delete", "atomic replacement", "move"] as const) {
	it(`handoff lifecycle: ${action} after real readback and before installation`, async () => {
		await withHandoffJournal(async ({ storage, manager, session, journal, temp }) => {
			const initial = await Bun.file(journal).text();
			const observed = Promise.withResolvers<string>();
			const release = Promise.withResolvers<void>();
			const read = storage.readJournalSnapshot.bind(storage);
			const spy = vi.spyOn(storage, "readJournalSnapshot").mockImplementation(async file => {
				const snapshot = await read(file);
				if (file === journal && snapshot) {
					const rows = Bun.JSONL.parse(snapshot.bytes.toString()) as SessionEntry[];
					const id = rows.find(row => row.type === "compaction")?.id;
					if (id) {
						observed.resolve(id);
						await release.promise;
					}
				}
				return snapshot;
			});
			const handoff = session.handoff(undefined, { autoTriggered: true }).catch((error: unknown) => error);
			try {
				const id = await withTimeout(observed.promise, 2000, "did not read the committed bytes");
				expect(manager.getEntry(id)).toBeUndefined();
				expect(await readCompactionIds(journal)).toEqual([id]);
				if (action === "delete") await new FileSessionStorage().deleteSessionWithArtifacts(journal);
				if (action === "atomic replacement") await new FileSessionStorage().writeLinesAtomic(journal, [initial]);
				if (action === "move") await new FileSessionStorage().rename(journal, temp.join("moved.jsonl"));
				release.resolve();
				const result = await withTimeout(handoff, 2000, "caller never finished");
				const active = (await Bun.file(journal).exists()) ? await readCompactionIds(journal) : [];
				const live = manager.getBranch().some(entry => entry.id === id);
				console.info(
					JSON.stringify({
						action,
						returnedDocument: !(result instanceof Error),
						active,
						live,
						markdown: handoffFiles(temp).length,
					}),
				);
				if (action === "control") {
					expect(result).toMatchObject({ document: handoffDocument });
					expect(live && active.includes(id)).toBe(true);
				} else {
					expect(active).toEqual([]);
					expect(live).toBe(false);
					expect(result).toBeInstanceOf(Error);
					expect(handoffFiles(temp)).toEqual([]);
					const prompt = session.prompt("Recover after supersession").catch((error: unknown) => error);
					await withTimeout(prompt, 1000, "the next prompt was left waiting on a superseded journal");
				}
			} finally {
				release.resolve();
				await handoff;
				spy.mockRestore();
			}
		});
	});
}

it("handoff lifecycle: a positively acknowledged append overwritten before the first read finishes the wait for later prompts", async () => {
	await withHandoffJournal(async ({ storage, manager, session, journal }) => {
		const initial = await Bun.file(journal).text();
		const append = storage.appendJournal.bind(storage);
		const ack = Promise.withResolvers<void>();
		const read = Promise.withResolvers<void>();
		const originalRead = storage.readJournalSnapshot.bind(storage);
		let replaced = false;
		const spy = vi.spyOn(storage, "readJournalSnapshot").mockImplementation(async file => {
			const snapshot = await originalRead(file);
			if (replaced) read.resolve();
			return snapshot;
		});
		storage.appendJournal = (...args) => {
			const receipt = append(...args);
			return {
				...receipt,
				result: receipt.result.then(async outcome => {
					expect(outcome.kind).toBe("committed");
					expect(await readCompactionIds(journal)).toHaveLength(1);
					await new FileSessionStorage().writeLinesAtomic(journal, [initial]);
					replaced = true;
					ack.resolve();
					return outcome;
				}),
			};
		};
		const handoff = session.handoff(undefined, { autoTriggered: true }).catch((error: unknown) => error);
		try {
			await withTimeout(ack.promise, 1500, "replacement never finished");
			await withTimeout(read.promise, 1500, "reconciliation never read the replacement");
			expect(await readCompactionIds(journal)).toEqual([]);
			expect(await withTimeout(handoff, 900, "superseded handoff stayed pending")).toBeInstanceOf(Error);
			const prompt = session.prompt("Continue after confirmed supersession").catch((error: unknown) => error);
			await withTimeout(prompt, 900, "prompt stayed pending after supersession");
			expect(manager.getBranch().some(row => row.type === "compaction")).toBe(false);
		} finally {
			session.abortHandoff();
			spy.mockRestore();
		}
	});
});

for (const operation of ["new", "switch"] as const) {
	for (const point of ["before submission", "after commitment"] as const) {
		it(`handoff replacement: ${operation} session ${point}`, async () => {
			await withHandoffJournal(async ({ storage, manager, session, journal, temp }) => {
				const target = SessionManager.create(temp.path(), temp.path(), new FileSessionStorage());
				target.appendMessage({ role: "user", content: "replacement session", timestamp: Date.now() });
				target.appendMessage(createAssistantMessage("replacement reply"));
				await target.flush();
				const targetPath = target.getSessionFile()!;
				await target.close();
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const read = storage.readJournalSnapshot.bind(storage);
				let armed = true;
				const spy = vi.spyOn(storage, "readJournalSnapshot").mockImplementation(async file => {
					const snap = await read(file);
					if (
						file === journal &&
						armed &&
						snap &&
						(point === "before submission" || snap.bytes.includes(Buffer.from('"type":"compaction"')))
					) {
						armed = false;
						entered.resolve();
						await release.promise;
					}
					return snap;
				});
				const handoff = session.handoff(undefined, { autoTriggered: true }).catch((error: unknown) => error);
				let replacement: Promise<boolean | Error> | undefined;
				try {
					await withTimeout(entered.promise, 2000, "handoff did not reach held stage");
					replacement = (
						operation === "new" ? session.newSession() : session.switchSession(targetPath, { keepModel: true })
					).catch((error: Error) => error);
					expect(await withTimeout(handoff, 750, "replacement did not cancel handoff caller")).toBeInstanceOf(
						Error,
					);
					const rows = await readCompactionIds(journal);
					expect(rows).toHaveLength(point === "before submission" ? 0 : 1);
					const status = await Promise.race([
						replacement.then(result => (result instanceof Error ? result.message : result)),
						Bun.sleep(500).then(() => "held"),
					]);
					console.info(
						JSON.stringify({
							operation,
							point,
							replacement: status,
							journalRows: rows.length,
							activePathChanged: manager.getSessionFile() !== journal,
						}),
					);
					expect(status).toBe(true);
					if (point === "after commitment") {
						await expect(manager.setSessionFile(journal)).rejects.toThrow("The active handoff journal changed");
					}
				} finally {
					release.resolve();
					await handoff;
					await replacement;
					spy.mockRestore();
				}
			});
		});
	}
}

for (const stage of [
	"generation",
	"prefix read",
	"journal staging",
	"rename dispatched",
	"readback",
	"Markdown staging",
	"extension hook",
] as const) {
	it(`handoff close: close holding ${stage}`, async () => {
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const hold = async () => {
			arrived.resolve();
			await release.promise;
		};
		await withHandoffJournal(
			async ({ storage, manager, session, journal, generate, temp }) => {
				let restore = () => {};
				if (stage === "generation") {
					generate.mockImplementation(async () => {
						await hold();
						return handoffDocument;
					});
				} else if (stage === "prefix read" || stage === "readback") {
					const read = storage.readJournalSnapshot.bind(storage);
					const spy = vi.spyOn(storage, "readJournalSnapshot").mockImplementation(async file => {
						const snapshot = await read(file);
						if (stage === "prefix read" || snapshot?.bytes.includes(Buffer.from('"type":"compaction"')))
							await hold();
						return snapshot;
					});
					restore = () => spy.mockRestore();
				} else if (stage === "journal staging") {
					const write = fs.writeFile.bind(fs);
					const spy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
						const [file] = args;
						if (typeof file === "string" && path.basename(file).startsWith(`.${path.basename(journal)}.`))
							await hold();
						return write(...args);
					});
					restore = () => spy.mockRestore();
				} else if (stage === "rename dispatched") {
					const rename = fs.rename.bind(fs);
					const target = await fs.realpath(journal);
					const spy = vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
						if (args[1] === target) await hold();
						return rename(...args);
					});
					restore = () => spy.mockRestore();
				} else if (stage === "Markdown staging") {
					const write = Bun.write.bind(Bun);
					const spy = vi.spyOn(Bun, "write").mockImplementation(async (...args) => {
						if (
							typeof args[0] === "string" &&
							args[0].startsWith(temp.path()) &&
							path.basename(args[0]).startsWith("handoff-")
						)
							await hold();
						return Reflect.apply(write, Bun, args);
					});
					restore = () => spy.mockRestore();
				}
				const handoff = session.handoff(undefined, { autoTriggered: true }).catch((error: unknown) => error);
				let stopping: Promise<void> | undefined;
				try {
					await withTimeout(arrived.promise, 2500, "stage was never reached");
					const beforeRelease = (await readCompactionIds(journal)).length;
					const marksBefore = handoffFiles(temp).length;
					const afterSend = ["rename dispatched", "readback", "Markdown staging", "extension hook"].includes(
						stage,
					);
					const afterCommit = afterSend && stage !== "rename dispatched";
					const wait = manager.waitForHandoffJournal();
					stopping = manager.close();
					const kind = await Promise.race([
						Promise.all([handoff, stopping]).then(([value]) =>
							value instanceof Error ? "cancelled" : "document",
						),
						Bun.sleep(350).then(() => "held"),
					]);
					release.resolve();
					await withTimeout(Promise.all([handoff, stopping]), 3000, "stop never completed after release");
					if (wait) await withTimeout(wait, 3000, "publication wait never completed after release");
					const afterRelease = (await readCompactionIds(journal)).length;
					const marksAfter = handoffFiles(temp).length;
					expect(marksAfter).toBe(marksBefore);
					expect(beforeRelease).toBe(afterCommit ? 1 : 0);
					expect(afterRelease).toBe(afterSend ? 1 : 0);
					expect(kind).not.toBe("held");
				} finally {
					release.resolve();
					await handoff;
					await stopping;
					restore();
				}
			},
			stage === "extension hook" ? hold : undefined,
		);
	});
}

it("handoff lifecycle: final validation and installation exclude a competing delete", async () => {
	await withHandoffJournal(async ({ storage, manager, session, journal }) => {
		const arrived = Promise.withResolvers<void>();
		const resumeRead = Promise.withResolvers<void>();
		const read = storage.readJournalSnapshot.bind(storage);
		let committedReads = 0;
		const spy = vi.spyOn(storage, "readJournalSnapshot").mockImplementation(async file => {
			const snapshot = await read(file);
			if (
				file === journal &&
				snapshot?.bytes.includes(Buffer.from('"type":"compaction"')) &&
				++committedReads === 2
			) {
				arrived.resolve();
				await resumeRead.promise;
			}
			return snapshot;
		});
		const handoff = session.handoff(undefined, { autoTriggered: true }).catch((error: unknown) => error);
		let deletion: Promise<void> | undefined;
		try {
			await withTimeout(arrived.promise, 2_000, "handoff never reached final validation");
			const gate = path.join(path.dirname(journal), `.${path.basename(journal)}.lock.os`);
			expect(FileLock.isHeld(gate)).toBe(true);
			deletion = new FileSessionStorage().unlink(journal);
			expect(manager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
			resumeRead.resolve();
			expect(await handoff).toMatchObject({ document: handoffDocument });
			await deletion;
			expect(await Bun.file(journal).exists()).toBe(false);
		} finally {
			resumeRead.resolve();
			await Promise.allSettled([handoff, deletion]);
			spy.mockRestore();
		}
	});
});

for (const acknowledgement of ["delivered", "lost"] as const) {
	it(`fresh supersession: journal move after ${acknowledgement} acknowledgement`, async () => {
		let hooks = 0;
		await withHandoffJournal(
			async ({ storage, manager, session, journal, temp, mock }) => {
				const peer = new FileSessionStorage();
				const movedPath = temp.join("superseded.jsonl");
				const before = storage.appendJournal.bind(storage);
				const moved = Promise.withResolvers<void>();
				const readMissing = Promise.withResolvers<void>();
				const originalRead = storage.readJournalSnapshot.bind(storage);
				const originalRename = fs.rename.bind(fs);
				const trap = vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
					await originalRename(...args);
					if (acknowledgement === "lost" && args[1] === journal) {
						throw Object.assign(new Error("lost reply after actual rename"), { code: "EIO" });
					}
				});
				let initialOutcome: string | undefined;
				let outcomeNow: (() => string) | undefined;
				storage.readJournalSnapshot = async file => {
					const snapshot = await originalRead(file);
					if (file === journal && initialOutcome && !snapshot) readMissing.resolve();
					return snapshot;
				};
				storage.appendJournal = (...args) => {
					const receipt = before(...args);
					outcomeNow = () => receipt.view().kind;
					const result = (async () => {
						const outcome = await receipt.result;
						initialOutcome = outcome.kind;
						expect(await readCompactionIds(journal)).toHaveLength(1);
						await peer.rename(journal, movedPath);
						moved.resolve();
						return outcome;
					})();
					return { ...receipt, result };
				};
				const handoff = session.handoff(undefined, { autoTriggered: true }).catch((e: unknown) => e);
				try {
					await withTimeout(moved.promise, 1600, "did not move the confirmed file");
					await withTimeout(readMissing.promise, 1600, "did not inspect the missing active path");
					const state = await Promise.race([
						handoff.then(result => (result instanceof Error ? "conflict" : "document")),
						Bun.sleep(650).then(() => "pending"),
					]);
					const waiter = manager.waitForHandoffJournal();
					const waitState = await Promise.race([
						waiter?.then(
							() => "settled",
							() => "conflict",
						) ?? Promise.resolve("clear"),
						Bun.sleep(200).then(() => "pending"),
					]);
					session.abortHandoff();
					await withTimeout(handoff, 700, "Escape did not release the handoff");
					const prompt = session.prompt("Continue after the old journal moved").catch(() => undefined);
					const promptState = await Promise.race([
						prompt.then(() => "returned"),
						Bun.sleep(350).then(() => "pending"),
					]);
					console.info(
						"supersession-witness",
						JSON.stringify({
							acknowledgement,
							initialOutcome,
							state,
							journalPresent: await Bun.file(journal).exists(),
							movedEntries: await readCompactionIds(movedPath),
							waitState,
							promptState,
							providerCalls: mock.calls.length,
							hooks,
							markdown: handoffFiles(temp).length,
						}),
					);
					expect(initialOutcome).toBe(acknowledgement === "lost" ? "unresolved" : "committed");
					expect([state, waitState, promptState, hooks]).toEqual(["conflict", "conflict", "returned", 0]);
					expect(outcomeNow?.()).toBe(initialOutcome);
					expect(mock.calls).toHaveLength(0);
					expect(handoffFiles(temp)).toEqual([]);
				} finally {
					trap.mockRestore();
					session.abortHandoff();
					await handoff;
				}
			},
			async () => {
				hooks++;
			},
		);
	});
}
