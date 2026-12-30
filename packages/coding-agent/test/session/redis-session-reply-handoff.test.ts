/**
 * Bun's RedisClient (1.4.5) settles every reply of one socket read in one loop and runs each reply's promise
 * reactions before it settles the next. Store code that ran in those reactions lost the next reply of the read, so
 * the store takes each reply from a macrotask of its own. A client double stands in for that loop here: it settles
 * one reply and drains the microtasks after it, as the loop does, and the store must not have gone on by then.
 */
import { expect, it } from "bun:test";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";

/** A client whose replies the case settles itself, recording each command (a script by its first line). */
function heldReplies() {
	const sent: string[] = [];
	const replies: PromiseWithResolvers<unknown>[] = [];
	const hold = <T>(name: string): Promise<T> => {
		sent.push(name);
		const reply = Promise.withResolvers<unknown>();
		replies.push(reply);
		return reply.promise as Promise<T>;
	};
	const unused = (): never => {
		throw new Error("not used by these cases");
	};
	const client: RedisSessionStorageClient = {
		send: (command, args) => hold(command === "EVAL" ? args[0].split("\n")[0] : command),
		scan: () => hold("scan"),
		get: unused,
		getrange: unused,
		strlen: unused,
		set: unused,
		append: unused,
		hgetall: unused,
	};
	return { client, sent, replies };
}

/** The microtasks a read loop drains after the reactions of one reply, with room to spare. */
async function drainMicrotasks(): Promise<void> {
	for (let turn = 0; turn < 50; turn++) await Promise.resolve();
}

it("goes on after a reply only from a macrotask of its own, not among the reactions the reply settles", async () => {
	const { client, sent, replies } = heldReplies();
	const enabling = RedisSessionStorage.enablePathIndex({ client, prefix: "omp-reply-handoff:" });
	expect(sent).toEqual(["-- OMP_ENABLE_INDEX"]);

	replies[0].resolve("filling:token");
	await drainMicrotasks();
	expect(sent).toEqual(["-- OMP_ENABLE_INDEX"]);
	await new Promise(resolve => setImmediate(resolve));
	expect(sent).toEqual(["-- OMP_ENABLE_INDEX", "scan"]);

	replies[1].resolve(["0", []]);
	await drainMicrotasks();
	expect(sent).toHaveLength(2);
	await new Promise(resolve => setImmediate(resolve));
	expect(sent).toEqual(["-- OMP_ENABLE_INDEX", "scan", "-- OMP_FINISH_INDEX"]);

	replies[2].resolve(1);
	await enabling;
});

it("hands on a refused command the same way: the store sees the error only from a macrotask of its own", async () => {
	const { client, replies } = heldReplies();
	let failed: unknown;
	const disabling = RedisSessionStorage.disablePathIndex({ client, prefix: "omp-reply-handoff:" }).catch(error => {
		failed = error;
	});

	replies[0].reject(new Error("NOPERM this user has no permissions to run the 'eval' command"));
	await drainMicrotasks();
	expect(failed).toBeUndefined();
	await new Promise(resolve => setImmediate(resolve));
	await disabling;
	expect((failed as Error).message).toContain("NOPERM");
});
