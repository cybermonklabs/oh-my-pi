// An omp process of its own that starts supervised services in a project, the way a session's
// `bash` call does, with /bin/sh as its shell, prints `{"<name>":<pid>,…}` once they are ready,
// then stays up until its stdin closes or it is killed. Its environment is its session's: the test
// sets OMP_SESSION_ID in it.
// argv: <projectDir> <JSON array of { name, command, pty, ready }>
import { Settings } from "../../src/config/settings";
import { closeDaemonClients } from "../../src/launch/client";
import { listServices, startService } from "../../src/launch/services";
import type { ToolSession } from "../../src/tools";

interface Wanted {
	name: string;
	command: string;
	pty: boolean;
	ready: string;
}

const [projectDir, specs] = process.argv.slice(2);
const wanted: Wanted[] = JSON.parse(specs);
const session: ToolSession = {
	cwd: projectDir,
	hasUI: false,
	settings: Settings.isolated({ shellPath: "/bin/sh" }),
	getSessionFile: () => null,
	getSessionSpawns: () => "*",
};
for (const service of wanted) {
	await startService(session, {
		name: service.name,
		command: service.command,
		pty: service.pty,
		ready: { log: service.ready, timeout: 20 },
	});
}
const pids: Record<string, number | undefined> = {};
for (const daemon of await listServices(session)) pids[daemon.name] = daemon.pid;
process.stdout.write(`${JSON.stringify(pids)}\n`);
for await (const _ of Bun.stdin.stream()) {
	// Held open by the test; its close ends this process.
}
await closeDaemonClients();
process.exit(0);
