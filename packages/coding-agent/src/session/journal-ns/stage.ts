/**
 * Private stages (design S): an exclusively created file in an exclusively created private directory inside the
 * destination directory's `.omp-ns/stage/`, owned through a lease on `.omp-ns/stage/<rid>.owner` that is taken
 * before the stage exists. Bytes stream through the stage's descriptor; sealing proves them from the descriptor,
 * makes the file read-only and keeps a read-only descriptor pinned. Only the owner's handle releases a stage; the
 * reaper removes a stage only when it can take the owner's lease, never by age, and never touches a name that
 * exclusive creation failed to acquire.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { createExclusive, identityOfStat, O_NOFOLLOW, rerunCommand, sameIdentity, sealedMode } from "./domain";
import { describeRefusal, errorCode, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import { type FamilyRef, resolveDirectory, tryWithGatesSync, withGatesRetrying } from "./gates";
import { journalNsHooks } from "./hooks";
import { nsPath } from "./names";
import { type FileIdentity, journalNsNative, type NsLeaseHandle } from "./native";
import { type ByteProof, PROOF_BLOCK_BYTES, ProofBuilder, proofOfFile, proofOfFileSync, readAt } from "./proof";

export interface StageHandle {
	readonly __brand: "StageHandle";
	readonly fd: number;
	readonly dir: FileIdentity;
}

/**
 * `decodedProof`: present when the stage was sealed with `decode: "gzip"`. It is the proof of the gunzipped bytes of
 * this exact stage file (`identity`, `proof`), computed during sealing, outside every gate.
 */
export interface SealedStage {
	readonly __brand: "SealedStage";
	readonly identity: FileIdentity;
	readonly proof: ByteProof;
	readonly decodedProof?: ByteProof;
}

/** What the module knows of a stage it created; handles and sealed stages map to it, pathnames never do. */
export interface StageState {
	/** The destination directory the stage sits in. */
	readonly dir: string;
	readonly dirIdentity: FileIdentity;
	readonly stageDir: string;
	readonly file: string;
	readonly fileIdentity: FileIdentity;
	readonly ownerFile: string;
	readonly ownerIdentity: FileIdentity;
	readonly owner: NsLeaseHandle;
	writeFd: number | undefined;
	/** The read-only descriptor pinned by sealing. */
	readFd: number | undefined;
	sealed: SealedStage | undefined;
	released: boolean;
}

const stages = new WeakMap<object, StageState>();

/** The state of a stage handle or sealed stage this module issued; anything else is a usage error. */
export function stageState(stage: StageHandle | SealedStage): StageState {
	const state = typeof stage === "object" && stage !== null ? stages.get(stage) : undefined;
	if (!state)
		throw new JournalNsUsageError("a stage operation takes a stage handle or sealed stage, never a pathname");
	return state;
}

/** The private path of a stage's file (for the module's publication and for tests). */
export function stagePathOf(stage: StageHandle | SealedStage): string {
	return stageState(stage).file;
}

/** The Windows mutex name of a stage's owner lease: the directory identity and the stage ID, never a path spelling. */
export function stageOwnerWindowsKey(dir: FileIdentity, rid: string): string {
	return `omp-ns-stage-${dir.volume}-${dir.fileId}-${rid}`;
}

/**
 * Under the gate: the sealed stage of `target`'s directory still has its sealed identity, its sealed mode (`0o400`,
 * or read-only where the host has one attribute in place of POSIX modes), length and one link (the stage is private
 * and read-only after sealing, so its proof stands).
 */
export function checkSealedStage(
	target: { readonly dirIdentity: FileIdentity },
	sealed: SealedStage | null,
): StageState | NsRefusal {
	if (!sealed) throw new JournalNsUsageError("this publication needs a sealed stage");
	const state = stageState(sealed);
	if (state.sealed !== sealed || state.released) {
		throw new JournalNsUsageError("a publication takes a sealed stage that is not released");
	}
	if (!sameIdentity(state.dirIdentity, target.dirIdentity)) {
		throw new JournalNsUsageError("a stage publishes only into the directory it was created next to");
	}
	let stat: fs.BigIntStats | undefined;
	try {
		stat = fs.lstatSync(state.file, { bigint: true, throwIfNoEntry: false });
	} catch (error) {
		return ioRefusal(state.file, error);
	}
	const intact =
		stat?.isFile() &&
		sameIdentity(identityOfStat(stat), sealed.identity) &&
		sealedMode(Number(stat.mode & 0o777n)) &&
		Number(stat.size) === sealed.proof.length &&
		stat.nlink === 1n;
	return intact ? state : { kind: "changed", path: state.file, reason: "the stage file changed after sealing" };
}

