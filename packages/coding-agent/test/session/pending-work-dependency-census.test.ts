import { expect, it } from "bun:test";
import path from "node:path";
import { describeHostWork } from "@oh-my-pi/pi-utils/host-work";
import { withDownload } from "../../src/downloads/activity";
import { dependencyInventory } from "../fixtures/pending-work-dependency-inventory";
import { dependencyImports, firstPartyNonStaticImports } from "../fixtures/pending-work-import-census";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const root = path.resolve(import.meta.dir, "../../../..");
const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

it("requires a reviewed operation and boundary for every restricted dependency import", () => {
	const expected: Record<string, string[]> = {};
	for (const { files, operation, boundary } of dependencyInventory) {
		expect(operation.trim()).not.toBe("");
		expect(boundary.trim()).not.toBe("");
		for (const [file, imports] of Object.entries(files)) {
			const relative = `node_modules/${file}`;
			expect(expected[relative]).toBeUndefined();
			if (imports) expected[relative] = imports;
		}
	}
	expect(dependencyImports(root)).toEqual(expected);
});

it("rejects restricted dynamic imports and CommonJS requires in actor sources", () => {
	expect(firstPartyNonStaticImports(root)).toEqual({
		// This source is staged as text and loaded by the external eval process.
		"packages/coding-agent/src/eval/touch-hook/_omp_touch_worker.cjs": ["require-call: node:net"],
	});
});

it("counts download callbacks through their post-download work", async () => {
	await using kit = new LeanSessionKit("@pi-download-work-", { keys: ["openai"] });
	const session = await kit.startAfterModelDiscovery();
	const ctx = session.extensionRunner?.createContext() ?? session;
	await kit.disposeSessions();
	expect(ctx.pendingWork(), Bun.inspect(describeHostWork())).toEqual(idle);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const result = withDownload("test archive", async tracker => {
		tracker.update({ loaded: 10, total: 10, detail: "extracting" });
		entered.resolve();
		await release.promise;
		return "extracted";
	});
	try {
		await entered.promise;
		expect(ctx.pendingWork()).toMatchObject({ turnRunning: true });
	} finally {
		release.resolve();
		await result;
	}
	expect(await result).toBe("extracted");
	expect(ctx.pendingWork(), Bun.inspect(describeHostWork())).toEqual(idle);
});
