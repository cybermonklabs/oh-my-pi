import * as fs from "node:fs";
import * as path from "node:path";

/** The complete lines of the JSON-lines file `file` as parsed values; a missing file holds none. */
export async function readJsonlRecords<T>(file: string): Promise<T[]> {
	const text = await Bun.file(file)
		.text()
		.catch(() => "");
	return text
		.split("\n")
		.slice(0, -1)
		.map(line => JSON.parse(line) as T);
}

/**
 * Resolves once the records another process appends to `file` satisfy `until`, rechecked on each change in the file's
 * directory; rejects after `timeoutMs`.
 */
export async function awaitJsonlRecords<T>(
	file: string,
	until: (records: T[]) => boolean,
	timeoutMs = 15_000,
): Promise<T[]> {
	const { promise, resolve, reject } = Promise.withResolvers<T[]>();
	const recheck = () => {
		readJsonlRecords<T>(file).then(records => {
			if (until(records)) resolve(records);
		}, reject);
	};
	const watcher = fs.watch(path.dirname(file), recheck);
	const deadline = AbortSignal.timeout(timeoutMs);
	deadline.addEventListener("abort", () => {
		readJsonlRecords<T>(file).then(
			records => reject(new Error(`${file}: records never matched: ${JSON.stringify(records)}`)),
			reject,
		);
	});
	try {
		recheck();
		return await promise;
	} finally {
		watcher.close();
	}
}