/** Remove `file` only while it is still the file whose identity is `identity`. */
function unlinkExact(file: string, identity: FileIdentity): void {
	const found = journalNsNative().identity(file, false);
	if (found && sameIdentity(found, identity)) fs.unlinkSync(file);
}

/** Under the directory's gate: the owner record and its lease first, then the private directory, then the file. */
function allocateStage(dir: string, dirIdentity: FileIdentity): StageHandle | NsRefusal {
	const rid = journalNsHooks().stageId?.() ?? randomBytes(8).toString("hex");
	const ownerFile = nsPath(dir, "stage", `${rid}.owner`);
	const stageDir = nsPath(dir, "stage", rid);
	const file = path.join(stageDir, "data");
	let ownerIdentity: FileIdentity;
	try {
		ownerIdentity = createExclusive(ownerFile, "");
	} catch (error) {
		// A name exclusive creation did not acquire is not ours: nothing here opens or removes it.
		if (errorCode(error) === "EEXIST") return { kind: "occupied", path: ownerFile };
		return ioRefusal(ownerFile, error);
	}
	let owner: NsLeaseHandle | undefined;
	const abandon = (refusal: NsRefusal): NsRefusal => {
		owner?.close();
		unlinkExact(ownerFile, ownerIdentity);
		return refusal;
	};
	try {
		owner = journalNsNative().openLease(ownerFile, stageOwnerWindowsKey(dirIdentity, rid));
		if (!sameIdentity(owner, ownerIdentity) || !owner.tryLock()) {
			return abandon({ kind: "changed", path: ownerFile, reason: "the stage owner record changed" });
		}
	} catch (error) {
		return abandon(ioRefusal(ownerFile, error));
	}
	try {
		fs.mkdirSync(stageDir, { mode: 0o700 });
	} catch (error) {
		if (errorCode(error) === "EEXIST") return abandon({ kind: "occupied", path: stageDir });
		return abandon(ioRefusal(stageDir, error));
	}
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | O_NOFOLLOW, 0o600);
	} catch (error) {
		fs.rmdirSync(stageDir);
		return abandon(ioRefusal(file, error));
	}
	const fileIdentity = identityOfStat(fs.fstatSync(fd, { bigint: true }));
	const handle: StageHandle = Object.freeze({ __brand: "StageHandle", fd, dir: dirIdentity });
	stages.set(handle, {
		dir,
		dirIdentity,
		stageDir,
		file,
		fileIdentity,
		ownerFile,
		ownerIdentity,
		owner,
		writeFd: fd,
		readFd: undefined,
		sealed: undefined,
		released: false,
	});
	return handle;
}

/**
 * An exclusive private stage directory and exclusive file next to `destination`'s directory (its `.omp-ns/stage/`),
 * with the owner lease held. The directory must be a ready domain this process may mutate.
 */
export function createStage(destination: FamilyRef | { readonly dir: string }): StageHandle | NsRefusal {
	const dir = "__brand" in destination ? destination.dir : path.resolve(destination.dir);
	const ref = resolveDirectory(dir, "mutate");
	if (isRefusal(ref)) return ref;
	if (ref.gateOnly) {
		const reason = "a stage needs a ready domain; the directory is a gate-only container";
		return { kind: "lock-domain-unavailable", dir: ref.path, reason, rerun: rerunCommand(ref.path) };
	}
	return tryWithGatesSync([ref], () => allocateStage(ref.path, ref.dirIdentity));
}

function unsealedState(stage: StageHandle): StageState & { writeFd: number } {
	const state = stageState(stage);
	const { writeFd } = state;
	if (state.released || state.sealed || writeFd === undefined) {
		throw new JournalNsUsageError("a stage is sealed once, before it is released");
	}
	return { ...state, writeFd };
}

