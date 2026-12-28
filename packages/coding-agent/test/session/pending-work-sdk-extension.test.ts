import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { until } from "../fixtures/daemon-proc-harness";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

it("reports work until a running deferred extension factory registers its command", async () => {
	await using kit = new LeanSessionKit("@pi-pending-extension-", { keys: ["openai"] });
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			entered.resolve();
			await release.promise;
			return new Response(null, { status: 204 });
		},
	});
	try {
		const extension = kit.dir.join("deferred.ts");
		await Bun.write(
			extension,
			`export default async function (pi) {
			await fetch(${JSON.stringify(server.url.href)});
			pi.registerCommand("deferred-probe", { description: "Probe", handler: async () => {} });
		}`,
		);
		const session = await kit.start({
			hasUI: true,
			settings: Settings.isolated({ "launch.enabled": false }),
			disableExtensionDiscovery: undefined,
			deferredExtensionPaths: [{ path: extension, scope: "explicit" }],
			preloadedCustomToolPaths: [],
			extensions: [
				pi => {
					pi.on("session_start", () => {});
				},
			],
		});
		const ctx = session.extensionRunner?.createContext();
		if (!ctx) throw new Error("Expected a bound extension context");
		await until(() => (ctx.pendingWork().turnRunning ? undefined : true), "initial service probe");
		expect(ctx.pendingWork()).toEqual(idle);
		const loading = session.loadDeferredExtensions();
		await entered.promise;
		const during = ctx.pendingWork();
		release.resolve();
		await loading;
		expect(session.extensionRunner?.getRegisteredCommands().map(command => command.name)).toContain("deferred-probe");
		expect(ctx.pendingWork()).toEqual(idle);
		expect(during).not.toEqual(idle);
	} finally {
		release.resolve();
		server.stop(true);
	}
}, 60_000);
