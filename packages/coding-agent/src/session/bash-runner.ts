import * as path from "node:path";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import {
	ABORT_STOP_WAIT_MS,
	type BashPtyOptions,
	type BashResult,
	drainAbortedShells,
	executeBash as executeBashCommand,
	releaseShellSessions,
} from "../exec/bash-executor";
import type { ExtensionRunner } from "../extensibility/extensions";
import { outputMeta } from "../tools/output-meta";
import { clampTimeout } from "../tools/tool-timeouts";
import type { BashExecutionMessage } from "./messages";
import { LeftTranscriptWriteError, SessionEntryRefusedError, type SessionJournalView } from "./session-manager";

import { cfgToolsMaxTimeout } from "../tools/settings";

/** Destination that owns a bash result after a session or branch transition. */
export type BashAppendDestination =
	| { kind: "current"; manager: SessionJournalView }
	| { kind: "detached"; manager: SessionJournalView }
	| { kind: "branch"; manager: SessionJournalView; parentId: string | null };

/** Reference-counted session target captured when a bash execution starts. */
export interface BashSessionTarget {
	sessionId: string;
	refs: number;
	destination?: BashAppendDestination;
	pending?: Promise<BashAppendDestination>;
	/** The results appended to a detached destination: its close checks each against its storage. */
	detachedEntries?: WrittenBashResult[];
	/** Stops handing the detached destination's own write failures to the live session. */
	stopReports?: () => void;
}

interface PendingBashMessage {
	target: BashSessionTarget;
	message: BashExecutionMessage;
	/** The store refused it once before writing any of it; a second refusal does not queue it again. */
	refused?: true;
}

/** A Bash result the session did not save: its append failed, or the close of its journal could not store it. */
export interface LostBashResult {
	command: string;
	/** The error of the append, or of the journal's close. */
	error: string;
}

/** A Bash result appended to a session's journal: the manager and the entry that hold it. */
export interface WrittenBashResult {
	command: string;
	manager: SessionJournalView;
	entryId: string;
}

/** The manager and the entry that hold an appended Bash result. */
type AppendedEntry = Omit<WrittenBashResult, "command">;

/** What an owned append did: the store refused it before writing any of it, or it appended it (to `appended`). */
type AppendOutcome = { refusal: SessionEntryRefusedError } | { appended: AppendedEntry | undefined };

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** What a person reads about a {@link LostBashResult}: the command, and why its result is not in the session. */
export function describeLostBashResult(lost: LostBashResult): string {
	return `The Bash result of \`${lost.command}\` was not saved to the session: ${lost.error}`;
}

/**
 * Names each of `results` that its journal's storage does not hold, after that journal's close rejected with
 * `closeError`: logged at error level and handed to `onLost` with the close's error. Call it only once the close has
 * settled, and only when it rejected: a close that stores the results names none of them.
 */
export function nameUnstoredBashResults(
	results: readonly WrittenBashResult[],
	closeError: unknown,
	onLost: (lost: LostBashResult) => void,
): void {
	for (const result of results) {
		if (result.manager.isEntryStored(result.entryId)) continue;
		const lost = { command: result.command, error: errorText(closeError) };
		logger.error("Bash result lost: its journal could not store it", lost);
		onLost(lost);
	}
}

export interface BashExecuteOptions {
	excludeFromContext?: boolean;
	useUserShell?: boolean;
	pty?: BashPtyOptions;
	/** Receives the `bashExecution` message the run is recorded as, once it is persisted or queued for a mid-turn flush. */
	onRecorded?: (message: BashExecutionMessage) => void;
}

/** Ownership snapshot spanning a session or branch transition. */
export interface BashSessionTransition {
	oldTarget: BashSessionTarget;
	newTarget: BashSessionTarget;
	oldSessionId: string;
	oldSessionFile: string | undefined;
	oldLeafId: string | null;
	detachedManager: SessionJournalView | undefined;
	resolveOld: ((destination: BashAppendDestination) => void) | undefined;
	resolveNew: (destination: BashAppendDestination) => void;
}

