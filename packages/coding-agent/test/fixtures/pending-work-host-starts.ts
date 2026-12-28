import { scheduler } from "node:timers/promises";
import { executeShell } from "@oh-my-pi/pi-natives";
import type { TempDir } from "@oh-my-pi/pi-utils";

interface Started {
	ready?: Promise<unknown>;
	settled: Promise<unknown>;
	stop(): unknown;
}

function heldCallback(schedule: (callback: () => Promise<void>) => Timer): Started {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const settled = Promise.withResolvers<void>();
	const timer = schedule(async () => {
		entered.resolve();
		await release.promise;
		settled.resolve();
	});
	return {
		ready: entered.promise,
		settled: settled.promise,
		stop: () => {
			clearTimeout(timer);
			release.resolve();
		},
	};
}

function heldTimeout(schedule: (callback: () => void, delay: number) => Timer, clear: (id: number) => void): Started {
	const done = Promise.withResolvers<void>();
	const timer = schedule(() => done.reject(new Error("Timer fired before cancellation")), 60_000);
	timer.unref();
	return {
		settled: done.promise,
		stop: () => {
			clear(Number(timer));
			done.resolve();
		},
	};
}

function heldBody() {
	const controller = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
	const body = new ReadableStream<Uint8Array>({ start: ctl => controller.resolve(ctl) });
	return {
		body,
		finish: async () => {
			const ctl = await controller.promise;
			ctl.enqueue(new TextEncoder().encode('{"done":true}'));
			ctl.close();
		},
	};
}

function heldShell(dir: TempDir, explicitRun: boolean): Started {
	const release = dir.join("release-shell");
	const shell = Bun.$`bash -c 'while [[ ! -f "$1" ]]; do sleep 0.02; done; printf settled' bash ${release}`.quiet();
	const settled = Promise.prototype.then.call(shell, (output: Awaited<typeof shell>) => {
		if (output.stdout.toString() !== "settled") throw new Error(`Unexpected Bun shell output ${output.stdout}`);
	});
	if (explicitRun) Reflect.apply(Reflect.get(shell, "run"), shell, []);
	else
		void shell.then(
			() => undefined,
			() => undefined,
		);
	return { settled, stop: () => Bun.write(release, "") };
}

export const starts = {
	setTimeout: { reading: "deadline", start: () => heldTimeout(setTimeout, clearTimeout) },
	setInterval: { reading: "deadline", start: () => heldTimeout(setInterval, clearInterval) },
	setImmediate: { reading: "busy", start: () => heldCallback(setImmediate) },
	queueMicrotask: {
		reading: "busy",
		start: () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const settled = Promise.withResolvers<void>();
			queueMicrotask(async () => {
				entered.resolve();
				await release.promise;
				settled.resolve();
			});
			return { ready: entered.promise, settled: settled.promise, stop: release.resolve };
		},
	},
	"Bun.cron": {
		reading: "busy",
		start: () => {
			const stopped = Promise.withResolvers<void>();
			const job = Bun.cron("@yearly", () => {}).unref();
			return {
				settled: stopped.promise,
				stop: () => {
					job[Symbol.dispose]();
					stopped.resolve();
				},
			};
		},
	},
	"scheduler.wait": {
		reading: "deadline",
		start: () => {
			const abort = new AbortController();
			const settled = scheduler.wait(60_000, { signal: abort.signal }).catch(error => {
				if (error.name !== "AbortError") throw error;
			});
			return { settled, stop: () => abort.abort() };
		},
	},
	"Bun.sleep": { reading: "deadline", start: () => ({ settled: Bun.sleep(1_500), stop() {} }) },
	fetch: {
		reading: "busy",
		start: () => {
			const release = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch() {
					entered.resolve();
					await release.promise;
					return new Response(null, { status: 204 });
				},
			});
			const settled = fetch(server.url);
			void settled.finally(() => server.stop(true));
			return { ready: entered.promise, settled, stop: release.resolve };
		},
	},
	"Response.json": {
		reading: "busy",
		start: () => {
			const { body, finish } = heldBody();
			return { settled: new Response(body).json(), stop: finish };
		},
	},
	"Response.text": {
		reading: "busy",
		start: () => {
			const { body, finish } = heldBody();
			return { settled: new Response(body).text(), stop: finish };
		},
	},
	"Response.arrayBuffer": {
		reading: "busy",
		start: () => {
			const { body, finish } = heldBody();
			return { settled: new Response(body).arrayBuffer(), stop: finish };
		},
	},
	"Bun.spawn": {
		reading: "job",
		start: () => {
			const proc = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
				stdin: "pipe",
				stdout: "ignore",
			});
			return { settled: proc.exited, stop: () => proc.stdin.end() };
		},
	},
	"Bun.write": {
		reading: "busy",
		start: (dir: TempDir) => {
			const { body, finish } = heldBody();
			return { settled: Bun.write(dir.join("output"), body), stop: finish };
		},
	},
	"Bun.$.ShellPromise.then": { reading: "job", start: (dir: TempDir) => heldShell(dir, false) },
	"Bun.$.ShellPromise.run": { reading: "job", start: (dir: TempDir) => heldShell(dir, true) },
	WebSocket: {
		reading: "busy",
		start: () => {
			const release = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const done = Promise.withResolvers<void>();
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request, server) {
					entered.resolve();
					await release.promise;
					if (server.upgrade(request)) return;
					return new Response("Upgrade failed", { status: 500 });
				},
				websocket: { message() {} },
			});
			const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
			socket.addEventListener("open", () => socket.close(), { once: true });
			socket.addEventListener("error", event => done.reject(event), { once: true });
			socket.addEventListener("close", () => done.resolve(), { once: true });
			const settled = done.promise.finally(() => server.stop(true));
			return { ready: entered.promise, settled, stop: release.resolve };
		},
	},
	Worker: {
		reading: "job",
		start: () => {
			const done = Promise.withResolvers<void>();
			const worker = new Worker(`data:text/javascript,${encodeURIComponent("self.onmessage = () => {}")}`);
			worker.addEventListener("close", () => done.resolve(), { once: true });
			worker.addEventListener("error", event => done.reject(event), { once: true });
			return { settled: done.promise, stop: () => worker.terminate() };
		},
	},
	"pi-natives": {
		reading: "busy",
		start: (dir: TempDir) => {
			const settled = executeShell({
				command: 'while [[ ! -f "$RELEASE" ]]; do sleep 0.02; done',
				cwd: dir.path(),
				env: { RELEASE: dir.join("release") },
				timeoutMs: 20_000,
			}).then(result => {
				if (result.exitCode !== 0) throw new Error(`Native shell exited ${result.exitCode}`);
			});
			return { settled, stop: () => Bun.write(dir.join("release"), "") };
		},
	},
} satisfies Record<string, { reading: "deadline" | "busy" | "job"; start(dir: TempDir): Started }>;
