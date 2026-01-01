/**
 * The `local://` folder as one unit (design T, build plan D.2): the scan a walk runs before it carries a `local-root`
 * entry with its owner journal, and a copy that carries it. Neither follows a link, and neither classifies anything
 * inside the unit.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { domainLog, loadDomain, readCompleteSlotKeys } from "./domain";
import { errorCode, ioRefusal, isRefusal, type NsRefusal } from "./errors";
import { ambientGateToken, tokenDomainOf } from "./gates";
import { asciiFold, isLocalStemName, NS_DIR } from "./names";
import { type FileIdentity, journalNsNative } from "./native";

/** Entries one unit check reads before it refuses (fail closed, never a long scan): the vacant-stem walk's bound. */
const UNIT_WALK_LIMIT = 10_000;

/** Link errors that mean this platform or volume cannot create a symbolic link: the unit is not carried. */
const SYMLINK_UNSUPPORTED: Record<string, true> = { EPERM: true, ENOTSUP: true, EOPNOTSUPP: true, ENOSYS: true };

interface Budget {
	left: number;
}

/** The one `stat` of the unit check and the unit copy: the entry itself, never a link's referent. */
function unitEntryStat(file: string): fs.Stats {
	return fs.lstatSync(file);
}

function unitRefusal(unit: string, reason: string, evidence: readonly string[]): NsRefusal {
	return { kind: "needs-recovery", path: unit, reason, evidence };
}

function directoryIdentity(dir: string): FileIdentity | NsRefusal {
	try {
		const handle = journalNsNative().openDirectory(dir);
		const identity = { volume: handle.volume, fileId: handle.fileId };
		handle.close();
		return identity;
	} catch (error) {
		return ioRefusal(dir, error);
	}
}

/**
 * The slot keys of `dir`'s allocation log: from the running commit's gated view when its token covers `dir`, else from
 * one read of the log's complete lines. An uninitialized directory has none; unreadable metadata refuses.
 */
function slotKeysOf(unit: string, dir: string, budget: Budget): readonly string[] | NsRefusal {
	const identity = directoryIdentity(dir);
	if (isRefusal(identity)) return identity;
	const token = ambientGateToken();
	const covered = token ? tokenDomainOf(token, identity) : undefined;
	if (covered) return covered.domain ? [...covered.domain.slots.keys()] : [];
	const { status, registry } = loadDomain(dir, identity);
	if (status.state === "uninitialized") return [];
	if (!registry || status.problem) {
		const reason = `the allocation log of the artifact directory cannot be read: ${status.problem ?? status.state}`;
		return unitRefusal(unit, reason, [dir]);
	}
	return readCompleteSlotKeys(domainLog(dir, identity, registry), budget.left);
}

/**
 * A legacy `local`-stem child of the artifact directory `dir` claims its unit (D.2 amendment 1): an entry whose name,
 * as spelled or ASCII-folded, is a journal-family name with a stem that folds to `local`, or such a slot key in the
 * directory's allocation log.
 */
function localStemClaim(unit: string, dir: string, budget: Budget): NsRefusal | undefined {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (error) {
		return unitRefusal(unit, `the artifact directory cannot be listed (${errorCode(error) ?? "error"})`, [dir]);
	}
	budget.left -= names.length;
	if (budget.left < 0) return unitRefusal(unit, "the artifact directory is too large to check", [dir]);
	const entries = names.filter(isLocalStemName).map(name => path.join(dir, name));
	if (entries.length > 0) {
		return unitRefusal(unit, "a legacy local-stem entry claims the local root", entries.sort());
	}
	const keys = slotKeysOf(unit, dir, budget);
	if (isRefusal(keys)) return keys;
	budget.left -= keys.length;
	const slots = keys.filter(isLocalStemName).map(key => path.join(dir, key));
	if (slots.length > 0) return unitRefusal(unit, "a local-stem allocation slot claims the local root", slots.sort());
	return undefined;
}

/** Names, types and link counts of every entry under `unit`: no namespace boundary and no hard link inside. */
function scanUnit(unit: string, budget: Budget): NsRefusal | undefined {
	const pending = [unit];
	while (pending.length > 0) {
		const dir = pending.pop()!;
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch (error) {
			const reason = `a directory of the local root cannot be listed (${errorCode(error) ?? "error"})`;
			return unitRefusal(unit, reason, [dir]);
		}
		for (const name of names) {
			if (--budget.left < 0) return unitRefusal(unit, "the local root is too large to check", [dir]);
			const entry = path.join(dir, name);
			if (asciiFold(name) === NS_DIR) return unitRefusal(unit, "the local root holds a namespace boundary", [entry]);
			let stat: fs.Stats;
			try {
				stat = unitEntryStat(entry);
			} catch (error) {
				const reason = `an entry of the local root cannot be read (${errorCode(error) ?? "error"})`;
				return unitRefusal(unit, reason, [entry]);
			}
			if (stat.isDirectory()) pending.push(entry);
			else if (stat.nlink > 1) return unitRefusal(unit, "the local root holds a hard-linked entry", [entry]);
		}
	}
	return undefined;
}