/**
 * A manual bash run whose stop is not confirmed: `running` when it was still going when the stop
 * stopped waiting for it, `no_word` when the shell stopped it but gave no word that it ended.
 */
export interface UnconfirmedBashRun {
	command: string;
	reason: "running" | "no_word";
}

/** A manual bash command in flight, or one whose end was never confirmed. */
interface BashRun {
	command: string;
	/** Settles once the run ends (`true`) or the shell gives up on it without its end (`false`). */
	end: Promise<boolean>;
	/** The shell gave no word of the run's end: nothing confirms it later, so the run stays unconfirmed. */
	noWord?: true;
	/**
	 * Its stop was already reported as not confirmed (by its result, or by a stop's answer): a later stop names it
	 * again at once and never waits for it, since the wait it already had did not end it.
	 */
	declared?: true;
}

/** Capabilities the bash runner borrows from its owning session. */
export interface BashRunnerHost {
	agent: Agent;
	sessionManager: SessionJournalView;
	settings: Settings;
	extensionRunner(): ExtensionRunner | undefined;
	isStreaming(): boolean;
	/**
	 * Tells the live session's user of a Bash result that a detached journal (the transcript a session switch left)
	 * could not store. Its command may have answered success already, so this is the one report that reaches them.
	 */
	reportLostBashResult(lost: LostBashResult): void;
}

/** Owns bash execution and preserves result ownership across transcript transitions. */
export class BashRunner {
	readonly #host: BashRunnerHost;
	#abortControllers = new Set<AbortController>();
	/**
	 * One per run in flight, or whose end was never confirmed: a run leaves only once its end is confirmed,
	 * which can be after its result, and never when the shell gave no word of it.
	 */
	#runs = new Set<BashRun>();
	/** Session ids of cancelled commands; a command keeps the id it started under across transitions. */
	#cancelledSessionIds = new Set<string>();
	#pendingMessages: PendingBashMessage[] = [];
	#sessionTarget: BashSessionTarget;

