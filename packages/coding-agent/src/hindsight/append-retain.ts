/**
 * The append mode of Hindsight transcript retains (`hindsight.retainMode: append`): each message
 * after the scope's position goes to the session's one document of the scope
 * ({@link appendDocumentId}), as one async write with its own `operation_id`, so a retain sends
 * only what no earlier write of the document holds. The session-file records it keeps are in
 * `append-entry.ts`.
 */
import { scheduler } from "node:timers/promises";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import { resolveEditMode } from "../utils/edit-mode";
import { endpointUrlWithoutCredentials } from "../utils/endpoint-url";
import {
	type AppendDocumentState,
	appendDocumentEntities,
	appendDocumentId,
	appendOperationId,
	appendRequestText,
	carriedPositions,
	cutParts,
	findAppendState,
	findUnfinishedClaim,
	fromCodes,
	newestClaim,
	nextAppendWindow,
	persistAppendClaim,
	persistAppendMarker,
	retainedEntryId,
	toCodes,
	type UnfinishedAppend,
} from "./append-entry";
import { ensureBankExists, type HindsightBankSet } from "./bank";
import { type HindsightClientApi, HindsightError, type RetainEntity } from "./client";
import type { HindsightConfig } from "./config";
import { prepareRetentionTranscript } from "./content";
import { type AppendExtractOptions, countUserTurns, retentionStart } from "./transcript";

/** Background retry delays of a held retain: each later try waits the next, the last repeats. */
const HELD_RETAIN_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000];
/** A session-end retain polls an open operation within the caller's short shutdown deadline. */
const REMAINING_RETAIN_POLL_MS = 250;
/** Operation states after which an operation can no longer change its document. */
const FINAL_OPERATION_STATES: Record<string, "completed" | "lost"> = {
	completed: "completed",
	failed: "lost",
	cancelled: "lost",
	not_found: "lost",
};
/** Statuses that refuse the request body itself; every other failure is retried. */
const REJECTED_PAYLOAD_STATUSES = new Set([400, 413, 422]);
/** `hindsight.retainExcludePatterns` when a config built field by field leaves it unset. */
const NO_PATTERNS: readonly string[] = [];

/** `auto` after a turn, `remaining` at session end, `forced` for `/memory enqueue`. */
export type AppendRetainKind = "auto" | "remaining" | "forced";

/** The user turns a retain waits for: `everyNTurns` since `lastUserTurn`; a forced retain has none. */
export interface AppendRetainGate {
	lastUserTurn: number;
	everyNTurns: number;
}

/** What the retainer reads from its Hindsight session state, live at each retain. */
export interface AppendRetainHost {
	readonly client: HindsightClientApi;
	readonly bankId: string;
	readonly retainTags?: string[];
	readonly config: HindsightConfig;
	readonly session: AgentSession;
	readonly banksSet: HindsightBankSet;
	readonly sessionId: string;
	/** The session store's mask now, or null while it masks nothing ({@link RetainTextMask}). */
	readonly storeMask: () => RetainTextMask | null;
}

/**
 * The masking of secret values that the session store applies to what it writes. A transcript
 * retain masks the text it sends with it, so the bank holds no value the session file hides.
 */
export interface RetainTextMask {
	maskText(text: string): string;
}

/** The session a retain started on and the scope it writes: what it checks it still owns after each wait. */
interface RetainOwnership {
	headerId: string | undefined;
	sessionFile: string | undefined;
	scope: string;
	signal?: AbortSignal;
}

/** A session the retainer saw its manager hold, with the entry list that a fork or a switch replaces and leaves as it was. */
interface SeenSession {
	headerId: string;
	sessionFile: string | undefined;
	entries: readonly SessionEntry[];
}

/**
 * How the bank answered one write: `sent` (accepted), `conflict` (409: its operation id is in use,
 * nothing was written), `no-text` (400 on an append to a bank that keeps no document text) or
 * `refused` (400, 413 or 422 otherwise).
 */
type AppendOutcome = "sent" | "conflict" | "no-text" | "refused";

/**
 * The repository path (`owner/name`) of a git remote URL in the `https://`, `ssh://` or
 * `git@host:` form, without userinfo and a trailing `.git`; undefined for any other form.
 */
