/**
 * In-session fallbacks for permission-denied file writes and deletes.
 *
 * A host that embeds the agent inside an OS sandbox can grant a path mid-session
 * but cannot apply that grant to an in-process write, because the write happens
 * in the agent process under a profile fixed at launch. This module gives such a
 * host a seam to intercept a denied mutation and perform it through a privileged
 * channel, without reimplementing `write`/`edit` semantics: the native tool still
 * records its own snapshot under the real destination path once the fallback
 * reports success, so a follow-up hashline `edit` on that path keeps working.
 *
 * Writes and deletes have SEPARATE registries. A write handler brokers `content`
 * to `dst`, so a delete request reaching it with no content invites brokering an
 * empty write and truncating the file it was asked to remove. Opting into deletes
 * is therefore explicit; see {@link addFileDeleteFallback}.
 *
 * ## What is routed
 *
 * Ordinary writes from `write`, `edit` and `apply_patch` pass through
 * {@link writeFileWithFallback}, either via the LSP writethrough callback
 * (`lsp/writethrough.ts`) or directly for a move destination (`edit/index.ts`).
 *
 * `apply_patch` also creates a missing parent directory before writing, via its
 * filesystem's `mkdir`. That `mkdir` consults {@link hasFileWriteFallback} so a
 * denial there falls through to the write and reaches a handler, instead of
 * throwing before the seam is ever consulted.
 *
 * The unlink that `edit` and `apply_patch` perform routes to the separate delete
 * seam ({@link deleteFileWithFallback}) at four sites: `HashlineFilesystem.delete`
 * (`edit`'s `REM`) and `HashlineFilesystem.move`'s source unlink, plus
 * `LspFileSystem.delete` and `defaultFileSystem.delete` for `apply_patch`.
 *
 * ## What is NOT routed
 *
 * This is deliberately not an exhaustive interception of every syscall the tools
 * can make. A permission error from any of these surfaces as it does today:
 *
 * - `write` to an archive member (`foo.zip:entry`) or a SQLite row. Neither is a
 *   byte-write to `dst`: an archive member rewrite reads the whole archive, sets
 *   one entry, writes a temp file and renames over the original, so the bytes on
 *   disk are a whole binary container rather than the string the tool was given;
 *   a SQLite write is a row operation inside the database engine with no byte
 *   payload at all. Brokering either needs a different request shape than
 *   "these exact bytes belong at this path".
 * - `acp-bridge.ts`'s `bridge.writeTextFile` — a remote-client transport.
 * - Removing a DIRECTORY is never the intent: the delete seam refuses to divert a
 *   known directory. When metadata is denied, only a handler that checks locks
 *   can receive the request, with `confirmedFile: false`.
 * - The `lsp` tool's own writes: applying a workspace edit or a code action
 *   (`lsp/edits.ts`), and the Biome formatter, which writes the buffer and then
 *   shells out to `biome format --write` (`lsp/clients/biome-client.ts`) — a
 *   subprocess write no in-process seam can reach anyway.
 *
 * ## Diverting
 *
 * Only a permission boundary diverts — `EPERM`, `EACCES`, `EROFS`, including
 * a denial creating a missing parent after `ENOENT`. Every other error
 * rethrows untouched.
 *
 * Lock guards run even with no handler registered. Only a handler with a
 * privileged lock check can act on a target the agent cannot inspect.
 *
 * ## The path a handler is given
 *
 * A handler is more privileged than the syscall that just failed, so it is never
 * handed the lexical path the tool used. A lexical path is not a destination: the
 * kernel follows every component above the last, so `ws/link/file` under a
 * `ws/link -> /elsewhere` link lands outside `ws` while still looking
 * in-workspace. That defeats the defence a helper author reaches for first, since
 * a prefix allowlist passes on the link's own path — and for writes the final
 * component is followed too, so a plain `ws/link` is enough.
 *
 * `req.dst` is therefore resolved through {@link resolveSyscallTarget} to the path
 * the failed syscall itself acted on: fully for a write, and up to the last
 * component for a delete, since `unlink` removes a link rather than following it.
 * Resolving rather than refusing also closes the TOCTOU window, because the
 * handler no longer traverses a link the agent could re-point after the check.
 *
 * A path that cannot be canonicalized — a dangling final link, or an ancestor
 * whose own resolution is denied — is not brokered at all. "Where would this
 * land" has no answer there, and a privileged writer is the wrong place to guess.
 * That narrows the seam for a sandbox that also hides the ancestors of a denied
 * path, which is the honest cost of not handing over an unverifiable target.
 *
 * That refusal is load-bearing for more than symlink safety, and relaxing it needs
 * care. `apply_patch`'s `create` and rename-destination refuse to overwrite, and
 * they decide that with `Bun.file(dst).exists()`, which reports `false` when the
 * parent hides the target's metadata rather than distinguishing "absent" from
 * "unknown". The non-overwrite contract holds today only because the same denied
 * `lstat` that fools that check also stops this seam from brokering — a privileged
 * writer, the one party that could enforce exclusivity itself, is never handed the
 * path. Broker an unverifiable destination and a `create` starts clobbering a
 * protected file it was told not to touch; a request field carrying explicit
 * exclusive-create intent would be the prerequisite for that change.
 *
 * ## Scope of the registry
 *
 * Handlers live in one process-wide list, and a process can host several sessions
 * (a subagent gets its own `ExtensionRunner`). A handler is therefore consulted
 * for denied mutations from ANY session in the process, not only the one whose
 * extension registered it. A host that registers once in its top-level session
 * expects subagent writes covered, including sessions without inherited
 * extension factories. Restricted children may rebind parent hooks, but that
 * does not make each session responsible for registering its own broker.
 *
 * So the request names its origin instead, and the policy stays with the party
 * that owns it. `req.sessionId` is the session that issued the mutation (see
 * {@link withFileMutationSession}); a handler compares it with
 * `ctx.sessionManager.getSessionId()` to decide. That matters most for a handler
 * that prompts: `ctx.ui` belongs to the session whose extension registered the
 * handler, which is not necessarily the session being asked about.
 *
 * Each list is iterated over a snapshot, because a concurrent session shutdown
 * splices the live array and a `for` over it would skip whichever handler shifted
 * into the hole.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isFsError, logger, truncate } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen, HeldFileBusyError, HeldFileProbeDeniedError } from "@oh-my-pi/pi-utils/held-file";
import type { BunFile } from "bun";
import type { ExtensionContext } from "../extensibility/extensions/types";
import { resolveSyscallTarget } from "./path-utils";

/** A denied write, captured for a registered fallback to retry through a privileged channel. */
export interface FileWriteFallbackRequest {
	/**
	 * Absolute, symlink-resolved path to write the bytes to.
	 *
	 * This is where the failed in-process write would itself have landed, which is
	 * not necessarily the path the tool was given: `open` follows every component,
	 * so a link anywhere in that path redirects the bytes. Resolving it here is
	 * what lets a handler's allowlist see the real destination instead of a
	 * lexically innocent path, so a handler MUST treat this as authoritative and
	 * MUST NOT re-derive the target from anything else.
	 */
	dst: string;
	/**
	 * Session the denied write was issued from, or `undefined` when the mutation
	 * did not happen inside a tool call (an external `applyPatch` caller, a test).
	 *
	 * The registry is process-wide, so a handler can be consulted for a write from
	 * a session other than the one whose extension registered it. Compare this with
	 * `ctx.sessionManager.getSessionId()` to tell the two apart — a handler that
	 * prompts through `ctx.ui` needs to, since that UI belongs to ITS session and
	 * not necessarily to the one being asked about.
	 */
	sessionId: string | undefined;
	/** The exact bytes the tool intended to write. */
	content: string;
	/**
	 * The permission denial that blocked the write: the lock probe, the write
	 * itself, or the attempt to create a missing parent directory. In the last
	 * case the handler is responsible for creating the parent.
	 */
	cause: unknown;
}