	constructor(host: BashRunnerHost) {
		this.#host = host;
		this.#sessionTarget = {
			sessionId: host.sessionManager.getSessionId(),
			refs: 0,
			destination: { kind: "current", manager: host.sessionManager },
		};
	}

	/** Executes a bash command while retaining the session and branch that owned its start. */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: BashExecuteOptions,
	): Promise<BashResult> {
		const target = this.#captureSessionTarget();
		let targetTransferred = false;
		const excludeFromContext = options?.excludeFromContext === true;
		const cwd = this.#host.sessionManager.getCwd();
		try {
			// Registered before the `user_bash` hook: a cancel (`abort_bash`, Esc) during the hook reaches
			// this command, and the executor then starts no shell for it.
			const abortController = new AbortController();
			this.#abortControllers.add(abortController);
			const commandEnd = Promise.withResolvers<boolean>();
			const record: BashRun = { command, end: commandEnd.promise };
			this.#runs.add(record);
			const run: { ended?: Promise<boolean> } = {};
			let result: BashResult;
			try {
				const extensionRunner = this.#host.extensionRunner();
				if (extensionRunner?.hasHandlers("user_bash")) {
					const hookResult = await extensionRunner.emitUserBash({
						type: "user_bash",
						command,
						excludeFromContext,
						cwd,
					});
					if (hookResult?.result) {
						targetTransferred = true;
						await this.#recordResultForTarget(target, command, hookResult.result, options);
						return hookResult.result;
					}
				}

				// The hook's adapter forwards only entries that differ from the baseline
				// it is handed, and the child shell starts from the (cached, filtered)
				// spawn env — NOT from live process.env. Diffing against process.env
				// cancels out any variable an extension both mirrors into process.env
				// and injects via its hook (e.g. the secretsd session token file), so
				// hand the hook the env the child will actually receive. Pass a copy:
				// this.#host.settings.getShellConfig().env is a cached, shared object,
				// and a legacy hook that mutates its context.env in place (a supported
				// pattern) would otherwise poison that cache for every later command.
				const shellEnv =
					options?.useUserShell === true
						? extensionRunner
								?.getRegisteredTool("bash")
								?.definition.shellEnv?.({ command, cwd, env: { ...this.#host.settings.getShellConfig().env } })
						: undefined;

				result = await executeBashCommand(command, {
					onChunk,
					signal: abortController.signal,
					sessionKey: target.sessionId,
					// A command still pending when its session was left must not keep a
					// shell under that session after the transition released its shells.
					isSessionCurrent: () => this.#host.sessionManager.getSessionId() === target.sessionId,
					cwd,
					timeout: clampTimeout("bash", undefined, cfgToolsMaxTimeout.get(this.#host.settings)) * 1000,
					onMinimizedSave: originalText => this.#saveOriginalArtifact(target, originalText),
					onRun: ended => {
						run.ended = ended;
					},
					env: shellEnv,
					useUserShell: options?.useUserShell,
					pty: options?.pty,
				});
			} finally {
				this.#abortControllers.delete(abortController);
				// A cancelled result waits for its run only up to a bound, so the run may still be going.
				void (run.ended ?? Promise.resolve(true)).then(ended => {
					// Before the end settles, so a stop waiting on it reads the record's final state.
					if (ended) this.#runs.delete(record);
					else record.noWord = true;
					commandEnd.resolve(ended);
				});
			}
			// A run whose stop is not confirmed may still be going: drain it like a cancelled one.
			if (result.cancelled || result.stopUnconfirmed) this.#cancelledSessionIds.add(target.sessionId);
			if (result.stopUnconfirmed) record.declared = true;
			targetTransferred = true;
			await this.#recordResultForTarget(target, command, result, options);
			return result;
		} finally {
			if (!targetTransferred) await this.#releaseSessionTarget(target);
		}
	}

	/** Records a bash result supplied outside executeBash in the current ownership scope. */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const target = this.#captureSessionTarget();
		const message = this.#createMessage(command, result, options);
		if (this.#host.isStreaming() && target === this.#sessionTarget) {
			this.#pendingMessages.push({ target, message });
			return;
		}
		if (target.destination) {
			try {
				this.#appendForTarget(target, target.destination, message);
			} finally {
				// A detached journal's close names what it could not store (see #closeDetached).
				void this.#releaseSessionTarget(target).catch(() => undefined);
			}
			return;
		}
		void this.#appendOwnedMessage(target, message).catch(error => {
			logger.error("Failed to record bash result in its owning session", { error: String(error) });
		});
	}

	/** Cancels every running bash command. */
	abort(): void {
		for (const abortController of this.#abortControllers) abortController.abort();
	}

	/**
	 * Cancels the bash commands running at this call and waits for each one's run to end, up to
	 * {@link ABORT_STOP_WAIT_MS}, and returns the runs whose stop is not confirmed: those still going
	 * at that bound, and those the shell gave no word of an end for, at this call or before (empty
	 * once every run has ended). A run stays unconfirmed until its end is confirmed, so a repeated
	 * stop names it again; a run already reported unconfirmed is named at once and never waited for
	 * again, so it costs a later stop (an Esc on a model turn, a session switch) no time. A command
	 * that starts after this call is not its target: `abort_bash` frames and `bash` frames race, and a
	 * stop must not cancel the command that followed it. With no run at this call it answers in the
	 * same task.
	 */
	async stop(): Promise<UnconfirmedBashRun[]> {
		const targets = [...this.#runs];
		for (const abortController of [...this.#abortControllers]) abortController.abort();
		// Every session `abort` waits on this stop: a task boundary here would let a promise the abort rejects
		// (a pending handoff) reject before its caller has attached a handler.
		if (targets.length === 0) return [];
		const waited = targets.filter(target => !target.declared);
		if (waited.length > 0) {
			const { promise: elapsed, resolve } = Promise.withResolvers<void>();
			const timer = setTimeout(resolve, ABORT_STOP_WAIT_MS);
			try {
				await Promise.race([Promise.all(waited.map(target => target.end)), elapsed]);
			} finally {
				clearTimeout(timer);
			}
		}
		// A run whose native end has already settled leaves `#runs` a few promise steps later (its end is read
		// through the executor's `onRun` chain). Those steps run before the next task: read the set after them,
		// so a run that has ended is never named. It costs no wait: nothing here waits for a run.
		await new Promise<void>(resolve => setImmediate(resolve));
		const unconfirmed = targets.filter(target => this.#runs.has(target));
		for (const target of unconfirmed) target.declared = true;
		return unconfirmed.map(target => ({ command: target.command, reason: target.noWord ? "no_word" : "running" }));
	}

	/** Waits for every cancelled command's native TERM→KILL cleanup, whichever session it started under. */
	async drainCancelled(): Promise<void> {
		await Promise.all([...this.#cancelledSessionIds].map(drainAbortedShells));
	}

	/** Whether a bash command is currently running. */
	get isRunning(): boolean {
		return this.#abortControllers.size > 0;
	}

	/** Whether bash results are waiting for a safe persistence boundary. */
	get hasPendingMessages(): boolean {
		return this.#pendingMessages.length > 0;
	}

	/**
	 * Flushes deferred bash results without changing their captured ownership. A `stop` that answers true before an
	 * append ends the flush there: the results not yet appended stay queued, ahead of any queued since. An append
	 * that throws ends it too, with the results after it queued the same way, so one failed write never drops a later
	 * result, and the flush throws. The failed result itself:
	 * - the store refused it before writing any of it ({@link SessionEntryRefusedError}): it goes back to the front
	 *   of the queue, the next flush writes it ahead of the rest, and the flush throws the refusal. A second refusal
	 *   of it is a failure as below.
	 * - any other failure may have written it, so it is not appended again: it is logged at error level as lost,
	 *   handed to `onLost`, which a caller that will not throw the error (an aborted navigation) reports, and the
	 *   flush throws an error that names its command ({@link describeLostBashResult}), the append's error its cause.
	 * Each result appended to a journal that stays open is handed to `onWritten` with the entry that holds it.
	 */
	async flushPending(
		stop?: () => boolean,
		onLost?: (lost: LostBashResult) => void,
		onWritten?: (written: WrittenBashResult) => void,
	): Promise<void> {
		if (this.#pendingMessages.length === 0) return;
		const pending = this.#pendingMessages;
		this.#pendingMessages = [];
		for (let index = 0; index < pending.length; index++) {
			if (stop?.()) {
				this.#pendingMessages = [...pending.slice(index), ...this.#pendingMessages];
				return;
			}
			const queued = pending[index];
			let outcome: AppendOutcome;
			try {
				outcome = await this.#appendOwnedMessage(queued.target, queued.message, queued.refused !== true);
			} catch (error) {
				this.#pendingMessages = [...pending.slice(index + 1), ...this.#pendingMessages];
				const lost = { command: queued.message.command, error: errorText(error) };
				logger.error("Bash result may be lost: its append failed and is not retried", lost);
				onLost?.(lost);
				throw new Error(describeLostBashResult(lost), { cause: error });
			}
			if ("refusal" in outcome) {
				const { refusal } = outcome;
				this.#pendingMessages = [
					{ ...queued, refused: true },
					...pending.slice(index + 1),
					...this.#pendingMessages,
				];
				logger.warn("Bash result refused before it was written; it stays queued for the next flush", {
					command: queued.message.command,
					error: refusal.message,
				});
				throw refusal;
			}
			if (outcome.appended) onWritten?.({ command: queued.message.command, ...outcome.appended });
		}
	}

	/**
	 * Writes every deferred bash result before the session closes, in order, as {@link flushPending} writes them: a
	 * result the store refused gets its one more try here too. Each result that cannot be written is logged at error
	 * level and handed to `onLost`, so a close drops none unnamed. A result fails at most twice (a refusal, then any
	 * failure), so the flushes end; a queue that outgrows that bound is named rather than left behind.
	 *
	 * Answers each result it appended to a journal that stays open. That journal's storage can still fail to hold one
	 * (a full disk under the file writer); only the journal's own close settles that, so the caller passes these to
	 * {@link nameUnstoredBashResults} once the close has rejected, and names none when it stores them.
	 */
	async flushPendingForClose(onLost: (lost: LostBashResult) => void): Promise<WrittenBashResult[]> {
		const written: WrittenBashResult[] = [];
		for (let flushes = 2 * this.#pendingMessages.length + 1; this.#pendingMessages.length > 0; flushes--) {
			if (flushes === 0) {
				for (const queued of this.#pendingMessages.splice(0)) {
					const lost = { command: queued.message.command, error: "the session closed before it was written" };
					logger.error("Bash result lost: the session closed before it was written", lost);
					onLost(lost);
					// A detached journal's close names what it could not store (see #closeDetached).
					await this.#releaseSessionTarget(queued.target).catch(() => undefined);
				}
				break;
			}
			// A failed flush has already queued its refused result again, or logged and handed over its lost one.
			await this.flushPending(undefined, onLost, result => written.push(result)).catch(() => {});
		}
		return written;
	}

	/** Runs a leaf rewrite while retaining in-flight bash on its originating branch. */
	withBranchTransition<T>(mutate: () => T): T {
		const transition = this.beginSessionTransition();
		let transitioned = false;
		try {
			const result = mutate();
			this.markSessionTransition(transition);
			transitioned = true;
			return result;
		} finally {
			this.finishSessionTransition(transition, transitioned);
		}
	}

	/** Snapshots the owner of in-flight bash before a session or branch transition. */
	beginSessionTransition(options?: { persistDetached?: boolean }): BashSessionTransition {
		const oldTarget = this.#sessionTarget;
		let detachedManager: SessionJournalView | undefined;
		let resolveOld: ((destination: BashAppendDestination) => void) | undefined;
		if (oldTarget.refs > 0) {
			detachedManager = this.#host.sessionManager.cloneCurrentSession({ persist: options?.persistDetached });
			const pendingOld = Promise.withResolvers<BashAppendDestination>();
			oldTarget.destination = undefined;
			oldTarget.pending = pendingOld.promise;
			resolveOld = pendingOld.resolve;
		}
		const pendingNew = Promise.withResolvers<BashAppendDestination>();
		return {
			oldTarget,
			newTarget: {
				sessionId: this.#host.sessionManager.getSessionId(),
				refs: 0,
				pending: pendingNew.promise,
			},
			oldSessionId: this.#host.sessionManager.getSessionId(),
			oldSessionFile: this.#host.sessionManager.getSessionFile(),
			oldLeafId: this.#host.sessionManager.getLeafId(),
			detachedManager,
			resolveOld,
			resolveNew: pendingNew.resolve,
		};
	}

	/** Adopts a transition's new target as the live bash owner. */
	markSessionTransition(transition: BashSessionTransition): void {
		transition.newTarget.sessionId = this.#host.sessionManager.getSessionId();
		this.#sessionTarget = transition.newTarget;
	}

	/** Resolves destinations opened by beginSessionTransition. */
	finishSessionTransition(transition: BashSessionTransition, success: boolean): void {
		const manager = this.#host.sessionManager;
		const currentDestination: BashAppendDestination = { kind: "current", manager };
		let oldDestination: BashAppendDestination = currentDestination;
		if (success && transition.resolveOld) {
			const currentFile = manager.getSessionFile();
			const sameFile =
				transition.oldSessionFile === currentFile ||
				(transition.oldSessionFile !== undefined &&
					currentFile !== undefined &&
					path.resolve(transition.oldSessionFile) === path.resolve(currentFile));
			const sameSession = transition.oldSessionId === manager.getSessionId() && sameFile;
			if (sameSession) {
				oldDestination =
					transition.oldLeafId === manager.getLeafId()
						? currentDestination
						: { kind: "branch", manager, parentId: transition.oldLeafId };
			} else if (transition.detachedManager) {
				oldDestination = { kind: "detached", manager: transition.detachedManager };
			}
		}
		if (transition.resolveOld) {
			transition.oldTarget.pending = undefined;
			transition.oldTarget.destination = oldDestination;
			if (oldDestination.kind === "detached" && transition.oldTarget.refs > 0) {
				this.#reportDetachedFailures(transition.oldTarget, oldDestination.manager);
			}
			transition.resolveOld(oldDestination);
		}
		transition.newTarget.pending = undefined;
		transition.newTarget.destination = currentDestination;
		if (!success) transition.newTarget.sessionId = manager.getSessionId();
		transition.resolveNew(currentDestination);
		// The left session's persistent shells are unreachable under the new id; drop
		// them as dispose does, rather than holding each one until process exit.
		if (success && transition.oldSessionId !== manager.getSessionId()) {
			releaseShellSessions(transition.oldSessionId);
		}
		if (transition.detachedManager && (oldDestination.kind !== "detached" || transition.oldTarget.refs === 0)) {
			void transition.detachedManager.close().catch(error => {
				logger.warn("Failed to close detached bash session writer", { error: String(error) });
			});
		}
	}

	async #saveOriginalArtifact(target: BashSessionTarget, originalText: string): Promise<string | undefined> {
		try {
			const destination = target.destination ?? (await target.pending);
			return await destination?.manager.saveArtifact(originalText, "bash-original");
		} catch {
			return undefined;
		}
	}

	#createMessage(
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	): BashExecutionMessage {
		const meta = outputMeta().truncationFromSummary(result, { direction: "tail" }).minimized(result.minimized).get();
		return {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			...(result.stopUnconfirmed ? { stopUnconfirmed: true } : {}),
			truncated: result.truncated,
			images: result.images,
			meta,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};
	}

	#captureSessionTarget(): BashSessionTarget {
		this.#sessionTarget.refs++;
		return this.#sessionTarget;
	}

	async #releaseSessionTarget(target: BashSessionTarget): Promise<void> {
		if (target.refs <= 0) throw new Error("Bash session target released more than once");
		target.refs--;
		if (target.refs === 0 && target.destination?.kind === "detached") {
			await this.#closeDetached(target, target.destination.manager);
		}
	}

	/**
	 * While commands that started before a session switch still run, their results go to a detached journal (the
	 * transcript the switch left). A write its storage fails is the live session's to report: the detached journal
	 * logs none itself, and the live journal's persistence observers (the terminal, an RPC or ACP client) hear it as
	 * events a session transition left unwritten. Ends when the detached journal's close settles.
	 */
	#reportDetachedFailures(target: BashSessionTarget, detached: SessionJournalView): void {
		const sessionFile = detached.getSessionFile();
		if (!sessionFile) return;
		const live: SessionJournalView = this.#host.sessionManager;
		detached.leaveFailureReportsToOwner();
		target.stopReports = detached.onPersistenceError(error => {
			// A write can fail inside the append, before the entry it holds is in `detachedEntries`.
			queueMicrotask(() => {
				const unstored = (target.detachedEntries ?? []).filter(entry => !detached.isEntryStored(entry.entryId));
				live.reportPersistenceError(
					new LeftTranscriptWriteError(sessionFile, Math.max(1, unstored.length), error, "deferred"),
				);
			});
		});
	}

	/**
	 * Closes a detached journal once no running command owns a result in it any longer. A close that rejects left a
	 * write its storage could not hold: each result appended to it that its storage still lacks is named to the live
	 * session ({@link BashRunnerHost.reportLostBashResult}), which is the one report a command that answered success
	 * before gets, and the close's error goes to the caller that released it last. A close that stores every result
	 * names none.
	 */
	async #closeDetached(target: BashSessionTarget, detached: SessionJournalView): Promise<void> {
		const entries = target.detachedEntries ?? [];
		target.detachedEntries = undefined;
		try {
			await detached.close();
		} catch (error) {
			nameUnstoredBashResults(entries, error, lost => this.#host.reportLostBashResult(lost));
			throw error;
		} finally {
			target.stopReports?.();
			target.stopReports = undefined;
		}
	}

	/** Appends `message` to `destination` and answers the manager and the entry that hold it. */
	#appendMessage(destination: BashAppendDestination, message: BashExecutionMessage): AppendedEntry {
		switch (destination.kind) {
			case "current": {
				// The store first: a refusal it raises before writing leaves the agent's context without the result too.
				const entryId = destination.manager.appendMessage(message);
				this.#host.agent.appendMessage(message);
				return { manager: destination.manager, entryId };
			}
			case "detached":
				return { manager: destination.manager, entryId: destination.manager.appendMessage(message) };
			case "branch": {
				const entryId = destination.manager.appendMessageKeepingLeaf(message, destination.parentId);
				destination.parentId = entryId;
				return { manager: destination.manager, entryId };
			}
		}
	}

	/**
	 * Appends `message` for `target` to `destination`, and answers the entry that holds it in a journal that stays
	 * open. A result appended to a detached journal is kept on the target instead: that journal's close checks it
	 * against its storage (see {@link #closeDetached}).
	 */
	#appendForTarget(
		target: BashSessionTarget,
		destination: BashAppendDestination,
		message: BashExecutionMessage,
	): AppendedEntry | undefined {
		const appended = this.#appendMessage(destination, message);
		if (destination.kind !== "detached") return appended;
		(target.detachedEntries ??= []).push({ command: message.command, ...appended });
		return undefined;
	}

	/**
	 * Appends `message` to the target's destination and releases the target. With `keepIfRefused`, a store refusal
	 * raised before anything of the result was written is answered instead of thrown, and the target stays held for
	 * another append.
	 */
	async #appendOwnedMessage(
		target: BashSessionTarget,
		message: BashExecutionMessage,
		keepIfRefused = false,
	): Promise<AppendOutcome> {
		let refusal: SessionEntryRefusedError | undefined;
		let appended: AppendedEntry | undefined;
		try {
			const destination = target.destination ?? (await target.pending);
			if (!destination) throw new Error("Bash session target has no append destination");
			appended = this.#appendForTarget(target, destination, message);
		} catch (error) {
			if (!keepIfRefused || !(error instanceof SessionEntryRefusedError)) throw error;
			refusal = error;
		} finally {
			if (!refusal) await this.#releaseSessionTarget(target);
		}
		return refusal ? { refusal } : { appended };
	}

	async #recordResultForTarget(
		target: BashSessionTarget,
		command: string,
		result: BashResult,
		options?: BashExecuteOptions,
	): Promise<void> {
		const message = this.#createMessage(command, result, options);
		if (this.#host.isStreaming() && target === this.#sessionTarget) {
			this.#pendingMessages.push({ target, message });
		} else {
			await this.#appendOwnedMessage(target, message);
		}
		try {
			options?.onRecorded?.(message);
		} catch (error) {
			logger.error("bash onRecorded callback failed", { error: String(error) });
		}
	}
}
