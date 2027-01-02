/**
 * Path-scoped entries of array settings (`disabledProviders`, …): an entry that names path prefixes applies only
 * in a working directory under one of them. `Settings` and the readers that decide without it (`omp mv`'s storage
 * check) share these, so both read a scoped list alike.
 */
import * as path from "node:path";
import { expandTilde, isRecord, pathIsWithinLexical } from "@oh-my-pi/pi-utils";

export function stringArrayFromUnknown(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	return [];
}

/** Path prefixes a path-scoped array entry names under `path`, `paths`, `pathPrefix`, `pathPrefixes`. */
export function pathScopePrefixes(entry: Record<string, unknown>): string[] {
	return [
		...stringArrayFromUnknown(entry.path),
		...stringArrayFromUnknown(entry.paths),
		...stringArrayFromUnknown(entry.pathPrefix),
		...stringArrayFromUnknown(entry.pathPrefixes),
	];
}

export function pathMatchesPrefix(cwd: string, prefix: string): boolean {
	return pathIsWithinLexical(path.resolve(expandTilde(prefix)), path.resolve(cwd));
}

/**
 * What a path-scoped list of strings holds at `cwd`: its plain string entries, and the `values`, `items` and
 * `valuesKey` strings of each scoped entry one of whose prefixes covers `cwd`.
 */
export function resolvePathScopedStrings(entries: readonly unknown[], valuesKey: string, cwd: string): string[] {
	const resolved: string[] = [];
	for (const entry of entries) {
		if (typeof entry === "string") {
			resolved.push(entry);
			continue;
		}
		if (!isRecord(entry)) continue;

		const prefixes = pathScopePrefixes(entry);
		if (prefixes.length === 0 || !prefixes.some(prefix => pathMatchesPrefix(cwd, prefix))) continue;

		resolved.push(
			...stringArrayFromUnknown(entry.values),
			...stringArrayFromUnknown(entry.items),
			...stringArrayFromUnknown(entry[valuesKey]),
		);
	}
	return resolved;
}
