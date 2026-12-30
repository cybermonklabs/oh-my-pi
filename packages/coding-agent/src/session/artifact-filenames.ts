/** The id in a tool artifact's `<id>.<tool>.log` filename. */
export function artifactIdFromName(name: string): string | undefined {
	return /^(\d+)\..*\.log$/.exec(name)?.[1];
}

/** Tool logs and the numeric JSON files accepted by artifact URL queries. */
export function artifactUrlIdFromName(name: string): string | undefined {
	return artifactIdFromName(name) ?? /^(\d+)\.json$/.exec(name)?.[1];
}

/**
 * A subagent transcript (`<name>.jsonl`, its gc archive `<name>.jsonl.gz`) or one of its sidecars (`.spend`,
 * `.tombstone`, a `.jsonl.<…>.bak` copy). A subagent's name can start with digits (`7.Alpha.jsonl.gz`), but such a
 * file is no artifact: `artifact://<id>` never resolves to it.
 */
const TRANSCRIPT_FAMILY_NAME = /\.jsonl(?:\.gz)?(?:\.spend|\.tombstone)?$|\.jsonl\..*\.bak$/;

/**
 * The id a file in an artifacts directory holds, whatever follows it: `<id>.<tool>.log`, `<id>.json` or any other
 * `<id>.<ext>`. An id allocation reserves every one, since `artifact://<id>` can resolve to any of them. A subagent
 * transcript or its sidecar holds none ({@link TRANSCRIPT_FAMILY_NAME}): a move carries it whatever ids the
 * destination holds.
 */
export function artifactIdHeldByName(name: string): string | undefined {
	if (TRANSCRIPT_FAMILY_NAME.test(name)) return undefined;
	return /^(\d+)\./.exec(name)?.[1];
}

/** Prefer a tool log over standalone numeric JSON in the same directory. */
export function findArtifactUrlFilename(files: readonly string[], id: string): string | undefined {
	return files.find(file => artifactIdFromName(file) === id) ?? files.find(file => artifactUrlIdFromName(file) === id);
}
