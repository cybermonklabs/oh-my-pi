import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runEnvFixture } from "./helpers/run-env-fixture";

const fixture = new URL("./fixtures/shared-program-env.ts", import.meta.url).pathname;

test("shared programs keep launch PATH and proxy plus the selected core profile", async () => {
	using dir = TempDir.createSync("@omp-launch-env-profile-");
	const env = await runEnvFixture(fixture, ["profile", dir.path()], {
		HOME: dir.path(),
		PATH: "/bin:/usr/bin",
		HTTPS_PROXY: "http://launch-proxy.invalid",
	});
	expect(env.HOME).toBe(dir.path());
	expect(env.PATH).toBe("/bin:/usr/bin");
	expect(env.HTTPS_PROXY).toBe("http://launch-proxy.invalid");
	expect(env.OMP_PROFILE).toBe("shared-env-test");
	expect(env.PI_PROFILE).toBe("shared-env-test");
	expect(env.PI_CODING_AGENT_DIR).toBe(env.EXPECTED_AGENT_DIR);
});

test("the direct custom-tool loader cannot export into a shared program", async () => {
	using dir = TempDir.createSync("@omp-launch-env-tool-");
	const env = await runEnvFixture(fixture, ["custom-tool", dir.path()], { HOME: dir.path() });
	expect(env.CONTROL_TOOL_EXPORT).toBe("from-custom-tool");
	expect(env.HOME).toBe(dir.path());
	expect(env.PI_TEST_CUSTOM_TOOL_ENV).toBeUndefined();
});
