/**
 * Entries a subagent worker's sessions made, owned by the session storage thread until it reads them back from the
 * store (option (iii) of the storage-thread design).
 *
 * Identity. Each manager attaches to one transcript with a writer handle of its own (`SessionStorage.attachWriter`,
 * {@link SpoolWriter}): at a verified open, bound to the transcript installed at the path; at a lazy create, the
 * reservation of the transcript the manager makes there. A transcript is one incarnation of a session's file
 * ({@link Transcript}): one creation of it at a key, which a move keeps and a fork, a copy or a recreation does not.
 * The thread decides which transcript a handle writes, never the header a manager sends with an entry, so an entry
 * id (unique within one session only, and copied by a branch) names an entry of that transcript alone.
 *
 * Retention. A worker's manager hands every entry to the thread through its handle before the entry counts as made
 * (`SessionWriterHandle.accept`), held or not. The entry goes to the client's spool of the handle's transcript
 * ({@link TranscriptSpool}), whichever of the transcript's keys the manager names, and stays there until a read of the
 * store by this thread shows it in that transcript: at the key the transcript is installed at, under the
 * transcript's session. Nothing else retires an entry: not the worker's report, not a body the client sends, and not
 * the store's answer to one.
 *
 * Attempts. Each whole-body write the client sends, synchronous or asynchronous, is an attempt of its own
 * ({@link BodyAttempt}). It records its destination, the transcript the thread attributed it to (the handle's bound
 * transcript rewritten, or its reserved one created; none for any other write), the transcript's revision, the fence
 * and the authorization the client sent it with, and its answer. Only that answer settles it. A refusal retires the
 * attempt and nothing else. Any other answer reads the destination back ({@link readBack}). The read counts only when
 * no other write, drop or move of the destination overtook the attempt, and the transcript is still where the
 * attempt wrote it: then it retires what it shows from the transcript's spool, and installs a reserved transcript the
 * attempt created. An attempt whose read fails stays unresolved until a later read decides it.
 *
 * Takeover. When the worker dies, its spool is adopted transcript by transcript (`./storage-thread-entry`,
 * `closePeer`): the thread waits for the client's attempts, reads the transcript's key again and appends the entries
 * still missing after what the store holds, each append fenced on the size before it, and retries on a timer while the
 * store refuses ({@link ClientSpool.settle}). It writes a whole body only to make the file of a transcript whose first
 * create the store has not answered, where the read found no file. A transcript a drop removed, another transcript
 * replaced, or an operation left uncertain writes nothing. The thread never writes a client's body itself: a body runs
 * once, with its caller's fence and authorization, or not at all.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { SESSION_TITLE_SLOT_ENTRY_TYPE } from "./session-entries";
import { type SessionStorage, type SessionWriterEntry, StaleWriterError } from "./session-storage";

/** One entry a client's manager made: its id and parent, and the line the store would hold for it. */
export type SpoolEntry = SessionWriterEntry;

/** What the adoption of one transcript ended with. */
export type SpoolOutcome =
	/** The store holds every spooled entry (it had them, or the adoption wrote them). */
	| "confirmed"
	/** Nothing to write: the manager would not have made the file yet (no assistant message), and the store has none. */
	| "unmaterialized"
	/** The store holds content the spooled entries cannot follow (another writer changed it): nothing was written. */
	| "diverged"
	/** The store refused every attempt until the adoption stopped (process exit): the entries were not written. */
	| "held"
	/** Another holder took the session's lease over, so this store can never write them: nothing was written. */
	| "lost"
	/** A drop removed the transcript: nothing was written. */
	| "dropped";

/** Why a transcript ended: a drop removed it, another transcript replaced it, or no read showed what happened. */
export type Retirement = "dropped" | "replaced" | "uncertain";

let incarnations = 0;

/**
 * One incarnation of a session's transcript: made by one creation at a key (or found installed there by a verified
 * open), kept by a move, ended by a drop or by another transcript taking its key. See the module doc.
 */
