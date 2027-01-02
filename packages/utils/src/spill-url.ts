/**
 * The internal URL of a spill: a tool output, shaped original, or other text a session
 * saved past what it showed the model. Spill `<id>` is the file `<id>.log` at the session's
 * `local://` root, so it reads, lists, and completes like any other `local://` file.
 *
 * These helpers are the only code that spells the URL.
 */

import { ARTIFACT_ID_PATTERN, artifactIdOfFileName, compareArtifactIds, isArtifactId } from "./artifact-id";

const SCHEME = "local://";
const SUFFIX = ".log";
/** `local://<id>.log`, then an optional `:selector` (`:raw:5-9`, `:1-30,:-30`). */
const LEADING_SPILL_RE = new RegExp(`^local://(${ARTIFACT_ID_PATTERN})\\.log(?=$|:)`, "i");
/** Every `local://<id>.log` in free text; the id must not run on into a longer name. */
const EMBEDDED_SPILL_RE = new RegExp(`local://(${ARTIFACT_ID_PATTERN})\\.log(?![\\w.-])`, "gi");

export type SpillId = number | string;

function parseId(id: string | undefined): SpillId | undefined {
	if (id === undefined || !isArtifactId(id)) return undefined;
	return /^\d+$/.test(id) ? Number(id) : id;
}

/** The `local://` URL of spill `id`. */
export function spillUrl(id: number | string): string {
	return `${SCHEME}${id}${SUFFIX}`;
}

/**
 * The spill id `text` names when it is a spill URL, optionally followed by a read
 * selector (`local://7.log:raw:1-30`); undefined for anything else.
 */
export function parseSpillUrl(text: string): SpillId | undefined {
	return parseId(LEADING_SPILL_RE.exec(text.trim())?.[1]);
}

/** Distinct spill ids that `text` names, with numbered ids first. */
export function spillUrlIds(text: string): SpillId[] {
	const ids = new Set<SpillId>();
	for (const match of text.matchAll(EMBEDDED_SPILL_RE)) {
		const id = parseId(match[1]);
		if (id !== undefined) ids.add(id);
	}
	return [...ids].sort((a, b) => compareArtifactIds(String(a), String(b)));
}

/** The file name spill `id` has at the `local://` root. */
export function spillFileName(id: number | string): string {
	return `${id}${SUFFIX}`;
}

/** The spill id a `local://` root file name carries (`7.log` → 7), if it is one. */
export function spillIdOfFileName(name: string): SpillId | undefined {
	return parseId(artifactIdOfFileName(name));
}
