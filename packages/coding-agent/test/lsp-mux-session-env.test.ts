import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runEnvFixture } from "./helpers/run-env-fixture";

const fixture = fileURLToPath(new URL("./fixtures/lsp-mux-session-env.ts", import.meta.url));

test.each(["startup", "rollout", "dirty-mux"])(
	"shared LSP client starts a clean language server during %s",
	async scenario => {
		using dir = TempDir.createSync("@omp-lsp-session-env-");
		const env = await runEnvFixture(fixture, [scenario, dir.path()], {
			HOME: dir.path(),
			OMP_CONFIG_ROOT: dir.path(),
		});
		expect(env.SHARED).toBe("true");
		expect(env.HOME).toBe(dir.path());
		if (scenario !== "startup") expect(env.OLD_MUX_LIVE).toBe("true");
		expect(env.PI_TEST_SESSION_EXPORTED_ID).toBeUndefined();
	},
	45_000,
);

test.each(["legacy", "redirect"])(
	"shared LSP refuses to send muxConnect to a %s listener without the capability",
	async scenario => {
		using dir = TempDir.createSync("@omp-lsp-capability-");
		const env = await runEnvFixture(fixture, [scenario, dir.path()], {
			HOME: dir.path(),
			OMP_CONFIG_ROOT: dir.path(),
		});
		expect(env.HOME).toBe(dir.path());
		expect(env.LEGACY_CONNECTS).toBe("0");
		expect(Number(env.REJECTED_PINGS)).toBeGreaterThan(0);
		expect(env.SHARED).toBe("false");
	},
	60_000,
);
