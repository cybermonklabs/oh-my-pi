import { describe, test } from "bun:test";
import * as path from "node:path";
import { RPC_LIFECYCLE_SCENARIOS, RPC_SCENARIOS } from "./fixtures/startup-write/rpc-scenarios";
import { withRawRpc } from "./helpers/raw-rpc";

const fixture = path.join(import.meta.dir, "fixtures", "startup-write", "rpc.ts");

describe("startup-held RPC tickets", () => {
	for (const scenario of [...RPC_SCENARIOS, ...RPC_LIFECYCLE_SCENARIOS]) {
		test(
			scenario.name,
			async () => {
				await withRawRpc(rpc => scenario.run(rpc, { holdMs: 31_000 }), {
					fixture,
					args: [scenario.scenario ?? "startup"],
				});
			},
			scenario.rows.includes("P01") ? 60_000 : 30_000,
		);
	}
});
