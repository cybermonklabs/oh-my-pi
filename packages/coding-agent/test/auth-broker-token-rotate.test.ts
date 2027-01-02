import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { AuthStorage as BrokerAuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AUTH_BROKER_BEARER_REJECTED_HEADER,
	type AuthBrokerServerHandle,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { TempDir } from "@oh-my-pi/pi-utils";

const CLIENT_BEARER = "rotate-refusal-client-bearer";
const ACTIVE_BEARER = "rotate-refusal-active-bearer";
const OTHER_BEARER = "rotate-refusal-other-client-bearer";

const digest = (token: string): string => Bun.SHA256.hash(token, "hex");

describe("auth-broker token --rotate with a client file or digest file it cannot rotate from", () => {
	let tempDir: TempDir;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-auth-broker-token-rotate-");
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		tempDir.removeSync();
	});

	/** A broker that reads `digestsFile`, with one stored key, stopped after the test. */
	async function startBroker(digestsFile: string): Promise<AuthBrokerServerHandle> {
		const store = await SqliteAuthCredentialStore.open(tempDir.join("broker.db"));
		await store.saveApiKey("rotate-refusal-provider", "provider-key");
		const storage = new BrokerAuthStorage(store);
		await storage.credentials.reload();
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: digestsFile,
			disableRefresher: true,
		});
		cleanups.push(async () => {
			await broker.close();
			storage.close();
			store.close();
		});
		return broker;
	}

	/** The broker's answer to a snapshot request with `token`: its status, and whether it marked the bearer rejected. */
	async function answer(broker: AuthBrokerServerHandle, token: string): Promise<string> {
		const response = await fetch(`${broker.url}/v1/snapshot`, { headers: { Authorization: `Bearer ${token}` } });
		await response.body?.cancel();
		return `${response.status}${response.headers.get(AUTH_BROKER_BEARER_REJECTED_HEADER) === "1" ? " rejected" : ""}`;
	}

	/** Runs `token --rotate` and returns the error it stops with. */
	async function rotateError(digestsFile: string, clientFile: string): Promise<Error> {
		try {
			await runAuthBrokerCommand({
				action: "token",
				flags: { rotate: true, bearerDigestsFile: digestsFile, clientFile, json: true },
			});
		} catch (error) {
			if (error instanceof Error) return error;
			throw error;
		}
		throw new Error("token --rotate succeeded");
	}

	it("refuses a stale client file and leaves the digest file, the client file and the active bearer as they were", async () => {
		const digestsFile = tempDir.join("bearer-digests");
		const clientFile = tempDir.join("client.json");
		await fs.writeFile(digestsFile, `${digest(ACTIVE_BEARER)}\n`, { mode: 0o640 });
		const broker = await startBroker(digestsFile);
		await fs.writeFile(clientFile, JSON.stringify({ url: broker.url, token: CLIENT_BEARER }), { mode: 0o600 });
		const digestsBefore = await fs.readFile(digestsFile);
		const clientBefore = await fs.readFile(clientFile);

		const error = await rotateError(digestsFile, clientFile);

		expect(error.message).toContain(`The bearer in ${clientFile} is not listed in ${digestsFile}`);
		expect(error.message).toContain("no file changed");
		expect(Bun.inspect(error)).not.toContain(CLIENT_BEARER);
		expect(await fs.readFile(digestsFile)).toEqual(digestsBefore);
		expect((await fs.stat(digestsFile)).mode & 0o777).toBe(0o640);
		expect(await fs.readFile(clientFile)).toEqual(clientBefore);
		expect([await answer(broker, ACTIVE_BEARER), await answer(broker, CLIENT_BEARER)]).toEqual([
			"200",
			"401 rejected",
		]);
	});

	it("refuses a digest file that already lists two bearers and keeps the other client's bearer accepted", async () => {
		const digestsFile = tempDir.join("bearer-digests");
		const clientFile = tempDir.join("client.json");
		await fs.writeFile(digestsFile, `${digest(CLIENT_BEARER)}\n${digest(OTHER_BEARER)}\n`, { mode: 0o640 });
		const broker = await startBroker(digestsFile);
		await fs.writeFile(clientFile, JSON.stringify({ url: broker.url, token: CLIENT_BEARER }), { mode: 0o600 });
		const digestsBefore = await fs.readFile(digestsFile);
		const clientBefore = await fs.readFile(clientFile);

		const error = await rotateError(digestsFile, clientFile);

		expect(error.message).toContain(`${digestsFile} already lists two bearers`);
		expect(error.message).toContain(`remove line 2, which is not the bearer in ${clientFile}`);
		expect(error.message).toContain("no file changed");
		expect(await fs.readFile(digestsFile)).toEqual(digestsBefore);
		expect(await fs.readFile(clientFile)).toEqual(clientBefore);
		expect([await answer(broker, CLIENT_BEARER), await answer(broker, OTHER_BEARER)]).toEqual(["200", "200"]);
	});
});