function repositoryPath(remoteUrl: string | null | undefined): string | undefined {
	const trimmed = remoteUrl?.trim();
	if (!trimmed) return undefined;
	let repoPath: string | undefined;
	if (trimmed.includes("://")) {
		const url = URL.parse(trimmed);
		if (url && (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "ssh:")) {
			repoPath = url.pathname;
		}
	} else {
		repoPath = /^(?:[^@/\s]+@)?[^:/\s]+:(.+)$/.exec(trimmed)?.[1];
	}
	const name = repoPath
		?.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/, "");
	return name || undefined;
}

/**
 * Every entry of the session file, abandoned branches included, that a retain may read: those from
 * {@link retentionStart} on. It can be the manager's live view, so read it again after an await.
 */
function retentionEntries(sessionManager: SessionManager): readonly SessionEntry[] {
	const entries = sessionManager.getEntriesView();
	const start = retentionStart(entries, sessionManager.getHeader());
	return start === 0 ? entries : entries.slice(start);
}

/** The session `sessionManager` holds now; undefined when it holds none with a header. */
function seenSession(sessionManager: SessionManager | undefined): SeenSession | undefined {
	if (!sessionManager) return undefined;
	const headerId = sessionManager.getHeader?.()?.id;
	const entries = sessionManager.getEntriesView?.();
	if (!headerId || !entries) return undefined;
	return { headerId, sessionFile: sessionManager.getSessionFile?.(), entries };
}

/**
 * The append-mode retains of one Hindsight session state. A document's first write, a write after
 * `/memory enqueue` or after the client lost track of what the document holds (`replaceNext`), and
 * every write to a bank that keeps no document text replace the document with every claim's text;
 * any other write appends.
 *
 * Each run first sends again an unfinished claim of the scope. A document has at most one open
 * write: before a new write, the client reads each operation of the document that no read has
 * shown final; while one is still open the run sends nothing, leaves the position where it is and
 * tries again by itself ({@link #hold}). A lost operation (`failed`, `cancelled`, `not_found`) sets
 * `replaceNext`. The claim is read and appended in one synchronous step, and sent once the
 * session's storage holds it.
 */
export class HindsightAppendRetainer {
	readonly #host: AppendRetainHost;
	readonly #requestRetain: (kind: "auto" | "forced") => void;
	/** The bank's resolved `store_document_text`; read once per retainer, and again after a refused append. */
	#bankKeepsText?: boolean;
	/** Metadata sources of `hindsight.retainMetadata` already logged as having no known form. */
	readonly #warnedMetadataSources = new Set<string>();
	#heldTimer?: NodeJS.Timeout;
	#heldTries = 0;
	#heldForced = false;
	#heldOwnership?: Omit<RetainOwnership, "signal">;
	#disposed = false;
	/** The session {@link noteSession} saw last. */
	#seen?: SeenSession;

	/** `requestRetain` queues a retain of the state, as a turn end or `/memory enqueue` does. */
	constructor(host: AppendRetainHost, requestRetain: (kind: "auto" | "forced") => void) {
		this.#host = host;
		this.#requestRetain = requestRetain;
		this.#seen = seenSession(host.session?.sessionManager);
	}

