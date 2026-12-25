/**
 * Real history-guard failures for tests: a session whose file-storage open reads from its newest compaction's cut,
 * whose manager throws the fence there, and a guard whose callback has settled. Each failure is thrown by the manager
 * and recorded in its ledger, as a product read meets it.
 */
import { expect, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	type HistoryGuardFailure,
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
	setOrphanedHistoryFailureSink,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { type HistoryGuard, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

export type HistoryFailureKind = "fence" | "revoked";
export const HISTORY_FAILURE_KINDS: HistoryFailureKind[] = ["fence", "revoked"];

/** What the ledger's label names for each kind. */
export const HISTORY_FAILURE_LABELS: Record<HistoryFailureKind, string> = {
	fence: "a read past the history fence",
	revoked: "a read on an ended history guard",
};

/**
 * Writes a session of about 1.3 MB under `dir` whose compaction keeps its last 25 messages, so a file-storage open
 * reads it from that compaction's cut. Answers its file.
 */
export async function writeSessionReadFromItsCut(dir: string): Promise<string> {
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	const ids: string[] = [];
	for (let n = 0; n < 320; n++) {
		const content = `pad${n} `.repeat(800).slice(0, 4_000);
		ids.push(manager.appendMessage({ role: "user", content, timestamp: Date.now() }));
	}
	manager.appendCompaction("summary of the padding", undefined, ids[ids.length - 25]!, 1_000);
	const file = manager.getSessionFile()!;
	await manager.close();
	return file;
}

/** A manager over `file` opened from its cut, and a guard of it whose callback has settled. */
export interface OpenedFromCut {
	manager: SessionManager;
	endedGuard: HistoryGuard;
}

export async function openFromCut(file: string, dir: string): Promise<OpenedFromCut> {
	const manager = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	expect(manager.isHistoryLoaded()).toBe(false);
	let endedGuard: HistoryGuard | undefined;
	await manager.withHistory(guard => {
		endedGuard = guard;
	});
	return { manager, endedGuard: endedGuard! };
}

/** Meets `kind`'s failure as a read does, and answers the error the manager threw and recorded. */
export function meetHistoryFailure(kind: HistoryFailureKind, opened: OpenedFromCut): HistoryGuardFailure {
	try {
		if (kind === "fence") opened.manager.getEntries();
		else opened.endedGuard.assertOpen("read in a test-only path");
	} catch (error) {
		expect(error).toBeInstanceOf(kind === "fence" ? SessionHistoryNotLoadedError : HistoryGuardRevokedError);
		return error as HistoryGuardFailure;
	}
	throw new Error(`expected the ${kind} to throw`);
}

/** The guard `view.withHistory` hands a plugin's read, kept past the read's end. */
export async function keepGuard(view: SessionManager): Promise<HistoryGuard> {
	let kept: HistoryGuard | undefined;
	await view.withHistory(guard => {
		kept = guard;
	});
	return kept!;
}

/** A synchronous read through `view` as `kind` asks: past the cut, or on `kept`, a guard whose read has ended. */
export function readPastNow(kind: HistoryFailureKind, view: SessionManager, kept: HistoryGuard): void {
	if (kind === "fence") view.getEntries();
	else kept.assertOpen("read a plugin's kept guard");
}

/** The process sink swapped for a recorder; `restore` puts the earlier sink back. */
export function captureHistoryFailureSink(): {
	reports: Array<{ work: string; error: HistoryGuardFailure }>;
	restore: () => void;
} {
	const reports: Array<{ work: string; error: HistoryGuardFailure }> = [];
	const restore = setOrphanedHistoryFailureSink((work, error) => reports.push({ work, error }));
	return { reports, restore };
}

/** One macrotask: a turn end's flush runs one after the turn's maintenance settles. */
export function macrotask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/**
 * An `AgentSession` over a session opened from its cut, its mock model answering each prompt with `responses`;
 * `options.extension`, when given, is its one plugin, and `options.asyncJobs`, when given, the agent id it runs as and
 * the job manager whose jobs that agent owns, as the async-delivery tests build a session.
 */
export interface ResumedSession extends OpenedFromCut {
	session: AgentSession;
	close(): Promise<void>;
}

export async function openResumedSession(
	file: string,
	dir: string,
	responses: MockResponseSource = [{ content: ["acknowledged"] }, { content: ["again"] }],
	options: {
		extension?: ExtensionFactory;
		asyncJobs?: { agentId: string; manager: AsyncJobManager };
	} = {},
): Promise<ResumedSession> {
	const opened = await openFromCut(file, dir);
	const mock = createMockModel({ provider: "openai", id: "gpt-test", responses });
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("openai", "test-key");
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const modelRegistry = new ModelRegistry(authStorage);
	let extensionRunner: ExtensionRunner | undefined;
	if (options.extension) {
		const runtime = new ExtensionRuntime();
		const plugin = await loadExtensionFromFactory(
			options.extension,
			dir,
			new EventBus(),
			runtime,
			"<resumed-session>",
		);
		extensionRunner = new ExtensionRunner([plugin], runtime, dir, opened.manager, modelRegistry);
	}
	const session = new AgentSession({
		agent,
		sessionManager: opened.manager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry,
		extensionRunner,
		agentId: options.asyncJobs?.agentId,
		asyncJobManager: options.asyncJobs?.manager,
	});
	return {
		...opened,
		session,
		close: async () => {
			await session.dispose();
			authStorage.close();
		},
	};
}

/**
 * Makes each assistant message's store meet `kind`'s failure, which the session's event boundary then reports as an
 * `error` notice ("Handling the agent's message_end event failed"). Answers the errors thrown.
 */
export function failAssistantStore(kind: HistoryFailureKind, opened: OpenedFromCut): { thrown: HistoryGuardFailure[] } {
	const thrown: HistoryGuardFailure[] = [];
	const append = opened.manager.appendMessage.bind(opened.manager);
	spyOn(opened.manager, "appendMessage").mockImplementation(message => {
		if (message.role === "assistant") {
			const error = meetHistoryFailure(kind, opened);
			thrown.push(error);
			throw error;
		}
		return append(message);
	});
	return { thrown };
}

/**
 * The waits a test closes a session during, and which of them were still pending at the close. A test that counts a
 * wait as a waiter at the close checks that the wait had not returned by then: a wait that returned at once proves
 * nothing about its hold.
 */
export class PendingWaits {
	readonly #pending = new Map<string, number>();
	readonly #reached = new Map<string, PromiseWithResolvers<void>>();
	#atClose: string[] | undefined;

	/** Counts `wait` as pending under `name` until it settles. Answers `wait`. */
	track<T>(name: string, wait: Promise<T>): Promise<T> {
		this.#pending.set(name, (this.#pending.get(name) ?? 0) + 1);
		const settle = (): void => {
			this.#pending.set(name, this.#pending.get(name)! - 1);
		};
		wait.then(settle, settle);
		this.#reachedOf(name).resolve();
		return wait;
	}

	/** Settles once a wait named `name` started. */
	reached(name: string): Promise<void> {
		return this.#reachedOf(name).promise;
	}

	#reachedOf(name: string): PromiseWithResolvers<void> {
		let reached = this.#reached.get(name);
		if (!reached) {
			reached = Promise.withResolvers<void>();
			this.#reached.set(name, reached);
		}
		return reached;
	}

	/**
	 * Calls through `target`'s `method` and tracks each call that answers a promise under "`method` from `caller`",
	 * where `caller` is the source function that made it with its file ("test" for test code), so one call site's wait
	 * is told from another's whatever waiter it passes. A call that answers no promise waits on nothing.
	 */
	spy<T extends object, K extends keyof T & string>(target: T, method: K): void {
		const call = target[method] as (...args: unknown[]) => unknown;
		const waits = this;
		spyOn(target, method as never).mockImplementation(function (this: unknown, ...args: unknown[]) {
			const result = call.apply(this, args);
			if (!(result instanceof Promise)) return result;
			return waits.track(`${method} from ${sourceCaller(new Error().stack)}`, result);
		} as never);
	}

	/** Records the waits pending now as those pending at the close; a later call records nothing. */
	recordClose(): void {
		this.#atClose ??= [...this.#pending].filter(([, count]) => count > 0).map(([name]) => name);
	}

	/** Whether a wait named `name` was pending when {@link recordClose} ran. */
	pendingAtClose(name: string): boolean {
		if (!this.#atClose) throw new Error("No close was recorded");
		return this.#atClose.includes(name);
	}
}

/** The source function whose call `stack` records, with its file: its first frame under a `src` directory, or "test". */
function sourceCaller(stack: string | undefined): string {
	const frame = stack?.split("\n").find(line => line.includes("/src/"));
	const match = frame?.trim().match(/^at (?:async )?(\S+) \(.*\/([^/]+?):\d+:\d+\)$/);
	return match ? `${match[1]} (${match[2]})` : "test";
}
