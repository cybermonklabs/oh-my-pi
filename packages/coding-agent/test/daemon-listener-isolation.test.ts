import { expect, test } from "bun:test";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { daemonBuildId } from "../src/daemon/build";
import { daemonClient, probeDaemon } from "../src/daemon/client";
import { daemonEndpoint } from "../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonUnitEvent } from "../src/daemon/protocol";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

const welcome = {
	v: DAEMON_PROTOCOL_VERSION,
	daemon: { pid: process.pid, startedAt: 1, build: daemonBuildId() },
	caps: {},
};

test("daemon socket preserves later events, concurrent replies, genuine close and reconnect observers", async () => {
	await using harness = await IsolatedDaemon.create();
	const sockets = new Set<IpcConnection>();
	let requests = 0;
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, socket => {
		sockets.add(socket);
		let greeted = false;
		socket.start(
			line => {
				if (!greeted) {
					greeted = true;
					socket.send(JSON.stringify(welcome));
					return;
				}
				const { id, op } = JSON.parse(line) as { id: string; op: string };
				if (op === "ping") {
					requests++;
					if (requests === 3) {
						socket.destroy();
						return;
					}
					socket.send(JSON.stringify({ ev: "unit", unit: { id: `unit-${requests}` } }));
				}
				socket.send(JSON.stringify({ id, ok: true, result: { pid: process.pid, build: welcome.daemon.build } }));
			},
			() => sockets.delete(socket),
		);
	});
	try {
		const link = await daemonClient();
		const events: string[] = [];
		const reconnected = Promise.withResolvers<void>();
		link.onUnit((event: DaemonUnitEvent) => {
			if (event.unit.id === "unit-1") return Promise.reject(new Error("daemon unit observer sentinel"));
		});
		link.onUnit(event => events.push(event.unit.id));
		link.onReconnect(() => Promise.reject(new Error("daemon reconnect observer sentinel")));
		link.onReconnect(reconnected.resolve);
		const first = link.request({ op: "ping" });
		const second = link.request({ op: "ping" });
		for (const reply of await Promise.all([first, second])) expect(reply.pid).toBe(process.pid);
		expect(events).toEqual(["unit-1", "unit-2"]);
		await expect(link.request({ op: "ping" })).rejects.toThrow("Daemon connection closed");
		await expect(link.request({ op: "ping" })).resolves.toMatchObject({ pid: process.pid });
		await reconnected.promise;
		expect(events).toEqual(["unit-1", "unit-2", "unit-4"]);
	} finally {
		for (const socket of sockets) socket.destroy();
		server.close();
	}
});

test("probing an unavailable daemon does not start it", async () => {
	await using harness = await IsolatedDaemon.create();
	const first = probeDaemon();
	const second = probeDaemon();
	expect(await Promise.all([first, second])).toEqual([undefined, undefined]);
});
