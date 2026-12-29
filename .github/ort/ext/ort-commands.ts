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
}
