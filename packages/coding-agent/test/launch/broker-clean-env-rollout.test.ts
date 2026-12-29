import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runEnvFixture } from "../helpers/run-env-fixture";

const fixture = fileURLToPath(new URL("../fixtures/explicit-broker-rollout.ts", import.meta.url));

for (const scenario of ["rollout", "redirect"] as const) {
	test.skipIf(process.platform !== "linux")(
		`a shared explicit broker runtime handles ${scenario}`,
		async () => {
			using dir = TempDir.createSync("@omp-explicit-broker-");
			const env = await runEnvFixture(fixture, [scenario, dir.path()], {
				HOME: dir.path(),
				OMP_CONFIG_ROOT: dir.path(),
			});
			expect(env.before).toBe("ping");
			expect(env.after).toBe("legacy-only");
			if (scenario === "rollout") {
				expect(env.connect).toBe("list");
				expect(env.records).toBe("");
			} else {
				expect(env.connect).toContain("does not advertise the clean environment contract");
			}
		},
		45_000,
	);
}
