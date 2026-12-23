import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const COMPAT_PATH = path.join(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts");
const CHILD_PATH = path.join(import.meta.dir, "../fixtures/bun-loader-binding/child.ts");
const PACKAGE_DIR = path.join(import.meta.dir, "../..");
const CAPABILITIES = [
	"keyed-load",
	"load-require",
	"user-load-hooks",
	"compile-commonjs",
	"module-wrapper",
	"plain-load",
	"call-site",
	"resolve-origin",
	"plain-record",
	"key-split",
	"mixed-form",
	"commonjs-answer",
	"own-hooks",
];

interface Outcome {
	before: { capabilities: string[]; runText: string };
	removed: boolean;
	loaded: boolean;
	message?: string;
}

describe("bun:loader binding", () => {
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await tempDir?.remove();
		tempDir = undefined;
	});

	it("refuses an extension load by the name call-site when bun:loader has call-site but no runText", async () => {
		// The capability list alone accepts a build that advertises call-site without runText, and the loader's
		// tail-position decision then has no runText to read.
		tempDir = TempDir.createSync("@pi-bun-loader-binding-");
		await Bun.write(tempDir.join("entry.mjs"), "export const value = 1;\n");
		const proc = Bun.spawn([process.execPath, CHILD_PATH, tempDir.path(), COMPAT_PATH], {
			cwd: PACKAGE_DIR,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const line = out.split("\n").find(entry => entry.startsWith("OK "));
		if (!line) throw new Error(`child exited ${exitCode} with no outcome:\n${out}\n${err.slice(0, 2000)}`);
		const outcome: Outcome = JSON.parse(line.slice("OK ".length));
		// The Bun running this test has every capability and runText, and the child removed runText.
		expect(outcome.before).toEqual({ capabilities: CAPABILITIES, runText: "function" });
		expect(outcome.removed).toBe(true);
		expect(outcome.loaded).toBe(false);
		expect(CAPABILITIES.filter(capability => outcome.message?.includes(capability))).toEqual(["call-site"]);
	}, 60_000);
});
