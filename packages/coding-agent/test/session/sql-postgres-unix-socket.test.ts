/**
 * The SQL session store opens a PostgreSQL connection URL whose `path` names the server's unix socket file by that
 * socket, as Bun's SQL, its client before postgres.js, did. postgres.js knows no `path` in a URL: given the URL as
 * written, it connects by TCP to localhost:5432 and sends `path` to the server as a startup parameter, which a server
 * refuses (`unsupported startup parameter: path`, 08P01). A fake server on a unix socket keeps each connection's
 * startup parameters. No database is needed.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Answer, fakePostgres } from "../helpers/fake-postgres";

function answers(_query: string): Answer {
	return { tag: "SELECT 1", status: "I" };
}

describe("the SQL session store's PostgreSQL client, with a unix socket in the URL's path", () => {
	const cleanup: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	it("opens the socket file `path` names, sends no `path` startup parameter, and keeps the URL's other parameters", async () => {
		const dir = TempDir.createSync("@omp-pg-socket-");
		cleanup.push(() => dir.removeSync());
		const socket = dir.join(".s.PGSQL.5432");
		const fake = fakePostgres(answers, { unix: socket });
		cleanup.push(() => fake.stop());
		const url = `postgres://fake@localhost/fake?path=${socket}&application_name=omp-socket-test&sslmode=disable`;
		const client = new PostgresStoreClient(url, { max: 1, idleTimeoutSeconds: 60 });
		cleanup.push(() => client.end());
		await client.unsafe("SELECT 1");
		const connections = fake.connections.map(({ startup, messages }) => ({
			sentPath: Object.hasOwn(startup, "path"),
			user: startup.user,
			database: startup.database,
			applicationName: startup.application_name,
			messages: [...messages],
		}));
		expect({ connections, tls: client.tls() }).toEqual({
			connections: [
				{
					sentPath: false,
					user: "fake",
					database: "fake",
					applicationName: "omp-socket-test",
					messages: ["Q SELECT 1"],
				},
			],
			tls: "none",
		});
	});
});
