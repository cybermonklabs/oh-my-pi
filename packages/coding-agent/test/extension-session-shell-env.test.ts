import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runEnvFixture } from "./helpers/run-env-fixture";

const fixture = fileURLToPath(new URL("./fixtures/extension-session-shell-env.ts", import.meta.url));
const name = "PI_TEST_SESSION_SCOPED_ENV";

async function shellEnv(scenario: string) {
	using dir = TempDir.createSync("@pi-session-env-");
	return runEnvFixture(fixture, [scenario, dir.path()], { HOME: dir.path(), OMP_CONFIG_ROOT: dir.path() });
}

describe("session lifecycle environment reaches bash commands", () => {
	test("a value exported in session_start reaches commands when the spawn environment was built first", async () => {
		const env = await shellEnv("start");
		expect(env.initially).toBeUndefined();
		expect(env.first).toBe(env.firstId);
	});

	test("after a session switch, commands see the new session's value, not the previous one", async () => {
		const env = await shellEnv("switch");
		expect(env.first).toBe(env.firstId);
		expect(env.secondId).not.toBe(env.firstId);
		expect(env.final).toBe(env.secondId);
	});

	test("a session event that leaves the environment unchanged keeps the persistent shell and its state", async () => {
		const env = await shellEnv("persistent");
		expect(env.persistent).toBe("kept");
	});

	test("a subagent's session start leaves the parent's commands with the parent's value", async () => {
		const env = await shellEnv("subagent");
		expect(env.first).toBe(env.firstId);
		expect(env.final).toBe(env.firstId);
	});

	test("commands publish the names of lifecycle exports", async () => {
		const env = await shellEnv("start");
		expect(env.names?.split(",")).toContain(name);
	});

	test("the first shell publishes factory-only exports so nested omp keeps them out of its broker", async () => {
		const env = await shellEnv("factory");
		expect(env.first).toBe("factory");
		expect(env.names?.split(",")).toContain(name);
		expect(env.nestedResult).toBe("clean");
	});
});
