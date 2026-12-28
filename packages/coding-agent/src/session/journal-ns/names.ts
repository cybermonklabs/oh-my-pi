/**
 * Names of the journal family (design N.3, O, T): what kind of entry a directory name is, which stem it belongs to,
 * and which slot a name selects under the directory's name policy.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { errorCode, ioRefusal, type NsRefusal } from "./errors";

export type EntryKind =
	| "journal"
	| "archive"
	| "spend"
	| "archive-spend"
	| "rewrite-backup"
	| "uncopied-mark"
	| "derived-mark"
	/** `<stem>.jsonl.tombstone`, `<stem>.jsonl.gz.tombstone`: a child's kill marker (restore reads it). */
	| "lifecycle-mark"
	| "legacy-stage"
	| "compat-lock"
	| "ns-metadata"
	| "artifact-dir"
	| "ordinary";

export interface ClassifiedEntry {
	readonly kind: EntryKind;
	readonly stem?: string;
}

/** How a directory compares names: exactly, or with the invariant ASCII case fold (a case-folding volume). */
export type NamePolicy = "exact" | "ascii-fold";

/** The reserved metadata directory inside every physical directory the module protects. */
export const NS_DIR = ".omp-ns";

/** A path inside `dir`'s reserved metadata directory. */
export function nsPath(dir: string, ...parts: string[]): string {
	return path.join(dir, NS_DIR, ...parts);
}

/** Every kind except `ordinary` is protected: generic output, sweeps and copies never take it by name. */
export function isProtected(kind: EntryKind): boolean {
	return kind !== "ordinary";
}

interface NameParts {
	readonly kind: EntryKind;
	readonly stemStart: number;
	readonly stemEnd: number;
}

/** A derived mark: the journal-shaped name a copy gives an unreadable source directory's mark. */
const DERIVED_MARK_STEM = /^uncopied-[0-9a-f]{8}(?:-\d+)?$/;

/**
 * The family forms, tried in order. Each captures the stem in group 1; a leading-dot form starts its stem at 1.
 * The private stage of the module lives inside `.omp-ns/`, never beside a journal, so every staging name here is a
 * legacy one.
 */
const FAMILY_FORMS: readonly { readonly kind: EntryKind; readonly form: RegExp; readonly dotted: boolean }[] = [
	{ kind: "legacy-stage", form: /^\.(.+?)\.jsonl(?:\.gz)?(?:\.spend)?\..+\.tmp$/, dotted: true },
	{ kind: "compat-lock", form: /^\.(.+)\.jsonl\.lock(?:\.os)?$/, dotted: true },
	{ kind: "legacy-stage", form: /^(.+?)\.jsonl(?:\.gz)?(?:\.spend)?(?:\..+)?\.move$/, dotted: false },
	{ kind: "rewrite-backup", form: /^(.+)\.jsonl\.\d+\.bak$/, dotted: false },
	{ kind: "uncopied-mark", form: /^(.+)\.jsonl\.uncopied$/, dotted: false },
	{ kind: "lifecycle-mark", form: /^(.+)\.jsonl(?:\.gz)?\.tombstone$/, dotted: false },
	{ kind: "archive-spend", form: /^(.+)\.jsonl\.gz\.spend$/, dotted: false },
	{ kind: "spend", form: /^(.+)\.jsonl\.spend$/, dotted: false },
	{ kind: "archive", form: /^(.+)\.jsonl\.gz$/, dotted: false },
	{ kind: "journal", form: /^(.+)\.jsonl$/, dotted: false },
];

function nameParts(name: string): NameParts {
	if (name === NS_DIR) return { kind: "ns-metadata", stemStart: 0, stemEnd: name.length };
	for (const { kind, form, dotted } of FAMILY_FORMS) {
		const match = form.exec(name);
		if (!match) continue;
		const stem = match[1]!;
		const stemStart = dotted ? 1 : 0;
		const resolved = kind === "journal" && DERIVED_MARK_STEM.test(stem) ? "derived-mark" : kind;
		return { kind: resolved, stemStart, stemEnd: stemStart + stem.length };
	}
	return { kind: "ordinary", stemStart: 0, stemEnd: name.length };
}

function entryOf(parts: NameParts, spelling: string): ClassifiedEntry {
	if (parts.kind === "ordinary" || parts.kind === "ns-metadata") return { kind: parts.kind };
	return { kind: parts.kind, stem: spelling.slice(parts.stemStart, parts.stemEnd) };
}

/** Classify by name alone, exactly as spelled. */
export function classifyName(name: string): ClassifiedEntry {
	return entryOf(nameParts(name), name);
}

/** The invariant ASCII case fold: `A`-`Z` become `a`-`z`; nothing else changes. */
export function asciiFold(name: string): string {
	return name.replace(/[A-Z]/g, letter => String.fromCharCode(letter.charCodeAt(0) + 32));
}

function sameName(a: string, b: string, policy: NamePolicy): boolean {
	return policy === "exact" ? a === b : asciiFold(a) === asciiFold(b);
}

