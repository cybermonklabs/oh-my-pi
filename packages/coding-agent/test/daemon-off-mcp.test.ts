/**
 * A process connected to MCP servers that the daemon hosts, then loads the settings of a project that
 * turns the daemon off: the next request on each of those connections runs on a server this process
 * hosts, while a request already sent finishes on the daemon's server.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { closeDaemonClient, daemonClient } from "../src/daemon/client";
import { daemonDisabled, setDaemonEnabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";
import { callTool, connectToServer, disconnectServer, type HostedMCPConnection } from "../src/mcp/client";
import { holdSharedMcp } from "../src/mcp/host/access";
import { MCP_MODULE_KIND } from "../src/mcp/host/contract";
import { disposeLocalMcpHost } from "../src/mcp/host/local";
import type { MCPInputRequestOptions, MCPStdioServerConfig } from "../src/mcp/types";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { type LegacyServerState, STATE_TOOL } from "./mcp-host/reexec-legacy-server";

const LEGACY: MCPStdioServerConfig = {
	type: "stdio",
	command: process.execPath,
	args: [path.join(import.meta.dir, "mcp-host", "reexec-legacy-server.ts")],
};
const MODERN: MCPStdioServerConfig = {
	type: "stdio",
	command: process.execPath,
	args: [path.join(import.meta.dir, "fixtures", "modern-mcp.ts")],
};
/** Long enough that the slow call is still running on the daemon when the next call moves its connection. */
const SLOW_MS = 4_000;

/** What the modern fixture's `whoami` reports. */
interface ModernServerState {
	pid: number;
	calls: number;
}

/** Set each `process.env` key to its value (delete it when undefined) until disposed. */
function environment(overrides: Record<string, string | undefined>): Disposable {
	const saved = Object.keys(overrides).map(key => [key, process.env[key]] as const);
	const apply = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	for (const [key, value] of Object.entries(overrides)) apply(key, value);
	return {
		[Symbol.dispose]() {
			for (const [key, value] of saved) apply(key, value);
		},
	};
}

async function call<T>(
	connection: HostedMCPConnection,
	tool: string,
	args: Record<string, unknown> = {},
	options?: MCPInputRequestOptions,
): Promise<T> {
	const result = await callTool(connection, tool, args, options);
	const first = result.content[0];
	if (first?.type !== "text") throw new Error(`${tool} returned no text`);
	return JSON.parse(first.text) as T;
}

/** SIGKILL `pid` unless it exited already. */
function kill(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

test.skipIf(process.platform === "win32")(
	"after loading an off project's settings, connections the daemon hosts send new requests to servers of this process",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-daemon-off-mcp-"));
		const offProject = path.join(home, "off-project");
		await Bun.write(path.join(offProject, ".omp", "config.yml"), JSON.stringify({ daemon: { enabled: false } }));
		using _env = environment({
			[DAEMON_ENABLED_ENV]: undefined,
			HOME: home,
			PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
			PI_CONFIG_FILES: undefined,
			OMP_CONFIG_ROOT: undefined,
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
		});
		const shared = holdSharedMcp(true);
		const pids: number[] = [];
		const connections: HostedMCPConnection[] = [];
		await using harness = await IsolatedDaemon.create();
		try {
			setDaemonEnabled(true);
			const client = await daemonClient();
			pids.push(client.welcome.daemon.pid);
			harness.track(client.welcome.daemon.pid);
			const legacy = await connectToServer("legacy", LEGACY, { cwd: harness.dir });
			connections.push(legacy);
			const modern = await connectToServer("modern", MODERN, { cwd: harness.dir });
			connections.push(modern);

			const legacyOn = await call<LegacyServerState>(legacy, STATE_TOOL);
			const modernOn = await call<ModernServerState>(modern, "whoami");
			pids.push(legacyOn.pid, modernOn.pid);
			harness.track(legacyOn.pid, modernOn.pid);
			const { units } = await client.request({ op: "list", kind: MCP_MODULE_KIND });
			const daemonPids = units.flatMap(unit => unit.pids);
			expect({
				legacy: legacyOn,
				daemonHosted: daemonPids.includes(legacyOn.pid) && daemonPids.includes(modernOn.pid),
			}).toEqual({ legacy: { pid: legacyOn.pid, initializes: 1, calls: 1 }, daemonHosted: true });

			const slowStarted = Promise.withResolvers<void>();
			let slowSettled = false;
			const slow = call<{ done: boolean }>(
				modern,
				"slow",
				{ ms: SLOW_MS },
				{ onProgress: () => slowStarted.resolve() },
			);
			slow.then(
				() => {
					slowSettled = true;
				},
				() => {
					slowSettled = true;
				},
			);
			await slowStarted.promise;

			await Settings.loadReadOnly({ cwd: offProject });
			expect({ disabled: daemonDisabled(), slowRunning: !slowSettled }).toEqual({
				disabled: true,
				slowRunning: true,
			});

			const modernOff = await call<ModernServerState>(modern, "whoami");
			const legacyOff = await call<LegacyServerState>(legacy, STATE_TOOL);
			pids.push(legacyOff.pid, modernOff.pid);
			harness.track(legacyOff.pid, modernOff.pid);
			expect({
				legacy: {
					calls: legacyOff.calls,
					initializes: legacyOff.initializes,
					moved: legacyOff.pid !== legacyOn.pid,
				},
				modern: { calls: modernOff.calls, moved: modernOff.pid !== modernOn.pid },
				slow: await slow,
			}).toEqual({
				legacy: { calls: 1, initializes: 1, moved: true },
				modern: { calls: 1, moved: true },
				slow: { done: true },
			});
		} finally {
			for (const connection of connections) await disconnectServer(connection);
			shared.release();
			await disposeLocalMcpHost();
			await closeDaemonClient();
			for (const pid of pids) kill(pid);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	60_000,
);
