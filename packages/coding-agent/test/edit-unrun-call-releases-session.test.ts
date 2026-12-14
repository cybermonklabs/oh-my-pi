/**
 * A streamed `edit` call that never reaches `execute` (a `tool_call` hook refused it, its arguments failed
 * validation, the turn ended) leaves its native edit session open in the tool. That session's URL resolver is a
 * native thread-safe function, which roots its JS callback; the callback captures the tool and, through its resolve
 * context, the tool's session. Once the session is disposed, nothing of it may stay reachable.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// JSC's optimizing-JIT worklist can keep a just-used object reachable for a few seconds (see
// parked-subagent-session-release.test.ts); a healthy release returns on the first poll that sees it collected.
const COLLECT_DEADLINE_MS = 15_000;

async function collected(ref: WeakRef<object>, deadlineMs: number): Promise<boolean> {
	const deadline = Date.now() + deadlineMs;
	for (;;) {
		Bun.gc(true);
		if (ref.deref() === undefined) return true;
		if (Date.now() > deadline) return false;
		// Real time, not fake timers: a JIT compile on another thread can hold the object, and no fake clock
		// advances it.
		await Bun.sleep(100);
	}
}

/**
 * Builds a tool session and its edit tool, streams one edit call's arguments, and returns without running it.
 * Kept out of the test body so no strong local binding outlives the capture.
 */
function streamUnrunEditCall(cwd: string, disposers: Array<() => void>): WeakRef<ToolSession> {
	const session = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		enableLsp: false,
		settings: Settings.isolated({ "edit.mode": "hashline" }),
		getArtifactsDir: () => null,
		getSessionId: () => null,
		getPlanModeState: () => undefined,
		registerDisposeCallback(callback: () => void) {
			disposers.push(callback);
		},
	} as unknown as ToolSession;
	const tool = new EditTool(session, "hashline");
	const args = { input: "[notes.txt#ZZZZ]\nPUT 1-1:\n+refused" };
	const stream = tool.openArgStream({ toolCallId: "refused-edit", toolName: "edit", emit() {} });
	stream.push(JSON.stringify(args));
	stream.end(args);
	return new WeakRef(session);
}

test(
	"an edit call that streamed its arguments but never ran keeps nothing of its session after dispose",
	async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "edit-unrun-release-"));
		try {
			const disposers: Array<() => void> = [];
			const ref = streamUnrunEditCall(cwd, disposers);
			// The session ends: what it registered for disposal runs, then nothing holds the callbacks.
			for (const dispose of disposers.splice(0)) dispose();

			expect(await collected(ref, COLLECT_DEADLINE_MS)).toBe(true);
		} finally {
			await removeWithRetries(cwd);
		}
	},
	COLLECT_DEADLINE_MS + 10_000,
);
