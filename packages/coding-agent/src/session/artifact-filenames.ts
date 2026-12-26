/** The id in a tool artifact's `<id>.<tool>.log` filename. */
export function artifactIdFromName(name: string): string | undefined {
	return /^(\d+)\..*\.log$/.exec(name)?.[1];
}

/** Tool logs and the numeric JSON files accepted by artifact URL queries. */
export function artifactUrlIdFromName(name: string): string | undefined {
	return artifactIdFromName(name) ?? /^(\d+)\.json$/.exec(name)?.[1];
}

/** Prefer a tool log over standalone numeric JSON in the same directory. */
export function findArtifactUrlFilename(files: readonly string[], id: string): string | undefined {
	return files.find(file => artifactIdFromName(file) === id) ?? files.find(file => artifactUrlIdFromName(file) === id);
}