/** Flush the descriptor and make the file read-only through it; returns the length and identity it seals. */
function freeze(writeFd: number): { readonly length: number; readonly identity: FileIdentity } {
	fs.fsyncSync(writeFd);
	fs.fchmodSync(writeFd, 0o400);
	const stat = fs.fstatSync(writeFd, { bigint: true });
	return { length: Number(stat.size), identity: identityOfStat(stat) };
}

/** Pin a read-only descriptor of the same file, then close the writable one. */
function pin(stage: StageHandle, identity: FileIdentity): number | NsRefusal {
	const state = stageState(stage);
	let readFd: number;
	try {
		readFd = fs.openSync(state.file, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return ioRefusal(state.file, error);
	}
	if (!sameIdentity(identityOfStat(fs.fstatSync(readFd, { bigint: true })), identity)) {
		fs.closeSync(readFd);
		return { kind: "changed", path: state.file, reason: "the stage file was replaced before sealing" };
	}
	if (state.writeFd !== undefined) fs.closeSync(state.writeFd);
	state.writeFd = undefined;
	state.readFd = readFd;
	return readFd;
}

function issueSealed(stage: StageHandle, sealed: SealedStage): SealedStage {
	const state = stageState(stage);
	const frozen = Object.freeze(sealed);
	state.sealed = frozen;
	stages.set(frozen, state);
	return frozen;
}

async function* positionedChunks(fd: number, length: number): AsyncGenerator<Uint8Array> {
	let position = 0;
	while (position < length) {
		const want = Math.min(PROOF_BLOCK_BYTES, length - position);
		const chunk = new Uint8Array(want);
		const got = await readAt(fd, chunk, want, position);
		if (got === 0) throw Object.assign(new Error("the stage ended while it was decoded"), { code: "ESHORTREAD" });
		position += got;
		yield chunk.subarray(0, got);
	}
}

/**
 * The proof of the gunzipped bytes of `fd`'s first `length` bytes; a decode that throws (bytes that are not valid gzip,
 * or a read that fails) is its error, as the `io` refusal at `file`.
 */
async function decodedProofOf(fd: number, length: number, file: string): Promise<ByteProof | NsRefusal> {
	const builder = ProofBuilder.start();
	const sink = new Writable({
		write(chunk: Uint8Array, _encoding, done) {
			builder.push(chunk);
			done();
		},
	});
	try {
		await pipeline(positionedChunks(fd, length), journalNsHooks().gunzip?.() ?? createGunzip(), sink);
	} catch (error) {
		return ioRefusal(file, error);
	}
	return builder.finish();
}

/**
 * Seal a stage outside every gate: flush, make it read-only through its descriptor, prove its bytes from the
 * descriptor, pin a read-only descriptor and close the writable one. With `decode: "gzip"` the sealed bytes are also
 * streamed through gunzip from the pinned descriptor and their decoded proof is returned; bytes that are not valid
 * gzip are `changed`.
 */
export async function sealStage(
	stage: StageHandle,
	options?: { readonly decode?: "gzip" },
): Promise<SealedStage | NsRefusal> {
	const state = unsealedState(stage);
	const { length, identity } = freeze(state.writeFd);
	const proof = await proofOfFile(state.writeFd, length);
	const readFd = pin(stage, identity);
	if (isRefusal(readFd)) return readFd;
	if (options?.decode !== "gzip") return issueSealed(stage, { __brand: "SealedStage", identity, proof });
	const decodedProof = await decodedProofOf(readFd, length, state.file);
	if (isRefusal(decodedProof)) {
		const why = `the stage could not be decoded as gzip (${describeRefusal(decodedProof)})`;
		return { kind: "changed", path: state.file, reason: why };
	}
	return issueSealed(stage, { __brand: "SealedStage", identity, proof, decodedProof });
}

/**
 * {@link sealStage} without decoding, for synchronous callers: the proof is streamed from the descriptor with
 * positioned reads, never from a caller's buffer. Never awaits; runs outside the gate.
 */
export function sealStageSync(stage: StageHandle): SealedStage | NsRefusal {
	const state = unsealedState(stage);
	const { length, identity } = freeze(state.writeFd);
	const proof = proofOfFileSync(state.writeFd, length);
	const readFd = pin(stage, identity);
	if (isRefusal(readFd)) return readFd;
	return issueSealed(stage, { __brand: "SealedStage", identity, proof });
}

/**
 * Release a stage by its handle (or its sealed stage): close its descriptors, remove its file if it is still the
 * stage's own file, its private directory and its owner record, then drop the owner lease. Idempotent. A pathname is
 * a usage error: only the owner's handle confers the right to remove a stage.
 */
export function releaseStage(stage: StageHandle | SealedStage): void {
	const state = stageState(stage);
	if (state.released) return;
	state.released = true;
	for (const fd of [state.writeFd, state.readFd]) if (fd !== undefined) fs.closeSync(fd);
	state.writeFd = undefined;
	state.readFd = undefined;
	try {
		unlinkExact(state.file, state.fileIdentity);
		fs.rmdirSync(state.stageDir);
	} catch {
		// A stage directory that is not empty stays; the reaper sees its owner gone and removes it.
	}
	try {
		unlinkExact(state.ownerFile, state.ownerIdentity);
	} finally {
		state.owner.unlock();
		state.owner.close();
	}
}

export interface ReapReport {
	readonly reaped: readonly string[];
	readonly kept: readonly { readonly path: string; readonly reason: string }[];
}

/** Under the directory's gate: reap each stage whose owner lease this process can take; keep every other one. */
function reapUnderGate(dir: string, dirIdentity: FileIdentity): ReapReport {
	const stageRoot = nsPath(dir, "stage");
	const reaped: string[] = [];
	const kept: { path: string; reason: string }[] = [];
	let names: string[];
	try {
		names = fs.readdirSync(stageRoot);
	} catch (error) {
		return { reaped, kept: [{ path: stageRoot, reason: `the stage directory is unreadable: ${errorCode(error)}` }] };
	}
	const rids = [...new Set(names.map(name => (name.endsWith(".owner") ? name.slice(0, -".owner".length) : name)))];
	for (const rid of rids.sort()) {
		const stageDir = path.join(stageRoot, rid);
		const ownerFile = path.join(stageRoot, `${rid}.owner`);
		let owner: NsLeaseHandle;
		try {
			owner = journalNsNative().openLease(ownerFile, stageOwnerWindowsKey(dirIdentity, rid));
		} catch (error) {
			const code = errorCode(error) ?? "error";
			const why =
				code === "ENOENT" ? "its owner lease record is missing" : `its owner lease record is unreadable (${code})`;
			kept.push({ path: stageDir, reason: `unknown owner: ${why}` });
			continue;
		}
		let acquired = false;
		try {
			acquired = owner.tryLock();
		} catch {
			acquired = false;
		}
		if (!acquired) {
			owner.close();
			kept.push({ path: stageDir, reason: "its owner is alive" });
			continue;
		}
		try {
			fs.rmSync(stageDir, { recursive: true, force: true });
			unlinkExact(ownerFile, owner);
			reaped.push(stageDir);
		} catch (error) {
			kept.push({ path: stageDir, reason: `its removal failed: ${errorCode(error) ?? "error"}` });
		} finally {
			owner.unlock();
			owner.close();
		}
	}
	return { reaped, kept };
}

/**
 * Reclaim abandoned stages of `dir` under its gate: a stage whose owner lease is free is removed by its exact
 * reserved names; a stage whose owner is alive or unknown (its owner record missing) is kept and reported, however
 * old it is.
 */
export async function reapAbandonedStages(dir: string): Promise<ReapReport> {
	const abs = path.resolve(dir);
	const ref = resolveDirectory(abs, "mutate");
	if (isRefusal(ref)) {
		return { reaped: [], kept: [{ path: abs, reason: `the directory refused: ${describeRefusal(ref)}` }] };
	}
	if (ref.gateOnly) return { reaped: [], kept: [] };
	const outcome = await withGatesRetrying([ref], () => reapUnderGate(ref.path, ref.dirIdentity));
	if ("reaped" in outcome) return outcome;
	return { reaped: [], kept: [{ path: abs, reason: `the directory refused: ${describeRefusal(outcome)}` }] };
}