/** Extension-authored handler. Return `true` once `content` is durably on disk at `dst`. */
export type FileWriteFallbackHandler = ((req: FileWriteFallbackRequest, ctx: ExtensionContext) => Promise<boolean>) & {
	/**
	 * Required when the core cannot inspect the target. In the privileged writer's
	 * context run `assertNotHeldOpen(dst)` (including both Linux lock queries).
	 * Return true only if checked and clear, false if locked, or throw on failure.
	 */
	checkLocks?(dst: string, ctx: ExtensionContext): Promise<boolean>;
};

/** A handler already bound to its owning extension's live context. */
export type BoundFileWriteFallbackHandler = (req: FileWriteFallbackRequest) => Promise<boolean>;

/** A denied unlink, captured for a registered fallback to perform through a privileged channel. */
export interface FileDeleteFallbackRequest {
	/**
	 * Absolute, symlink-resolved path the unlink was denied for.
	 *
	 * Every component ABOVE the last is resolved, so a handler cannot be walked
	 * outside its allowed roots through a link in the path. The last component is
	 * deliberately NOT resolved, because `unlink` removes a link itself rather
	 * than its target — which is also why this may still name a symlink.
	 */
	dst: string;
	/** The permission denial that blocked the lock check or unlink. */
	cause: unknown;
	/**
	 * Whether `dst` was confirmed to be a plain regular file before diverting.
	 *
	 * `false` means the agent could not inspect `dst`'s metadata or saw an entry
	 * other than a regular file, such as a symlink.
	 *
	 * A handler MUST remove `dst` with a plain unlink. It MUST NOT remove it
	 * recursively, and MUST NOT resolve the path first: when this is `false` the
	 * target may be a directory, and resolving a symlink would delete whatever it
	 * points at instead of the link.
	 */
	confirmedFile: boolean;
	/** See {@link FileWriteFallbackRequest.sessionId}. */
	sessionId: string | undefined;
}

