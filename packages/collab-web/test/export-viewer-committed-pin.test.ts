/**
 * The tester's red test: the committed export viewer manifest pins the viewer that the
 * committed sources build. The root package.json's `prepare` runs `gen:export-viewer`, which checks
 * the manifest under CI=true, and `ci:release:build-binaries` checks it with `--check`. So a stale
 * pin fails `bun install` in CI (the sami release workflow's bun-install step among them) and the
 * release build, and a release's exported HTML names a hosted viewer whose bytes are not the ones
 * its integrity attribute pins.
 *
 * Outside CI the same `prepare` rewrites the checkout's manifest at install, so a test checkout's
 * copy always matches the build. The test therefore reads the copy git holds at HEAD: a change to
 * the viewer's sources needs its regenerated manifest committed before this passes. (A fallback to
 * the checkout's copy whenever another tracked file changed was blind in practice: a native build
 * that regenerated the tracked `packages/natives/native/index.d.ts` made it read the rewritten copy.)
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { buildExportViewer, type ExportViewerMetadata } from "../scripts/build-export-viewer";

const manifestPath = path.join(import.meta.dir, "../../coding-agent/src/export/html/viewer.generated.json");
const temp = TempDir.createSync("@omp-export-viewer-pin-");

afterAll(() => temp[Symbol.dispose]());

function git(args: string[], cwd: string): string {
	const run = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (run.exitCode !== 0) {
		throw new Error(`UNKNOWN: git ${args.join(" ")} exited ${run.exitCode}: ${run.stderr.toString().trim()}`);
	}
	return run.stdout.toString();
}

/** The manifest committed at HEAD. */
function committedManifest(): ExportViewerMetadata {
	const root = git(["rev-parse", "--show-toplevel"], import.meta.dir).trim();
	const manifest = path.relative(root, manifestPath).split(path.sep).join("/");
	return JSON.parse(git(["show", `HEAD:${manifest}`], root));
}

describe("the committed export viewer manifest", () => {
	it("pins the exact viewer the committed sources build", async () => {
		const committed = committedManifest();
		const built = await buildExportViewer({
			outDir: temp.path(),
			metadataPath: path.join(temp.path(), "built.json"),
		});
		console.log("EXPORT_VIEWER_PIN", JSON.stringify({ committed, built }));
		expect(built).toEqual(committed);
	}, 30_000);

	it("fails a manifest that pins other bytes, as the release check does", async () => {
		const built = await buildExportViewer({
			outDir: temp.path(),
			metadataPath: path.join(temp.path(), "fresh.json"),
		});
		const stale = path.join(temp.path(), "stale.json");
		await Bun.write(stale, JSON.stringify({ ...built, size: built.size + 1 }));
		await expect(buildExportViewer({ outDir: temp.path(), check: true, metadataPath: stale })).rejects.toThrow(
			"Export viewer metadata is stale",
		);
	}, 30_000);
});
