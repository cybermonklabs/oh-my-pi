import { describe, expect, it } from "bun:test";
import { artifactIds } from "@oh-my-pi/omp-stats/spotlight-ingest";

describe("artifactIds", () => {
	it("reads numbered and new artifact links, numbered first by number, then new ones in the order they were made", () => {
		const text =
			"see artifact://12 and local://0mjlwb000-a00000000000z.log:1-3, (read artifact://002:21-79), artifact://0mjlwa3k2-q7z0x4m1p9b2c and local://12.log";
		expect(artifactIds(text)).toEqual(["2", "12", "0mjlwa3k2-q7z0x4m1p9b2c", "0mjlwb000-a00000000000z"]);
	});

	it("reads no link whose id runs on into a longer name", () => {
		expect(artifactIds("artifact://12ab artifact://0mjlwa3k2-q7z0x4m1p9b2cx artifact://investigation-notes")).toEqual(
			[],
		);
	});
});
