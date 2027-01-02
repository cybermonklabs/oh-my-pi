/**
 * A lead whose subagents run in worker threads gets SIGTERM while its session store is away: every subagent's entries
 * the store never took are in an exit record, whichever thread hosted it and whichever thread ends first, and the
 * next open of each subagent's session, on the main thread or in a worker thread, stores them exactly once.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { unsentRecordsOf } from "@oh-my-pi/pi-coding-agent/session/unsent-exit-records";

afterEach(() => {
	SessionManager.keepUnsentAtExit(undefined);
});

interface Placement {
	ids: string[];
	main: number;
	workers: number[];
}

/** A record's body and the session file its trailer names. */
function readRecord(file: string): { sessionFile: string; body: string } {
	const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
	const trailer = JSON.parse(lines.at(-1) ?? "") as { sessionFile: string };
	return { sessionFile: trailer.sessionFile, body: lines.slice(0, -1).join("\n") };
}

interface StoredEntry {
	id?: string;
	parentId?: string | null;
	message?: { role?: string };
}

/** How many times a session file holds `id`'s refused call and its tool result, and whether its entries chain. */
function storedOnce(sessionFile: string, id: string) {
	const entries = fs
		.readFileSync(sessionFile, "utf8")
		.trimEnd()
		.split("\n")
		.map(line => ({ line, entry: JSON.parse(line) as StoredEntry }));
	const ids = entries.flatMap(({ entry }) => (typeof entry.id === "string" ? [entry.id] : []));
	const known = new Set(ids);
	return {
		id,
		calls: entries.filter(({ line, entry }) => entry.message?.role === "assistant" && line.includes(`${id}.txt`))
			.length,
		results: entries.filter(
			({ line, entry }) => entry.message?.role === "toolResult" && line.includes(`tool result of ${id}`),
		).length,
		duplicateIds: ids.length - known.size,
		danglingParents: entries.filter(({ entry }) => entry.parentId && !known.has(entry.parentId)).length,
	};
}

/** Run the child `script` with `args`, send it SIGTERM once it says `signal` on stdout, and return how it ended. */
async function stopOnceSaid(
	script: string,
	args: string[],
	env: Record<string, string | undefined>,
	signal: string,
): Promise<{ code: number; stderr: string }> {
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, script), ...args], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 100_000,
		env,
	});
	const stderr = new Response(child.stderr).text();
	const decoder = new TextDecoder();
	let out = "";
	for await (const chunk of child.stdout) {
		out += decoder.decode(chunk, { stream: true });
		if (out.includes(signal)) break;
	}
	if (!out.includes(signal))
		throw new Error(`${script} ended (${await child.exited}) before it said ${signal.trim()}: ${await stderr}`);
	child.kill("SIGTERM");
	return { code: await child.exited, stderr: await stderr };
}