	/**
	 * Notes the session the manager holds now. When it is a fork or a branch of the session noted
	 * before (a new header whose `parentSession` names that session's file, or neither has a file),
	 * writes into the copy the markers that {@link carriedPositions} names, read from the source's
	 * entries as the fork left them. AgentSession reaches this through
	 * `HindsightSessionState.setSessionId` right after each branch; each retain and turn end also calls it.
	 */
	noteSession(): void {
		const sessionManager = this.#host.session?.sessionManager;
		const seen = this.#seen;
		const now = seenSession(sessionManager);
		this.#seen = now;
		if (!sessionManager || !seen || !now || this.#host.config.retainMode !== "append") return;
		if (now.headerId === seen.headerId || now.entries === seen.entries) return;
		if (sessionManager.getHeader()?.parentSession !== seen.sessionFile) return;
		for (const { scope, lastEntryId } of carriedPositions(now.entries, seen.entries)) {
			persistAppendMarker(sessionManager, {
				version: 1,
				scopeCodes: toCodes(scope),
				lastEntryCodes: toCodes(lastEntryId),
				documentCodes: toCodes(appendDocumentId(now.headerId, scope)),
				lastOperationCodes: [],
				openOperationCodes: [],
				replaceNext: false,
				refused: false,
			});
		}
	}

	/**
	 * Runs one append retain of `kind`. `gate` holds it back until enough user turns arrived; the
	 * session can take turns back during a wait, so the gate is read again after each one. Resolves
	 * to the user turns it retained through when it ran to the end, undefined when it stopped early
	 * (held, superseded, aborted or failed).
	 */
	async retain(
		kind: AppendRetainKind,
		gate: AppendRetainGate | undefined,
		signal?: AbortSignal,
	): Promise<number | undefined> {
		const { config, bankId } = this.#host;
		this.noteSession();
		const forced = kind === "forced";
		const sessionManager = this.#host.session.sessionManager;
		const ownership = this.#ownership(sessionManager, signal);
		// A retry held for another session ends here: the state no longer holds that session.
		if (this.#heldOwnership && !this.#owns(sessionManager, this.#heldOwnership)) this.#clearHeld();
		const { headerId, scope } = ownership;
		if (!headerId) return undefined;
		const documentId = appendDocumentId(headerId, scope);
		const extract: AppendExtractOptions = {
			cwd: sessionManager.getCwd(),
			excludePatterns: config.retainExcludePatterns ?? NO_PATTERNS,
			editMode: resolveEditMode(this.#host.session),
		};
		const waits = (userTurns: number) => gate !== undefined && userTurns - gate.lastUserTurn < gate.everyNTurns;
		const windowTurns = (userTurns: number) =>
			kind === "remaining" && gate ? userTurns - gate.lastUserTurn : config.retainEveryNTurns;
		let replaceAll = forced;
		let sentMessages = 0;
		let userTurns = 0;
		try {
			for (;;) {
				if (!(await this.#finishUnfinished(sessionManager, ownership))) return undefined;
				if (!this.#owns(sessionManager, ownership)) return undefined;
				let entries = retentionEntries(sessionManager);
				userTurns = countUserTurns(entries);
				if (waits(userTurns)) return undefined;
				let state = findAppendState(entries, scope, documentId);
				let window = nextAppendWindow(entries, scope, windowTurns(userTurns), extract);
				if (replaceAll) {
					replaceAll = false;
					if (state.written && !state.replaceNext) {
						state = { ...state, replaceNext: true };
						this.#writeState(sessionManager, ownership, documentId, state);
					}
				}
				if (window.length === 0 && !(state.written && state.replaceNext)) break;

				await ensureBankExists(this.#host.client, bankId, config, this.#host.banksSet);
				const keepsText = await this.#readBankKeepsText();
				if (!this.#owns(sessionManager, ownership)) return undefined;
				if (state.openOperationIds.length > 0) {
					const read = await this.#readOperations(state.openOperationIds);
					if (!this.#owns(sessionManager, ownership)) return undefined;
					if (read.lost || read.open.length !== state.openOperationIds.length) {
						state = { ...state, openOperationIds: read.open, replaceNext: state.replaceNext || read.lost };
						this.#writeState(sessionManager, ownership, documentId, state);
					}
					if (read.open.length > 0) {
						if (kind === "remaining") {
							// The session-end retain keeps the turns below the cadence: it polls within the
							// shutdown budget instead of using the background retry.
							await scheduler.wait(REMAINING_RETAIN_POLL_MS, { signal });
							if (!this.#owns(sessionManager, ownership)) return undefined;
							continue;
						}
						this.#hold(forced, ownership);
						return undefined;
					}
				}
				const metadata = await this.#resolveMetadata(extract.cwd);
				if (!this.#owns(sessionManager, ownership)) return undefined;

				// No await from here to the claim: a switch in between would write the claim into another session's file.
				entries = retentionEntries(sessionManager);
				if (findUnfinishedClaim(entries, scope)) continue;
				const fresh = findAppendState(entries, scope, documentId);
				// Another retain wrote this document meanwhile: start over from what it left.
				if (fresh.lastOperationId !== state.lastOperationId) continue;
				state = { ...fresh, openOperationIds: [], replaceNext: fresh.replaceNext || state.replaceNext };
				userTurns = countUserTurns(entries);
				if (waits(userTurns)) return undefined;
				window = nextAppendWindow(entries, scope, windowTurns(userTurns), extract);
				if (window.length === 0 && !(state.written && state.replaceNext)) break;
				const replace = state.replaceNext || !state.written || !keepsText;
				const transcript =
					window.length > 0
						? prepareRetentionTranscript(
								window.flatMap(record => record.messages),
								true,
								{ includeTimestamps: true },
							).transcript
						: null;
				// Masked whole, then cut, as the store would miss a value a cut splits; the operation id is made from it.
				const storeMask = this.#host.storeMask();
				const stored = (value: string): string => storeMask?.maskText(value) ?? value;
				const parts = transcript ? cutParts(stored(transcript)) : [];
				const text = appendRequestText(entries, scope, documentId, replace, parts);
				const lastEntryId = window.at(-1)?.entryId ?? retainedEntryId(entries, scope);
				if (!text || lastEntryId === undefined) {
					// Nothing left after the cut: the position still moves past the window.
					const last = window.at(-1);
					if (last) this.#writeState(sessionManager, ownership, documentId, state, last.entryId);
					break;
				}
				const operationId = appendOperationId(
					bankId,
					documentId,
					replace ? "replace" : "append",
					state.lastOperationId,
					text,
				);
				const storedMetadata: Record<string, string> = {};
				for (const [key, value] of Object.entries(metadata)) storedMetadata[key] = stored(value);
				const files = [...new Set(window.flatMap(record => record.files))];
				const entities: RetainEntity[] = [
					...(config.retainEntityKeys ?? []).flatMap(key =>
						storedMetadata[key] ? [{ text: storedMetadata[key], type: key }] : [],
					),
					...files.map(file => ({ text: stored(file), type: "file" })),
				];
				const data = {
					version: 1 as const,
					scopeCodes: toCodes(scope),
					lastEntryCodes: toCodes(lastEntryId),
					documentCodes: toCodes(documentId),
					operationCodes: toCodes(operationId),
					replace,
					parts,
					sourceTime: sessionSourceTime(sessionManager) ?? Date.now(),
					sessionIdCodes: toCodes(headerId),
					metadata: storedMetadata,
					entities,
					...(window[0] ? { firstEntryCodes: toCodes(window[0].entryId) } : {}),
				};
				const entryId = persistAppendClaim(sessionManager, data);
				const claim: UnfinishedAppend = { data, entryId, lastEntryId, documentId, operationId };
				const outcome = await this.#send(sessionManager, ownership, claim, false);
				if (outcome === undefined) return undefined;
				if (outcome === "sent") {
					for (const record of window) sentMessages += record.messages.length;
				}
			}
			this.#clearHeld();
			if (config.debug) {
				logger.debug(forced ? "Hindsight: forced retain succeeded" : "Hindsight: auto-retain succeeded", {
					providerSessionId: this.#host.sessionId,
					bankId,
					documentId,
					userTurns,
					messages: sentMessages,
				});
			}
			return userTurns;
		} catch (err) {
			if (signal?.aborted) return undefined;
			logger.warn(forced ? "Hindsight: forced retain failed" : "Hindsight: auto-retain failed", {
				providerSessionId: this.#host.sessionId,
				bankId,
				documentId,
				error: String(err),
			});
			return undefined;
		}
	}

	/** Stops the held retry; a later retain sends nothing more for a held session. */
	dispose(): void {
		this.#disposed = true;
		this.#seen = undefined;
		this.#clearHeld();
	}

	/**
	 * Sends again the unfinished claim of the scope, as each becomes the newest, until none is
	 * left. False when this run must stop: a flush failed, the manager moved to another session, or
	 * another retain moved the position on.
	 */
	async #finishUnfinished(sessionManager: SessionManager, ownership: RetainOwnership): Promise<boolean> {
		for (;;) {
			if (!this.#owns(sessionManager, ownership)) return false;
			const claim = findUnfinishedClaim(retentionEntries(sessionManager), ownership.scope);
			if (!claim) return true;
			if ((await this.#send(sessionManager, ownership, claim, true)) === undefined) return false;
		}
	}

	/**
	 * Sends `claim` as it was claimed (its joined parts, or for a replace every earlier claim's text
	 * and its own; its metadata; the document's entities so far), then records the answer in a marker
	 * while the claim is still the newest claim of its scope. `resend`: the claim may have reached
	 * the bank before, so the document's open operations, its own included, are read after the
	 * answer. Undefined when this run must stop, sending or writing nothing more.
	 */
	async #send(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		claim: UnfinishedAppend,
		resend: boolean,
	): Promise<AppendOutcome | undefined> {
		const { client, bankId, config } = this.#host;
		if (!(await this.#durable(sessionManager, ownership, claim.entryId))) return undefined;
		await ensureBankExists(client, bankId, config, this.#host.banksSet);
		if (!this.#ownsClaim(sessionManager, ownership, claim.entryId)) return undefined;
		const { data, documentId, operationId } = claim;
		const { scope } = ownership;
		const entries = retentionEntries(sessionManager);
		const claimedAt = entries.findIndex(entry => entry.id === claim.entryId);
		const text = appendRequestText(entries, scope, documentId, data.replace, data.parts, claimedAt);
		const entities = appendDocumentEntities(entries, scope, documentId, data.entities, claimedAt);
		let outcome: AppendOutcome;
		try {
			await client.retain(bankId, text, {
				documentId,
				context: config.retainContext,
				metadata: { ...data.metadata, session_id: fromCodes(data.sessionIdCodes) },
				tags: this.#tags(),
				timestamp: new Date(data.sourceTime),
				async: true,
				updateMode: data.replace ? "replace" : "append",
				operationId,
				entities,
				signal: ownership.signal,
			});
			outcome = "sent";
		} catch (err) {
			if (!(err instanceof HindsightError)) throw err;
			outcome = await this.#refusal(err, data.replace, documentId);
		}
		if (!this.#ownsClaim(sessionManager, ownership, claim.entryId)) return undefined;
		const prior = findAppendState(retentionEntries(sessionManager), scope, documentId);
		let open =
			outcome === "sent" || outcome === "no-text"
				? [...new Set([...prior.openOperationIds, operationId])]
				: prior.openOperationIds;
		let replaceNext = outcome === "conflict" || outcome === "no-text" || (prior.replaceNext && !data.replace);
		if (resend && open.length > 0) {
			const read = await this.#readOperations(open);
			open = read.open;
			replaceNext ||= read.lost;
		}
		if (!this.#mayComplete(sessionManager, ownership, claim.entryId, claim.lastEntryId)) return undefined;
		persistAppendMarker(sessionManager, {
			version: 1,
			scopeCodes: toCodes(scope),
			lastEntryCodes: toCodes(claim.lastEntryId),
			documentCodes: data.documentCodes,
			lastOperationCodes: data.operationCodes,
			openOperationCodes: open.map(toCodes),
			replaceNext,
			refused: outcome === "refused",
			...(outcome === "refused" && data.firstEntryCodes ? { firstEntryCodes: data.firstEntryCodes } : {}),
		});
		return outcome;
	}

	/**
	 * What a refused write means. 409: the operation id is in use, so the document is sent whole
	 * next. 400 on an append to a bank that, read again, keeps no document text: the document is
	 * sent whole once the write's own operation is final. Any other 400, 413 or 422 passes the
	 * window over. Every other failure is thrown: the claim stays unfinished.
	 */
	async #refusal(err: HindsightError, replace: boolean, documentId: string): Promise<AppendOutcome> {
		const status = err.statusCode ?? 0;
		if (status === 409) {
			logger.warn("Hindsight: retain operation id in use; sending the document whole next", {
				bankId: this.#host.bankId,
				documentId,
				error: String(err),
			});
			return "conflict";
		}
		if (!REJECTED_PAYLOAD_STATUSES.has(status)) throw err;
		if (status === 400 && !replace && !(await this.#readBankKeepsText(true))) return "no-text";
		logger.warn("Hindsight: retain refused by bank; passing over window", {
			providerSessionId: this.#host.sessionId,
			bankId: this.#host.bankId,
			documentId,
			status,
			error: String(err),
		});
		return "refused";
	}

	/**
	 * Records `state` of `documentId` in a marker at the scope's position, or at `lastEntryId`
	 * (past a window the cut left empty). Writes nothing while a claim of the scope is unfinished,
	 * since a marker would end it, or when the scope has no position entry.
	 */
	#writeState(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		documentId: string,
		state: AppendDocumentState,
		lastEntryId?: string,
	): void {
		const { scope } = ownership;
		const entries = retentionEntries(sessionManager);
		if (findUnfinishedClaim(entries, scope)) return;
		const at = lastEntryId ?? retainedEntryId(entries, scope);
		if (at === undefined) return;
		persistAppendMarker(sessionManager, {
			version: 1,
			scopeCodes: toCodes(scope),
			lastEntryCodes: toCodes(at),
			documentCodes: toCodes(documentId),
			lastOperationCodes: toCodes(state.lastOperationId),
			openOperationCodes: state.openOperationIds.map(toCodes),
			replaceNext: state.replaceNext,
			refused: false,
		});
	}

	/** Reads each operation of `ids`: those still open, and whether any ended without its write applied. */
	async #readOperations(ids: readonly string[]): Promise<{ open: string[]; lost: boolean }> {
		const open: string[] = [];
		let lost = false;
		for (const id of ids) {
			let status: string | undefined;
			try {
				// An id the server does not know answers 200 with `not_found`; an older server answers 404.
				status = (await this.#host.client.getOperation(this.#host.bankId, id))?.status ?? "not_found";
			} catch (err) {
				logger.debug("Hindsight: operation read failed; it stays open", {
					bankId: this.#host.bankId,
					operationId: id,
					error: String(err),
				});
				open.push(id);
				continue;
			}
			const final = Object.hasOwn(FINAL_OPERATION_STATES, status) ? FINAL_OPERATION_STATES[status] : undefined;
			if (final === undefined) open.push(id);
			else if (final === "lost") lost = true;
		}
		return { open, lost };
	}

	/** The bank's resolved `config.store_document_text`, read once, and again on `refresh`. */
	async #readBankKeepsText(refresh = false): Promise<boolean> {
		if (refresh || this.#bankKeepsText === undefined) {
			const response = await this.#host.client.getBankConfig(this.#host.bankId);
			this.#bankKeepsText = response.config?.store_document_text !== false;
		}
		return this.#bankKeepsText;
	}

	/**
	 * The values of `hindsight.retainMetadata` at this retain: `env:<NAME>` from the process's
	 * environment, `repository` (the `origin` remote's path) and `commit` (the head commit) from
	 * the working directory's git repository. A key with no value is left out, and a source of no
	 * known form is logged once and left out; `session_id` is the client's own.
	 */
	async #resolveMetadata(cwd: string): Promise<Record<string, string>> {
		const metadata: Record<string, string> = {};
		let repo: VcsGitRepo | null | undefined;
		const gitRepo = (): VcsGitRepo | null => {
			if (repo === undefined) repo = vcs.git(cwd);
			return repo;
		};
		for (const [key, source] of Object.entries(this.#host.config.retainMetadata ?? {})) {
			if (key === "session_id") continue;
			let value: string | null | undefined;
			try {
				if (source.startsWith("env:")) value = Bun.env[source.slice("env:".length)];
				else if (source === "repository") value = repositoryPath(await gitRepo()?.remoteUrl("origin"));
				else if (source === "commit") value = gitRepo()?.headSync().commit;
				else {
					if (!this.#warnedMetadataSources.has(source)) {
						this.#warnedMetadataSources.add(source);
						logger.warn("Hindsight: retain metadata source has no known form; leaving its key out", {
							key,
							source,
						});
					}
					continue;
				}
			} catch (err) {
				logger.debug("Hindsight: retain metadata source gave no value", { key, source, error: String(err) });
				continue;
			}
			if (value) metadata[key] = value;
		}
		return metadata;
	}

	/** The tags of a transcript retain: the state's retain tags and `hindsight.conversationTags`, as `full-session` sends. */
	#tags(): string[] | undefined {
		const { retainTags, config } = this.#host;
		return config.conversationTags.length > 0
			? [...new Set([...(retainTags ?? []), ...config.conversationTags])]
			: retainTags;
	}

	/**
	 * A retain held behind an open operation tries again by itself, after 2, 4, 8, 16 and 32
	 * seconds and then every minute, so the session's last turn reaches the document once the
	 * open write is final, with no further turn. A held `/memory enqueue` tries again as an
	 * enqueue. A retain that runs through clears it. The hold belongs to the session of
	 * `ownership`: once the state holds another session, its next try sends nothing and clears it.
	 */
	#hold(forced: boolean, { headerId, sessionFile, scope }: RetainOwnership): void {
		if (forced) this.#heldForced = true;
		const held = { headerId, sessionFile, scope };
		this.#heldOwnership = held;
		if (this.#disposed || this.#heldTimer) return;
		const delay = HELD_RETAIN_DELAYS_MS[Math.min(this.#heldTries, HELD_RETAIN_DELAYS_MS.length - 1)];
		this.#heldTries++;
		this.#heldTimer = setTimeout(() => {
			this.#heldTimer = undefined;
			if (!this.#owns(this.#host.session.sessionManager, held)) {
				this.#clearHeld();
				return;
			}
			this.#requestRetain(this.#heldForced ? "forced" : "auto");
		}, delay);
		this.#heldTimer.unref?.();
	}

	#clearHeld(): void {
		clearTimeout(this.#heldTimer);
		this.#heldTimer = undefined;
		this.#heldTries = 0;
		this.#heldForced = false;
		this.#heldOwnership = undefined;
	}

	/**
	 * The session `sessionManager` holds now and the scope this state writes: the server, bank and
	 * tags, so a marker counts only for the same ones. Nothing in it derives from the API token,
	 * and the server is named without the credentials its URL can hold: the marker is written into
	 * the session, which is stored, copied and read wherever the transcript is.
	 */
	#ownership(sessionManager: SessionManager, signal?: AbortSignal): RetainOwnership {
		const { config, bankId, retainTags } = this.#host;
		const server = config.hindsightApiUrl === null ? null : endpointUrlWithoutCredentials(config.hindsightApiUrl);
		return {
			headerId: sessionManager.getHeader()?.id,
			sessionFile: sessionManager.getSessionFile(),
			scope: JSON.stringify(["hindsight", server, bankId, retainTags ?? []]),
			signal,
		};
	}

	#owns(sessionManager: SessionManager, ownership: Omit<RetainOwnership, "scope">): boolean {
		return (
			!ownership.signal?.aborted &&
			sessionManager.getHeader()?.id === ownership.headerId &&
			sessionManager.getSessionFile() === ownership.sessionFile
		);
	}

	#ownsClaim(sessionManager: SessionManager, ownership: RetainOwnership, claimEntryId: string): boolean {
		return this.#owns(sessionManager, ownership) && sessionManager.getEntry(claimEntryId) !== undefined;
	}

	/** Waits until the session's storage holds the claim `claimEntryId`; false when the flush failed or the session moved. */
	async #durable(sessionManager: SessionManager, ownership: RetainOwnership, claimEntryId: string): Promise<boolean> {
		try {
			await sessionManager.flush();
		} catch (err) {
			logger.warn("Hindsight: session flush before retain failed", {
				providerSessionId: this.#host.sessionId,
				bankId: this.#host.bankId,
				error: String(err),
			});
			return false;
		}
		return this.#ownsClaim(sessionManager, ownership, claimEntryId);
	}

	/**
	 * Whether a marker may complete the claim `claimEntryId`: the state still holds its session and
	 * the claim, the claim is still the newest counted one of the scope, and the session still holds
	 * its window's last entry, `lastEntryId`, with no marker naming a later one.
	 */
	#mayComplete(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		claimEntryId: string,
		lastEntryId: string,
	): boolean {
		if (!this.#ownsClaim(sessionManager, ownership, claimEntryId)) return false;
		const entries = retentionEntries(sessionManager);
		if (newestClaim(entries, ownership.scope) !== claimEntryId) return false;
		const lastIndex = entries.findIndex(entry => entry.id === lastEntryId);
		if (lastIndex === -1) return false;
		const position = retainedEntryId(entries, ownership.scope);
		return position === undefined || lastIndex >= entries.findIndex(entry => entry.id === position);
	}
}

/** The session header's start time, in ms; undefined when it has none that parses. */
function sessionSourceTime(sessionManager: SessionManager): number | undefined {
	const timestamp = sessionManager.getHeader()?.timestamp;
	if (typeof timestamp !== "string" || !timestamp.trim()) return undefined;
	const parsed = new Date(timestamp.trim()).getTime();
	return Number.isNaN(parsed) ? undefined : parsed;
}
