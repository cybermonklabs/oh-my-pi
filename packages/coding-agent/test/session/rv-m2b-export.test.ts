/**
 * The scoped index: `omp --export <session.jsonl>` on SQL storage, as main.ts runs it:
 * the configured store installed as the default with nothing else loaded, then `exportFromFile`. SQLite file,
 * no server.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { exportFromFile } from "@oh-my-pi/pi-coding-agent/export/html";
import {
	defaultSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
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

describe("scoped index: omp --export on SQL storage", () => {
	let dir: TempDir;
	let previous: SessionStorage;
	const clients: SQL[] = [];
	beforeEach(() => {
		dir = TempDir.createSync("@omp-rv-m2b-export-");
		previous = defaultSessionStorage();
	});
	afterEach(async () => {
		setDefaultSessionStorage(previous);
		for (const client of clients.splice(0)) await client.end().catch(() => {});
		dir.removeSync();
	});

	it("exports a stored session and its subagent transcript", async () => {
		const db = dir.join("sessions.db");
		const cwd = dir.join("project");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionDir = path.resolve("/sessions/--project--");
		const file = path.join(sessionDir, `2026-12-05T00-00-00-001Z_${X}.jsonl`);
		const child = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
		const writerClient = openTestSqlClient(`sqlite://${db}`);
		clients.push(writerClient);
		const writer = await SqlSessionStorage.create({ client: writerClient });
		await writer.writeText(file, sessionText(X, cwd, "parentmarker"));
		await writer.writeText(child, sessionText(W, cwd, "childmarker"));
		await writer.drain();

		// What main.ts's --export branch installs: the configured store, nothing else loaded.
		const client = openTestSqlClient(`sqlite://${db}`);
		clients.push(client);
		setDefaultSessionStorage(await SqlSessionStorage.create({ client }));
		const out = dir.join("out.html");
		let error: unknown;
		let result: string | undefined;
		try {
			result = await exportFromFile(file, out);
		} catch (caught) {
			error = caught;
		}
		console.log(
			"EXPORT",
			JSON.stringify({ result, error: error ? String(error) : null, exists: fs.existsSync(out) }),
		);
		expect(error).toBeUndefined();
		expect(result).toBe(out);
		const html = await Bun.file(out).text();
		const encoded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/)?.[1];
		const data = JSON.parse(Buffer.from(encoded ?? "", "base64").toString("utf8")) as {
			subSessions: { Worker: unknown };
		};
		expect(JSON.stringify(data.subSessions.Worker)).toContain("childmarker reply");
	});
});