export class Transcript {
	readonly incarnation = ++incarnations;
	/** The session its header names. */
	readonly session: string;
	/**
	 * `pending`: reserved at {@link key} by a lazy create, not yet seen in the store; `bound`: installed at
	 * {@link key}; `retired`: ended ({@link retirement}), and nothing more of it is kept or written.
	 */
	state: "pending" | "bound" | "retired";
	retirement: Retirement | undefined;
	/** The key it is installed at, or reserved at while pending. */
	key: string;
	/**
	 * While pending: whether its reservation still holds, as no transcript was installed at the key and no other write
	 * landed there since it was granted. Only a reservation that holds can become the key's transcript.
	 */
	grant: boolean;
	/**
	 * While pending: whether a takeover may still make its file from its prefix where the store holds none (a first
	 * create). It ends once the store answered a create attempt of it, even when that attempt's read-back failed: from
	 * then on a missing file is one a drop removed, and no takeover makes it again.
	 */
	firstCreate: boolean;
	/** Bumped when it is installed and at each move: a read that began at another revision shows another state. */
	revision = 0;
	/** Every key it was installed at: a manager that still names one it left writes to it at its key now. */
	readonly keys = new Set<string>();
	/**
	 * How many moves placed it at another key. A handle bound before a move that brought it back to the handle's key
	 * is stale there: its manager never saw the moves (see {@link SpoolWriter.current}).
	 */
	placement = 0;
	/** Live writer handles bound to it, of every client. */
	writers = 0;
	/** Unresolved body attempts attributed to it, of every client. */
	attempts = 0;
	/** Each client's spool of it. */
	readonly spools = new Set<TranscriptSpool>();

	constructor(session: string, key: string, state: "pending" | "bound") {
		this.session = session;
		this.key = key;
		this.state = state;
		this.grant = state === "pending";
		this.firstCreate = state === "pending";
		if (state === "bound") this.keys.add(key);
	}

	/** Whether anything still names it: a writer, a spool or an attempt. A record may forget one that nothing names. */
	get referenced(): boolean {
		return this.writers > 0 || this.attempts > 0 || this.spools.size > 0;
	}
}

/**
 * One manager's attachment: its handle's id, the transcript it writes (`undefined`: it keeps nothing), and where that
 * transcript was when the handle was bound, or when the handle's own client last moved it: its key and its
 * {@link Transcript.placement}.
 */
export class SpoolWriter {
	key: string | undefined;
	placement: number;

	constructor(
		readonly id: string,
		readonly transcript: Transcript | undefined,
	) {
		this.key = transcript?.key;
		this.placement = transcript?.placement ?? 0;
	}

	/**
	 * Whether the handle still names its transcript's placement. A move keeps the handle: its manager names the key it
	 * knows, and the entry goes to the key the transcript is at now. Once moves of another client took the transcript
	 * away from the handle's key and brought it back, the handle is bound to a placement that ended there: its manager
	 * saw neither move, and what it writes is not the session's newest binding at the key.
	 */
	get current(): boolean {
		const transcript = this.transcript;
		return !transcript || transcript.key !== this.key || transcript.placement === this.placement;
	}

	/** The handle's client moved its transcript: the handle names where the move left it. */
	placeAt(): void {
		this.key = this.transcript?.key;
		this.placement = this.transcript?.placement ?? 0;
	}
}

/** One client's spooled state of one transcript. */
export class TranscriptSpool {
	readonly transcript: Transcript;
	/** The client's spool that keeps it. */
	readonly owner: ClientSpool;
	/** The title slot and header lines, for a file the store does not hold yet. */
	prefix: string | undefined;
	/** Whether the manager would write the file (it holds an assistant message or its file is current). */
	materialize = false;
	/** Entries accepted that no read of the store has shown yet, in order. A body attempt never moves them. */
	entries: SpoolEntry[] = [];
	bytes = 0;
	/** This client's live writers bound to {@link transcript}. */
	writers = 0;

	constructor(transcript: Transcript, owner: ClientSpool) {
		this.transcript = transcript;
		this.owner = owner;
	}

	get empty(): boolean {
		return this.entries.length === 0;
	}

	/** A drop removed the transcript: nothing of it is written, and nothing is reported of it. */
	clear(): void {
		this.entries = [];
		this.bytes = 0;
	}
}

/**
 * What the thread keeps of the keys (`./storage-thread-entry`'s path records), as the spools need it: each key's
 * installed transcript, and the records a transcript or an attempt keeps alive.
 */
