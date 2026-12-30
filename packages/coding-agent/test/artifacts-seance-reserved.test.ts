/**
 * A seance fork allocates past its source's artifact ids, so the inherited transcript's `artifact://<n>` keeps
 * naming the source's artifact. When the system refuses to list the source's artifact directory, the fork's save
 * fails by name and allocates nothing; once the listing works again, the next save allocates past the source.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactProtocolHandler } from "../src/internal-urls/artifact-protocol";
import { parseInternalUrl } from "../src/internal-urls/parse";
import { ArtifactManager } from "../src/session/artifacts";
import type { ToolSession } from "../src/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifacts-seance-reserved-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** What a seance reads for `url`, with its own artifacts in `dir` and the consulted source's in `source`. */
async function seanceRead(dir: string, source: string, url: string): Promise<string> {
	const session = { seanceSourceArtifactsDir: source } as Partial<ToolSession> as ToolSession;
	return new ArtifactProtocolHandler()
		.resolve(parseInternalUrl(url), { localProtocolOptions: { getArtifactsDir: () => dir }, session })
		.then(
			resource => resource.content,
			(error: Error) => `error: ${error.message}`,
		);
}

describe("R3: a seance fork whose source artifact directory cannot be listed", () => {
	it("R3: fails the save by name, so its own artifact never shadows the source's, and allocates past the source once access returns", async () => {
		const source = fs.mkdtempSync(path.join(root, "source-"));
		const owner = new ArtifactManager(source);
		expect([await owner.save("SOURCE-0", "bash"), await owner.save("SOURCE-1", "bash")]).toEqual(["0", "1"]);

		// Control: a fork that can list the source allocates past its ids, and the source's artifact://0 reads the
		// source's bytes.
		const controlDir = fs.mkdtempSync(path.join(root, "control-"));
		const control = await new ArtifactManager(controlDir, undefined, [source]).save("FORK", "bash");
		const controlZero = await seanceRead(controlDir, source, "artifact://0");
		// Control: a source with no artifact directory reserves nothing.
		const absentDir = fs.mkdtempSync(path.join(root, "absent-"));
		const absent = await new ArtifactManager(absentDir, undefined, [path.join(root, "no-such-source")]).save(
			"FORK",
			"bash",
		);
		console.log("R13_R3_CONTROL", JSON.stringify({ control, controlZero, absent }));
		expect({ control, controlZero, absent }).toEqual({ control: "2", controlZero: "SOURCE-0", absent: "0" });

		const forkDir = fs.mkdtempSync(path.join(root, "fork-"));
		const fork = new ArtifactManager(forkDir, undefined, [source]);
		let outcome: unknown;
		fs.chmodSync(source, 0o000);
		try {
			const denied = await fsp.readdir(source).then(
				() => undefined,
				(error: NodeJS.ErrnoException) => error.code,
			);
			if (denied !== "EACCES") throw new Error(`UNKNOWN: mode 000 did not refuse the listing (${denied})`);
			outcome = await fork.save("FORK", "bash").then(
				id => ({ saved: id }),
				(error: NodeJS.ErrnoException) => ({ rejected: error.code }),
			);
		} finally {
			fs.chmodSync(source, 0o700);
		}
		const shadows = fs.readdirSync(forkDir).filter(name => /^[01]\./.test(name));
		const forkZero = await seanceRead(forkDir, source, "artifact://0");
		const forkOne = await seanceRead(forkDir, source, "artifact://1");
		// The refused scan is not kept: with access back, the same fork scans again.
		const retried = await fork.save("FORK-AGAIN", "bash");
		const observed = { outcome, shadows, forkZero, forkOne, retried };
		console.log("R13_R3", JSON.stringify(observed));
		expect(observed).toEqual({
			outcome: { rejected: "EACCES" },
			shadows: [],
			forkZero: "SOURCE-0",
			forkOne: "SOURCE-1",
			retried: "2",
		});
		expect(await seanceRead(forkDir, source, "artifact://2")).toBe("FORK-AGAIN");
	}, 60_000);
});
