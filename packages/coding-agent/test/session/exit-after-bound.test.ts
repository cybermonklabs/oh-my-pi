/**
 * What an exit does with writes a close or a flush gave up on, and what the next start reads after a process dies
 * in the middle of one.
 *
 * The torn-file row kills a real child process by signal while it writes a session file large enough to span many
 * blocks, which is why it spawns one: a write that a kill lands inside cannot be staged in this process. Its
 * control writes the same bytes without the store's publish (a plain truncating write) and shows the same
 * instrument reading a torn file, so a pass of the row above is not an instrument that cannot see tearing.
 */
import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { disposeSessionReportingLoss } from "@oh-my-pi/pi-coding-agent/main";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	SessionCloseNotDrainedError,
	SessionFlushNotDrainedError,
	sessionWritesNotLanded,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** A session whose dispose fails as the caller says, which is all the exit path reads. */
function disposingWith(error: unknown): AgentSession {
	return { dispose: async () => await Promise.reject(error) } as unknown as AgentSession;
}

describe("the exit after a close or a flush gave up", () => {
	it("exits non-zero and names the paths that may not have landed", async () => {
		// If this regresses, a session store that never settled a write exits 0 with nothing on stderr: the user
		// is told their session was saved, and nobody ever looks again.
		const said: string[] = [];
		const refusal = new SessionCloseNotDrainedError(["/sessions/a.jsonl", "/sessions/a/Worker.jsonl"], 30_000);
		const code = await disposeSessionReportingLoss(disposingWith(refusal), 0, line => said.push(line));
		expect({ code, said: said.join("") }).toEqual({
			code: 1,
			said: expect.stringContaining("/sessions/a/Worker.jsonl"),
		});
	});

	it("keeps a failing run's own status, and stays quiet for a failure that has its own report", async () => {
		// The control that can fail: a dispose that fails for another reason must not start naming paths, and a
		// run that already failed keeps the status it had.
		const said: string[] = [];
		const kept = await disposeSessionReportingLoss(
			disposingWith(new SessionFlushNotDrainedError(["/sessions/b.jsonl"], 30_000, "the writer of this session")),
			2,
			line => said.push(line),
		);
		const other = await disposeSessionReportingLoss(
			disposingWith(new Error("a store that is simply broken")),
			0,
			line => said.push(line),
		);
		expect({ kept, other, lines: said.length }).toEqual({ kept: 2, other: 0, lines: 1 });
	});

	it("reads the paths out of a dispose that raised the close's failure with the kept writes'", () => {
		const paths = sessionWritesNotLanded(
			new AggregateError([
				new Error("a kept write failed"),
				new SessionCloseNotDrainedError(["/sessions/c.jsonl"], 30_000),
			]),
		);
		expect({ paths, plain: sessionWritesNotLanded(new Error("nothing to do with a session")) }).toEqual({
			paths: ["/sessions/c.jsonl"],
			plain: [],
		});
	});
});

/** The session text a child writes, large enough to span many blocks of the file it publishes. */
function body(mark: string): string {
	const line = (index: number): string =>
		`${JSON.stringify({ type: "message", mark, index, text: mark.repeat(64) })}\n`;
	let text = "";
	for (let index = 0; index < 20_000; index++) text += line(index);
	return text;
}

/** A child that writes `body(mark)` to `file`, one way or the other, and says so on stdout before it starts. */
const CHILD = `
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
const [file, mark, how] = Bun.argv.slice(2);
function body(mark) {
	let text = "";
	for (let index = 0; index < 20_000; index++) {
		text += \`\${JSON.stringify({ type: "message", mark, index, text: mark.repeat(64) })}\\n\`;
	}
	return text;
}
const content = body(mark);
process.stdout.write("writing\\n");
if (how === "store") {
	const storage = new FileSessionStorage();
	await storage.writeTextAtomic(file, content, { expectedSize: null });
} else {
	// The control: the same bytes, written over the file in place, slowly enough that a kill lands inside it.
	// That slowness is the control's alone; what it shows is that the reading below CAN see a torn file.
	const handle = await Bun.file(file).writer();
	for (let at = 0; at < content.length; at += 65536) {
		handle.write(content.slice(at, at + 65536));
		await handle.flush();
		await Bun.sleep(1);
	}
	await handle.end();
}
process.stdout.write("written\\n");
`;

describe("a process killed by a signal in the middle of a session write", () => {
	it("leaves the file at one version or the other, never a torn one, and shows a torn one when the publish is defeated", async () => {
		// The row and its control in one: the store's publish writes a temporary file and renames it, so a kill
		// lands either side of the rename; the control writes over the file in place, where a kill lands in the
		// middle of the bytes. A row without that control would pass on an instrument that cannot read tearing.
		const dir = await mkdtemp(path.join(tmpdir(), "exit-after-bound-"));
		try {
			const child = path.join(dir, "write-child.ts");
			await writeFile(child, CHILD);
			const outcomes: Record<string, string[]> = { store: [], raw: [] };
			for (const how of ["store", "raw"] as const) {
				const file = path.join(dir, `${how}.jsonl`);
				const old = body("old");
				for (let attempt = 0; attempt < 4 && outcomes[how].length < 4; attempt++) {
					await writeFile(file, old);
					const proc = Bun.spawn([process.execPath, "run", child, file, "new", how], {
						stdout: "pipe",
						stderr: "ignore",
					});
					const reader = proc.stdout.getReader();
					await reader.read();
					// The kill must land inside the write, so it follows the child's own mark by a short wait: the
					// write it interrupts is a real one, and no event marks its middle.
					await Bun.sleep(20 + attempt * 20);
					proc.kill("SIGKILL");
					await proc.exited;
					await reader.cancel().catch(() => undefined);
					const text = await readFile(file, "utf8");
					const whole = text === old ? "old" : text === body("new") ? "new" : "torn";
					outcomes[how].push(whole);
				}
			}
			expect({
				// An instrument that saw no torn file in the control saw nothing at all, and says so rather than
				// reading as a pass: the store line below would be the same string either way.
				store: [...new Set(outcomes.store)].includes("torn"),
				// The control that can fail: the same reading, on a write with no publish behind it, does find a
				// torn file. Where it does not, this row has shown nothing, and says so.
				control: [...new Set(outcomes.raw)],
			}).toEqual({ store: false, control: expect.arrayContaining(["torn"]) });
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}, 120_000);
});