/** Run unsent-exit-slow-worker-child.ts in `mode`, send it SIGTERM once it says `signal`, and return how it ended. */
function stopSlowWorkers(
	dir: string,
	mode: "stuck" | "late",
	signal: string,
): Promise<{ code: number; stderr: string }> {
	const agentDir = path.join(dir, "home", ".omp", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	return stopOnceSaid(
		"unsent-exit-slow-worker-child.ts",
		[dir, mode],
		{ ...process.env, HOME: path.join(dir, "home"), PI_CODING_AGENT_DIR: agentDir, OMP_TEST_LATE_ROOT: dir },
		signal,
	);
}

describe("a process whose subagent worker threads host sessions the store refused, stopped by SIGTERM", () => {
	for (const { order, openIn } of [
		{ order: "retire", openIn: "main" },
		{ order: "main-first", openIn: "worker" },
	] as const) {
		it(`keeps every subagent's refused entries in an exit record, and the next open in a ${openIn} thread stores each once (${order})`, async () => {
			const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "unsent-exit-workers-"));
			try {
				const agentDir = path.join(dir, "home", ".omp", "agent");
				fs.mkdirSync(agentDir, { recursive: true });
				const env: Record<string, string> = {};
				for (const [key, value] of Object.entries(process.env)) {
					if (value !== undefined && key !== "OMP_PROFILE" && key !== "PI_PROFILE") env[key] = value;
				}
				Object.assign(env, {
					HOME: path.join(dir, "home"),
					PI_CODING_AGENT_DIR: agentDir,
					OMP_TEST_STORE_AWAY_MARKER: path.join(dir, "store-away"),
					OMP_TEST_STORE_AWAY_UNDER: path.join(dir, "artifacts"),
				});
				// The child says `placed` on stdout once every subagent's last entries were refused.
				const { code, stderr: said } = await stopOnceSaid(
					"unsent-exit-workers-child.ts",
					[dir, order],
					env,
					"placed\n",
				);
				const placement = JSON.parse(fs.readFileSync(path.join(dir, "placement.json"), "utf8")) as Placement;
				const onWorkers = placement.workers.reduce((sum, runs) => sum + runs, 0);
				expect({ code, runs: placement.main + onWorkers, mostOnWorkers: onWorkers > placement.main }).toEqual({
					code: 143,
					runs: 20,
					mostOnWorkers: true,
				});

				const records = path.join(dir, "unsent-sessions");
				const kept = fs.readdirSync(records).map(name => readRecord(path.join(records, name)));
				const sessions = new Map<string, string>();
				for (const id of placement.ids) {
					const record = kept.find(({ body }) => body.includes(`tool result of ${id}`));
					// Both entries the store refused: the call's assistant message and its tool result.
					expect({ id, kept: !!record, call: !!record?.body.includes(`${id}.txt`) }).toEqual({
						id,
						kept: true,
						call: true,
					});
					const sessionFile = record?.sessionFile ?? "";
					expect(fs.readFileSync(sessionFile, "utf8")).not.toContain(`tool result of ${id}`);
					sessions.set(id, sessionFile);
				}
				expect(kept).toHaveLength(20);
				expect(said).toContain(
					`kept the last entries of 20 session files the session store had not taken in ${records}`,
				);

				if (openIn === "main") {
					SessionManager.keepUnsentAtExit(records);
					for (const sessionFile of sessions.values()) {
						const manager = await SessionManager.open(
							sessionFile,
							path.dirname(sessionFile),
							new FileSessionStorage(),
						);
						await manager.close();
					}
				} else {
					fs.writeFileSync(path.join(dir, "files.json"), JSON.stringify([...sessions.values()]));
					const next = await stopOnceSaid(
						"unsent-exit-open-child.ts",
						[dir],
						{ ...env, OMP_TEST_OPEN_ROOT: dir },
						"opened\n",
					);
					const opened = JSON.parse(fs.readFileSync(path.join(dir, "opened.json"), "utf8")) as Record<
						string,
						number | string
					>;
					expect({
						code: next.code,
						errors: Object.values(opened).filter(count => typeof count !== "number"),
					}).toEqual({ code: 143, errors: [] });
				}
				for (const [id, sessionFile] of sessions) {
					expect(storedOnce(sessionFile, id)).toEqual({
						id,
						calls: 1,
						results: 1,
						duplicateIds: 0,
						danglingParents: 0,
					});
					expect(unsentRecordsOf(records, sessionFile)).toEqual([]);
				}
			} finally {
				await fs.promises.rm(dir, { recursive: true, force: true });
			}
		}, 120_000);
	}

	it("ends when worker threads are stuck, and counts only those that ran a subagent", async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "unsent-exit-stuck-"));
		try {
			const { code, stderr } = await stopSlowWorkers(dir, "stuck", "ready\n");
			expect(code).toBe(143);
			// Two workers never answer; the one that only booted hosted no session, so the line counts one.
			expect(stderr).toContain(
				`: 1 subagent worker thread did not say what it kept before it stopped or the exit's time for records ran out: the records it kept are in ${path.join(dir, "unsent-sessions")}, and the last entries the session store had not taken of its other sessions may be lost`,
			);
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	}, 60_000);

	it("takes what a worker thread kept when it answers just after the exit's time for records", async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "unsent-exit-late-"));
		try {
			const { code, stderr } = await stopSlowWorkers(dir, "late", "unsent\n");
			const records = path.join(dir, "unsent-sessions");
			// The worker kept `a` before the deadline and ran out of time on `b`. A record of `b` the process ended
			// while the worker wrote it stays a `.partial` file, which the next open deletes.
			const kept = fs
				.readdirSync(records)
				.filter(name => name.endsWith(".jsonl"))
				.map(name => readRecord(path.join(records, name)));
			expect({ code, kept: kept.map(({ sessionFile }) => path.basename(path.dirname(sessionFile))) }).toEqual({
				code: 143,
				kept: ["a"],
			});
			expect(stderr).toContain(
				`kept the last entries of 1 session file the session store had not taken in ${records}`,
			);
			expect(stderr).toMatch(
				/could not keep the last entries of 1 session file the session store had not taken, because the exit had no time left to write them \(2000 ms\); they are lost: \S+\/b\/\S+\.jsonl/,
			);
			expect(stderr).not.toContain("did not say what");
			expect(stderr).not.toContain("kept no record");
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
