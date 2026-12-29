import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

// A fresh process is essential: the directory resolver reads its profile at module load.
const probe = `
import { getConfigDirs } from "@oh-my-pi/pi-coding-agent/config";
import { getAgentDir } from "@oh-my-pi/pi-utils";
const [user] = getConfigDirs("agents", { project: false });
console.log(JSON.stringify({ agentDir: getAgentDir(), discoveryDir: user.path }));
`;

describe("user config dirs follow the active agent directory", () => {
	for (const row of [
		{ name: "default profile with PI_CODING_AGENT_DIR", profile: "", root: false },
		{ name: "named profile with OMP_CONFIG_ROOT", profile: "work", root: true },
		{ name: "named profile under HOME ignores the override", profile: "work", root: false },
	]) {
		test(row.name, () => {
			using dir = TempDir.createSync("@pi-config-agent-dir-");
			const home = dir.join("home");
			const override = dir.join("override");
			const configRoot = dir.join("config");
			const expectedAgentDir = row.profile
				? path.join(row.root ? configRoot : home, row.root ? "profiles" : ".omp/profiles", row.profile, "agent")
				: override;
			const result = Bun.spawnSync([process.execPath, "-e", probe], {
				cwd: process.cwd(),
				env: {
					...process.env,
					HOME: home,
					USERPROFILE: home,
					OMP_PROFILE: row.profile,
					PI_PROFILE: "",
					PI_CONFIG_DIR: ".omp",
					OMP_CONFIG_ROOT: row.root ? configRoot : "",
					PI_CODING_AGENT_DIR: override,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({
				agentDir: expectedAgentDir,
				discoveryDir: path.join(expectedAgentDir, "agents"),
			});
		});
	}
});
