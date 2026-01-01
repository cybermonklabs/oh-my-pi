/**
 * The carrier table of omp/writer-type-casts (scripts/oxlint/lib/writer-carriers.mjs) is generated from the types of
 * packages/coding-agent/src by scripts/oxlint/gen-writer-carriers.ts. Its `--check` surveys src again and exits 1 when
 * the table differs, so a carrier added to src without the table, or one left in the table after src dropped it,
 * fails here.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { REPOSITORY } from "./oxlint";

const GENERATOR = path.join(REPOSITORY, "scripts/oxlint/gen-writer-carriers.ts");

it("the carrier table of omp/writer-type-casts is the one src makes", async () => {
	const child = Bun.spawn([process.execPath, GENERATOR, "--check"], {
		cwd: REPOSITORY,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect({ exitCode, output: `${stdout}${stderr}`.trim() }).toEqual({
		exitCode: 0,
		output: "scripts/oxlint/lib/writer-carriers.mjs is in sync with packages/coding-agent/src.",
	});
}, 180_000);
