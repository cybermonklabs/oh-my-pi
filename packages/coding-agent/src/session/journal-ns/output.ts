/**
 * O: generic output (artifacts, downloads, pack and export files) never targets a protected entry. The admission
 * classifies the exact physical target: its name under its directory's name policy and registered custom journals
 * (and as a case-folding volume would read it), the control names on its route (`.omp-ns`, by the spelled and the
 * physical route), and every referent of a leaf alias, so an alias cannot make a protected entry ordinary. The commit
 * takes the target directory's native gate, classifies again, and runs the caller's ordinary replacement there.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sameIdentity } from "./domain";
import { ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import { tryWithDirectoryGate } from "./gates";
import {
	asciiFold,
	classifyEntryWith,
	classifyName,
	type EntryKind,
	isProtected,
	NS_DIR,
	readNameRegistry,
} from "./names";
import { type FileIdentity, journalNsNative } from "./native";

export interface OutputAdmission {
	readonly __brand: "OutputAdmission";
	readonly path: string;
}

/** The physical directory an admission classified its target in; only admissions this module issued have one. */
const admitted = new WeakMap<OutputAdmission, { readonly dir: string; readonly dirIdentity: FileIdentity }>();

/** Leaf aliases followed before a target refuses as unprovable; each referent is classified on the way. */
const ALIAS_HOPS = 8;

interface Located {
	readonly dir: string;
	readonly dirIdentity: FileIdentity;
}

function protectedRefusal(target: string, entry: EntryKind): NsRefusal {
	return { kind: "protected", path: target, entry };
}

function inMetadata(route: string): boolean {
	return route.split(path.sep).some(component => asciiFold(component) === NS_DIR);
}

/**
 * `spelled` as an absolute route the kernel walks: relative to `base`, with `.` and `..` left for the kernel. A lexical
 * fold (`path.resolve`) would drop a directory link before a `..` and name a different directory than the open does.
 */
function kernelRoute(base: string, spelled: string): string {
	if (path.isAbsolute(spelled)) return spelled;
	return base.endsWith(path.sep) ? `${base}${spelled}` : `${base}${path.sep}${spelled}`;
}

/** The physical directory `dir` by handle and its real route; a route inside `.omp-ns` is protected. */
function locate(dir: string, target: string): (Located & { readonly real: string }) | NsRefusal {
	let identity: FileIdentity;
	let real: string;
	try {
		const handle = journalNsNative().openDirectory(dir);
		identity = { volume: handle.volume, fileId: handle.fileId };
		handle.close();
		// The native realpath walks `..` as the kernel does; the JavaScript one folds it lexically first.
		real = fs.realpathSync.native(dir);
	} catch (error) {
		return ioRefusal(dir, error);
	}
	if (inMetadata(dir) || inMetadata(real)) return protectedRefusal(target, "ns-metadata");
	return { dir, dirIdentity: identity, real };
}

/** A refusal when the entry `name` of `dir` is protected under the directory's registry or as its fold reads. */
function entryRefusal(dir: string, name: string, target: string): NsRefusal | undefined {
	const registry = readNameRegistry(dir);
	if (registry !== undefined && "kind" in registry) return registry;
	const entry = classifyEntryWith(dir, name, registry?.namePolicy ?? "exact", registry?.customJournals ?? []);
	if (isRefusal(entry)) return entry;
	const kind = isProtected(entry.kind) ? entry.kind : classifyName(asciiFold(name)).kind;
	if (isProtected(kind)) return protectedRefusal(target, kind);
	return undefined;
}

/**
 * The physical directory of `target` when generic output may replace it, else the refusal. Each hop of a leaf alias
 * chain is classified in its own physical directory; a dangling alias, a loop or a longer chain refuses.
 */
function classifyTarget(target: string): Located | NsRefusal {
	let current = kernelRoute(process.cwd(), target);
	let first: Located | undefined;
	for (let hop = 0; hop <= ALIAS_HOPS; hop++) {
		const dir = path.dirname(current);
		if (dir === current) return { kind: "unsupported", path: target, reason: "a filesystem root names no entry" };
		const name = path.basename(current);
		if (name === "." || name === "..")
			return { kind: "unsupported", path: target, reason: "a route that names no entry" };
		const located = locate(dir, target);
		if (isRefusal(located)) return located;
		const refusal = entryRefusal(located.real, name, target);
		if (refusal) return refusal;
		first ??= { dir: located.dir, dirIdentity: located.dirIdentity };
		let leaf: fs.Stats | undefined;
		try {
			leaf = fs.lstatSync(current, { throwIfNoEntry: false });
		} catch (error) {
			return ioRefusal(current, error);
		}
		if (!leaf) {
			if (hop === 0) return first;
			return { kind: "unsupported", path: target, reason: "a dangling leaf alias" };
		}
		if (!leaf.isSymbolicLink()) return first;
		let link: string;
		try {
			link = fs.readlinkSync(current);
		} catch (error) {
			return ioRefusal(current, error);
		}
		current = kernelRoute(located.real, link);
	}
	return { kind: "unsupported", path: target, reason: "a leaf alias chain that cannot be proved" };
}

/**
 * O: exact physical family/slot classification for generic output; protected → refusal "protected". The target's
 * directory must exist. A name protected by its family form is refused whether or not anything is there.
 */
export function admitOrdinaryOutput(target: string): OutputAdmission | NsRefusal {
	const located = classifyTarget(target);
	if (isRefusal(located)) return located;
	const admission: OutputAdmission = Object.freeze({
		__brand: "OutputAdmission",
		path: kernelRoute(process.cwd(), target),
	});
	admitted.set(admission, located);
	return admission;
}

/**
 * Revalidates the admission inside the final directory gate and runs the caller's ordinary replace there. The gate is
 * the target directory's native gate in any domain state; under it the directory must still be the admitted one and
 * the target must still classify ordinary, else the refusal and `commit` never runs.
 */
export function commitOrdinaryOutput<T>(admission: OutputAdmission, commit: () => T): T | NsRefusal {
	const located = admitted.get(admission);
	if (!located) throw new JournalNsUsageError("commitOrdinaryOutput takes an admission admitOrdinaryOutput issued");
	return tryWithDirectoryGate(located.dir, located.dirIdentity, (): T | NsRefusal => {
		const again = classifyTarget(admission.path);
		if (isRefusal(again)) return again;
		if (!sameIdentity(again.dirIdentity, located.dirIdentity)) {
			return { kind: "changed", path: admission.path, reason: "the target directory changed after admission" };
		}
		return commit();
	});
}
