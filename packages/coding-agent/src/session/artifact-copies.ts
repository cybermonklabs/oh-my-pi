import * as fs from "node:fs";
import * as path from "node:path";
import { renameNoReplace } from "@oh-my-pi/pi-natives/fs-publication";
import { artifactIdOfFileName, hasFsCode, isEexist, isEnoent, logger, toError } from "@oh-my-pi/pi-utils";
import { type FileLockHandle, isFileLockHeld, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { temporaryLocalRootBase } from "../internal-urls/local-root";
import { LOCAL_ROOT_DIR } from "./artifacts-dir-entries";
import {
	copySpillExclusively,
	isRecordedSpill,
	isSessionSpillRoot,
	readSpillRecords,
	recordSpill,
	SPILL_RECORD,
	spillCopyFilter,
} from "./spill-record";

/** The wait for a parent's sibling journal and for roster scans that can retry. */
export const PARENT_MOVE_WAIT_MS = 1000;

// Tool reads and copy dependencies need longer, but copies can wait on each other.
const ARTIFACT_DIRECTORY_WAIT_MS = 30_000;

export class SessionArtifactsPendingError extends Error {
	constructor(sessionFile: string) {
		super(`The artifacts of ${sessionFile} are still being copied; try again.`);
		this.name = "SessionArtifactsPendingError";
	}
}

export class ArtifactCopyNotReadyError extends Error {
	constructor(directory: string, reason: string) {
		super(`The artifacts of ${directory} are incomplete: ${reason}`);
		this.name = "ArtifactCopyNotReadyError";
	}
}

class ArtifactCopyRecordError extends Error {
	constructor(recordPath: string, cause: unknown) {
		super(
			`Could not read or update the artifact copy record ${recordPath}: ${toError(cause).message}. ` +
				"Once no copy is running, remove this file and try again.",
			{ cause },
		);
		this.name = "ArtifactCopyRecordError";
	}
}

interface CopyRecord {
	id: string;
	source: string;
	indexed: boolean;
}

interface CopyOptions {
	before?: Promise<void>;
	copyIndexed?: () => Promise<void>;
}

export interface ArtifactCopy {
	readonly done: Promise<void>;
	/** Lets readers proceed with the published files even if the copy failed. */
	readonly settled: Promise<void>;
	start(): void;
	cancel(): void;
}

interface CopyTask {
	record: CopyRecord;
	options: CopyOptions;
	abandoned: boolean;
	begin: PromiseWithResolvers<boolean>;
	done: PromiseWithResolvers<void>;
	settled: Promise<void>;
}

interface CopyQueue {
	lock: FileLockHandle;
	tasks: CopyTask[];
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const COPY_ID = new RegExp(`^${UUID}$`);
const RECORD_NAME = /^\.(.+)\.artifact-copy\.json$/;
const BOOKKEEPING = new RegExp(
	`^(?:\\.artifact-copy\\.json|\\..+\\.artifact-copy\\.(?:json(?:\\.lock|\\.tmp-${UUID})?|${UUID}))$`,
);
const running = new Map<string, CopyQueue>();

function artifactDirectory(sessionFile: string): string | undefined {
	return sessionFile.endsWith(".jsonl") ? sessionFile.slice(0, -".jsonl".length) : undefined;
}

function copyKey(directory: string): string {
	const resolved = path.resolve(directory);
	for (let parent = resolved; ; parent = path.dirname(parent)) {
		try {
			return path.join(fs.realpathSync(parent), path.relative(parent, resolved));
		} catch (error) {
			if (!isEnoent(error) && !hasFsCode(error, "ENOTDIR")) throw error;
		}
	}
}

function sidecar(directory: string, suffix: string): string {
	return path.join(path.dirname(directory), `.${path.basename(directory)}.artifact-copy.${suffix}`);
}

function isCopyRecord(value: unknown): value is CopyRecord {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<CopyRecord>;
	return (
		typeof record.id === "string" &&
		COPY_ID.test(record.id) &&
		typeof record.source === "string" &&
		path.isAbsolute(record.source) &&
		typeof record.indexed === "boolean"
	);
}

/** A copier replaces its record by rename, so it never leaves one that cannot be read: such a file is no copy. */
function ignoreRecord(recordPath: string, reason: string): undefined {
	logger.debug("Ignoring a file that is not an artifact copy record", { recordPath, reason });
	return undefined;
}

function readRecords(directory: string): CopyRecord[] | undefined {
	const recordPath = sidecar(directory, "json");
	let fd: number;
	try {
		fd = fs.openSync(recordPath, fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR")) return undefined;
		// A link, a socket or a file this user cannot open is no record a copier wrote.
		if (["ELOOP", "EACCES", "EPERM", "ENXIO", "EOPNOTSUPP"].some(code => hasFsCode(error, code))) {
			return ignoreRecord(recordPath, toError(error).message);
		}
		throw new ArtifactCopyRecordError(recordPath, error);
	}
	let text: string | undefined;
	try {
		if (fs.fstatSync(fd).isFile()) text = fs.readFileSync(fd, "utf8");
	} catch (error) {
		throw new ArtifactCopyRecordError(recordPath, error);
	} finally {
		fs.closeSync(fd);
	}
	if (text === undefined) return ignoreRecord(recordPath, "not a regular file");
	try {
		const records: unknown = JSON.parse(text);
		if (Array.isArray(records) && records.length > 0 && records.every(isCopyRecord)) return records;
	} catch {}
	return ignoreRecord(recordPath, "not a list of copy records");
}

function writeRecords(directory: string, tasks: readonly CopyTask[]): void {
	const recordPath = sidecar(directory, "json");
	if (tasks.length === 0) {
		fs.unlinkSync(recordPath);
		return;
	}
	const temporary = `${recordPath}.tmp-${crypto.randomUUID()}`;
	fs.writeFileSync(temporary, JSON.stringify(tasks.map(task => task.record)), { flag: "wx", mode: 0o600 });
	try {
		fs.renameSync(temporary, recordPath);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

function isInside(outer: string, inner: string): boolean {
	const relative = path.relative(outer, inner);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function createCopyTask(record: CopyRecord, options: CopyOptions = {}, abandoned = false): CopyTask {
	const done = Promise.withResolvers<void>();
	return {
		record,
		options,
		abandoned,
		begin: Promise.withResolvers<boolean>(),
		done,
		settled: done.promise.catch(() => undefined),
	};
}

function abandonedCopies(destination: string): CopyTask[] {
	return (readRecords(destination) ?? []).map(record => {
		const task = createCopyTask(record, {}, true);
		task.begin.resolve(true);
		return task;
	});
}

/** A new copier takes over a valid record; it never writes over a file in its place that is no record. */
function claimRecordPath(destination: string): CopyTask[] {
	const tasks = abandonedCopies(destination);
	if (tasks.length > 0) return tasks;
	const recordPath = sidecar(destination, "json");
	try {
		fs.lstatSync(recordPath);
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR")) return tasks;
		throw new ArtifactCopyRecordError(recordPath, error);
	}
	throw new ArtifactCopyRecordError(recordPath, new Error("a file that is not a copy record is in its place"));
}

function releaseCopyLock(destination: string, lock: FileLockHandle): void {
	try {
		lock.release();
	} catch (error) {
		logger.warn("Failed to release session artifact copy lock", { destination, error: toError(error).message });
	}
}

/** The OS drops this lock when the copier dies. Its record stays so the next reader can retry. */
export function reserveArtifactCopy(source: string, target: string, options: CopyOptions = {}): ArtifactCopy {
	const destination = path.join(copyKey(path.dirname(target)), path.basename(target));
	const task = createCopyTask(
		{ id: crypto.randomUUID(), source: copyKey(source), indexed: options.copyIndexed !== undefined },
		options,
	);
	const queue = running.get(destination);
	if (queue) {
		// Keep one record throughout the handoff, so a reader cannot slip between the two copies.
		writeRecords(destination, [...queue.tasks, task]);
		queue.tasks.push(task);
	} else {
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		const lock = tryAcquireFileLock(sidecar(destination, "json"));
		if (!lock) throw new SessionArtifactsPendingError(target);
		let tasks: CopyTask[];
		try {
			tasks = [...claimRecordPath(destination), task];
			writeRecords(destination, tasks);
		} catch (error) {
			releaseCopyLock(destination, lock);
			throw error;
		}
		void runCopyQueue(destination, { lock, tasks });
	}
	return {
		done: task.done.promise,
		settled: task.settled,
		start: () => task.begin.resolve(true),
		cancel: () => task.begin.resolve(false),
	};
}

async function runCopyQueue(destination: string, queue: CopyQueue): Promise<void> {
	running.set(destination, queue);
	try {
		for (let task = queue.tasks[0]; task; task = queue.tasks[0]) {
			let failure: Error | undefined;
			try {
				if (await task.begin.promise) {
					await task.options.before;
					await copyArtifacts(task, destination);
				}
			} catch (error) {
				failure = toError(error);
				// Readers stop waiting only when this destination's own record fails, so another record's failure
				// fails this copy alone.
				if (failure instanceof ArtifactCopyRecordError) {
					failure = new ArtifactCopyNotReadyError(destination, failure.message);
				}
				logger.warn("Failed to copy session artifacts", { destination, error: failure.message });
			}
			writeRecords(destination, queue.tasks.slice(1));
			queue.tasks.shift();
			if (failure) task.done.reject(failure);
			else task.done.resolve();
		}
	} catch (error) {
		const failure = new ArtifactCopyRecordError(sidecar(destination, "json"), error);
		logger.warn("Could not finish session artifact copy queue", { destination, error: failure.message });
		for (const task of queue.tasks) task.done.reject(failure);
	} finally {
		running.delete(destination);
		releaseCopyLock(destination, queue.lock);
	}
}

function isJournal(file: string): boolean {
	try {
		return fs.lstatSync(file).isFile();
	} catch {
		return false;
	}
}

/** The temporary `local://` roots' base, by its own path and its real one. */
function temporaryRoots(): string[] {
	const base = path.resolve(temporaryLocalRootBase());
	const physical = copyKey(base);
	return physical === base ? [base] : [base, physical];
}

/** Whether `directory`, by its own path or its real one, is a temporary root's base or inside it. */
function inTemporaryRoots(directory: string, roots: readonly string[]): boolean {
	const lexical = path.resolve(directory);
	return [lexical, copyKey(lexical)].some(candidate =>
		roots.some(root => candidate === root || isInside(root, candidate)),
	);
}

/**
 * Whether a copier, in this process or another, holds the record lock of `destination` now. The probe takes nothing
 * and does not wait, whatever sits at the lock's path; a lock it cannot probe counts as free.
 */
function copyIsLive(destination: string): boolean {
	const recordPath = sidecar(destination, "json");
	try {
		return isFileLockHeld(recordPath);
	} catch (error) {
		logger.debug("Could not probe an artifact copy lock", { recordPath, error: toError(error).message });
		return false;
	}
}

/**
 * Records sit only beside copy destinations, which are session artifact directories. Look beside `directory`, then
 * beside each ancestor, and climb past an ancestor only while it holds `directory` in a session's artifact tree: a
 * `local://` root's parent is its session's artifact directory, and any other directory is in its parent's tree while
 * the parent's journal (`<parent>.jsonl`) is there. A copy records itself before its journal is written: a parent
 * without a journal counts by its record only while a copier holds that record's lock, and the record is not opened
 * otherwise, so a live copy is found and a record that no copier holds (left beside a folder that is no session's, or
 * by a copier that died before the journal was written) is not read. Each record sits in the folder above the
 * directory it names; neither may be where the temporary `local://` roots sit, by any path, because other local users
 * can write there.
 */
function findRecord(directory: string, roots: readonly string[]): string | undefined {
	const readable = (current: string) =>
		!inTemporaryRoots(current, roots) && !inTemporaryRoots(path.dirname(current), roots);
	if (!readable(directory)) return undefined;
	if (readRecords(directory)) return directory;
	for (let current = directory; ;) {
		const parent = path.dirname(current);
		if (parent === current || !readable(parent)) return undefined;
		const sessionTree = path.basename(current) === LOCAL_ROOT_DIR || isJournal(`${parent}.jsonl`);
		if (!sessionTree && !copyIsLive(parent)) return undefined;
		if (readRecords(parent)) return parent;
		if (!sessionTree) return undefined;
		current = parent;
	}
}

/** The destination of a pending copy that covers `directory`, by its own path or its real one. */
function findPendingCopy(directory: string): string | undefined {
	const lexical = path.resolve(directory);
	const physical = copyKey(lexical);
	const roots = temporaryRoots();
	return findRecord(lexical, roots) ?? (physical === lexical ? undefined : findRecord(physical, roots));
}

/** A synchronous caller can defer a lookup while any part of the requested tree is being published. */
export function artifactDirectoryCopyPending(directory: string): boolean {
	return findPendingCopy(directory) !== undefined;
}

/** The local copy promise for callers that schedule a second scan after it settles. */
export function pendingArtifactCopyInto(sessionFile: string): Promise<void> | undefined {
	const dir = artifactDirectory(sessionFile);
	if (dir !== undefined) {
		const key = path.join(copyKey(path.dirname(dir)), path.basename(dir));
		return running.get(key)?.tasks.at(-1)?.settled;
	}
}

export async function awaitSessionArtifactsCopied(
	sessionFile: string,
	shouldContinue: () => boolean = () => true,
): Promise<boolean> {
	const directory = artifactDirectory(sessionFile);
	return (
		directory === undefined ||
		(await awaitCopies(directory, sessionFile, { waitMs: PARENT_MOVE_WAIT_MS, shouldContinue }))
	);
}

export async function awaitArtifactDirectoryCopied(directory: string, signal?: AbortSignal): Promise<void> {
	await awaitCopies(directory, directory, { waitMs: ARTIFACT_DIRECTORY_WAIT_MS, signal });
}

interface CopyWaitOptions {
	waitMs: number;
	shouldContinue?: () => boolean;
	requireSuccess?: boolean;
	signal?: AbortSignal;
}

async function awaitCopies(directory: string, label: string, options: CopyWaitOptions): Promise<boolean> {
	const deadline = performance.now() + options.waitMs;
	for (;;) {
		options.signal?.throwIfAborted();
		const destination = findPendingCopy(directory);
		if (!destination) return true;
		if (options.shouldContinue && !options.shouldContinue()) return false;
		const left = deadline - performance.now();
		if (left <= 0) throw new SessionArtifactsPendingError(label);
		const copying = running.get(destination)?.tasks[0] ?? recoverIfAbandoned(destination);
		const pause = Bun.sleep(Math.min(20, left));
		try {
			await (copying ? Promise.race([copying.done.promise, pause]) : pause);
		} catch (error) {
			if (options.requireSuccess || error instanceof ArtifactCopyRecordError) throw error;
		}
	}
}

function recoverIfAbandoned(destination: string): CopyTask | undefined {
	const lock = tryAcquireFileLock(sidecar(destination, "json"));
	if (!lock) return;
	let restarted = false;
	try {
		const tasks = abandonedCopies(destination);
		if (tasks.length === 0) return;
		void runCopyQueue(destination, { lock, tasks });
		restarted = true;
		return tasks[0];
	} finally {
		if (!restarted) releaseCopyLock(destination, lock);
	}
}

/** A copier's sidecars are reserved beside session directories. A user's local:// tree may use the same names. */
export function isArtifactCopyBookkeeping(root: string, entry: string): boolean {
	return (
		BOOKKEEPING.test(path.basename(entry)) &&
		!path.relative(root, path.dirname(entry)).split(path.sep).includes(LOCAL_ROOT_DIR)
	);
}

export function nestedArtifactCopyTarget(directory: string, entryName: string): string | undefined {
	const name = RECORD_NAME.exec(entryName)?.[1];
	return name && name !== "." && name !== ".." ? path.join(directory, name) : undefined;
}

async function stageDirectory(source: string, stage: string, skip: readonly string[]): Promise<void> {
	const nested = new Set<string>();
	let copySpill = spillCopyFilter(directory => isSessionSpillRoot(source, directory));
	const filter = async (from: string, to: string): Promise<boolean> => {
		if (skip.includes(from)) return false;
		if (!isArtifactCopyBookkeeping(source, from)) return copySpill(from, to);
		const folder = nestedArtifactCopyTarget(path.dirname(from), path.basename(from));
		if (folder && !skip.includes(folder)) nested.add(folder);
		return false;
	};
	const options = { recursive: true, force: false, verbatimSymlinks: true, filter };
	async function stageAroundDestination(from: string, to: string): Promise<void> {
		if (!skip.some(directory => isInside(from, directory))) {
			await fs.promises.cp(from, to, options);
			return;
		}
		await fs.promises.mkdir(to, { recursive: true });
		for (const name of await fs.promises.readdir(from)) {
			const entry = path.join(from, name);
			const target = path.join(to, name);
			if (await filter(entry, target)) await stageAroundDestination(entry, target);
		}
	}
	await stageAroundDestination(source, stage);
	for (const folder of nested) {
		await awaitCopies(folder, folder, { waitMs: ARTIFACT_DIRECTORY_WAIT_MS, requireSuccess: true });
		if (fs.existsSync(folder)) {
			const stagedFolder = path.join(stage, path.relative(source, folder));
			await fs.promises.rm(stagedFolder, { recursive: true, force: true });
			copySpill = spillCopyFilter(directory => isSessionSpillRoot(source, directory));
			await stageAroundDestination(folder, stagedFolder);
		}
	}
}

/** `renameNoReplace`, where the file system refusing the rename means: place the entry another way. */
async function renameWithoutReplacing(from: string, to: string): Promise<"moved" | "occupied" | "unsupported"> {
	try {
		return (await renameNoReplace(from, to)).outcome;
	} catch (error) {
		logger.debug("Rename without replacing failed; placing the entry another way", {
			to,
			error: toError(error).message,
		});
		return "unsupported";
	}
}

/** A directory can already hold a child journal. Publish the missing entries exclusively, without following symlinks. */
async function publishDirectory(source: string, destination: string, stagedRoot = source): Promise<void> {
	const outcome = await renameWithoutReplacing(source, destination);
	if (outcome === "moved") return;
	if (outcome === "unsupported") {
		try {
			await fs.promises.mkdir(destination);
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
	}
	if (!(await fs.promises.lstat(destination)).isDirectory()) {
		if (source === stagedRoot) throw new ArtifactCopyNotReadyError(destination, "the destination is not a directory");
		return;
	}
	const localRoot = await isSessionSpillRoot(stagedRoot, source);
	const owners = localRoot ? await readSpillRecords(source) : undefined;
	for (const entry of await fs.promises.readdir(source, { withFileTypes: true })) {
		if (localRoot && entry.name === SPILL_RECORD && entry.isFile()) continue;
		const from = path.join(source, entry.name);
		const to = path.join(destination, entry.name);
		if (entry.isDirectory()) {
			await publishDirectory(from, to, stagedRoot);
			continue;
		}
		const id = owners && entry.isFile() ? artifactIdOfFileName(entry.name) : undefined;
		const staged = await fs.promises.lstat(from, { bigint: true });
		const placed = await publishEntry(from, to, staged);
		if (placed && id && owners && isRecordedSpill(owners, id, staged)) await recordSpill(destination, id, placed);
	}
}

/** Place a staged entry where nothing is, and name the file placed: undefined when `to` was already taken. */
async function publishEntry(from: string, to: string, staged: fs.BigIntStats): Promise<fs.BigIntStats | undefined> {
	const outcome = await renameWithoutReplacing(from, to);
	if (outcome === "moved") return staged;
	if (outcome === "occupied") return undefined;
	try {
		await fs.promises.link(from, to);
		return staged;
	} catch (error) {
		if (isEexist(error)) return undefined;
		if (!staged.isFile() && !staged.isSymbolicLink()) throw error;
	}
	// The file system refuses hard links too: make a new entry.
	try {
		if (!staged.isSymbolicLink()) return await copySpillExclusively(from, to, staged);
		await fs.promises.symlink(await fs.promises.readlink(from), to);
		return await fs.promises.lstat(to, { bigint: true });
	} catch (error) {
		if (isEexist(error)) return undefined;
		throw error;
	}
}

async function copyArtifacts(task: CopyTask, destination: string): Promise<void> {
	const { record, options, abandoned } = task;
	const { source, id } = record;
	if (record.indexed && !options.copyIndexed) {
		throw new ArtifactCopyNotReadyError(destination, "indexed transcripts require the copier's session store");
	}
	if (source !== destination && !isInside(destination, source)) {
		await awaitCopies(source, source, { waitMs: ARTIFACT_DIRECTORY_WAIT_MS, requireSuccess: true });
		const sourceInfo = await fs.promises.stat(source).catch(error => {
			if (!isEnoent(error)) throw error;
			return undefined;
		});
		if (abandoned && !sourceInfo?.isDirectory()) {
			throw new ArtifactCopyNotReadyError(destination, `the source directory ${source} is unavailable`);
		}
		if (sourceInfo?.isDirectory()) {
			const stage = sidecar(destination, id);
			try {
				await fs.promises.rm(stage, { recursive: true, force: true });
				const recordPath = sidecar(destination, "json");
				const skip = isInside(source, destination) ? [destination, stage, recordPath, `${recordPath}.lock`] : [];
				await stageDirectory(source, stage, skip);
				await publishDirectory(stage, destination);
			} finally {
				await fs.promises.rm(stage, { recursive: true, force: true });
			}
		}
	}
	await options.copyIndexed?.();
}
