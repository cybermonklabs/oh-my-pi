import { probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { seedServiceBoard } from "@oh-my-pi/pi-coding-agent/launch/services";
import { readActorWork } from "@oh-my-pi/pi-coding-agent/session/actor-work";
import { until } from "./daemon-proc-harness";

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
	case "watch": {
		seedServiceBoard();
		const board = await until(() => {
			const work = readActorWork();
			return work.busy ? undefined : work;
		}, "the service board to finish listing");
		process.stdout.write(`ready:${board.backgroundJobs}\n`);
		break;
	}
	default:
		throw new Error("Expected list or watch");
}
