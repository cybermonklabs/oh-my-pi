import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runEnvFixture } from "../helpers/run-env-fixture";

const fixture = fileURLToPath(new URL("../fixtures/broker-session-env.ts", import.meta.url));

function runBrokerFixture(scenario: string, root: string, options: Record<string, string> = {}) {
	return runEnvFixture(fixture, [scenario, root], { HOME: root, OMP_CONFIG_ROOT: root, ...options });
}

test.skipIf(process.platform !== "linux")(
	"the broker and its services drop outer session launch values",
	async () => {
		using dir = TempDir.createSync("@omp-broker-outer-env-");
		const env = await runBrokerFixture("outer", dir.path(), {
			OMP_SESSION_ENV_NAMES: "PI_TEST_OUTER_SESSION_ID",
			PI_TEST_OUTER_SESSION_ID: "outer",
		});
		expect(env.PIPE_HOME).toBe(dir.path());
		expect(env.PIPE_CONTROL).toBe("first");
		expect(env.BROKER_OUTER).toBeUndefined();
		// A session-owned service may still explicitly carry this session's inherited value.
		expect(env.PIPE_OUTER).toBe("outer");
	},
	45_000,
);

test.skipIf(process.platform !== "linux")(
	"PTY services do not recover filtered keys from the broker's OS environment",
	async () => {
		using dir = TempDir.createSync("@omp-broker-pty-env-");
		const env = await runBrokerFixture("pty", dir.path());
		expect(env.BROKER_OUTER).toBe("PI_TEST_OUTER_SESSION_ID=outer");
		expect(env.PIPE_HOME).toBe(dir.path());
		expect(env.PIPE_CONTROL).toBe("first");
		expect(env.PIPE_OUTER).toBeUndefined();
		expect(env.PTY_HOME).toBe(dir.path());
		expect(env.PTY_CONTROL).toBe("second");
		expect(env.PTY_OUTER).toBeUndefined();
	},
	45_000,
);

test.skipIf(process.platform !== "linux")(
	"services use the requesting session's exports after another session starts",
	async () => {
		using dir = TempDir.createSync("@omp-broker-service-env-");
		const env = await runBrokerFixture("sessions", dir.path());
		expect(env.A_FIRST).toBe("a");
		expect(env.B).toBe("b");
		expect([env.A_FINAL, env.A_TOOL, env.A_SHORTCUT, env.A_RPC, env.A_PYTHON]).toEqual(["a", "a", "a", "a", "a"]);
	},
	45_000,
);

test("the client leaves a listening legacy broker to its existing clients", async () => {
	using dir = TempDir.createSync("@omp-broker-rollout-");
	const env = await runBrokerFixture("rollout", dir.path());
	expect(env.CONTROL).toBe("live");
	expect(env.PING).toBe("ping");
	expect(env.LEGACY_PINGS).toBe("0");
}, 45_000);
