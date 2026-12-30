/**
 * The scoped index: the step of `omp --export <session.jsonl>` that collects the subagent
 * transcripts (`exportFromFile` opens the session, then `collectSubSessions`), on a SQL store as main.ts's
 * --export branch installs it: nothing loaded but what the open loads. SQLite file, no server (the export viewer
 * asset is not built in a source tree, so the HTML write itself is not run).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { openTestSqlClient } from "../helpers/sql-session-storage";

const X = "01a1f800-0000-7000-8000-0000000000a1";
const W = "02b2e900-0000-7000-8000-0000000000c3";

function sessionText(id: string, cwd: string, marker: string): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp },
		{
			type: "message",
			id: `${marker}u`,
			parentId: null,
			timestamp,
			message: { role: "user", content: marker, timestamp: 1 },
		},
		{
			type: "message",
			id: `${marker}a`,
			parentId: `${marker}u`,
			timestamp,
			message: { role: "assistant", content: [{ type: "text", text: `${marker} reply` }], timestamp: 2 },
		},
	];
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

describe("scoped index: the subagent step of omp --export on SQL storage", () => {
	let dir: TempDir;
	const clients: SQL[] = [];
	beforeEach(() => {
		dir = TempDir.createSync("@omp-rv-m2b-export2-");
	});
	afterEach(async () => {
		for (const client of clients.splice(0)) await client.end().catch(() => {});
		dir.removeSync();
	});

	it("collects the subagent transcript of a session opened by its path", async () => {
		const db = dir.join("sessions.db");
		const cwd = dir.join("project");
		fs.mkdirSync(cwd, { recursive: true });
		const file = path.join(path.resolve("/sessions/--project--"), `2026-12-05T00-00-00-001Z_${X}.jsonl`);
		const child = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
		const writerClient = openTestSqlClient(`sqlite://${db}`);
		clients.push(writerClient);
		const writer = await SqlSessionStorage.create({ client: writerClient });
		await writer.writeText(file, sessionText(X, cwd, "parentmarker"));
		await writer.writeText(child, sessionText(W, cwd, "childmarker"));
		await writer.drain();

		const client = openTestSqlClient(`sqlite://${db}`);
		clients.push(client);
		const storage = await SqlSessionStorage.create({ client });
		// exportFromFile's two steps.
		const sm = await SessionManager.open(file, undefined, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		let error: unknown;
		let keys: string[] = [];
		try {
			keys = Object.keys(
				await collectSubSessions(sm.getSessionFile() ?? file, {
					includeAdvisors: true,
					includeCompressed: true,
					storage,
				}),
			);
		} catch (caught) {
			error = caught;
		}
		await sm.close().catch(() => {});
		console.log("EXPORT2", JSON.stringify({ keys, error: error ? String(error) : null }));
		expect(error).toBeUndefined();
		expect(keys).toEqual(["Worker"]);
	});
});
