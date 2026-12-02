// WIP only, never upstream: prints what the addon build regenerated in packages/natives/native.
import { expect, it } from "bun:test";
import * as path from "node:path";

it("prints the regenerated natives bindings", () => {
	const root = path.resolve(import.meta.dir, "..", "..", "..");
	const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, ...args]).stdout.toString();
	const status = git("status", "--porcelain", "--", "packages/natives/native");
	const diff = git("diff", "--", "packages/natives/native");
	console.log(`probe-bindings-status-begin\n${status}probe-bindings-status-end`);
	console.log(`probe-bindings-diff-begin\n${diff}probe-bindings-diff-end`);
	expect(typeof diff).toBe("string");
});
