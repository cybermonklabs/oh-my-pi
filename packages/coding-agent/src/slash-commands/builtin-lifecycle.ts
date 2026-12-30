import { SEANCE_SLASH_COMMAND } from "./seance";
import { clearSubmittedText, refuseImages, restoreDetachedDraft, runWithDetachedDraft } from "./helpers/draft";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import { logger, sanitizeText, setProjectDir, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { replaceTabs } from "@oh-my-pi/pi-tui/render/render-utils";
import { reset as resetCapabilities } from "../capability";
import { clearClaudePluginRootsCache } from "../discovery/helpers";
import { loadSlashCommands } from "../extensibility/slash-commands";
import { memoryBeforeCwdMove, rebindMemoryBackendForCwd } from "../hindsight/backend";
import { memoryStatsUnavailableMessage, resolveMemoryBackend } from "../memory-backend";
import { continuesConversation } from "../modes/utils/conversation-position";
import type { FreshSessionResult, HandoffResult } from "../session/agent-session";
import { FailuresAfterCommit } from "../session/failures-after-commit";
import { MaintenanceBusyError, type ManualPass } from "../session/agent-session-types";
import { handoffCancellation } from "../session/session-handoff";
import { COMPACT_MODES, parseCompactArgs } from "../session/compact-modes";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { resolveResumableSession, resolveResumeTarget } from "../session/session-listing";
import type { ResolveWithheldChoice } from "../session/session-manager";
import { toggleSessionPin, unpinSession } from "../session/session-pins";
import {
	cleanSourceCheckoutIfConfigured,
	createSessionWorktree,
	defaultSessionWorktreeBranch,
	formatSessionWorktreeSummary,
	type SessionWorktree,
} from "../session/session-worktree";
import { formatShakeSummary, type ShakeMode } from "../session/shake-types";
import { discoverTitleSystemPromptFile, resolvePromptInput } from "../system-prompt";
import { resolveToCwd } from "../tools/path-utils";
import { commandConsumed, errorMessage, parseSubcommand, usage } from "./helpers/parse";
import { handleSshAcp } from "./helpers/ssh";
import type {
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

function formatFreshSessionResult(result: FreshSessionResult): string {
	const stateLabel = result.closedProviderSessions === 1 ? "provider state" : "provider states";
	return `Fresh provider session started (${result.closedProviderSessions} ${stateLabel} pruned).`;
}

async function handleWithheldEntries(
	command: ParsedSlashCommand,
	runtime: Pick<SlashCommandRuntime, "sessionManager" | "output" | "signal">,
	confirm?: (title: string, text: string) => Promise<boolean>,
): Promise<SlashCommandResult> {
	const manager = runtime.sessionManager;
	await manager.takeInForeignWrites();
	const withheld = manager.listWithheldEntries();
	if (!command.args) {
		const lines: string[] = [];
		for (const { entryId, takeLeftAvailable } of withheld) {
			lines.push(
				`${sanitizeText(entryId)} — keep, retire, replace <text>${confirm && takeLeftAvailable ? ", take-left" : ""}`,
			);
		}
		await runtime.output(lines.length > 0 ? `Withheld entries\n${lines.join("\n")}` : "No withheld entries.");
		return commandConsumed();
	}

	const [, id, args = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(command.args) ?? [];
	const { verb, rest } = parseSubcommand(args);
	if (
		!id ||
		(verb !== "keep" && verb !== "retire" && verb !== "replace" && verb !== "take-left") ||
		(verb === "replace" ? !rest : Boolean(rest))
	) {
		return usage("Usage: /withheld <entry id> keep|retire|replace <text>|take-left", runtime);
	}
	const conflict = withheld.find(entry => entry.entryId === id);
	if (!conflict) return usage(`Entry ${sanitizeText(id)} is no longer withheld.`, runtime);

	let choice: ResolveWithheldChoice;
	if (verb === "take-left") {
		if (!confirm)
			return usage("Use an interactive /withheld command or the RPC preview to confirm take-left.", runtime);
		const result = await manager.previewWithheldLeft(conflict.conflictId);
		if (!result.ok) {
			return usage(
				result.reason === "stale-conflict"
					? `Entry ${sanitizeText(id)} has a different conflict or is no longer withheld.`
					: "The version in the journal this session left is no longer available.",
				runtime,
			);
		}
		choice = { kind: verb, preview: result.preview };
	} else {
		choice = verb === "replace" ? { kind: verb, text: rest } : { kind: verb };
	}

	for (;;) {
		runtime.signal?.throwIfAborted();
		if (choice.kind === "take-left") {
			const contents = stringifyDeepJson(choice.preview.fields, { space: 2, deep: true }) ?? "";
			const accepted = await confirm?.("L's current version", replaceTabs(sanitizeText(contents)));
			if (!accepted) return commandConsumed();
			runtime.signal?.throwIfAborted();
		}
		const outcome = await manager.resolveWithheldEntry(conflict.conflictId, choice);
		if (outcome.ok) {
			await runtime.output(`Resolved withheld entry ${sanitizeText(id)}.`);
			return commandConsumed();
		}
		switch (outcome.reason) {
			case "stale-conflict":
				return usage(`Entry ${sanitizeText(id)} has a different conflict or is no longer withheld.`, runtime);
			case "source-unavailable":
				return usage("The version in the journal this session left is no longer available.", runtime);
			case "preview-changed":
				choice = { kind: "take-left", preview: outcome.preview };
		}
	}
}

export const shutdownHandlerTui = (
	_command: ParsedSlashCommand,
	runtime: TuiSlashCommandRuntime,
): SlashCommandResult => {
	clearSubmittedText(runtime);
	void runtime.ctx.shutdown();
	return commandConsumed();
};

/** Parse the `/shake` subcommand into a {@link ShakeMode}; empty defaults to elide. */
function parseShakeMode(args: string): ShakeMode | { error: string } {
	const verb = args.trim().toLowerCase();
	if (verb === "" || verb === "elide") return "elide";
	if (verb === "images") return "images";
	if (verb === "thinking") return "thinking";
	return { error: `Unknown /shake mode "${verb}". Use elide, images, or thinking.` };
}

/** Format the session's workspace directories (cwd + additional) for display. */
function formatWorkspaceDirectories(runtime: SlashCommandRuntime, note?: string): string {
	const cwd = runtime.sessionManager.getCwd();
	const additional = runtime.sessionManager.getAdditionalDirectories();
	const lines = ["Workspace directories:", `  ${cwd} (working directory)`, ...additional.map(d => `  ${d}`)];
	return note ? `${note}\n${lines.join("\n")}` : lines.join("\n");
}
async function fatalMoveFailure(text: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	await runtime.output(text);
	// A failed move ends the session, not the process ({@link AgentSessionDisposeOptions.ownedJobsEnd}).
	await runtime.session.dispose({ ownedJobsEnd: "stop" });
	return commandConsumed();
}

/** A move rollback failed: re-align the workspace to wherever the session ended up and report it. */
async function reportFailedRollback(runtime: SlashCommandRuntime, rollbackError: unknown): Promise<SlashCommandResult> {
	const actual = runtime.sessionManager.getCwd();
	try {
		await rescopeHeadlessToCwd(runtime, actual);
	} catch {
		return fatalMoveFailure(
			`Move failed and rollback failed: ${errorMessage(rollbackError)} (failed to re-align workspace to ${actual}; process remains at source while session is at ${actual})`,
			runtime,
		);
	}
	return usage(
		`Move failed and rollback failed: ${errorMessage(rollbackError)} (workspace remains at ${actual})`,
		runtime,
	);
}

/**
 * Relocate the headless session to `resolvedPath` (an existing directory):
 * flush settings, move the session file, re-scope the process, rolling back
 * on failure. Returns a result when the move did not complete; `undefined`
 * on success so the caller can report its own confirmation.
 *
 * A `moveSession` that resolves moved the session, also when a step after its
 * commit failed: the process follows it, and each such failure is output once,
 * after that work, on every exit of it. A rejection moved nothing.
 */
async function relocateHeadlessSession(
	runtime: SlashCommandRuntime,
	resolvedPath: string,
): Promise<SlashCommandResult | undefined> {
	try {
		await runtime.settings.flush();
	} catch (err) {
		return usage(`Failed to save pending settings: ${errorMessage(err)}`, runtime);
	}
	if (runtime.sessionManager.isHistoryLoaded?.() === false) await runtime.sessionManager.loadHistory();
	const previousState = runtime.sessionManager.captureState();
	const failuresAfterCommit = new FailuresAfterCommit();
	try {
		await runtime.session.moveSession(resolvedPath, undefined, { failuresAfterCommit });
	} catch (err) {
		return usage(`Move failed: ${errorMessage(err)}`, runtime);
	}
	try {
		try {
			setProjectDir(resolvedPath);
		} catch (err) {
			try {
				await runtime.session.rollBackMove(previousState);
			} catch (rollbackError) {
				return reportFailedRollback(runtime, rollbackError);
			}
			return usage(`Move failed: ${errorMessage(err)}`, runtime);
		}
		try {
			await rescopeHeadlessToCwd(runtime, resolvedPath);
		} catch (err) {
			try {
				await runtime.session.rollBackMove(previousState);
				await rescopeHeadlessToCwd(runtime, previousState.cwd);
			} catch (rollbackError) {
				return reportFailedRollback(runtime, rollbackError);
			}
			return usage(`Move failed: ${errorMessage(err)}`, runtime);
		}
		await runtime.notifyConfigChanged?.();
		await runtime.notifyTitleChanged?.();
		return undefined;
	} finally {
		for (const message of failuresAfterCommit.messages) await runtime.output(message);
	}
}

/** Session id `/pin` and `/unpin` act on (the argument's match, else the active session), or the usage result. */
async function resolvePinTarget(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
	verb: "pin" | "unpin",
): Promise<string | SlashCommandResult> {
	const sessionArg = command.args.trim();
	if (sessionArg) {
		const match = await resolveResumableSession(sessionArg, runtime.cwd, runtime.sessionManager.getSessionDir(), {
			allowGlobalFallback: true,
		});
		return match ? match.session.id : usage(`Session "${sessionArg}" not found.`, runtime);
	}
	return runtime.sessionManager.getSessionId() || usage(`No active session to ${verb}.`, runtime);
}

export const BUILTIN_LIFECYCLE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "ssh",
		icon: "host",
		description: "Manage SSH hosts (add, list, remove)",
		acpDescription: "Manage SSH connections",
		inlineHint: "<subcommand>",
		subcommands: [
			{
				name: "add",
				description: "Add an SSH host",
				usage: "<name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>] [--scope project|user]",
			},
			{ name: "list", description: "List all configured SSH hosts" },
			{ name: "remove", description: "Remove an SSH host", usage: "<name> [--scope project|user]" },
			{ name: "help", description: "Show help message" },
		],
		allowArgs: true,
		handle: handleSshAcp,
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleSSHCommand(command.text);
		},
	},
	{
		name: "new",
		icon: "plus",
		description: "Start a new session",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleNewCommand();
		},
	},
	{
		name: "fresh",
		icon: "restart",
		description: "Reset provider stream state without changing the local transcript",
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.session.isStreaming ? "Fresh: unavailable while streaming" : "Fresh: ready",
		handle: async (_command, runtime) => {
			const result = runtime.session.freshSession();
			if (!result) {
				await runtime.output(
					"Wait for the current response to finish or abort it before refreshing provider state.",
				);
				return commandConsumed();
			}
			await runtime.output(formatFreshSessionResult(result));
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleFreshCommand();
		},
	},
	{
		name: "clear",
		icon: "eraser",
		description: "Clear the conversation context in place, keeping the session",
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.session.isStreaming ? "Clear: unavailable while streaming" : "Clear: drop context, keep session",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleResetContextCommand();
		},
	},
	{
		name: "delete",
		icon: "trash",
		description: "Delete the current session and start a new one",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleDeleteCommand();
		},
	},
	{
		name: "compact",
		icon: "compress",
		description: "Manually compact the session context",
		acpDescription: "Compact the conversation",
		subcommands: COMPACT_MODES.map(mode => ({
			name: mode.name,
			description: mode.description,
			usage: mode.rejectsFocus ? undefined : "[focus]",
		})),
		acpInputHint: `[${COMPACT_MODES.map(mode => mode.name).join("|")}] [focus]`,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const usage = runtime.ctx.session.getContextUsage();
			return usage ? `Compact: context ${Math.round(usage.percent)}% used` : "Compact: context unavailable";
		},
		handle: async (command, runtime) => {
			const parsed = parseCompactArgs(command.args);
			if ("error" in parsed) return usage(parsed.error, runtime);
			// Print mode turns a failed compaction into a nonzero exit; the
			// flag is closure state because the background-dispatch branch
			// (RPC) returns before `runCompact` settles.
			let compactFailed = false;
			// What cancels the compaction once it holds the session: the host request's cancellation and, over RPC,
			// the client's disconnect.
			const signal = runtime.maintenanceSignal ?? runtime.signal;
			const reportFailure = async (err: unknown): Promise<void> => {
				// RPC `abort` and ACP `session/cancel` propagate their explicit
				// USER_INTERRUPT_LABEL through the compaction abort signal. The client
				// already saw the interrupt it sent; emitting anything here would
				// append an out-of-turn chunk. Other cancellations (including an
				// extension veto) remain visible.
				// The same when the runtime's signal ended it: the client aborted (it saw its answer) or is gone. Only
				// that cancellation: a failure that lands as the signal aborts is still reported.
				if (
					err instanceof CompactionCancelledError &&
					(err.cause === USER_INTERRUPT_LABEL || (signal?.aborted && err.cause === signal.reason))
				) {
					return;
				}
				// Another pass holds the session (its message names it): a notice, nothing failed.
				if (err instanceof MaintenanceBusyError) {
					await runtime.output(`${errorMessage(err)}; try /compact again when it ends.`);
					return;
				}
				// Compaction precondition failures (no model, already compacted, too
				// small, a disposed session) and provider errors propagate as plain
				// Errors; surface them via runtime.output so they don't fail the ACP
				// prompt turn.
				compactFailed = true;
				await runtime.output(`Compaction failed: ${errorMessage(err)}`);
			};
			// The compaction holds the session from here, before it goes to the background (RPC), so a command read
			// after this one finds it held. A busy or disposed session, or a signal that already aborted, refuses it
			// here, before anything changed.
			let pass: ManualPass;
			try {
				pass = runtime.session.beginManualPass(
					"compact",
					runtime.maintenanceInitiator ?? "extension",
					signal ? { signal } : undefined,
				);
			} catch (err) {
				await reportFailure(err);
				return commandConsumed({ failed: compactFailed });
			}
			const runCompact = async (): Promise<void> => {
				try {
					const before = runtime.session.getContextUsage?.();
					const beforeTokens = before?.tokens;
					try {
						// The runtime's origin: `"outside"` when a client or a person typed it over RPC, ACP or print,
						// or an extension relays a person's command; unset for the session's or an extension's own
						// command. The TUI's `/compact` runs `handleTui` below, which passes the origin itself.
						await runtime.session.compact(parsed.instructions, {
							...(parsed.mode ? { mode: parsed.mode } : {}),
							origin: runtime.origin,
							pass,
						});
					} catch (err) {
						await reportFailure(err);
						return;
					}
					const after = runtime.session.getContextUsage?.();
					const afterTokens = after?.tokens;
					if (beforeTokens != null && afterTokens != null) {
						const saved = beforeTokens - afterTokens;
						await runtime.output(
							`Compaction complete. Tokens: ${beforeTokens} -> ${afterTokens} (saved ${saved}).`,
						);
					} else {
						await runtime.output("Compaction complete.");
					}
				} finally {
					// A pass the session never took up (the command failed before the call) frees the session.
					pass.abandonIfUnclaimed();
				}
			};
			// Provider-backed: background-dispatch under RPC so the serialized command
			// queue stays free for `abort` (SlashCommandRuntime.runCommandInBackground).
			// ACP/TUI have no such hook and keep the inline await.
			if (runtime.runCommandInBackground) {
				try {
					runtime.runCommandInBackground(runCompact);
				} catch (err) {
					pass.abandonIfUnclaimed();
					throw err;
				}
				return commandConsumed();
			}
			await runCompact();
			return commandConsumed({ failed: compactFailed });
		},
		handleTui: async (command, runtime) => {
			const parsed = parseCompactArgs(command.args);
			clearSubmittedText(runtime);
			if ("error" in parsed) {
				runtime.ctx.showWarning(parsed.error);
				return;
			}
			const { ctx } = runtime;
			const origin = runtime.followUp;
			// A switch still applying (or rolling back) decides which conversation is live; judge after it.
			if (origin && ctx.session.isSessionTransitioning) await ctx.session.waitForSessionTransition();
			if (origin && !continuesConversation(ctx.sessionManager, origin)) {
				// Input hooks ran while the conversation changed: never compact one it was not sent in.
				restoreDetachedDraft(ctx.editor, command.text, runtime.input?.images, runtime.input?.imageLinks);
				ctx.showWarning("Conversation changed before /compact ran; returned it to the editor");
				return;
			}
			if (origin && ctx.session.isStreaming) {
				ctx.yieldCompaction = {
					...origin,
					text: command.text,
					instructions: parsed.instructions,
					mode: parsed.mode,
				};
				ctx.updatePendingMessagesDisplay();
				ctx.showStatus("Queued compaction for when the agent yields");
				// A prompt still in setup may bail without an agent run, and so without the settle that runs this.
				ctx.runYieldCompaction();
				return;
			}
			// A person's `/compact`: input from outside the session.
			await ctx.handleCompactCommand(parsed.instructions, parsed.mode, undefined, { origin: "outside" });
		},
	},
	{
		name: "shake",
		icon: "vibrate",
		description: "Drop heavy content from context (tool results, large blocks)",
		acpDescription: "Shake heavy content out of the conversation context",
		subcommands: [
			{ name: "elide", description: "Strip tool results + large blocks (default)" },
			{ name: "images", description: "Strip image blocks" },
			{ name: "thinking", description: "Drop all thinking blocks" },
		],
		acpInputHint: "[elide|images|thinking]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const mode = parseShakeMode(command.args);
			if (typeof mode !== "string") return usage(mode.error, runtime);
			const result = await runtime.session.shake(mode);
			await runtime.output(formatShakeSummary(result));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const mode = parseShakeMode(command.args);
			if (typeof mode !== "string") {
				runtime.ctx.showWarning(mode.error);
				return;
			}
			await runtime.ctx.handleShakeCommand(mode);
		},
	},
	{
		name: "handoff",
		icon: "handoff",
		description: "Summarize the session into a handoff document and compact in place",
		acpDescription: "Summarize the session into a handoff document and compact in place",
		inlineHint: "[focus instructions]",
		allowArgs: true,
		handle: async (command, runtime) => {
			// What cancels the handoff once it holds the session: the host request's cancellation and, over RPC, the
			// client's disconnect.
			const signal = runtime.maintenanceSignal ?? runtime.signal;
			// Already cancelled (the request was aborted, or the client is gone): nothing to report to anyone.
			if (signal?.aborted) return commandConsumed();
			// Refused before the handoff takes the session, so the refusal touches nothing.
			if (runtime.session.isStreaming) {
				return usage("Wait for the current response to finish or abort it before handing off.", runtime);
			}
			// Print mode turns a failed handoff into a nonzero exit; closure
			// state because the background-dispatch branch (RPC) returns
			// before `runHandoff` settles.
			let handoffFailed = false;
			const reportFailure = async (err: unknown): Promise<void> => {
				const message = errorMessage(err);
				// A user interrupt (ACP `session/cancel`, TUI Esc) already settled the
				// owning turn: `AgentSession.abort()` forwards its reason into the
				// handoff abort controller, and `throwIfHandoffAborted` rethrows a
				// reasoned abort verbatim — so the throw arrives as
				// `USER_INTERRUPT_LABEL`, not "Handoff cancelled". Emitting anything
				// here would append an out-of-turn chunk after the client already saw
				// `stopReason: "cancelled"`, so consume silently.
				// The same when the runtime's signal ended it: the client aborted (it saw its answer) or is gone. Only
				// that cancellation: a failure that lands as the signal aborts is still reported.
				if (
					message === USER_INTERRUPT_LABEL ||
					(signal?.aborted && message === handoffCancellation(signal.reason).message)
				) {
					return;
				}
				// `session.handoff()` normalizes an unreasoned cancellation to this
				// exact message; every other throw is a real failure (no model
				// selected, nothing to hand off, already compacted, provider error)
				// and is surfaced verbatim behind the same "<verb> failed:" prefix
				// `/compact` uses.
				if (message === "Handoff cancelled") {
					await runtime.output("Handoff cancelled.");
					return;
				}
				// Another pass holds the session (its message names it): a notice, nothing failed.
				if (err instanceof MaintenanceBusyError) {
					await runtime.output(`${message}; try /handoff again when it ends.`);
					return;
				}
				// Persist the real failure so it stays debuggable after the client
				// message scrolls away (same rationale as the TUI path, #7993).
				logger.error("Handoff failed", { error: message });
				handoffFailed = true;
				await runtime.output(`Handoff failed: ${message}`);
			};
			// The handoff holds the session from here, before it goes to the background (RPC), so a command read
			// after this one finds it held. A busy or disposed session, or a signal that already aborted, refuses it
			// here, before anything changed.
			let pass: ManualPass;
			try {
				pass = runtime.session.beginManualPass(
					"handoff",
					runtime.maintenanceInitiator ?? "extension",
					signal ? { signal } : undefined,
				);
			} catch (err) {
				await reportFailure(err);
				return commandConsumed({ failed: handoffFailed });
			}
			const runHandoff = async (): Promise<void> => {
				// A step that failed after the handoff's compaction was appended is taken here, not left to a session
				// notice a headless client may never show (ACP forwards none), and output once after the command's own
				// line, on every exit.
				const failuresAfterCommit = new FailuresAfterCommit();
				try {
					let result: HandoffResult | undefined;
					try {
						result = await runtime.session.handoff(command.args || undefined, {
							origin: runtime.origin,
							pass,
							failuresAfterCommit,
						});
					} catch (err) {
						await reportFailure(err);
						return;
					}
					if (!result) {
						await runtime.output("Handoff cancelled.");
						return;
					}
					// `savedPath` is deliberately not reported: `SessionHandoff` only writes
					// the document to disk when `options.autoTriggered` is set, which the
					// user-invoked path never passes.
					await runtime.output("Context handed off and compacted in place.");
				} finally {
					// A pass the session never took up (the command failed before the call) frees the session.
					pass.abandonIfUnclaimed();
					for (const message of failuresAfterCommit.messages) await runtime.output(message);
				}
			};
			if (runtime.runCommandInBackground) {
				try {
					runtime.runCommandInBackground(runHandoff);
				} catch (err) {
					pass.abandonIfUnclaimed();
					throw err;
				}
				return commandConsumed();
			}
			await runHandoff();
			return commandConsumed({ failed: handoffFailed });
		},
		handleTui: async (command, runtime) => {
			if (refuseImages(command, runtime)) return;
			const customInstructions = command.args || undefined;
			clearSubmittedText(runtime);
			await runtime.ctx.handleHandoffCommand(customInstructions);
		},
	},
	SEANCE_SLASH_COMMAND,
	{
		name: "resume",
		icon: "history",
		description: "Resume a different session",
		inlineHint: "[session id|@claude|@codex]",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const sessionArg = command.args.trim();
			clearSubmittedText(runtime);
			const foreignSource = sessionArg === "@claude" ? "claude" : sessionArg === "@codex" ? "codex" : undefined;
			if (foreignSource) {
				runtime.ctx.showSessionSelector(foreignSource);
				return;
			}
			if (!sessionArg) {
				runtime.ctx.showSessionSelector();
				return;
			}
			const target = await resolveResumeTarget(
				sessionArg,
				runtime.ctx.sessionManager.getCwd(),
				runtime.ctx.sessionManager.getSessionDir(),
				{ allowGlobalFallback: true },
			);
			if (!target) {
				runtime.ctx.showError(`Session "${sessionArg}" not found`);
				return;
			}
			try {
				await runtime.ctx.handleResumeSession(target.session.path, { continuation: target.continuation });
			} catch (error) {
				// The picker reports a failed switch itself; `/resume <id>` has no picker. A switch that rejects left the
				// session where it was; one that committed resolves, and handleResumeSession shows a failure after its commit.
				runtime.ctx.showError(error instanceof Error ? error.message : String(error));
			}
		},
	},
	{
		name: "pin",
		icon: "pin",
		description: "Pin or unpin a session at the top of the resume list",
		inlineHint: "[session id]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const sessionId = await resolvePinTarget(command, runtime, "pin");
			if (typeof sessionId !== "string") return sessionId;
			const pinned = await toggleSessionPin(sessionId);
			await runtime.notifySessionPinChanged?.(sessionId, pinned);
			await runtime.output(pinned ? "Session pinned to the top of the resume list." : "Session unpinned.");
			return commandConsumed();
		},
	},
	{
		name: "unpin",
		icon: "pin",
		description: "Unpin a session from the top of the resume list",
		inlineHint: "[session id]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const sessionId = await resolvePinTarget(command, runtime, "unpin");
			if (typeof sessionId !== "string") return sessionId;
			const wasPinned = await unpinSession(sessionId);
			await runtime.notifySessionPinChanged?.(sessionId, false);
			await runtime.output(wasPinned ? "Session unpinned." : "Session is not pinned.");
			return commandConsumed();
		},
	},
	{
		name: "withheld",
		icon: "rule",
		description: "List or resolve entries withheld after conflicting session edits",
		inlineHint: "[entry id] [keep|retire|replace|take-left]",
		allowArgs: true,
		handle: handleWithheldEntries,
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			return handleWithheldEntries(
				command,
				{ sessionManager: ctx.sessionManager, output: text => ctx.showStatus(text) },
				(title, text) => ctx.showHookConfirm(title, text),
			);
		},
	},
	{
		name: "btw",
		icon: "question",
		description: "Ask a side question, or browse this session's BTW history",
		inlineHint: "[question]",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const question = command.text.slice(`/${command.name}`.length).trim();
			await runWithDetachedDraft(
				command,
				runtime,
				() => runtime.ctx.handleBtwCommand(question, runtime.input?.images),
				{ restoreText: true },
			);
		},
	},
	{
		name: "tan",
		icon: "rocket",
		description: "Run a full background agent on tangential work",
		inlineHint: "<work>",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const work = command.text.slice(`/${command.name}`.length).trim();
			await runWithDetachedDraft(command, runtime, () => runtime.ctx.handleTanCommand(work, runtime.input?.images), {
				restoreText: true,
			});
		},
	},
	{
		name: "omfg",
		icon: "rule",
		description: "Forge a TTSR rule from a complaint to stop a recurring behavior",
		inlineHint: "<complaint>",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			if (refuseImages(command, runtime)) return;
			const complaint = command.text.slice(`/${command.name}`.length).trim();
			clearSubmittedText(runtime);
			await runtime.ctx.handleOmfgCommand(complaint);
		},
	},
	{
		name: "cleanse",
		icon: "stethoscope",
		description: "Detect and fix project diagnostics with weighted parallel subagents",
		inlineHint: "[request] [--all]",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			if (refuseImages(command, runtime)) return;
			const args = command.text.slice(`/${command.name}`.length).trim();
			clearSubmittedText(runtime);
			await runtime.ctx.handleCleanseCommand(args);
		},
	},
	{
		name: "retry",
		icon: "redo",
		description: "Retry the last failed agent turn",
		handle: async (_command, runtime) => {
			if (runtime.session.isStreaming) {
				return usage("Wait for the current response to finish or abort it before retrying.", runtime);
			}
			const didRetry = await runtime.session.retry();
			if (!didRetry) {
				return usage("Nothing to retry.", runtime);
			}
			await runtime.output("Retrying the last failed turn.");
			// `AgentSession.retry()` only schedules the continuation as a
			// post-prompt task; it returns before the retried turn streams. Hosts
			// whose prompt turn owns the event subscription (ACP) must stay open
			// across that turn — `AcpAgent.prompt` installs the subscription
			// before running the command and `#finishPrompt` unsubscribes, so
			// returning early would silently swallow the entire retried turn
			// (model output and tool calls). RPC and TUI omit this hook: they
			// stream the continuation through their own session subscription, and
			// blocking their command queue here would strand a follow-up `abort`.
			await runtime.keepTurnOpenUntilIdle?.();
			// `retry()` returned true, so a real agent turn is now scheduled — RPC
			// hosts must not be told this was local-only work.
			return commandConsumed({ agentInvoked: true });
		},
		handleTui: async (_command, runtime) => {
			const didRetry = await runtime.ctx.session.retry();
			if (!didRetry) {
				runtime.ctx.showStatus("Nothing to retry");
			}
			clearSubmittedText(runtime);
		},
	},
	{
		name: "debug",
		icon: "bug",
		description: "Open debug tools selector",
		handleTui: async (_command, runtime) => {
			await runtime.ctx.showDebugSelector();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "memory",
		icon: "memory",
		description: "Inspect and operate memory maintenance",
		acpDescription: "Manage memory",
		acpInputHint: "<subcommand>",
		subcommands: [
			{ name: "view", description: "Show current memory injection payload" },
			{ name: "stats", description: "Show memory backend statistics" },
			{ name: "diagnose", description: "Run memory backend diagnostics" },
			{ name: "queue", description: "Show pending memory deltas awaiting consolidation" },
			{ name: "sync", description: "Run memory consolidation now" },
			{ name: "clear", description: "Clear persisted memory data and artifacts" },
			{ name: "reset", description: "Alias for clear" },
			{ name: "enqueue", description: "Enqueue memory consolidation maintenance" },
			{ name: "rebuild", description: "Alias for enqueue" },
			{ name: "mm list", description: "List mental models on the active bank" },
			{ name: "mm show", description: "Show one mental model (id required)" },
			{
				name: "mm refresh",
				description: "Refresh auto-refresh models bank-wide, or one model by id",
			},
			{ name: "mm history", description: "Diff the change history of a mental model" },
			{ name: "mm seed", description: "Create any built-in mental models that are missing" },
			{ name: "mm delete", description: "Delete a mental model from the bank (id required)" },
			{ name: "mm reload", description: "Re-pull the cached <mental_models> block" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const verb = (command.args.trim().split(/\s+/)[0] ?? "").toLowerCase() || "view";
			const backend = await resolveMemoryBackend(runtime.settings);
			switch (verb) {
				case "view": {
					const payload = await backend.buildDeveloperInstructions(
						runtime.settings.getAgentDir(),
						runtime.cwd,
						runtime.settings,
						runtime.session,
					);
					await runtime.output(payload || "Memory payload is empty.");
					return commandConsumed();
				}
				case "clear":
				case "reset": {
					await backend.clear(runtime.settings.getAgentDir(), runtime.cwd, runtime.session);
					// The cleared recall must not go out again in a request whose context lost it.
					await runtime.session.withdrawMemoryRecall();
					await runtime.output("Memory cleared.");
					return commandConsumed();
				}
				case "enqueue":
				case "rebuild": {
					await backend.enqueue(runtime.settings.getAgentDir(), runtime.cwd, runtime.session);
					await runtime.output("Memory consolidation enqueued.");
					return commandConsumed();
				}
				case "queue": {
					const payload = await backend.queuePreview?.({
						agentDir: runtime.settings.getAgentDir(),
						cwd: runtime.cwd,
						session: runtime.session,
					});
					await runtime.output(payload ?? `Memory queue is not available for the ${backend.id} backend.`);
					return commandConsumed();
				}
				case "sync": {
					await backend.enqueue(runtime.settings.getAgentDir(), runtime.cwd, runtime.session);
					await runtime.output("Memory consolidation ran.");
					return commandConsumed();
				}
				case "stats":
				case "diagnose": {
					const hook = verb === "stats" ? backend.stats : backend.diagnose;
					const payload = await hook?.(runtime.settings.getAgentDir(), runtime.cwd, runtime.session);
					await runtime.output(payload ?? memoryStatsUnavailableMessage(backend.id, verb));
					return commandConsumed();
				}
				case "mm":
					return usage(
						"Mental-model maintenance via /memory mm is unsupported in ACP mode; use the hindsight HTTP API directly.",
						runtime,
					);
				default:
					return usage("Usage: /memory <view|stats|diagnose|clear|reset|enqueue|rebuild|queue|sync>", runtime);
			}
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleMemoryCommand(command.text);
		},
	},
	{
		name: "rename",
		icon: "pencil",
		description: "Rename the current session (omit title to generate)",
		inlineHint: "[title]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const session = runtime.session;
			const sessionManager = runtime.sessionManager;
			const runRename = async (): Promise<void> => {
				const sessionId = sessionManager.getSessionId();
				const titleSignal = session.titleGenerationSignal;
				let titleRevision = sessionManager.titleRevision;
				const isCurrent = () =>
					runtime.session === session &&
					runtime.sessionManager === sessionManager &&
					!runtime.signal?.aborted &&
					// An interrupt cancels a generated title; a typed one applies regardless.
					!(titleSignal.aborted && !command.args) &&
					sessionManager.getSessionId() === sessionId &&
					sessionManager.titleRevision === titleRevision;
				try {
					const generation = session.renameTitle(command.args, runtime.signal);
					titleRevision = sessionManager.titleRevision;
					const title = await generation;
					if (!isCurrent() || title === undefined) return;
					if (!title) {
						await runtime.output("Could not generate a session title. Use /rename <title> to set one.");
						return;
					}
					const persistence = sessionManager.setSessionName(title, "user");
					titleRevision = sessionManager.titleRevision;
					const ok = await persistence;
					if (!isCurrent()) return;
					if (!ok) {
						await runtime.output("Session name not changed (a user-set name takes precedence).");
						return;
					}
					await runtime.notifyTitleChanged?.();
					if (!isCurrent()) return;
					await runtime.output(`Session renamed to ${title}.`);
				} catch (err) {
					if (!isCurrent()) return;
					if (command.args || !runtime.runCommandInBackground) throw err;
					await runtime.output(`Rename failed: ${errorMessage(err)}`);
				}
			};
			if (!command.args && runtime.runCommandInBackground) {
				runtime.runCommandInBackground(runRename);
				return commandConsumed();
			}
			await runRename();
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const session = runtime.ctx.session;
			const sessionManager = runtime.ctx.sessionManager;
			const sessionId = sessionManager.getSessionId();
			// `renameTitle` resolves undefined for a generated title an interrupt cancelled.
			const generation = session.renameTitle(command.args.trim());
			const titleRevision = sessionManager.titleRevision;
			const title = await generation;
			if (
				runtime.ctx.session !== session ||
				runtime.ctx.sessionManager !== sessionManager ||
				sessionManager.getSessionId() !== sessionId ||
				sessionManager.titleRevision !== titleRevision ||
				title === undefined
			)
				return;
			if (!title) {
				runtime.ctx.showStatus("Could not generate a session title. Use /rename <title> to set one.");
				return;
			}
			await runtime.ctx.handleRenameCommand(title);
		},
	},
	{
		name: "move",
		icon: "folderMove",
		description: "Move the current session to a different directory",
		acpDescription: "Move the current session to a different directory",
		inlineHint: "[<path>]",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (runtime.session.isStreaming) return usage("Cannot move while streaming.", runtime);
			if (!command.args) return usage("Usage: /move <path>", runtime);
			const resolvedPath = resolveToCwd(command.args, runtime.cwd);
			try {
				const stat = await fs.stat(resolvedPath);
				if (!stat.isDirectory()) {
					return usage(`Not a directory: ${resolvedPath}`, runtime);
				}
			} catch {
				return usage(`Directory does not exist: ${resolvedPath}`, runtime);
			}
			const failure = await relocateHeadlessSession(runtime, resolvedPath);
			if (failure) return failure;
			await runtime.output(`Moved to ${runtime.sessionManager.getCwd()}.`);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.addToHistory(command.text);
			clearSubmittedText(runtime);
			await runtime.ctx.handleMoveCommand(command.args || undefined);
		},
	},
	{
		name: "wt",
		aliases: ["worktree"],
		icon: "folderMove",
		description: "Move this session into a new worktree, changes included",
		acpDescription: "Move this session into a new worktree, changes included",
		inlineHint: "[<branch>]",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (runtime.session.isStreaming) return usage("Cannot create a worktree while streaming.", runtime);
			const branch = command.args.trim() || defaultSessionWorktreeBranch();
			const sourceCwd = runtime.sessionManager.getCwd();
			let worktree: SessionWorktree;
			try {
				worktree = await createSessionWorktree(sourceCwd, runtime.settings, branch);
			} catch (err) {
				return usage(`Worktree creation failed: ${errorMessage(err)}`, runtime);
			}
			for (const note of worktree.notes ?? []) {
				await runtime.output(`Note: ${note}`);
			}
			const failure = await relocateHeadlessSession(runtime, worktree.path);
			if (failure) return failure;
			const cleanup = await cleanSourceCheckoutIfConfigured(sourceCwd, runtime.settings);
			if (cleanup.errorMessage !== undefined) {
				await runtime.output(
					`Warning: Worktree created, but cleaning source checkout failed: ${cleanup.errorMessage}`,
				);
			}
			await runtime.output(formatSessionWorktreeSummary(worktree, cleanup.cleaned));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.addToHistory(command.text);
			clearSubmittedText(runtime);
			await runtime.ctx.handleWorktreeCommand(command.args || undefined);
		},
	},
	{
		name: "add-dir",
		icon: "folderPlus",
		description: "Add a workspace directory to this session (multi-root)",
		acpDescription: "Add a workspace directory to this session",
		inlineHint: "<path>",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (runtime.session.isStreaming) return usage("Cannot add a directory while streaming.", runtime);
			if (!command.args) return usage(formatWorkspaceDirectories(runtime, "Usage: /add-dir <path>"), runtime);
			const resolved = resolveToCwd(command.args, runtime.cwd);
			try {
				const stat = await fs.stat(resolved);
				if (!stat.isDirectory()) return usage(`Not a directory: ${resolved}`, runtime);
			} catch {
				return usage(`Directory does not exist: ${resolved}`, runtime);
			}
			let added: string | null;
			try {
				added = await runtime.sessionManager.addWorkspaceDirectory(resolved);
			} catch (err) {
				return usage(errorMessage(err), runtime);
			}
			if (added === null) {
				await runtime.output(`Already in the workspace: ${resolved}`);
				return commandConsumed();
			}
			await runtime.session.refreshBaseSystemPrompt();
			await runtime.output(formatWorkspaceDirectories(runtime, `Added ${added}.`));
			return commandConsumed();
		},
	},
	{
		name: "remove-dir",
		icon: "folderMinus",
		description: "Remove a workspace directory from this session",
		acpDescription: "Remove a workspace directory from this session",
		inlineHint: "<path>",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (runtime.session.isStreaming) return usage("Cannot remove a directory while streaming.", runtime);
			if (!command.args) return usage("Usage: /remove-dir <path>", runtime);
			const resolved = resolveToCwd(command.args, runtime.cwd);
			if (resolved === path.resolve(runtime.cwd)) {
				return usage("Cannot remove the working directory; use /move to change it.", runtime);
			}
			let removed: string | null;
			try {
				removed = await runtime.sessionManager.removeWorkspaceDirectory(resolved);
			} catch (err) {
				return usage(errorMessage(err), runtime);
			}
			if (removed === null) {
				await runtime.output(`Not a workspace directory: ${resolved}`);
				return commandConsumed();
			}
			await runtime.session.refreshBaseSystemPrompt();
			await runtime.output(formatWorkspaceDirectories(runtime, `Removed ${removed}.`));
			return commandConsumed();
		},
	},
	{
		name: "dirs",
		description: "List this session's workspace directories",
		acpDescription: "List this session's workspace directories",
		handle: async (_command, runtime) => {
			await runtime.output(formatWorkspaceDirectories(runtime));
			return commandConsumed();
		},
	},
	{
		name: "exit",
		description: "Exit the application",
		handleTui: shutdownHandlerTui,
	},
	{
		name: "restart",
		icon: "restart",
		description: "Restart omp with the same launch flags, resuming this session and its running subagents",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.restart();
		},
	},
];
async function rescopeHeadlessToCwd(runtime: SlashCommandRuntime, cwd: string): Promise<void> {
	setProjectDir(cwd);
	// Read before the reload, whose memory scope hooks can already tear the running backend down.
	const memoryBefore = await memoryBeforeCwdMove(runtime.session);
	await runtime.settings.reloadForCwd(cwd);
	const memoryWarning = await rebindMemoryBackendForCwd(runtime.session, memoryBefore);
	if (memoryWarning) await runtime.output(memoryWarning);
	clearClaudePluginRootsCache();
	const src = discoverTitleSystemPromptFile(cwd);
	const p = await resolvePromptInput(src, "title system prompt");
	runtime.session.setTitleSystemPrompt(p);
	resetCapabilities();
	// Slash commands only — no `refreshSkillsAndCommands()` here:
	// `runtime.reloadPlugins()` below refreshes skills in every implementation
	// (RPC `reloadPluginState`, ACP `#reloadPluginState`, TUI
	// `reloadTuiPluginState`), and `refreshSkills` emits `resources_discover`
	// (reason "reload") — refreshing skills here too ran every reload handler
	// twice per `/move`.
	const cmds = await loadSlashCommands({
		cwd,
		extensionRoots: runtime.session.effectiveExtensionRoots,
	});
	runtime.session.setSlashCommands(cmds);
	await runtime.refreshCommands?.();
	await runtime.reloadPlugins();
}
