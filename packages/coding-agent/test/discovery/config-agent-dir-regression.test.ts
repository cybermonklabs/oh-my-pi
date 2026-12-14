import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

// A fresh process is essential: the directory resolver reads its profile at module load.
const probe = `
import { getConfigDirs } from "@oh-my-pi/pi-coding-agent/config";
import { getAgentDir } from "@oh-my-pi/pi-utils";
const native = getConfigDirs("agents", { project: false }).find(entry => entry.source === ".omp");
if (!native) throw new Error("native user directory not found");
console.log(JSON.stringify({ agentDir: getAgentDir(), discoveryDir: native.path }));
`;

describe("task agent discovery uses the active agent directory", () => {
	for (const row of [
		{ name: "default profile with PI_CODING_AGENT_DIR", profile: "", root: false, override: true },
		{ name: "named profile with OMP_CONFIG_ROOT", profile: "legion", root: true, override: true },
		{ name: "named profile under HOME ignores the override", profile: "legion", root: false, override: true },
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
					PI_CODING_AGENT_DIR: row.override ? override : "",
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
