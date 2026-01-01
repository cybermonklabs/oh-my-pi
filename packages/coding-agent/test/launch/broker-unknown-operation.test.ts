import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createDaemonBrokerClient, DaemonBrokerRejectedError } from "../../src/launch/client";
import type { DaemonOperation } from "../../src/launch/protocol";
import { expectOwnBroker, startBroker } from "./helpers";

describe("broker unknown operations", () => {
	it("rejects an operation it cannot parse on the caller's request instead of stranding it until the client timeout", async () => {
		using tempDir = TempDir.createSync("@omp-launch-unknown-op-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);

		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
		const previousTitle = process.title;
		// Listening before the first request: a client that finds no endpoint starts a detached broker process of its
		// own, which takes the scope and outlives the test.
		const broker = await startBroker(client, projectDir, runtimeDir);
		try {
			// After `omp update`, a newer client can reach a broker that predates one of its operations.
			// A rejection without the request id leaves the call pending until the connection closes
			// or the client's 30 s timeout fires, instead of surfacing the broker's error.
			const fromNewerClient = { op: "from-a-newer-omp" } as unknown as DaemonOperation;
			const error = await client.request(fromNewerClient).then(
				() => undefined,
				(rejection: unknown) => rejection,
			);
			expect(error).toBeInstanceOf(DaemonBrokerRejectedError);
			expect((error as Error).message).toBe("Unknown daemon operation: from-a-newer-omp");

			// The rejection is scoped to that request; the connection keeps serving known operations.
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			await expectOwnBroker(runtimeDir);
		} finally {
			await client.request({ op: "shutdown" }).catch(() => undefined);
			client.close();
			await broker.finished;
			process.title = previousTitle;
		}
	}, 10_000);
});