/** Extension-authored handler. Return `true` once `dst` is gone from disk. */
export type FileDeleteFallbackHandler = ((
	req: FileDeleteFallbackRequest,
	ctx: ExtensionContext,
) => Promise<boolean>) & {
	/**
	 * Required when the core cannot inspect the target. In the privileged context,
	 * use `lstat` so a final symlink is checked as a link, not through its target.
	 * Run `assertNotHeldOpen(dst)` for a regular file. Return true only if checked
	 * and clear, false if locked, or throw if unable to check.
	 */
	checkLocks?(dst: string, ctx: ExtensionContext): Promise<boolean>;
};

/** A handler already bound to its owning extension's live context. */
export type BoundFileDeleteFallbackHandler = (req: FileDeleteFallbackRequest) => Promise<boolean>;

const PERMISSION_DENIED_CODES: Record<string, true> = { EPERM: true, EACCES: true, EROFS: true };
const PERMISSION_DENIED_MESSAGE = /\b(EPERM|EACCES|EROFS)\b/;

/** True for `EPERM`, `EACCES`, and `EROFS` — the sandbox-boundary write failures this seam exists for. */
export function isPermissionDeniedError(error: unknown): boolean {
	// A structured `code` is authoritative. Checking the message as well would
	// misclassify any error whose path contains one of these names, and Bun embeds
	// the full path in its fs error messages (`ENOENT: ..., open '/x/EACCES/y'`).
	if (isFsError(error)) return PERMISSION_DENIED_CODES[error.code] === true;
	// Some write paths (e.g. a bridged transport) surface the denial as a plain
	// Error with no structured `code`, leaving only the message to go on.
	return error instanceof Error && PERMISSION_DENIED_MESSAGE.test(error.message);
}

export interface FallbackRegistration<Handler> {
	handler: Handler;
	checkLocks?: (dst: string) => Promise<boolean>;
	extensionPath?: string;
}

type FallbackGroup<Handler> = () => Iterable<FallbackRegistration<Handler>>;
type RegisteredGroup<Handler> = { registrations: FallbackGroup<Handler>; active: boolean };
type LiveRegistration<Handler> = FallbackRegistration<Handler> & { group: RegisteredGroup<Handler> };