/** The stem of a registered custom journal: its name without `.jsonl`, else without its last extension. */
function customStem(name: string): string {
	if (name.endsWith(".jsonl") && name.length > ".jsonl".length) return name.slice(0, -".jsonl".length);
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * Classify `name` under a directory's policy and custom journal registrations. Under `ascii-fold` a name is
 * classified as its fold is, so `A.JSONL` is the journal `A`; the stem keeps the caller's spelling.
 */
export function classifyNameUnder(
	name: string,
	policy: NamePolicy,
	customJournals: readonly string[],
): ClassifiedEntry {
	if (customJournals.some(custom => sameName(custom, name, policy)))
		return { kind: "journal", stem: customStem(name) };
	const exact = nameParts(name);
	if (exact.kind !== "ordinary" || policy === "exact") return entryOf(exact, name);
	return entryOf(nameParts(asciiFold(name)), name);
}

/** The name policy and custom journals a directory's registry records, as classification needs them. */
export interface NameRegistry {
	readonly namePolicy: NamePolicy;
	readonly customJournals: readonly string[];
}

/**
 * Read `dir`'s registry for classification. `undefined` when the directory has none (an uninitialized directory:
 * exact names, no custom journals). An unreadable or malformed registry is a refusal, never "none".
 */
export function readNameRegistry(dir: string): NameRegistry | undefined | NsRefusal {
	let text: string;
	try {
		text = fs.readFileSync(nsPath(dir, "registry"), "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		return { kind: "lock-domain-unavailable", dir, reason: `registry unreadable: ${errorCode(error) ?? "error"}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { kind: "lock-domain-unavailable", dir, reason: "registry is not valid JSON" };
	}
	if (typeof parsed !== "object" || parsed === null) {
		return { kind: "lock-domain-unavailable", dir, reason: "registry is not an object" };
	}
	const namePolicy = "namePolicy" in parsed ? parsed.namePolicy : undefined;
	const customJournals = "customJournals" in parsed ? parsed.customJournals : [];
	if (namePolicy !== "exact" && namePolicy !== "ascii-fold") {
		return { kind: "lock-domain-unavailable", dir, reason: "registry names no supported name policy" };
	}
	if (!Array.isArray(customJournals) || !customJournals.every(name => typeof name === "string")) {
		return { kind: "lock-domain-unavailable", dir, reason: "registry custom journals are malformed" };
	}
	return { namePolicy, customJournals };
}

/**
 * Classify the entry `name` of `dir` by its name, the directory's registry (custom journals, name policy) and
 * `lstat`: a directory beside a journal or archive of the same stem is that journal's artifact directory. An absent
 * entry is classified by its name. An unreadable registry or entry is a refusal.
 */
export function classifyEntry(dir: string, name: string): ClassifiedEntry | NsRefusal {
	const registry = readNameRegistry(dir);
	if (registry !== undefined && "kind" in registry) return registry;
	return classifyEntryWith(dir, name, registry?.namePolicy ?? "exact", registry?.customJournals ?? []);
}

/** {@link classifyEntry} with the directory's name policy and custom journals already read. */
export function classifyEntryWith(
	dir: string,
	name: string,
	policy: NamePolicy,
	customJournals: readonly string[],
): ClassifiedEntry | NsRefusal {
	const byName = classifyNameUnder(name, policy, customJournals);
	if (byName.kind !== "ordinary") return byName;
	const entryPath = path.join(dir, name);
	let stat: fs.Stats | undefined;
	try {
		stat = fs.lstatSync(entryPath, { throwIfNoEntry: false });
	} catch (error) {
		return ioRefusal(entryPath, error);
	}
	if (!stat?.isDirectory()) return byName;
	const owners = [`${name}.jsonl`, `${name}.jsonl.gz`];
	for (const custom of customJournals) if (sameName(customStem(custom), name, policy)) owners.push(custom);
	for (const owner of owners) {
		const ownerPath = path.join(dir, owner);
		try {
			if (fs.lstatSync(ownerPath, { throwIfNoEntry: false })) return { kind: "artifact-dir", stem: name };
		} catch (error) {
			return ioRefusal(ownerPath, error);
		}
	}
	return byName;
}

/** Characters no name under `ascii-fold` may hold: path separators, a stream separator and Windows-reserved ones. */
const FOLD_RESERVED = /[\\/:<>"|?*]/;

/**
 * The slot key `name` selects under `policy`, or `unsupported` when the policy cannot fold it to exactly one slot.
 * `exact` keys a name as spelled. `ascii-fold` admits the printable ASCII alphabet only and refuses spellings that
 * alias another name on a folding volume: a trailing dot or space (also before a dot, as the stem's artifact
 * directory would end with it), an alternate data stream (`:`), and a DOS short name (`~` and a digit).
 */
export function slotKeyFor(name: string, policy: NamePolicy, refusalPath: string = name): string | NsRefusal {
	const refuse = (reason: string): NsRefusal => ({ kind: "unsupported", path: refusalPath, reason });
	if (name === "" || name === "." || name === "..") return refuse("not a directory entry name");
	if (name.includes("/") || name.includes("\0")) return refuse("a name holds a path separator or NUL");
	if (policy === "exact") return name;
	if (!/^[\x20-\x7e]+$/.test(name)) return refuse("a name outside printable ASCII cannot be folded to one slot");
	if (FOLD_RESERVED.test(name)) return refuse("a reserved character or alternate data stream separator");
	if (/~\d/.test(name)) return refuse("a DOS short-name spelling");
	if (/[. ]$/.test(name) || / \.|\.\./.test(name)) return refuse("a trailing dot or space aliases another name");
	return asciiFold(name);
}
