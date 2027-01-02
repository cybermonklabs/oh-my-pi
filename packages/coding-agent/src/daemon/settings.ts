/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { effect, register } from "../config/registry";
import { setDaemonEnabled } from "./paths";
import { DAEMON_ENABLED_ENV } from "./protocol";

export const cfgDaemonEnabled = register({
	id: "daemon.enabled",
	type: "boolean",
	default: true,
	env: DAEMON_ENABLED_ENV,
	ui: {
		tab: "tools",
		group: "Developer",
		label: "Shared Daemon",
		description:
			"Start and use the per-user omp daemon. Off: file tracking, request limits, language servers, MCP servers and the headless browser run in this process; named services, messages to other omp processes, disassembly, text prediction, tiny models, embeddings and speech are off. Applies to daemon uses that start after the change",
	},
});
effect(cfgDaemonEnabled, setDaemonEnabled);
