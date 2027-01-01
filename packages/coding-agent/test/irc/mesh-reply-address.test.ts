/**
 * Two omp instances on one daemon's agent mesh, each a child process (test/fixtures/mesh-peer.ts): what an automatic
 * answer to a message from another instance reaches.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { Subprocess } from "bun";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

const FIXTURE = path.join(import.meta.dir, "../fixtures/mesh-peer.ts");
/** Two bun processes that load the agent stack take seconds to start on a busy machine. */
const PEER_MS = 60_000;

interface Peer {
	pid: number;
	ask(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
	proc: Subprocess<"pipe", "pipe", "inherit">;
}

async function startPeer(): Promise<Peer> {
	const proc = Bun.spawn(["bun", FIXTURE], {
		cwd: path.join(import.meta.dir, "../.."),
		env: { ...process.env },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	const waiting = new Map<number, (reply: Record<string, unknown>) => void>();
	const up = Promise.withResolvers<number>();
	void (async () => {
		let buffer = "";
		for await (const chunk of proc.stdout) {
			buffer += new TextDecoder().decode(chunk);
			for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + 1);
				if (!line.startsWith("{")) continue;
				const reply = JSON.parse(line) as Record<string, unknown>;
				if (typeof reply.up === "number") up.resolve(reply.up);
				else waiting.get(reply.n as number)?.(reply);
			}
		}
		up.reject(new Error("mesh peer exited before it was up"));
	})();
	let next = 0;
	const ask = (op: string, args: Record<string, unknown> = {}) => {
		const n = ++next;
		const reply = Promise.withResolvers<Record<string, unknown>>();
		waiting.set(n, reply.resolve);
		proc.stdin.write(`${JSON.stringify({ n, op, ...args })}\n`);
		proc.stdin.flush();
		return reply.promise.then(answer => {
			if (answer.ok !== true) throw new Error(`${op}: ${String(answer.error)}`);
			return answer;
		});
	};
	return { pid: await up.promise, ask, proc };
}

describe("agent mesh between two instances", () => {
	let daemon: IsolatedDaemon;
	let asker: Peer;
	let answerer: Peer;

	beforeEach(async () => {
		daemon = await IsolatedDaemon.running();
		[asker, answerer] = await Promise.all([startPeer(), startPeer()]);
		await Promise.all([
			asker.ask("await-peer", { pid: answerer.pid }),
			answerer.ask("await-peer", { pid: asker.pid }),
		]);
	}, PEER_MS);

	afterEach(async () => {
		for (const peer of [asker, answerer]) peer?.proc.kill();
		await Promise.all([asker, answerer].map(peer => peer?.proc.exited));
		await daemon.dispose();
	}, PEER_MS);

	const toAnswerer = () => `${answerer.pid}/Peer`;

	it(
		"answers the agent that asked, once, marked as an answer to its message",
		async () => {
			await asker.ask("recorder", { id: "Asker" });
			await answerer.ask("idle", { id: "Peer", hold: true });
			const sent = await asker.ask("send", { from: "Asker", to: toAnswerer(), body: "status?" });
			expect((sent.receipt as { outcome: string }).outcome).toBe("woken");
			await answerer.ask("run-held", { id: "Peer" });
			const { taken } = await asker.ask("await-taken", { id: "Asker", count: 1 });
			const { meshIds } = await asker.ask("state");
			expect(taken).toEqual([
				{ from: toAnswerer(), body: "Not for me.", replyTo: (meshIds as string[])[0], wakeRelay: true },
			]);
			// The answer names the asker's id of its message, not the answerer's.
			expect(meshIds).toEqual([expect.any(String)]);
		},
		PEER_MS,
	);

	it(
		"gives an answer to no agent that took the asker's id since it asked",
		async () => {
			await asker.ask("recorder", { id: "Asker" });
			await answerer.ask("idle", { id: "Peer", hold: true });
			await asker.ask("send", { from: "Asker", to: toAnswerer(), body: "status?" });
			await asker.ask("replace", { id: "Asker" });
			await answerer.ask("run-held", { id: "Peer" });
			const { sends } = await answerer.ask("state");
			expect(sends).toContainEqual({ from: "Peer", to: `${asker.pid}/Asker`, body: "Not for me." });
			const { taken } = await asker.ask("state");
			expect(taken).toEqual({});
		},
		PEER_MS,
	);

	it(
		"does not answer an answer from another instance",
		async () => {
			await asker.ask("idle", { id: "Asker", hold: true });
			await answerer.ask("idle", { id: "Peer", hold: true });
			await asker.ask("send", { from: "Asker", to: toAnswerer(), body: "status?" });
			await answerer.ask("run-held", { id: "Peer" });
			await asker.ask("await-taken", { id: "Asker", count: 1 });
			await asker.ask("run-held", { id: "Asker" });
			const { sends } = await asker.ask("state");
			expect(sends).toEqual([{ from: "Asker", to: toAnswerer(), body: "status?" }]);
		},
		PEER_MS,
	);

	it(
		"answers an agent whose id is qualified",
		async () => {
			await asker.ask("recorder", { id: "team/Asker" });
			await answerer.ask("idle", { id: "Peer", hold: true });
			await asker.ask("send", { from: "team/Asker", to: toAnswerer(), body: "status?" });
			await answerer.ask("run-held", { id: "Peer" });
			const { taken } = await asker.ask("await-taken", { id: "team/Asker", count: 1 });
			expect((taken as { body: string }[]).map(msg => msg.body)).toEqual(["Not for me."]);
		},
		PEER_MS,
	);

	it(
		"takes an automatic answer from an instance whose questions it refuses for its wake budget",
		async () => {
			await answerer.ask("recorder", { id: "Peer" });
			const outcomes: string[] = [];
			for (let index = 0; index < 21; index++) {
				const { receipt } = await asker.ask("send", { from: "Asker", to: toAnswerer(), body: `question ${index}` });
				outcomes.push((receipt as { outcome: string }).outcome);
			}
			const { receipt } = await asker.ask("send", {
				from: "Asker",
				to: toAnswerer(),
				body: "the answer",
				wakeRelay: true,
			});
			expect({ outcomes, answer: (receipt as { outcome: string }).outcome }).toEqual({
				// The budget: 20 questions per window; the 21st is refused.
				outcomes: [...Array.from({ length: 20 }, () => "injected"), "failed"],
				answer: "injected",
			});
		},
		PEER_MS,
	);
});

describe("agent addresses across processes", () => {
	it(
		"gives the agents of two processes different addresses, so an answer bound to one reaches no agent of the other",
		async () => {
			// Two processes that one pid serves in turn (a restart, a pid reused in a container) look alike on the mesh.
			const first = async () => {
				const proc = Bun.spawn(
					[
						"bun",
						"-e",
						'const { AgentRegistry } = await import("./src/registry/agent-registry.ts"); console.log(AgentRegistry.global().mintAddress());',
					],
					{ cwd: path.join(import.meta.dir, "../.."), stdout: "pipe", stderr: "inherit" },
				);
				const out = await new Response(proc.stdout).text();
				await proc.exited;
				return Number(out.trim());
			};
			const [a, b] = await Promise.all([first(), first()]);
			expect(Number.isSafeInteger(a) && a > 0 && Number.isSafeInteger(b) && b > 0).toBe(true);
			expect(a).not.toBe(b);
		},
		PEER_MS,
	);
});