/**
 * The check T's walks run before they move or copy the local root `dir` as one unit with its owner (D.2): `dir` is a
 * real directory; no legacy `local`-stem child of its artifact directory claims it (an entry, or a slot of the
 * directory's allocation log); and, at any depth inside, no entry is named `.omp-ns` (or folds to it) and no
 * non-directory entry has more than one link. It reads names, types and link counts only, never follows a link (a link
 * counts as a non-directory of its own inode), and reads at most 10,000 entries. Any finding is `needs-recovery`
 * naming the entries; the walk then carries neither the unit nor the child.
 */
export function checkLocalRootUnit(dir: string): NsRefusal | undefined {
	const unit = path.resolve(dir);
	let stat: fs.Stats;
	try {
		stat = unitEntryStat(unit);
	} catch (error) {
		return ioRefusal(unit, error);
	}
	if (!stat.isDirectory()) return { kind: "unsupported", path: unit, reason: "a local root is a real directory" };
	const budget: Budget = { left: UNIT_WALK_LIMIT };
	const claim = localStemClaim(unit, path.dirname(unit), budget);
	if (claim) return claim;
	return scanUnit(unit, budget);
}

/**
 * The children of the directory `from` into the directory `to` this copy made; then `to` takes `mode`. `to` is made
 * writable first, so a read-only directory still copies whole. The check ran before the copy, so an entry it would
 * refuse that appears since (a namespace boundary, a hard link) refuses here and is never carried.
 */
function copyChildren(unit: string, from: string, to: string, mode: number): NsRefusal | undefined {
	for (const name of fs.readdirSync(from)) {
		const entry = path.join(from, name);
		if (asciiFold(name) === NS_DIR) return unitRefusal(unit, "the local root holds a namespace boundary", [entry]);
		const refusal = copyEntry(unit, entry, path.join(to, name));
		if (refusal) return refusal;
	}
	fs.chmodSync(to, mode & 0o777);
	return undefined;
}

function copyEntry(unit: string, from: string, to: string): NsRefusal | undefined {
	let stat: fs.Stats;
	try {
		stat = unitEntryStat(from);
	} catch (error) {
		return ioRefusal(from, error);
	}
	try {
		if (stat.isSymbolicLink()) {
			try {
				// The target's stored bytes: a target that is not UTF-8 must not pass through a string.
				fs.symlinkSync(fs.readlinkSync(from, { encoding: "buffer" }) as unknown as string, to);
			} catch (error) {
				const code = errorCode(error);
				if (code && SYMLINK_UNSUPPORTED[code]) {
					return { kind: "unsupported", path: from, reason: `a link cannot be kept as a link here (${code})` };
				}
				return ioRefusal(to, error);
			}
			return undefined;
		}
		if (stat.isDirectory()) {
			fs.mkdirSync(to, { mode: 0o700 });
			return copyChildren(unit, from, to, stat.mode);
		}
		if (stat.isFile()) {
			if (stat.nlink > 1) return unitRefusal(unit, "the local root holds a hard-linked entry", [from]);
			fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
			return undefined;
		}
		return { kind: "unsupported", path: from, reason: "the local root holds an entry that is not a file or a link" };
	} catch (error) {
		return ioRefusal(to, error);
	}
}

/** Remove a refused copy's destination, read-only directories included; what cannot be removed stays. */
function removeCopy(dir: string): void {
	try {
		const pending = [dir];
		while (pending.length > 0) {
			const current = pending.pop()!;
			fs.chmodSync(current, 0o700);
			for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
				if (entry.isDirectory()) pending.push(path.join(current, entry.name));
			}
		}
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {
		// The refusal is the answer; a partial destination that cannot be removed is left for its owner.
	}
}

/**
 * Copy the local root `source` to the absent path `destination` as one unit, after {@link checkLocalRootUnit} passes
 * (D.2 amendment 2): directories as directories with their modes, files byte for byte, and a symbolic link as a link
 * (its target bytes; the target untouched). Any other entry type, or a link the platform cannot create, refuses
 * `unsupported`. A refused copy removes the destination directory it made, so nothing partial is left there.
 */
export function copyLocalRootUnit(source: string, destination: string): NsRefusal | undefined {
	const from = path.resolve(source);
	const checked = checkLocalRootUnit(from);
	if (checked) return checked;
	const to = path.resolve(destination);
	let mode: number;
	try {
		mode = unitEntryStat(from).mode;
		fs.mkdirSync(to, { mode: 0o700 });
	} catch (error) {
		return ioRefusal(to, error);
	}
	let refusal: NsRefusal | undefined;
	try {
		refusal = copyChildren(from, from, to, mode);
	} catch (error) {
		refusal = ioRefusal(to, error);
	}
	if (refusal) removeCopy(to);
	return refusal;
}
