import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { spillUrl, TempDir } from "@oh-my-pi/pi-utils";

const NEW_ID = "0mjlwa3k2-q7z0x4m1p9b2c";
const NO_ID = "000000000-q7z0x4m1p9b2c";

describe("artifact ids of both forms", () => {
	it("reads and completes both forms in the session local root", async () => {
		using dir = TempDir.createSync("@omp-artifact-id-forms-");
		await Bun.write(dir.join("local", "7.log"), "numbered output\n");
		await Bun.write(dir.join("local", `${NEW_ID}.log`), "new output\n");
		await Bun.write(dir.join("local", ".spills"), `${NEW_ID}\n`);
		await Bun.write(dir.join("investigation.md"), "a subagent's report\n");

		const handler = new LocalProtocolHandler();
		const context = { localProtocolOptions: { getArtifactsDir: () => dir.path() } };
		expect((await handler.resolve(parseInternalUrl(spillUrl("7")), context)).content).toBe("numbered output\n");
		expect((await handler.resolve(parseInternalUrl(spillUrl(NEW_ID)), context)).content).toBe("new output\n");
		await expect(handler.resolve(parseInternalUrl(spillUrl("8")), context)).rejects.toThrow("Local file not found");
		const completions = await handler.complete(undefined, context);
		expect(completions.map(entry => entry.value).sort()).toEqual([`${NEW_ID}.log`, "7.log"]);
	});

	it("finds either form through the manager and leaves ordinary local files to the local protocol", async () => {
		using dir = TempDir.createSync("@omp-artifact-id-forms-");
		const root = dir.join("local");
		await Bun.write(path.join(root, "7.log"), "numbered output\n");
		await Bun.write(path.join(root, `${NEW_ID}.log`), "new output\n");
		await Bun.write(path.join(root, `${NO_ID}.log`), "an ordinary log\n");
		await Bun.write(path.join(root, "investigation.log"), "an ordinary log\n");
		const manager = new ArtifactManager(root, dir.path());
		expect(await manager.getPath("7")).toBe(path.join(root, "7.log"));
		expect(await manager.getPath(NEW_ID)).toBe(path.join(root, `${NEW_ID}.log`));
		expect(await manager.exists("investigation")).toBe(false);
		expect(await manager.exists(NO_ID)).toBe(false);
	});
});