function addGroup<Handler>(groups: RegisteredGroup<Handler>[], registrations: FallbackGroup<Handler>): () => void {
	const group = { registrations, active: true };
	groups.push(group);
	return () => {
		group.active = false;
		const index = groups.indexOf(group);
		if (index !== -1) groups.splice(index, 1);
	};
}

function* registrations<Handler>(groups: RegisteredGroup<Handler>[]): Iterable<LiveRegistration<Handler>> {
	for (const group of Array.from(groups)) {
		if (!group.active) continue;
		for (const registration of group.registrations()) {
			if (!group.active) break;
			yield { ...registration, group };
		}
	}
}

const fallbackHandlers: RegisteredGroup<BoundFileWriteFallbackHandler>[] = [];
const deleteFallbackHandlers: RegisteredGroup<BoundFileDeleteFallbackHandler>[] = [];

export function addFileWriteFallbackGroup(group: FallbackGroup<BoundFileWriteFallbackHandler>): () => void {
	return addGroup(fallbackHandlers, group);
}

export function addFileDeleteFallbackGroup(group: FallbackGroup<BoundFileDeleteFallbackHandler>): () => void {
	return addGroup(deleteFallbackHandlers, group);
}

/** Whether any fallback is registered. Lets a caller skip work that only this seam needs. */
export function hasFileWriteFallback(): boolean {
	return fallbackHandlers.length > 0;
}

/**
 * Append a fallback writer, consulted in registration order when a direct write is
 * permission-denied. Returns a disposer that removes this exact registration; the
 * runner calls it on session shutdown so no handler outlives its session.
 */
export function addFileWriteFallback(
	handler: BoundFileWriteFallbackHandler,
	checkLocks?: FallbackRegistration<BoundFileWriteFallbackHandler>["checkLocks"],
	extensionPath?: string,
): () => void {
	return addFileWriteFallbackGroup(() => [{ handler, checkLocks, extensionPath }]);
}

/** Whether any delete fallback is registered. */
export function hasFileDeleteFallback(): boolean {
	return deleteFallbackHandlers.length > 0;
}

/**
 * Append a fallback deleter, consulted in registration order when a direct unlink is
 * permission-denied. Deliberately a separate registry from
 * {@link addFileWriteFallback}: a write handler brokers `content` to `dst`, and
 * handing it a request with no content would let it "broker" an empty write and
 * truncate the file it was asked to remove. Opting in is explicit for that reason.
 */
export function addFileDeleteFallback(
	handler: BoundFileDeleteFallbackHandler,
	checkLocks?: FallbackRegistration<BoundFileDeleteFallbackHandler>["checkLocks"],
	extensionPath?: string,
): () => void {
	return addFileDeleteFallbackGroup(() => [{ handler, checkLocks, extensionPath }]);
}

const mutationSessionStorage = new AsyncLocalStorage<string>();

/**
 * Name the session whose tool call is about to run, so a denied mutation inside it
 * can tell a handler where the request came from.
 *
 * Entered once per tool call by `ExtensionToolWrapper` (`extensibility/extensions/
 * wrapper.ts`), which `sdk.ts` puts around the whole tool registry whenever an
 * `ExtensionRunner` exists — so the component that owns the handlers is the one
 * naming its own session, and no caller has to thread an `AgentToolContext`
 * through for attribution to work.
 *
 * That covers the deferred LSP write batch too: a batch id belongs to one
 * assistant turn of one session, and its flush is awaited inside a tool call of
 * that same session, so a write performed during a later call of the group is
 * still attributed to the session that issued it.
 *
 * Deliberately NOT a general "current session" accessor: nothing else enters this
 * scope, so outside a tool call it is empty by design — an external `applyPatch`
 * caller reports `undefined` rather than borrowing someone else's identity.
 */
export function withFileMutationSession<T>(sessionId: string | undefined, fn: () => T): T {
	// With nothing registered no scope is entered, keeping the seam's inertness
	// promise: a stock host pays one length check per tool call and no more.
	if (sessionId === undefined || (fallbackHandlers.length === 0 && deleteFallbackHandlers.length === 0)) return fn();
	return mutationSessionStorage.run(sessionId, fn);
}