export interface BindingTable {
	/** The transcript installed at `key`, if any. */
	installedAt(key: string): Transcript | undefined;
	/** Install `transcript`, reserved at its key with a reservation that holds: a read showed the file it made. */
	install(transcript: Transcript): void;
	/** `transcript` lost a reference: its key's record may forget it. */
	released(transcript: Transcript): void;
	/** `attempt` began: its destination's record keeps it, so a later write, drop or move there can overtake it. */
	attemptStarted(attempt: BodyAttempt): void;
	/** `attempt` is resolved. */
	attemptEnded(attempt: BodyAttempt): void;
}

/** Bytes a transcript's spool may hold before a confirmed flush reads the key back to prune it. */
export const SPOOL_PRUNE_BYTES = 256 * 1024;

const isEnoent = (err: unknown): boolean =>
	typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";

/** `text` cut into lines that each keep their newline; a last line without one is returned apart. */
function splitLines(text: string): { lines: string[]; torn: string } {
	const lines: string[] = [];
	let start = 0;
	for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
		lines.push(text.slice(start, end + 1));
		start = end + 1;
	}
	return { lines, torn: text.slice(start) };
}

/** The ids of the entries `lines` hold (a line that is not an entry object is skipped). */
function entryIds(lines: readonly string[]): Set<string> {
	const ids = new Set<string>();
	for (const line of lines) {
		try {
			const value: unknown = JSON.parse(line);
			const id = typeof value === "object" && value !== null ? Reflect.get(value, "id") : undefined;
			if (typeof id === "string") ids.add(id);
		} catch {}
	}
	return ids;
}

/**
 * The session `lines` (a transcript, or a body for one) belong to: the id its header names, the first line after the
 * title slot. `undefined` when they open with anything else.
 */
function sessionOf(lines: Iterable<string>): string | undefined {
	for (const line of lines) {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			return undefined;
		}
		if (typeof value !== "object" || value === null) return undefined;
		const type = Reflect.get(value, "type");
		if (type === SESSION_TITLE_SLOT_ENTRY_TYPE) continue;
		const id = Reflect.get(value, "id");
		return type === "session" && typeof id === "string" ? id : undefined;
	}
	return undefined;
}

/** The session a transcript's `text` names in its header (see {@link sessionOf}). */
export function transcriptSession(text: string): string | undefined {
	return sessionOf(headLines(text));
}

/** The first lines of `text`, up to its header: the title slot and the header, read without cutting the rest. */
function* headLines(text: string): Generator<string> {
	let start = 0;
	while (start < text.length) {
		const end = text.indexOf("\n", start);
		yield end === -1 ? text.slice(start) : text.slice(start, end + 1);
		if (end === -1) return;
		start = end + 1;
	}
}

/** The session a whole body names (a string, or the lines a `writeLines*` call sends), read from its head alone. */
export function bodySession(body: unknown): string | undefined {
	if (typeof body === "string") return transcriptSession(body);
	if (typeof body !== "object" || body === null || !(Symbol.iterator in body)) return undefined;
	const decoder = new TextDecoder();
	function* lines(): Generator<string> {
		for (const line of body as Iterable<string | Uint8Array>) {
			yield* headLines(typeof line === "string" ? line : decoder.decode(line));
		}
	}
	return sessionOf(lines());
}

/**
 * What one read of a key shows: its text and lines, the ids of the entries they hold, and the session its header
 * names; `absent` when the store holds no such key.
 */
export interface Shown {
	readonly text: string;
	readonly absent: boolean;
	readonly lines: string[];
	readonly torn: boolean;
	readonly ids: Set<string>;
	readonly session: string | undefined;
}

function show(text: string, absent = false): Shown {
	const { lines, torn } = splitLines(text);
	return { text, absent, lines, torn: torn !== "", ids: entryIds(lines), session: sessionOf(lines) };
}

/**
 * The thread's one read of what the store holds at `key`: every read-back, a takeover's read, and a drop's or a
 * move's outcome read go through it, so a store-side witness of the binding can answer here. `refresh` reads the key
 * again from the store first, past the store's index (a failed drop's outcome). Throws when the read fails.
 */
export async function readBack(store: SessionStorage, key: string, options?: { refresh?: boolean }): Promise<Shown> {
	try {
		if (options?.refresh) await store.refresh?.({ paths: [key] });
		return show(await store.readText(key));
	} catch (err) {
		if (isEnoent(err)) return show("", true);
		throw err;
	}
}

