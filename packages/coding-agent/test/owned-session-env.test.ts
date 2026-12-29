import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runEnvFixture } from "./helpers/run-env-fixture";

const fixture = fileURLToPath(new URL("./fixtures/owned-session-env.ts", import.meta.url));

function run(scenario: string, dir: string) {
	return runEnvFixture(fixture, [scenario, dir], { HOME: dir, OMP_CONFIG_ROOT: dir });
}

test.skipIf(process.platform === "win32")(
	"user Bash hooks publish their returned keys and keep writes with their owner",
	async () => {
		using dir = TempDir.createSync("@omp-shell-hook-env-");
		const env = await run("shell-hook", dir.path());
		expect(env.shell).toBe("returned-A");
		expect([env.own, env.other]).toEqual(["owned-A", ""]);
		expect(env.host).toBeUndefined();
		expect(env.names?.split(",")).toContain("FIXTURE_HOOK_RETURN");
		expect(env.shared).toBe("clean");
	},
	45_000,
);

test.skipIf(process.platform === "win32")(
	"Bun.env factory exports belong to their own sessions and publish their names",
	async () => {
		using dir = TempDir.createSync("@omp-bun-alias-env-");
		const env = await run("bun-env", dir.path());
		expect(env.other).toBe("b");
		expect([env.shell, env.shared]).toEqual(["a", "clean"]);
		expect(env.host).toBeUndefined();
		expect(env.names?.split(",")).toContain("FIXTURE_BUN_ALIAS");
	},
	45_000,
);

test.skipIf(process.platform === "win32")(
	"a delayed startup callback retains its pre-switch environment",
	async () => {
		using dir = TempDir.createSync("@omp-late-shell-env-");
		const env = await run("late-switch", dir.path());
		expect([env.before, env.delayed]).toEqual(["a:a-only", "late-a"]);
		expect([env.switched, env.after]).toEqual(["b:", "b:"]);
	},
	45_000,
);

test.skipIf(process.platform === "win32")(
	"JavaScript env and MCP stdio start and reconnect with their owner's exports",
	async () => {
		using dir = TempDir.createSync("@omp-worker-owner-env-");
		const env = await run("workers", dir.path());
		expect(env.replaced).toBe("true");
		expect([env.jsA, env.jsB]).toEqual([`a:${dir.path()}`, `b:${dir.path()}`]);
		expect([env.mcpA, env.mcpB, env.reconnect]).toEqual(["a:explicit", "b:explicit", "a:explicit"]);
	},
	45_000,
);

test("a JavaScript worker thread receives the session env without a subprocess handoff", async () => {
	using dir = TempDir.createSync("@omp-worker-thread-env-");
	const env = await run("worker-thread", dir.path());
	expect(env.attempts).toBe("1");
	expect(env.output).toBe(`a:${dir.path()}:none`);
}, 45_000);