/** Other guard errors are refusals, never filesystem failures eligible for brokering. */
function getLockProbeDenial(dst: string): HeldFileProbeDeniedError | undefined {
	// The native lock check is Linux-only; don't load the addon elsewhere.
	if (process.platform !== "linux") return undefined;
	try {
		assertNotHeldOpen(dst);
	} catch (error) {
		if (error instanceof HeldFileProbeDeniedError) return error;
		throw error;
	}
}

async function checkFallbackLocks(
	target: string,
	{ checkLocks, extensionPath, group }: LiveRegistration<unknown>,
): Promise<boolean> {
	if (!checkLocks) return false;
	let clear: boolean;
	try {
		clear = await checkLocks(target);
	} catch (error) {
		logger.warn("Privileged file lock check failed", { dst: target, extension: extensionPath, error: String(error) });
		return false;
	}
	if (!group.active) return false;
	if (clear === false) {
		throw new HeldFileBusyError(target, "locked");
	}
	return clear === true;
}

async function lstatForUnlink(dst: string) {
	try {
		return await fs.lstat(dst);
	} catch (error) {
		if (!isPermissionDeniedError(error)) throw error;
		return null;
	}
}

/**
 * Remove a file, consulting registered delete fallbacks when the unlink is denied.
 *
 * Unlike the write path there is no masked-`ENOENT` case to see through: nothing is
 * created on the way, so an `ENOENT` here means the file genuinely is not there and
 * must propagate — `edit`'s `REM` turns it into a `NotFoundError`.
 */
export async function deleteFileWithFallback(dst: string, file?: BunFile): Promise<void> {
	// The last component is the object being removed. A symlink pointing to a
	// held file is safe to unlink; an alias in a parent component still leads to
	// the actual file and must not bypass the lock probe.
	const localStat = await lstatForUnlink(dst);
	const lockDenial =
		localStat === null ? new HeldFileProbeDeniedError(dst) : localStat.isFile() ? getLockProbeDenial(dst) : undefined;
	try {
		if (lockDenial) throw lockDenial;
		if (file) {
			await file.unlink();
		} else {
			await fs.unlink(dst);
		}
	} catch (error) {
		if (deleteFallbackHandlers.length === 0 || !isPermissionDeniedError(error)) throw error;
		// A handler is more privileged than the agent, so it is told which path
		// really gets removed, not the lexical one the tool used. `unlink`
		// follows every component ABOVE the last, so `ws/link/victim` under a
		// `ws/link -> /elsewhere` link removes a file outside `ws` while a helper's
		// prefix allowlist still passes. The final component is deliberately left
		// unresolved: `unlink` removes the link itself, never its target.
		const target = await resolveSyscallTarget(dst, false);
		if (target === null) throw error;
		// `unlink` on a directory reports EPERM on Darwin (EISDIR on Linux), which is
		// indistinguishable from a sandbox denial by code alone, so check the target
		// before diverting: asking a privileged deleter to remove a DIRECTORY on
		// behalf of a tool that only ever removes one file would far exceed the
		// intent. `lstat` rather than `stat`, so the link itself is judged — removing
		// a symlink is a legitimate file removal, and following it here would ask the
		// wrong question.
		const stat = await lstatForUnlink(target).catch(() => {
			throw error;
		});
		if (stat?.isDirectory()) throw error;
		// A symlink is safe to unlink but NOT safe to resolve: a helper that
		// realpaths `dst` for auditing, or removes it recursively, would act on the
		// link's target instead. Only a plain regular file is a confirmed file.
		const confirmedFile = stat?.isFile() ?? false;
		const requiresLockCheck = stat === null || (confirmedFile && getLockProbeDenial(target) !== undefined);
		// The process-wide registry can hand this to a handler from another session,
		// so the request names the one that issued it.
		const sessionId = mutationSessionStorage.getStore();
		for (const registration of registrations(deleteFallbackHandlers)) {
			if (requiresLockCheck && !(await checkFallbackLocks(target, registration))) continue;
			if (!registration.group.active) continue;
			try {
				if (await registration.handler({ dst: target, cause: error, confirmedFile, sessionId })) return;
			} catch (handlerError) {
				logger.warn("File delete fallback handler threw; trying next handler", {
					dst: target,
					extension: registration.extensionPath,
					error: handlerError instanceof Error ? handlerError.message : String(handlerError),
				});
			}
		}
		// Always the ORIGINAL error, never a handler's, so behaviour matches a host
		// with no fallback registered.
		throw error;
	}
}