/** Drop from `spool` each entry `shown`, a read that shows its transcript, holds. */
function dropShown(spool: TranscriptSpool, shown: Shown): void {
	const kept = spool.entries.filter(entry => !shown.ids.has(entry.id));
	if (kept.length === spool.entries.length) return;
	spool.entries = kept;
	spool.bytes = kept.reduce((sum, entry) => sum + entry.line.length, 0);
}

/**
 * Drop from `spool` what `read`, a read that shows its transcript, holds. Returns whether the entries left can follow
 * the stored content: every entry the store holds comes before every entry it lacks, and the first one it lacks names
 * a parent the store holds (or none).
 */
function prune(spool: TranscriptSpool, read: Shown): boolean {
	let firstMissing = -1;
	let presentAfterMissing = false;
	for (let index = 0; index < spool.entries.length; index++) {
		const present = read.ids.has(spool.entries[index]!.id);
		if (!present && firstMissing === -1) firstMissing = index;
		else if (present && firstMissing !== -1) presentAfterMissing = true;
	}
	dropShown(spool, read);
	const first = spool.entries[0];
	const parentKnown = !first || first.parentId === null || read.ids.has(first.parentId) || read.lines.length === 0;
	return !presentAfterMissing && parentKnown;
}

/**
 * Append `lines` to `key` through one writer of the store, in order: the store fences each append on the size it held
 * before it (the size alone: a writer that holds no claim of the session can put a body of another session or another
 * history of the same size there, and the lines then follow it). Settles once the store answered every one.
 */
async function appendLines(store: SessionStorage, key: string, lines: readonly string[]): Promise<void> {
	const writer = store.openWriter(key, { flags: "a" });
	try {
		await Promise.all(lines.map(line => writer.append(line)));
		await writer.flush();
		const error = writer.getError();
		if (error) throw error;
	} finally {
		await writer.close();
	}
}

/** How the store answered a whole-body write. */
export type BodyAnswer =
	/** It wrote nothing: a write conflict (the stated content is not the stored one), or the caller's guard stopped it. */
	| "refused"
	/** It says it wrote the body, or it failed in a way only a read can decide. */
	| "answered";

/**
 * One whole-body write a client sent: a synchronous one (the store queues its publish) or an asynchronous one. See the
 * module doc. {@link answered} settles once the store answered and the first read of the destination ran;
 * {@link settled} once the attempt is resolved (refused, or read back).
 */
export class BodyAttempt {
	/** The key the body goes to. */
	readonly destination: string;
	/** Whose write it is: the writer handle it named, or the client. A write of another owner overtakes it. */
	readonly owner: string;
	/** The transcript the thread attributed the body to: its writer's, rewritten or created; `undefined` for none. */
	readonly transcript: Transcript | undefined;
	/** Whether it creates {@link transcript}, reserved at the destination, rather than rewriting it. */
	readonly creates: boolean;
	/** {@link transcript}'s revision when the client sent the body. */
	readonly revision: number;
	/** The write's fence as the client sent it: the stored size it expected (`null`: no file), or none. */
	readonly fence: number | null | undefined;
	/** The write's authorization: whether its publish waited on its caller's commit guard (the caller could cancel it). */
	readonly guarded: boolean;
	/** Set when a write of another owner, a drop or a move of the destination began after it: its read shows theirs. */
	overtaken = false;
	/** `pending` until the store answers; `unread` once it answered and the read of the destination failed. */
	state: "pending" | "unread" = "pending";
	readonly #answered = Promise.withResolvers<void>();
	readonly #settled = Promise.withResolvers<void>();

	constructor(
		destination: string,
		owner: string,
		transcript: Transcript | undefined,
		creates: boolean,
		fence: number | null | undefined,
		guarded: boolean,
	) {
		this.destination = destination;
		this.owner = owner;
		this.transcript = transcript;
		this.creates = creates;
		this.revision = transcript?.revision ?? 0;
		this.fence = fence;
		this.guarded = guarded;
	}

	get answered(): Promise<void> {
		return this.#answered.promise;
	}

	get settled(): Promise<void> {
		return this.#settled.promise;
	}

	/** {@link ClientSpool}'s: the store answered, and the first read of the destination ran. */
	markAnswered(): void {
		this.#answered.resolve();
	}

