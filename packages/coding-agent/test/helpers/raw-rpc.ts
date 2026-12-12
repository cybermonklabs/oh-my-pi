import { expect } from "bun:test";
import * as path from "node:path";
import type {
	RpcCommand,
	RpcExtensionUIResponse,
	RpcPromptStatus,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const WAIT_MS = 5_000;
export type WireFrame = Record<string, unknown>;

export interface RawRpc {
	send(command: RpcCommand | RpcExtensionUIResponse): Promise<void>;
	until(description: string, done: () => boolean, timeoutMs?: number): Promise<void>;
	response(id: string): Promise<void>;
	held(message: string): Promise<void>;
	finish(...ids: string[]): Promise<void>;
	endInput(): void;
	waitForExit(): Promise<void>;
	seen: WireFrame[];
	directory: string;
}

/** Real JSONL channel, with no client-side request deadline or global test mutations. */
export async function withRawRpc(
	run: (rpc: RawRpc) => Promise<void>,
	{
		holdFirstSetup = false,
		fixture = path.join(import.meta.dir, "..", "fixtures", "prompt-drop-rpc-agent.ts"),
		args = [] as string[],
	} = {},
): Promise<void> {
	await using dir = await TempDir.create("omp-rpc-prompt-");
	const child = Bun.spawn([process.execPath, fixture, ...args, ...(holdFirstSetup ? ["hold-first-setup"] : [])], {
		cwd: dir.path(),
		env: { ...Bun.env, PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	const seen: WireFrame[] = [];
	const reader = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const read = async () => {
		const next = await reader.next();
		if (next.done) return false;
		if (isRecord(next.value)) seen.push(next.value);
		return true;
	};
	const send = async (command: RpcCommand | RpcExtensionUIResponse) => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		await withTimeout(Promise.resolve(child.stdin.flush()), WAIT_MS, `writing ${command.type} ${command.id}`);
	};
	const until = (description: string, done: () => boolean, timeoutMs = WAIT_MS) =>
		withTimeout(
			(async () => {
				while (!done()) {
					if (!(await read())) throw new Error(`RPC output ended while waiting for ${description}`);
				}
			})(),
			timeoutMs,
			`RPC timed out waiting for ${description}`,
		);
	const response = async (id: string) => {
		const find = () => seen.find(frame => frame.type === "response" && frame.id === id);
		await until(`response ${id}`, () => find() !== undefined);
		expect(find()).toMatchObject({ success: true });
	};
	const held = (message: string) =>
		until(message, () =>
			seen.some(
				frame => frame.type === "extension_ui_request" && frame.method === "notify" && frame.message === message,
			),
		);
	const waitForExit = async () => {
		await withTimeout(
			(async () => {
				while (await read()) {}
			})(),
			WAIT_MS,
			"RPC stdout did not close",
		);
		expect(await withTimeout(child.exited, WAIT_MS, "RPC fixture did not exit")).toBe(0);
	};
	const finish = async (...ids: string[]) => {
		await until(`prompt_result for ${ids.join(", ")}`, () =>
			ids.every(id => seen.some(frame => frame.type === "prompt_result" && frame.id === id)),
		);
		child.stdin.end();
		await waitForExit();
	};
	try {
		await until("ready", () => seen.some(frame => frame.type === "ready"), 20_000);
		await run({
			send,
			until,
			response,
			held,
			finish,
			endInput: () => child.stdin.end(),
			waitForExit,
			seen,
			directory: dir.path(),
		});
	} catch (cause) {
		const trace = seen.map(({ type, id, command, success, status, agentInvoked, sessionSettled, message }) => ({
			type,
			id,
			command,
			success,
			status,
			agentInvoked,
			sessionSettled,
			message,
		}));
		const message = cause instanceof Error ? cause.message : String(cause);
		throw new Error(`${message}\nRPC frames: ${JSON.stringify(trace)}`, { cause });
	} finally {
		child.kill("SIGKILL");
		await withTimeout(child.exited, WAIT_MS, "RPC fixture did not stop");
	}
}

export function expectWireResult(frames: WireFrame[], id: string, status: RpcPromptStatus): void {
	const response = frames.findIndex(frame => frame.type === "response" && frame.id === id);
	const results = frames.filter(frame => frame.type === "prompt_result" && frame.id === id);
	expect(response).toBeGreaterThanOrEqual(0);
	expect(results).toHaveLength(1);
	expect(frames.indexOf(results[0])).toBeGreaterThan(response);
	// Keep captured frames unchanged: Bun's object matcher can replace a
	// matched boolean with its asymmetric matcher when the frame is reused.
	expect(results[0].status).toBe(status);
	expect(results[0].agentInvoked).toBe(true);
	expect(typeof results[0].sessionSettled).toBe("boolean");
}
