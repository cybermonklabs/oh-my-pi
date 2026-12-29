// Extension commands for the tester's RPC, ACP and terminal cases (INFRA-8609, OmpRepairsTester). Each command
// writes what it did, with the time, to ORT_EXT_LOG when that is set.
import { appendFileSync } from "node:fs";

export default function (pi: any) {
	const log = (what: string) => {
		const file = process.env.ORT_EXT_LOG;
		if (file) appendFileSync(file, `${JSON.stringify({ t: Date.now(), what })}\n`);
	};
	pi.registerCommand("ort-forever", {
		description: "A command that never ends (as Legion's start command)",
		handler: async () => {
			log("forever: start");
			await new Promise(() => {});
		},
	});
	pi.registerCommand("ort-wait", {
		description: "A command that waits N s (default 12), then ends",
		handler: async (args: string) => {
			log(`wait: start ${args}`);
			await Bun.sleep(Number(args || 12) * 1000);
			log("wait: end");
		},
	});
	pi.registerCommand("ort-send", {
		description: "Sends a user message (a turn starts), then ends",
		handler: async (args: string) => {
			log(`send: start ${args}`);
			pi.sendUserMessage(`PID:${args || "s1"} sent by the command`);
			log("send: end");
		},
	});
	pi.registerCommand("ort-send-forever", {
		description: "Sends a user message (a turn starts), then never ends",
		handler: async (args: string) => {
			log(`send-forever: start ${args}`);
			pi.sendUserMessage(`PID:${args || "s2"} sent by the command`);
			await new Promise(() => {});
		},
	});
	pi.registerCommand("ort-send-idle", {
		description: "Sends a user message, waits until the session is idle, then ends",
		handler: async (args: string, ctx: any) => {
			log(`send-idle: start ${args}`);
			pi.sendUserMessage(`PID:${args || "s3"} sent by the command`);
			await ctx.waitForIdle();
			log("send-idle: end");
		},
	});
	pi.registerCommand("ort-fail", {
		description: "Waits N s (default 3), then throws an error",
		handler: async (args: string) => {
			log(`fail: start ${args}`);
			await Bun.sleep(Number(args || 3) * 1000);
			log("fail: throw");
			throw new Error("ort-fail: the command fails on purpose");
		},
	});
	pi.registerCommand("ort-compact", {
		description: "Compacts the session (the arguments are the focus), then never ends",
		handler: async (args: string, ctx: any) => {
			log(`compact: start ${args}`);
			try {
				await ctx.compact(args || undefined);
				log("compact: end");
			} catch (error) {
				log(`compact: error ${String(error).slice(0, 300)}`);
			}
			await new Promise(() => {});
		},
	});
	pi.registerCommand("ort-new", {
		description: "Starts a new session, then never ends",
		handler: async (_args: string, ctx: any) => {
			log("new: start");
			try {
				log(`new: end ${JSON.stringify(await ctx.newSession())}`);
			} catch (error) {
				log(`new: error ${String(error).slice(0, 300)}`);
			}
			await new Promise(() => {});
		},
	});
	pi.registerCommand("ort-send-later", {
		description: "Waits S s, then sends a user message (a turn starts), then never ends; args: <s> <pid>",
		handler: async (args: string) => {
			const [s, pid] = (args || "3 l1").split(" ");
			log(`send-later: start ${args}`);
			await Bun.sleep(Number(s) * 1000);
			pi.sendUserMessage(`PID:${pid ?? "l1"} sent later by the command`);
			log("send-later: sent");
			await new Promise(() => {});
		},
	});
	pi.registerCommand("ort-reload", {
		description: "Reloads the session (ctx.reload), then runs N s more (default 8)",
		handler: async (args: string, ctx: any) => {
			log(`reload: start ${args}`);
			try {
				await ctx.reload();
				log("reload: reloaded");
			} catch (error) {
				log(`reload: error ${String(error).slice(0, 300)}`);
			}
			await Bun.sleep(Number(args || 8) * 1000);
			log("reload: end");
		},
	});
}
