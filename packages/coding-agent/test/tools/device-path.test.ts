/** Release 18 took calls of plugin tools as writes to `xd://<tool>`; a conversation resumed from there repeats them. */
import { expect, it } from "bun:test";
import { readdirSync } from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";

it("names the bash command for a write to and a read of a device that is gone", async () => {
	using temp = TempDir.createSync("@pi-device-path-");
	const session: ToolSession = {
		cwd: temp.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
	};
	const hint = "Run `envoy_send --help` in bash";
	await expect(new WriteTool(session).execute("w", { path: "xd://envoy_send", content: "{}" })).rejects.toThrow(hint);
	await expect(new ReadTool(session).execute("r", { path: "xd://envoy_send" })).rejects.toThrow(hint);
	expect(readdirSync(temp.path())).toEqual([]);
});
