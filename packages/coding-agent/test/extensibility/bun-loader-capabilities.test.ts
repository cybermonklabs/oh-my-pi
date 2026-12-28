import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const COMPAT_PATH = path.join(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts");
const CHILD_PATH = path.join(import.meta.dir, "../fixtures/bun-loader-capabilities/child.ts");
const PACKAGE_DIR = path.join(import.meta.dir, "../..");

/** Every capability of the Bun member's build, which runs this test. */
const CAPABILITIES = [
	"keyed-load",
	"load-require",
	"user-load-hooks",
	"compile-commonjs",
	"module-wrapper",
	"plain-load",
	"call-site",
	"owned-load",
	"plain-record",
	"key-split",
	"mixed-form",
	"commonjs-answer",
	"own-hooks",
];

/** The capabilities whose absence each has a refusal case here. */
const REFUSED = ["owned-load", "plain-record", "key-split", "mixed-form", "commonjs-answer", "own-hooks"] as const;

const DESCRIBE = "bun:loader capability refusals";
const INVENTORY = "inventories every refusal of a missing capability";

// Each refusal case registers its capability while this file is collected, before any test runs, so that the
// inventory sees every case the file defines.
const refusalCases = new Map<string, string[]>();

function refusalCase(capability: string, title: string, run: () => Promise<void>): void {
	refusalCases.set(capability, [...(refusalCases.get(capability) ?? []), title]);
	it(title, run, 60_000);
}

interface Outcome {
	before: string[];
	removed: boolean;
	loaded: boolean;
	message?: string;
}

describe(DESCRIBE, () => {
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await tempDir?.remove();
		tempDir = undefined;
	});

	it(INVENTORY, () => {
		expect(
			[...refusalCases].map(([capability, titles]) => [capability, titles.length]),
			"one refusal case of each capability, and none of another",
		).toEqual(REFUSED.map(capability => [capability, 1]));
	});

	for (const capability of REFUSED) {
		refusalCase(
			capability,
			`refuses an extension load by the name ${capability} when bun:loader lacks only ${capability}`,
			async () => {
				tempDir = TempDir.createSync("@pi-bun-loader-capabilities-");
				await Bun.write(tempDir.join("entry.mjs"), "export const value = 1;\n");
				const proc = Bun.spawn([process.execPath, CHILD_PATH, tempDir.path(), COMPAT_PATH, capability], {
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
				expect(outcome.before, "the Bun running this test has every capability").toEqual(CAPABILITIES);
				expect(outcome.removed).toBe(true);
				expect(outcome.loaded, `a load on a bun:loader without ${capability} is refused`).toBe(false);
				expect(CAPABILITIES.filter(name => outcome.message?.includes(name))).toEqual([capability]);
			},
		);
	}
});
