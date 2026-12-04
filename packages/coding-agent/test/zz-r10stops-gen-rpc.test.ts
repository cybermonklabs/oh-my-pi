import { expect, it } from "bun:test";
import * as path from "node:path";
import { generateRpcArtifacts } from "../scripts/gen-rpc/index";

// Scratch (removed in the next commit): regenerates the RPC wire artifacts in the Job's checkout and prints the diff.
it("prints the regenerated RPC wire artifacts as a patch", async () => {
	for (const [file, contents] of generateRpcArtifacts()) await Bun.write(file, contents);
	const repo = path.resolve(import.meta.dir, "../../..");
	const diff = Bun.spawnSync(["git", "diff", "--", "sdk", "packages/coding-agent/src/modes/rpc/wire"], { cwd: repo });
	process.stdout.write(`=== GEN PATCH BEGIN ===\n${diff.stdout.toString()}=== GEN PATCH END ===\n`);
	expect(diff.exitCode).toBe(0);
});
