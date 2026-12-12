import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, readJsonl, withTimeout } from "@oh-my-pi/pi-utils";
import type { RawRpc, WireFrame } from "../../helpers/raw-rpc";
import { terminal } from "../../helpers/rpc-terminal";
import type { StartupProbeConfig } from "./inventory";
import { releaseFile, requireContract, type RpcScenario, type RpcScenarioContext } from "./rpc-scenarios";

/** Same scenario interface as withRawRpc, with durable raw bytes and no bun:test import. */
export async function driveRpcScenario(
	command: string[],
	env: Record<string, string | undefined>,
	config: StartupProbeConfig,
	scenario: RpcScenario,
	context: RpcScenarioContext,
	/**
	 * Receives a function that adds an observation the driver itself made (the binary's
	 * loopback model recorder) to the scenario's frame list. Logged as `direction: "recorder"`,
	 * never as host stdout.
	 */
	attach?: (observe: (frame: WireFrame) => void) => void,
): Promise<{ frames: WireFrame[]; exitCode: number }> {
	await Bun.write(
		path.join(config.out, "capture-layout.json"),
		JSON.stringify(
			{
				stdin: "rpc-stdin.jsonl",
				stdout: "rpc-stdout.jsonl",
				stderr: "stderr.raw",
				wire: "wire-timeline.jsonl",
			},
			null,
			2,
		),
	);
	const seen: WireFrame[] = [];
	const waiters = new Set<() => void>();
	using resources = new DisposableStack();
	const inbound = fs.openSync(path.join(config.out, "rpc-stdin.jsonl"), "wx");
	resources.defer(() => fs.closeSync(inbound));
	const wire = fs.openSync(path.join(config.out, "wire-timeline.jsonl"), "wx");
	resources.defer(() => fs.closeSync(wire));
	const child = Bun.spawn(command, { cwd: config.work, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const captures: Promise<unknown>[] = [];
	const errors: unknown[] = [];
	let rpc: RawRpc | undefined;
	let exitCode: number | undefined;
	let wireOpen = true;
	let ended = false;
	let readError: unknown;
	let closed = false;
	const timeout = config.holdMs + 90_000;
	try {
		const [raw, decoded] = child.stdout.tee();
		const stdout = Bun.write(path.join(config.out, "rpc-stdout.jsonl"), raw);
		captures.push(stdout);
		void stdout.catch(() => {});
		const stderr = Bun.write(path.join(config.out, "stderr.raw"), child.stderr);
		captures.push(stderr);
		void stderr.catch(() => {});
		const reader = (async () => {
			try {
				for await (const value of readJsonl<unknown>(decoded)) {
					if (!isRecord(value)) throw new Error("RPC host emitted a non-object frame");
					seen.push(value);
					fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction: "stdout", frame: value })}\n`);
					for (const wake of waiters) wake();
				}
			} catch (error) {
				readError = error;
			} finally {
				ended = true;
				for (const wake of waiters) wake();
			}
		})();
		captures.push(reader);
		attach?.(frame => {
			if (!wireOpen) return;
			try {
				fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction: "recorder", frame })}\n`);
				seen.push(frame);
			} catch (error) {
				readError = error;
				throw error;
			} finally {
				for (const wake of waiters) wake();
			}
		});
		const until = async (description: string, done: () => boolean, timeoutMs = timeout) => {
			await withTimeout(
				(async () => {
					while (!done()) {
						if (readError) throw readError;
						if (ended) throw new Error(`RPC output ended while waiting for ${description}`);
						const next = Promise.withResolvers<void>();
						waiters.add(next.resolve);
						try {
							await next.promise;
						} finally {
							waiters.delete(next.resolve);
						}
					}
				})(),
				timeoutMs,
				`RPC timed out waiting for ${description}`,
			);
		};
		const endInput = () => {
			if (closed) return;
			closed = true;
			fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction: "stdin-eof" })}\n`);
			child.stdin.end();
		};
		const waitForExit = async () => {
			await withTimeout(
				Promise.all([child.exited, reader, stdout, stderr]),
				timeout,
				"RPC host did not exit and drain output",
			);
			if (readError) throw readError;
			if (child.exitCode !== 0) throw new Error(`RPC host exited ${child.exitCode}; inspect stderr.raw`);
		};
		rpc = {
			seen,
			directory: config.work,
			until,
			endInput,
			waitForExit,
			async send(frame) {
				const line = `${JSON.stringify(frame)}\n`;
				fs.writeSync(inbound, line);
				fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction: "stdin", frame })}\n`);
				child.stdin.write(line);
				await withTimeout(Promise.resolve(child.stdin.flush()), timeout, `Writing ${frame.type}`);
			},
			async response(id) {
				await until(`response ${id}`, () => seen.some(frame => frame.type === "response" && frame.id === id));
				const response = seen.find(frame => frame.type === "response" && frame.id === id);
				if (
					response?.success === false &&
					typeof response.error === "string" &&
					response.error.startsWith("Unknown command:")
				)
					throw new Error(`Unsupported RPC surface for ${id}: ${response.error}`);
				requireContract(response?.success === true, `${id} command was refused`);
			},
			async held(message) {
				await until(message, () =>
					seen.some(
						frame =>
							frame.type === "extension_ui_request" && frame.method === "notify" && frame.message === message,
					),
				);
			},
			async finish(...ids) {
				await until(`prompt_result for ${ids.join(", ")}`, () => terminal(seen, ids));
				endInput();
				await waitForExit();
			},
		};
		await until("ready", () => seen.some(frame => frame.type === "ready"));
		await scenario.run(rpc, context);
	} catch (error) {
		errors.push(error);
	}
	if (child.exitCode === null && rpc) {
		try {
			await releaseFile(rpc);
		} catch (error) {
			errors.push(error);
		}
		try {
			rpc.endInput();
		} catch (error) {
			errors.push(error);
		}
		try {
			await withTimeout(child.exited, timeout, "RPC cleanup did not finish its actual storage drain");
		} catch (error) {
			errors.push(error);
		}
	}
	try {
		if (child.exitCode === null) child.kill("SIGKILL");
	} catch (error) {
		errors.push(error);
	}
	try {
		exitCode = await child.exited;
	} catch (error) {
		errors.push(error);
	}
	const settled = await Promise.allSettled(captures);
	wireOpen = false;
	try {
		resources.dispose();
	} catch (error) {
		errors.push(error);
	}
	if (readError !== undefined && !errors.includes(readError)) errors.push(readError);
	for (const result of settled) {
		if (result.status === "rejected" && !errors.includes(result.reason)) errors.push(result.reason);
	}
	if (errors.length > 1) throw new AggregateError(errors, "RPC execution, cleanup or capture failed");
	if (errors.length) throw errors[0];
	if (exitCode === undefined) throw new Error("RPC host did not produce an exit status");
	return { frames: seen, exitCode };
}