	/** {@link ClientSpool}'s: the attempt is resolved. */
	markSettled(): void {
		this.#answered.resolve();
		this.#settled.resolve();
	}
}

/**
 * Whether `read`, a read of `attempt`'s destination, shows what `attempt` wrote of `transcript`: nothing overtook the
 * attempt, the read shows the transcript's session, and the transcript is still where the attempt wrote it (installed
 * there at the revision the attempt saw, or, for a create, installed or still reserved there with a reservation that
 * holds).
 */
function showsAttempt(attempt: BodyAttempt, transcript: Transcript, read: Shown): boolean {
	if (attempt.overtaken || read.absent || read.session !== transcript.session) return false;
	if (transcript.key !== attempt.destination) return false;
	if (transcript.state === "bound") return attempt.creates || transcript.revision === attempt.revision;
	return transcript.state === "pending" && transcript.grant && attempt.creates;
}

/** What a takeover reports for a retired transcript: nothing of it is written. */
function retiredOutcome(transcript: Transcript): SpoolOutcome | undefined {
	switch (transcript.retirement) {
		case "dropped":
			return "dropped";
		case "replaced":
			return "diverged";
		case "uncertain":
			return "held";
		default:
			return undefined;
	}
}

/** One client's writer handles, its spools by transcript and its unresolved attempts; see the module doc. */
export class ClientSpool {
	readonly #bindings: BindingTable;
	readonly #writers = new Map<string, SpoolWriter>();
	readonly #spools = new Map<Transcript, TranscriptSpool>();
	readonly #attempts = new Set<BodyAttempt>();
	/** The reads of a key in flight ({@link prune}), so a flush and a close share one. */
	readonly #pruning = new Map<string, Promise<void>>();
	#spooling = false;

	constructor(bindings: BindingTable) {
		this.#bindings = bindings;
	}

	/** Whether the client spools: it attached a writer. Only then are its whole-body writes attempts. */
	get spooling(): boolean {
		return this.#spooling;
	}

	/** Issue writer `id`, bound to or reserving `transcript` (`undefined`: it keeps nothing). */
	attach(id: string, transcript: Transcript | undefined): SpoolWriter {
		this.#spooling = true;
		const writer = new SpoolWriter(id, transcript);
		this.#writers.set(id, writer);
		if (transcript) {
			transcript.writers++;
			this.#spoolOf(transcript).writers++;
		}
		return writer;
	}

	/** Writer `id`, while it is attached: `undefined` for one detached, revoked or never issued. */
	writer(id: string): SpoolWriter | undefined {
		return this.#writers.get(id);
	}

