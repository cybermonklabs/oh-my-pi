import { probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

switch (process.argv[2]) {
	case "list": {
		const probe = await probeDaemon();
		if (!probe) throw new Error("Expected a live daemon for the control");
		try {
			const { units } = await probe.request({ op: "list", kind: "proc" });
			process.stdout.write(`ready:${units.length}\n`);
		} finally {
			probe.close();
		}
		break;
	}
	case "pendingWork": {
		const dir = TempDir.createSync("@pi-ledger-exit-");
		const authStorage = await AuthStorage.create(dir.join("auth.db"));
		let backgroundJobs: number;
		try {
			const { session } = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.path(),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage),
				settings: Settings.isolated({ "launch.enabled": false }),
				sessionManager: SessionManager.inMemory(dir.path()),
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			try {
				backgroundJobs = session.pendingWork().backgroundJobs;
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
			dir.removeSync();
		}
		// The parent measures natural exit after the fixture's application work has finished.
		process.stdout.write(`ready:${backgroundJobs}\n`);
		break;
	}
	default:
		throw new Error("Expected list or pendingWork");
}
