import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

it("stays busy if the local daemon ledger cannot be read and clears the reason when it is readable", async () => {
	await using kit = new LeanSessionKit("@pi-unreadable-ledger-", { keys: ["openai"] });
	const previousDir = process.env[DAEMON_DIR_ENV];
	const previousTcp = process.env[DAEMON_TCP_ENV];
	process.env[DAEMON_DIR_ENV] = kit.dir.path();
	delete process.env[DAEMON_TCP_ENV];
	try {
		const session = await kit.start({ settings: Settings.isolated({ "launch.enabled": false }) });
		const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };
		expect(session.pendingWork()).toEqual(idle);
		const db = kit.dir.join("daemon.db");
		await Bun.write(db, "This is not a SQLite database.");
		const unreadable = session.pendingWork();
		expect(unreadable).toEqual({
			...idle,
			turnRunning: true,
			unknown: [expect.stringMatching(/^daemon state unreadable:/)],
		});
		fs.unlinkSync(db);
		expect(session.pendingWork()).toEqual(idle);
	} finally {
		if (previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
		else process.env[DAEMON_DIR_ENV] = previousDir;
		if (previousTcp !== undefined) process.env[DAEMON_TCP_ENV] = previousTcp;
	}
});
