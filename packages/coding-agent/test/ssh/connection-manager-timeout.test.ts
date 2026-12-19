/**
 * Regression for #4232: `runSshSync` / `runSshCaptureSync` sit on the
 * `ensureHostInfo` → `probeHostInfo` / `ensureConnection` path that runs before
 * `SshTool.execute` applies the user's command timeout. Previously they invoked
 * `ssh` through `$`ssh ${args}`.quiet().nothrow()` with no timeout and no
 * abort signal, so an unreachable host or wedged control-master hung forever.
 *
 * The contract now is: each helper is bounded by `timeoutMs`, aborts a stalled
 * child, and returns a failure result (`exitCode !== 0`, non-empty
 * `stderr`) instead of throwing or blocking.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as net from "node:net";
import { _sshHelpersForTests } from "../../src/ssh/connection-manager";

const { runSshSync, runSshCaptureSync } = _sshHelpersForTests;

// A wedged host on loopback: it accepts the connection and never sends the SSH banner, so `ssh`
// waits until the helper's bound stops it. The host used to be the name `unreachable`, which `ssh`
// asked DNS for and gave up on at once, so the bound never ran (and the lookup left the machine).
// `-F /dev/null` keeps the developer's ssh_config out of the run.
let server: net.Server;
let sshArgs: string[];
const sockets = new Set<net.Socket>();

beforeAll(async () => {
	server = net.createServer(socket => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("wedged host did not bind");
	sshArgs = ["-F", "/dev/null", "-o", "BatchMode=yes", "-p", String(address.port), "127.0.0.1", "true"];
});

afterAll(() => {
	for (const socket of sockets) socket.destroy();
	server.close();
});

describe("SSH pre-command helpers bound their own runtime (#4232)", () => {
	it("runSshSync returns a failure result within the timeout on a wedged host", async () => {
		const timeoutMs = 200;
		const started = Date.now();
		const result = await runSshSync(sshArgs, timeoutMs);
		const elapsed = Date.now() - started;

		// The helper's bound ended the run, not an early failure of `ssh` itself.
		expect(elapsed).toBeGreaterThanOrEqual(timeoutMs);
		expect(elapsed).toBeLessThan(5_000);
		// timeout → aborted child, so exit code is null (aborted) or non-zero.
		expect(result.exitCode).not.toBe(0);
	}, 10_000);

	it("runSshCaptureSync returns a failure result within the timeout on a wedged host", async () => {
		const timeoutMs = 200;
		const started = Date.now();
		const result = await runSshCaptureSync(sshArgs, timeoutMs);
		const elapsed = Date.now() - started;

		expect(elapsed).toBeGreaterThanOrEqual(timeoutMs);
		expect(elapsed).toBeLessThan(5_000);
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout).toBe("");
	}, 10_000);
});