// Bun.write opens and writes strings below this many UTF-16 units inline,
// with mode 0664 rather than the async path's 0666 (both subject to umask).
const WRITE_CHUNK_LENGTH = 256 * 1024;
const SMALL_WRITE_OPTIONS = { mode: 0o664 };

export async function writeFileWithFallback(dst: string, content: string, file?: BunFile): Promise<void> {
	// Overwriting a live SQLite database or `-shm` destroys it (issue #15586).
	// Check inside the loop so a destination created by the parent retry is checked too.
	const pathBacked = !file || file.name === dst;
	for (let attempt = 0; ; attempt++) {
		const lockDenial = getLockProbeDenial(dst);
		try {
			if (lockDenial) throw lockDenial;
			if (!pathBacked) {
				// A descriptor or an external writer cannot be reopened by path.
				await file.write(content);
			} else if (content.length < WRITE_CHUNK_LENGTH) {
				await fs.writeFile(dst, content, attempt === 0 ? SMALL_WRITE_OPTIONS : undefined);
			} else {
				// Even async writeFile encodes a whole string on the calling thread.
				// Open first (no encoding on denial) and yield between bounded,
				// surrogate-safe chunks on the same descriptor.
				await using handle = await fs.open(dst, "w");
				for (let offset = 0; offset < content.length;) {
					const chunk = truncate(content.slice(offset), WRITE_CHUNK_LENGTH, "");
					await handle.writeFile(chunk);
					offset += chunk.length;
				}
			}
			return;
		} catch (error) {
			// A denied lock probe is the boundary: nothing was written, and only a
			// handler whose privileged lock check finds the target clear may act.
			const requiresLockCheck = lockDenial !== undefined;
			let cause = error;
			// Match Bun.write's parent creation, without probing existing parents
			// or repeating a denied mkdir to recover its errno. A supplied writer
			// can also hide a mkdir denial behind ENOENT when a broker is present.
			if (!requiresLockCheck && attempt === 0 && (pathBacked || hasFileWriteFallback()) && isEnoent(error)) {
				try {
					await fs.mkdir(path.dirname(dst), { recursive: true });
					continue;
				} catch (mkdirError) {
					cause = mkdirError;
				}
			}
			// Bun's empty-file path reports mkdir failures directly; nonempty
			// writes surface the original open error instead.
			const original = pathBacked && content.length === 0 ? cause : error;
			if (!hasFileWriteFallback() || (!requiresLockCheck && !isPermissionDeniedError(cause))) throw original;

			// A privileged handler must see where open() would actually land,
			// never a lexical path that can escape its allowlist through a link.
			const target = await resolveSyscallTarget(dst, true);
			if (target !== null) {
				const sessionId = mutationSessionStorage.getStore();
				// Session shutdown can deactivate a group while a handler awaits.
				for (const registration of registrations(fallbackHandlers)) {
					if (requiresLockCheck && !(await checkFallbackLocks(target, registration))) continue;
					if (!registration.group.active) continue;
					try {
						if (await registration.handler({ dst: target, content, cause, sessionId })) return;
					} catch (handlerError) {
						logger.warn("File write fallback handler threw; trying next handler", {
							dst: target,
							extension: registration.extensionPath,
							error: handlerError instanceof Error ? handlerError.message : String(handlerError),
						});
					}
				}
			}
			// Never replace the original error with a handler's. Preserve a
			// recovered mkdir denial as the cause of the otherwise opaque ENOENT.
			if (cause !== original && original instanceof Error && original.cause == null) original.cause = cause;
			throw original;
		}
	}
}
