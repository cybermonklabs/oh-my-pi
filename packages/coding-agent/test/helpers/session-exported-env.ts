import * as fs from "node:fs/promises";

/** Wait until `file` exists and parse it as the JSON of an environment. */
export async function readEnvFile(file: string, timeoutMs: number): Promise<Record<string, string>> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			return JSON.parse(await fs.readFile(file, "utf8")) as Record<string, string>;
		} catch (error) {
			if (Date.now() >= deadline) throw new Error(`no environment written to ${file}: ${String(error)}`);
			await Bun.sleep(25);
		}
	}
}