	/** This client ran a move of `transcript`: each of its handles bound to it names where the move left it. */
	follow(transcript: Transcript): void {
		for (const writer of this.#writers.values()) if (writer.transcript === transcript) writer.placeAt();
	}

	/** The manager left writer `id`'s transcript: the handle accepts nothing more, and its spool goes once empty. */
	detach(id: string): void {
		const writer = this.#writers.get(id);
		if (!writer) return;
		this.#writers.delete(id);
		const transcript = writer.transcript;
		if (!transcript) return;
		transcript.writers--;
		const spool = this.#spools.get(transcript);
		if (spool) {
			spool.writers--;
			this.forgetIfIdle(spool);
		}
		this.#bindings.released(transcript);
	}

	/** The client is gone: revoke every handle. Its spools stay for the takeover. */
	revokeAll(): void {
		for (const writer of this.#writers.values()) {
			this.#writers.delete(writer.id);
			const transcript = writer.transcript;
			if (!transcript) continue;
			transcript.writers--;
			const spool = this.#spools.get(transcript);
			if (spool) spool.writers--;
		}
		for (const spool of this.#spools.values()) this.forgetIfIdle(spool);
	}

	#spoolOf(transcript: Transcript): TranscriptSpool {
		let spool = this.#spools.get(transcript);
		if (!spool) {
			spool = new TranscriptSpool(transcript, this);
			this.#spools.set(transcript, spool);
			transcript.spools.add(spool);
		}
		return spool;
	}

	/** Forget `spool` once nothing of it is left: no writer, no entry and no attempt of its transcript. */
	forgetIfIdle(spool: TranscriptSpool): void {
		if (spool.writers > 0 || !spool.empty || this.#spools.get(spool.transcript) !== spool) return;
		for (const attempt of this.#attempts) if (attempt.transcript === spool.transcript) return;
		this.forget(spool);
	}

	/**
	 * Record entries `writer`'s manager made on `path`, before the client's call returns. `false`, keeping nothing,
	 * when the handle keeps nothing (detached, or bound to no transcript), its transcript is retired (a drop removed it,
	 * or another transcript replaced it), a reserved transcript's reservation no longer holds or `path` is not its key,
	 * a bound transcript was never installed at `path`, or `prefix` names another session. Throws `StaleWriterError`,
	 * keeping nothing, when moves of another client took the transcript away from the handle's key and brought it back
	 * ({@link SpoolWriter.current}): the handle names a binding that ended, and its manager hears it by name.
	 */
	accept(
		writer: SpoolWriter,
		path: string,
		entries: readonly SpoolEntry[],
		prefix: string | undefined,
		materialize: boolean,
	): boolean {
		const transcript = writer.transcript;
		if (!transcript || this.#writers.get(writer.id) !== writer) return false;
		if (transcript.state === "retired") return false;
		if (!writer.current) throw new StaleWriterError(path, writer.id);
		if (transcript.state === "pending" ? !transcript.grant || path !== transcript.key : !transcript.keys.has(path)) {
			return false;
		}
		if (prefix !== undefined) {
			const session = transcriptSession(prefix);
			if (session !== undefined && session !== transcript.session) return false;
		}
		const spool = this.#spoolOf(transcript);
		if (prefix !== undefined) spool.prefix = prefix;
		spool.materialize ||= materialize;
		for (const entry of entries) {
			spool.entries.push(entry);
			spool.bytes += entry.line.length;
		}
		return true;
	}

	/**
	 * The client sent a whole body for `destination`: record the attempt, attributed to `transcript` (`creates`: the
	 * create of the reserved one) or to none. `undefined` when the client does not spool.
	 */
	stage(
		destination: string,
		owner: string,
		transcript: Transcript | undefined,
		creates: boolean,
		fence: number | null | undefined,
		guarded: boolean,
	): BodyAttempt | undefined {
		if (!this.#spooling) return undefined;
		const attempt = new BodyAttempt(destination, owner, transcript, creates, fence, guarded);
		this.#attempts.add(attempt);
		if (transcript) transcript.attempts++;
		this.#bindings.attemptStarted(attempt);
		return attempt;
	}

	/**
	 * Settle `attempt` by the store's `answer` to it: a refusal resolves it and retires nothing; any other answer
	 * (a rejection too) reads its destination back ({@link reconcile}). Never rejects.
	 */
	async answer(attempt: BodyAttempt, answer: Promise<BodyAnswer>, store: SessionStorage): Promise<void> {
		let answered: BodyAnswer;
		try {
			answered = await answer;
		} catch {
			answered = "answered";
		}
		// The store answered a create: whatever its read shows, a missing file is no longer one to make.
		if (attempt.creates && attempt.transcript) attempt.transcript.firstCreate = false;
		try {
			if (answered === "refused") this.#resolve(attempt);
			else await this.reconcile(attempt, store);
		} catch (err) {
			logger.debug("Session storage thread: an attempt's read-back failed; its entries stay spooled", {
				path: attempt.destination,
				err,
			});
		} finally {
			attempt.markAnswered();
		}
	}

	/**
	 * Read `attempt`'s destination, and apply what the read shows ({@link #apply}). Throws when the read fails: the
	 * attempt stays unresolved (`unread`) for a later read to decide.
	 */
	async reconcile(attempt: BodyAttempt, store: SessionStorage): Promise<void> {
		if (!this.#attempts.has(attempt)) return;
		let read: Shown;
		try {
			read = await readBack(store, attempt.destination);
		} catch (err) {
			attempt.state = "unread";
			throw err;
		}
		this.#apply(attempt, read);
	}

	/**
	 * Resolve `attempt` by `read`, a read of its destination: a read that shows what it wrote installs the transcript
	 * it created, and retires from the transcript's spool each entry the read shows.
	 */
	#apply(attempt: BodyAttempt, read: Shown): void {
		if (!this.#attempts.has(attempt)) return;
		const transcript = attempt.transcript;
		if (transcript && showsAttempt(attempt, transcript, read)) {
			if (transcript.state === "pending") this.#bindings.install(transcript);
			const spool = this.#spools.get(transcript);
			if (spool) dropShown(spool, read);
		}
		this.#resolve(attempt);
	}

	#resolve(attempt: BodyAttempt): void {
		if (!this.#attempts.delete(attempt)) return;
		attempt.markSettled();
		this.#bindings.attemptEnded(attempt);
		const transcript = attempt.transcript;
		if (!transcript) return;
		transcript.attempts--;
		const spool = this.#spools.get(transcript);
		if (spool) this.forgetIfIdle(spool);
		this.#bindings.released(transcript);
	}

	/**
	 * Read `key` back, and drop from the spool of each transcript installed there what the read shows, when that spool
	 * is past `minBytes` (0: always) or an attempt whose read-back failed goes there (that attempt is decided by this
	 * read). Errors are logged; the entries stay.
	 */
	prune(store: SessionStorage, key: string, minBytes = SPOOL_PRUNE_BYTES): Promise<void> {
		const running = this.#pruning.get(key);
		if (running) return running;
		const due = [...this.#spools.values()].filter(
			spool =>
				spool.transcript.state === "bound" &&
				spool.transcript.key === key &&
				!spool.empty &&
				spool.bytes >= minBytes,
		);
		const unread = this.#unreadAt(key);
		if (due.length === 0 && unread.length === 0) return Promise.resolve();
		const revisions = due.map(spool => spool.transcript.revision);
		const run = (async () => {
			try {
				const read = await readBack(store, key);
				due.forEach((spool, index) => {
					const transcript = spool.transcript;
					const shows =
						!read.absent &&
						read.session === transcript.session &&
						transcript.state === "bound" &&
						transcript.key === key &&
						transcript.revision === revisions[index];
					if (shows) dropShown(spool, read);
				});
				for (const attempt of unread) this.#apply(attempt, read);
			} catch (err) {
				logger.debug("Session storage thread: a spool read-back failed; the entries stay spooled", { key, err });
			} finally {
				this.#pruning.delete(key);
			}
		})();
		this.#pruning.set(key, run);
		return run;
	}

	/** The attempts whose read-back failed and that go to `key`. */
	#unreadAt(key: string): BodyAttempt[] {
		return [...this.#attempts].filter(attempt => attempt.state === "unread" && attempt.destination === key);
	}

	/** The spools a takeover adopts: each holds an entry no read has shown. */
	pendingSpools(): TranscriptSpool[] {
		return [...this.#spools.values()].filter(spool => !spool.empty);
	}

	/** Entries still spooled in `spool`. */
	pendingCount(spool: TranscriptSpool): number {
		return spool.entries.length;
	}

	/** The attempts not yet resolved: in flight, or answered with a read of the destination that failed. */
	unresolved(): BodyAttempt[] {
		return [...this.#attempts];
	}

	/** The unresolved attempts attributed to `transcript`. */
	attemptsFor(transcript: Transcript): BodyAttempt[] {
		return [...this.#attempts].filter(attempt => attempt.transcript === transcript);
	}

	/**
	 * One attempt to make the store hold every entry of `spool`: read the transcript's key, drop what it holds, append
	 * the rest, and read it again. The appends start only while the transcript is as this read found it, `mayWrite`
	 * (the caller's check that nothing was written to the key since this began) holds, and the store's size of the key
	 * is the size read; the store fences each append on the size before it. Entries that cannot follow what the store
	 * holds by an append (the store lacks an entry before one it holds, or the first missing one's parent) are
	 * `diverged`: nothing rewrites the stored body. A reserved transcript whose reservation holds makes its file from
	 * its prefix, where the read found none, while no create attempt of it was answered (`Transcript.firstCreate`),
	 * and is installed once a read shows it. Throws when the store refuses, or when the transcript or the key changed
	 * while this read it (the caller retries). Writes nothing for a retired transcript, after another session's
	 * transcript (`diverged`), or where a bound transcript is gone (`dropped`: a removal this thread saw no drop of).
	 */
	async settle(store: SessionStorage, spool: TranscriptSpool, mayWrite?: () => boolean): Promise<SpoolOutcome> {
		const transcript = spool.transcript;
		const retired = retiredOutcome(transcript);
		if (retired) return retired;
		if (spool.empty) return "confirmed";
		if (transcript.state === "pending" && !transcript.grant) {
			return this.#bindings.installedAt(transcript.key) ? "diverged" : "dropped";
		}
		const { key, state, revision } = transcript;
		await this.#pruning.get(key);
		const unchanged = (): boolean =>
			transcript.key === key &&
			transcript.state === state &&
			transcript.revision === revision &&
			(state === "bound" || transcript.grant);
		const read = await readBack(store, key);
		if (!unchanged()) {
			throw new Error(`session storage thread: the transcript at ${key} changed while the takeover read it`);
		}
		if (!read.absent && read.session !== transcript.session) return "diverged";
		if (state === "bound" && read.absent) return "dropped";
		const follows = prune(spool, read);
		if (spool.empty) {
			if (state === "pending" && !read.absent) this.#bindings.install(transcript);
			return "confirmed";
		}
		if (read.absent && !transcript.firstCreate) return "dropped";
		if (read.absent && !spool.materialize) return "unmaterialized";
		if (!follows || read.torn) return "diverged";
		const lines = spool.entries.map(entry => entry.line);
		let overtaken = false;
		const open = (): boolean => {
			const still = unchanged() && (mayWrite?.() ?? true);
			overtaken ||= !still;
			return still;
		};
		// A write the store refused, or a size the store's index holds that is not the size read, may be the index's
		// own old entry (another process wrote the key): the index takes the key again from the store before the
		// caller's retry reads it, so the retry's expected size is its own read's.
		const refreshing = async (error: unknown): Promise<never> => {
			await store.refresh?.({ paths: [key] }).catch(() => {});
			throw error;
		};
		if (read.absent) {
			// The first create of a reserved transcript: its file, from the prefix, where none is.
			if (spool.prefix === undefined) return "diverged";
			const intended = [...splitLines(spool.prefix).lines, ...lines];
			const options = { expectedSize: null, commitGuard: open };
			await (
				store.writeLinesAtomic
					? store.writeLinesAtomic(key, intended, options)
					: store.writeTextAtomic(key, intended.join(""), options)
			).catch(refreshing);
		} else {
			// Only what the read lacks, appended at the size read. The checks and the first append's size run in one
			// turn of the thread: no other call of the store comes between them. A store that let the key's entry go
			// since the read loads it first.
			if (store.isLoaded?.(key) === false) await store.load?.({ paths: [key] });
			if (!open()) {
				throw new Error(
					`session storage thread: a write of ${key} came in while the adoption read it; it reads the key again`,
				);
			}
			if (store.statSync(key).size !== Buffer.byteLength(read.text, "utf8")) {
				await refreshing(
					new Error(`session storage thread: the store's index of ${key} is not what the adoption read`),
				);
			}
			await appendLines(store, key, lines).catch(refreshing);
		}
		// Its own read-back decides, not the write's answer.
		const after = await readBack(store, key);
		if (unchanged() && !after.absent && after.session === transcript.session) {
			if (state === "pending") this.#bindings.install(transcript);
			prune(spool, after);
		}
		if (!spool.empty) {
			throw new Error(
				overtaken
					? `session storage thread: a write of ${key} came in while the adoption read it; it reads the key again`
					: `session storage thread: ${key} does not hold the adopted entries after the write`,
			);
		}
		return "confirmed";
	}

	/** Forget `spool` (its adoption ended, or nothing of it is left). */
	forget(spool: TranscriptSpool): void {
		if (this.#spools.get(spool.transcript) !== spool) return;
		this.#spools.delete(spool.transcript);
		spool.transcript.spools.delete(spool);
		this.#bindings.released(spool.transcript);
	}

	/** What this client keeps, counted (the thread's test seam, `storageThreadCounts`). */
	counts(): { writers: number; spools: number; attempts: number; transcripts: Transcript[] } {
		const transcripts = new Set<Transcript>(this.#spools.keys());
		for (const writer of this.#writers.values()) if (writer.transcript) transcripts.add(writer.transcript);
		for (const attempt of this.#attempts) if (attempt.transcript) transcripts.add(attempt.transcript);
		return {
			writers: this.#writers.size,
			spools: this.#spools.size,
			attempts: this.#attempts.size,
			transcripts: [...transcripts],
		};
	}
}
