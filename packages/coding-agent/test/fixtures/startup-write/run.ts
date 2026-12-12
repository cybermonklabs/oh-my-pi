import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { errorMessage, isEnoent, isRecord, parseJsonlLenient, readJsonl, withTimeout } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { Terminal as VirtualTerminal } from "@oh-my-pi/pi-utils/vterm";
import { sha256File } from "../../../src/utils/file-hash";
import { isSameProcess } from "../../../src/daemon/children";
import { until } from "../daemon-proc-harness";
import { probeErrorMessage, readBackingFile } from "./evidence";
import {
	EXCLUDED_AGENT_INSTANCES,
	REMAINING_SOURCE_STIMULI,
	SCHEDULED_CONTINUATION_SOURCES,
	type StartupProbeConfig,
	type StartupInterface,
} from "./inventory";
import { PROOF_ROWS, selectProofCases, type ProofCase } from "./proof-cases";
import { driveRpcScenario } from "./rpc-driver";
import { ContractViolation } from "./rpc-scenarios";
import { captureSqlSiblingApplicability, type SqlSiblingApplicability } from "./sql-applicability";
import { readSqlBacking } from "./sql-hold";
import input from "./input.md" with { type: "text" };
import setup from "./setup.md" with { type: "text" };
import type { SourceSurfaceEvidence } from "./adoption-surface";

export interface RunStartupProbeOptions {
	sourceRoot: string;
	out: string;
	holdMs: number;
	interface: StartupInterface;
	row?: string;
	stimulus?: string;
	invocation?: string[];
	storage?: "file" | "postgres";
	dsnFile?: string;
	binarySourceRoot?: string;
	binaryRevision?: string;
	proofCase?: ProofCase;
}
export interface StartupProbeResult {
	verdict: "ordered" | "ordering_violation" | "fixture_error" | "not_applicable" | "unreachable";
	exitCode: 0 | 1 | 2;
	row: string;
	stimulus: string;
	entryId?: string;
	violations: Record<string, unknown>[];
	errors: string[];
	childExitCode: number | null;
	out: string;
	writeAttempts?: Record<string, unknown>[];
	writeConfirmations?: Record<string, unknown>[];
	turnOrder?: Record<string, unknown>[];
	rpcResponses?: Record<string, unknown>[];
	promptResults?: Record<string, unknown>[];
	control?: Record<string, unknown>;
	unsupportedSurfaces?: Record<string, unknown>[];
	/** A missing binary instrumentation route is an incomplete experiment, never a pass or N/A. */
	proofGap?: string;
	/** Only S14 automatic repair-to-sibling on a source-proven unreachable backend. Never a pass. */
	notApplicable?: SqlSiblingApplicability;
	/** Production route is absent from the supplied exact binary revision. Not a pass. */
	unreachable?: SourceSurfaceEvidence;
}

/** Resolve workspace imports to the selected source root, never the driver's host. */
async function sourceAliases(root: string): Promise<Record<string, string[]>> {
	const aliases: Record<string, string[]> = {};
	for (const entry of await fs.promises.readdir(path.join(root, "packages"), { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const directory = path.join(root, "packages", entry.name);
		let pkg: unknown;
		try {
			pkg = await Bun.file(path.join(directory, "package.json")).json();
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		if (!isRecord(pkg) || typeof pkg.name !== "string") continue;
		if (isRecord(pkg.exports)) {
			for (const [key, value] of Object.entries(pkg.exports)) {
				const target =
					typeof value === "string" ? value : isRecord(value) ? (value.import ?? value.default) : undefined;
				if (typeof target === "string")
					aliases[`${pkg.name}${key === "." ? "" : key.slice(1)}`] = [path.resolve(directory, target)];
			}
		} else if (typeof pkg.main === "string") aliases[pkg.name] = [path.resolve(directory, pkg.main)];
	}
	return aliases;
}
export async function hashes(directory: string): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	for await (const relative of new Bun.Glob("*").scan({ cwd: directory, onlyFiles: true })) {
		if (relative === "artifact-hashes.json") continue;
		result[relative] = await sha256File(path.join(directory, relative));
	}
	return result;
}

export async function disposableDsnFile(file: string): Promise<string> {
	const canonical = await fs.promises.realpath(file);
	const live = Bun.env.OMP_SESSION_SQL_DSN_FILE;
	if (live) {
		const candidate = await fs.promises.stat(canonical);
		let inherited: fs.Stats | undefined;
		try {
			inherited = await fs.promises.stat(live);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		if (
			path.resolve(file) === path.resolve(live) ||
			(inherited && inherited.dev === candidate.dev && inherited.ino === candidate.ino)
		) {
			throw new Error("Refusing the inherited live-session DSN file, including aliases");
		}
	}
	return canonical;
}

export function environment(work: string): Record<string, string | undefined> {
	return {
		// Inherit only executable/locale settings, never real provider keys or auth-broker access.
		PATH: Bun.env.PATH,
		LD_LIBRARY_PATH: Bun.env.LD_LIBRARY_PATH,
		LANG: Bun.env.LANG,
		LC_ALL: Bun.env.LC_ALL,
		TZ: Bun.env.TZ,
		HOME: work,
		USERPROFILE: work,
		TMPDIR: work,
		BUN_TMPDIR: work,
		BUN_INSTALL_CACHE_DIR: path.join(work, "bun-cache"),
		XDG_CONFIG_HOME: path.join(work, "config"),
		XDG_CACHE_HOME: path.join(work, "cache"),
		XDG_DATA_HOME: path.join(work, "data"),
		PI_CODING_AGENT_DIR: path.join(work, "agent"),
		AWS_EC2_METADATA_DISABLED: "true",
		OMP_SESSION_SQL_DSN_FILE: undefined,
		OMP_SESSION_STORAGE: undefined,
		OMP_TEST_SQL_POSTGRES_URL: undefined,
		OMP_PROFILE: undefined,
		PI_PROFILE: undefined,
		OMP_TUI_DEBUG: undefined,
		PI_TEST_RUNTIME: undefined,
		BUN_ENV: undefined,
		NODE_ENV: undefined,
		PI_NO_TITLE: "1",
		TERM: "xterm-256color",
		TERM_PROGRAM: undefined,
		OMP_TUI_NATIVE: "0",
		PI_TUI_NATIVE: "0",
	};
}

interface DriveHostOptions {
	/** Extra child environment, merged over the isolated environment. */
	env?: Record<string, string | undefined>;
	/** Keep stdin open until this work-directory file appears (internal stimuli on an RPC host). */
	stdinUntil?: string;
}

export async function driveHost(
	command: string[],
	config: StartupProbeConfig,
	options: DriveHostOptions = {},
): Promise<number> {
	const isRpc = ["rpc", "skill", "abort-and-prompt"].includes(config.stimulus);
	const isTui = config.stimulus === "tui";
	await Bun.write(
		path.join(config.out, "capture-layout.json"),
		JSON.stringify(
			{
				stdout: isTui ? "terminal.raw" : isRpc ? "rpc-stdout.jsonl" : "stdout.raw",
				stderr: isTui ? "terminal.raw (combined PTY stdout/stderr)" : "stderr.raw",
				input: isTui ? "wire-timeline.jsonl (actual PTY keystrokes)" : "rpc-stdin.jsonl",
				acp: config.stimulus === "acp" ? ["acp-client-to-host.raw", "acp-host-to-client.raw"] : undefined,
			},
			null,
			2,
		),
	);
	using resources = new DisposableStack();
	const inbound = fs.openSync(path.join(config.out, "rpc-stdin.jsonl"), "wx");
	resources.defer(() => fs.closeSync(inbound));
	const wire = fs.openSync(path.join(config.out, "wire-timeline.jsonl"), "wx");
	resources.defer(() => fs.closeSync(wire));
	const ttyFile = isTui ? fs.openSync(path.join(config.out, "terminal.raw"), "wx") : undefined;
	if (ttyFile !== undefined) resources.defer(() => fs.closeSync(ttyFile));
	const screen = isTui ? new VirtualTerminal({ cols: 120, rows: 40, scrollback: 100 }) : undefined;
	resources.defer(() => screen?.dispose());
	const composerReady = Promise.withResolvers<void>();
	const composerPainted = Promise.withResolvers<void>();
	const editorObserved = Promise.withResolvers<void>();
	const captureFailure = Promise.withResolvers<never>();
	const callbackErrors: unknown[] = [];
	void captureFailure.promise.catch(() => {});
	const capture = (operation: () => void) => {
		try {
			operation();
		} catch (error) {
			callbackErrors.push(error);
			captureFailure.reject(error);
		}
	};
	void composerReady.promise.catch(() => {});
	void editorObserved.promise.catch(() => {});
	let painted = false;
	let terminal: Bun.Terminal | undefined;
	resources.defer(() => terminal?.close());
	let typed = false;
	if (isTui)
		terminal = new Bun.Terminal({
			cols: 120,
			rows: 40,
			data(_tty, bytes) {
				capture(() => {
					fs.writeSync(ttyFile!, bytes);
					screen!.write(bytes, () =>
						capture(() => {
							if (painted) return;
							const buffer = screen!.buffer.active;
							const lines = Array.from(
								{ length: buffer.length },
								(_, row) => buffer.getLine(row)?.translateToString(true).trimEnd() ?? "",
							);
							if (!lines.some(line => line.trimStart().startsWith("╰─"))) return;
							painted = true;
							fs.writeSync(
								wire,
								`${JSON.stringify({ at: Date.now(), direction: "pty-composer-painted", lines })}\n`,
							);
							composerPainted.resolve();
						}),
					);
				});
			},
		});
	const terminalReplies = screen?.onData(data => capture(() => terminal?.write(data)));
	resources.defer(() => terminalReplies?.dispose());
	const child = Bun.spawn(command, {
		cwd: config.work,
		env: { ...environment(config.work), ...options.env },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		...(terminal ? { terminal } : {}),
		ipc(message) {
			capture(() => {
				if (!isTui || !isRecord(message)) return;
				fs.writeSync(
					wire,
					`${JSON.stringify({ at: Date.now(), direction: "composer-observation", frame: message })}\n`,
				);
				if (message.type === "composer_ready") composerReady.resolve();
				if (message.type === "composer_text_observed") {
					if (message.text === input.trim()) editorObserved.resolve();
					else editorObserved.reject(new Error(`Composer echoed different PTY input: ${JSON.stringify(message)}`));
				}
				if (message.type === "composer_error") {
					const error = new Error(String(message.error));
					composerReady.reject(error);
					editorObserved.reject(error);
					throw error;
				}
			});
		},
	});
	const outputs: Promise<unknown>[] = [];
	const captureOutput = (pending: Promise<unknown>) => {
		outputs.push(pending);
		void pending.catch(() => {});
	};
	const errors: unknown[] = [];
	let exitCode: number | undefined;
	try {
		if (isTui) {
			captureOutput(
				(async () => {
					await withTimeout(
						Promise.all([composerReady.promise, composerPainted.promise]),
						15_000,
						"PTY composer was not ready and painted; inspect wire-timeline.jsonl and terminal.raw",
					);
					const text = input.trim();
					fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction: "pty-input", bytes: text })}\n`);
					terminal!.write(text);
					child.send({ type: "probe_read_editor" });
					await withTimeout(
						editorObserved.promise,
						6_000,
						"Actual composer did not confirm the PTY text before Enter",
					);
					fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction: "pty-input", bytes: "\r" })}\n`);
					terminal!.write("\r");
					typed = true;
				})(),
			);
		} else {
			captureOutput(Bun.write(path.join(config.out, "stderr.raw"), child.stderr));
			if (isRpc) {
				const [raw, decoded] = child.stdout.tee();
				captureOutput(Bun.write(path.join(config.out, "rpc-stdout.jsonl"), raw));
				captureOutput(
					(async () => {
						const id = `startup-${config.probeId}`;
						let sent = false;
						for await (const frame of readJsonl<unknown>(decoded)) {
							if (!isRecord(frame)) throw new Error("RPC host emitted a non-object frame");
							fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction: "stdout", frame })}\n`);
							if (frame.type === "ready" && !sent) {
								sent = true;
								const request = {
									id,
									type: config.stimulus === "abort-and-prompt" ? "abort_and_prompt" : "prompt",
									message: config.stimulus === "skill" ? `/skill:startup-probe ${input.trim()}` : input,
								};
								const line = `${JSON.stringify(request)}\n`;
								fs.writeSync(inbound, line);
								fs.writeSync(
									wire,
									`${JSON.stringify({ at: Date.now(), direction: "stdin", frame: request })}\n`,
								);
								child.stdin.write(line);
								await child.stdin.flush();
							}
							if (
								(frame.type === "prompt_result" && frame.id === id) ||
								(frame.type === "response" &&
									frame.id === id &&
									(frame.success === false || (isRecord(frame.data) && frame.data.agentInvoked === false)))
							)
								child.stdin.end();
						}
					})(),
				);
			} else {
				if (options.stdinUntil) {
					const marker = options.stdinUntil;
					let ended = false;
					const endInput = () =>
						capture(() => {
							if (ended) return;
							ended = true;
							watcher.close();
							fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction: "stdin-eof" })}\n`);
							child.stdin.end();
						});
					const watcher = fs.watch(config.work, (_event, file) => {
						if (file === marker) endInput();
					});
					resources.defer(() => watcher.close());
					watcher.on("error", error => {
						callbackErrors.push(error);
						captureFailure.reject(error);
					});
					// Register first, then check: a fast child may have written before watch().
					try {
						fs.statSync(path.join(config.work, marker));
						endInput();
					} catch (error) {
						if (!isEnoent(error)) throw error;
					}
				} else child.stdin.end();
				captureOutput(Bun.write(path.join(config.out, "stdout.raw"), child.stdout));
			}
		}
		const [code] = await withTimeout(
			Promise.race([Promise.all([child.exited, Promise.all(outputs)]), captureFailure.promise]),
			config.holdMs + 120_000,
			"Real host did not exit and drain output",
		);
		if (isTui && !typed) throw new Error("No input reached the actual PTY composer");
		exitCode = code;
	} catch (error) {
		errors.push(error);
	}
	try {
		if (child.exitCode === null) child.kill("SIGKILL");
	} catch (error) {
		errors.push(error);
	}
	try {
		await child.exited;
	} catch (error) {
		errors.push(error);
	}
	const settled = await Promise.allSettled(outputs);
	try {
		resources.dispose();
	} catch (error) {
		errors.push(error);
	}
	for (const error of callbackErrors) {
		if (!errors.includes(error)) errors.push(error);
	}
	for (const result of settled) {
		if (result.status === "rejected" && !errors.includes(result.reason)) errors.push(result.reason);
	}
	if (errors.length > 1) throw new AggregateError(errors, "Host execution, cleanup or capture failed");
	if (errors.length) throw errors[0];
	if (exitCode === undefined) throw new Error("Real host did not produce an exit status");
	return exitCode;
}

/** Own the daemon outside the source TUI host, so a failed or killed host cannot leak it. */
async function driveSourceTui(
	command: string[],
	config: StartupProbeConfig,
	sourceRoot: string,
	aliasFile: string,
): Promise<number> {
	const ready = Promise.withResolvers<string>();
	void ready.promise.catch(() => {});
	let daemon: { pid: number; startedAt: number } | undefined;
	const errors: unknown[] = [];
	const lifecycle = path.join(config.out, "daemon-lifecycle.jsonl");
	const owner = Bun.spawn(
		[
			process.execPath,
			"--tsconfig-override",
			aliasFile,
			path.join(import.meta.dir, "daemon.ts"),
			path.join(sourceRoot, "packages", "coding-agent"),
		],
		{
			cwd: config.work,
			// TestDaemon overlays its own process.env. Isolate that process, not the test runner.
			env: environment(config.work),
			stdin: "pipe",
			stdout: "ignore",
			stderr: Bun.file(path.join(config.out, "daemon-sidecar.stderr")),
			ipc(message) {
				if (
					!isRecord(message) ||
					!["daemon_spawned", "daemon_ready", "daemon_stopped"].includes(String(message.type))
				)
					return;
				if (
					message.type === "daemon_spawned" &&
					typeof message.pid === "number" &&
					typeof message.startedAt === "number"
				)
					daemon = { pid: message.pid, startedAt: message.startedAt };
				try {
					fs.appendFileSync(lifecycle, `${JSON.stringify({ at: Date.now(), ...message })}\n`);
					if (message.type === "daemon_ready" && typeof message.dir === "string") ready.resolve(message.dir);
				} catch (error) {
					errors.push(error);
					ready.reject(error);
				}
			},
		},
	);
	void owner.exited.then(
		code => ready.reject(new Error(`Source TUI daemon owner exited ${code}; inspect daemon-sidecar.stderr`)),
		error => ready.reject(error),
	);
	let exitCode: number | undefined;
	try {
		const dir = await withTimeout(ready.promise, 30_000, "Source TUI daemon owner did not become ready");
		exitCode = await driveHost(command, config, { env: { OMP_DAEMON_DIR: dir, OMP_DAEMON_TCP: undefined } });
	} catch (error) {
		errors.push(error);
	}
	try {
		owner.stdin.end();
		const code = await withTimeout(owner.exited, 30_000, "Source TUI daemon owner did not finish teardown");
		fs.appendFileSync(
			lifecycle,
			`${JSON.stringify({ at: Date.now(), event: "daemon_owner_exited", exitCode: code })}\n`,
		);
		if (code !== 0)
			errors.push(new Error(`Source TUI daemon teardown failed (${code}); inspect daemon-sidecar.stderr`));
	} catch (error) {
		errors.push(error);
	} finally {
		try {
			if (daemon && isSameProcess(daemon.pid, daemon.startedAt)) {
				const owned = daemon;
				errors.push(new Error("Owned source TUI daemon survived its owner's teardown"));
				try {
					process.kill(owned.pid, "SIGKILL");
				} catch (error) {
					if (isSameProcess(owned.pid, owned.startedAt)) errors.push(error);
				}
				await until(
					() => (isSameProcess(owned.pid, owned.startedAt) ? undefined : true),
					"owned source TUI daemon to stop",
					5_000,
				);
			}
		} catch (error) {
			errors.push(error);
		} finally {
			try {
				if (owner.exitCode === null) owner.kill("SIGKILL");
				await withTimeout(owner.exited, 5_000, "Owned source TUI daemon owner was not reaped");
			} catch (error) {
				errors.push(error);
			}
		}
	}
	if (errors.length) throw new AggregateError(errors, "Source TUI host or daemon lifecycle failed");
	if (exitCode === undefined) throw new Error("Source TUI host did not produce an exit status");
	return exitCode;
}

function judge(
	result: StartupProbeResult,
	config: StartupProbeConfig,
	timeline: Record<string, unknown>[],
	frames: Record<string, unknown>[],
	stored: Record<string, unknown>[],
): void {
	const find = (name: string) => timeline.find(event => event.event === name);
	const targets = timeline.filter(event => event.target === true);
	const retained = find("note_retained");
	const held = find("write_held");
	const released = find("hold_released");
	const written = find("receipt_written");
	// `materialized`: a new ACP session after its own ensureOnDisk, neither fresh nor resumed.
	const initial = find("resumed") ?? find("fresh") ?? find("materialized");
	const primary = timeline.filter(event => event.event === "model_request" && event.purpose === "primary");
	const nonpersistent = config.stimulus === "nonpersistent" && !config.noBarrier;
	const ending = config.endsSession === true;
	const failure = (message: string, evidence?: Record<string, unknown>) =>
		result.violations.push({ message, ...evidence });
	result.writeAttempts = targets.filter(event => event.event === "write_attempt");
	result.writeConfirmations = targets.filter(
		event => event.event === "write_confirmed" || event.event === "write_committed",
	);
	result.turnOrder = timeline.filter(event => event.event === "agent_start" || event.event === "model_request");
	result.rpcResponses = frames.filter(frame => frame.type === "response");
	result.promptResults = frames.filter(frame => frame.type === "prompt_result");
	result.unsupportedSurfaces = timeline.filter(event => event.event === "unsupported_surface");
	result.control = {
		...result.control,
		observed: timeline.filter(event =>
			[
				"legacy_send_returned",
				"hold_released",
				"write_failed",
				"ownership_withdrawn",
				"ownership_refused",
				"no_barrier",
				"unsupported_surface",
			].includes(String(event.event)),
		),
	};
	for (const surface of result.unsupportedSurfaces)
		result.errors.push(`Unsupported ${surface.row}/${surface.storage}: ${surface.reason}`);
	for (const event of timeline) {
		if (event.event === "fixture_error") result.errors.push(String(event.error));
		if (event.event === "contract_violation") failure(String(event.error), event);
	}
	if (!find("finished")) result.errors.push("Missing completed real-host lifecycle evidence");
	if (result.unsupportedSurfaces.length) return;
	if (typeof retained?.entryId === "string") result.entryId = retained.entryId;
	if (!config.noBarrier && !nonpersistent) {
		if (!result.entryId || !held || !released)
			result.errors.push("Missing retained entry, held publication, or release evidence");
		if (held && released && Number(released.elapsedMs) - Number(held.elapsedMs) < config.holdMs - 1)
			result.errors.push("Backing publication was held for less than --hold-ms");
		if (
			!config.fresh &&
			config.stimulus !== "relocate" &&
			!result.writeAttempts.some(event => String(event.form).startsWith("append"))
		)
			result.errors.push("Resumed note never reached the actual storage append path");
		const notes = stored.filter(
			entry =>
				entry.type === "custom_message" &&
				["startup-write-probe", "rpc-startup-note"].includes(String(entry.customType)),
		);
		if ((ending ? notes.length > 1 : notes.length !== 1) || notes.some(entry => entry.id !== result.entryId))
			failure(
				ending
					? "Ended session published a duplicate or different startup entry"
					: "Independent final backing read must contain exactly the original startup note",
			);
		if (config.interface === "startup") {
			const acquired = find("receipt_acquired");
			if (!acquired || acquired.entryId !== result.entryId)
				result.errors.push("Missing matching real startup receipt");
			if (!ending && (!written || !isRecord(written.written) || written.written.entryId !== result.entryId))
				failure("Original receipt never confirmed its actual destination");
			if (
				["S06", "S07", "S09", "S10"].includes(config.row) &&
				isRecord(written?.written) &&
				(written.written.sessionId !== initial?.sessionId || written.written.sessionFile !== initial?.sessionFile)
			)
				failure("Same-session cancellation or context control replaced the startup receipt's session identity");
			const cancelled = find("receipt_rejected");
			if (ending && !written && (!cancelled || !isRecord(cancelled.state) || cancelled.state.status !== "cancelled"))
				failure("Session end neither confirmed nor cancelled the original receipt");
			if (acquired && released && Number(acquired.sequence) >= Number(released.sequence))
				failure("Receipt acquisition depended on releasing its own backing hold");
			if (written && isRecord(written.written)) {
				const snapshot = written.backing;
				if (!isRecord(snapshot) || !Array.isArray(snapshot.entries))
					result.errors.push("Written receipt lacks its independent backing read");
				else {
					const header = snapshot.entries.find(entry => isRecord(entry) && entry.type === "session");
					if (
						!snapshot.entries.some(entry => isRecord(entry) && entry.id === result.entryId) ||
						snapshot.file !== written.written.sessionFile ||
						!isRecord(header) ||
						header.id !== written.written.sessionId
					)
						failure(
							"Receipt resolved without the original entry at its actual backing session and path",
							written,
						);
				}
				if (
					!targets.some(
						event => event.event === "write_committed" && Number(event.sequence) < Number(written.sequence),
					)
				)
					failure("Receipt resolved before any real publication committed", written);
			}
		}
		if (config.holdMs > 30_000 && held && released) {
			const beats = timeline.filter(event => event.event === "heartbeat" && event.holding === true);
			if (beats.length < 2 || Number(beats.at(-1)?.elapsedMs) - Number(beats[0]?.elapsedMs) < config.holdMs - 2_000)
				result.errors.push("No live-event-loop heartbeat spans the timeout-length hold");
		}
		if (
			config.fresh &&
			(!isRecord(initial?.backing) ||
				initial.backing.raw !== "" ||
				!isRecord(held?.backing) ||
				held.backing.raw !== "")
		)
			failure("Fresh note did not force the first backing publication from an unmaterialized session");
	}
	for (const event of result.turnOrder) {
		if (config.noBarrier || nonpersistent) continue;
		const observed = event.observer === "loopback-recorder" ? event.observedHost : event;
		if (!isRecord(observed) || (event.observer === "loopback-recorder" && typeof observed.sequence !== "number")) {
			result.errors.push("A binary request lacks a causal host observation at HTTP arrival");
			continue;
		}
		if (observed.barrierInstalled === false) continue;
		// A successful logical replacement may run its new input without the old note.
		if (ending && observed.sessionId && observed.sessionId !== initial?.sessionId) continue;
		const backing =
			isRecord(event.backing) && Array.isArray(event.backing.entries) ? event.backing.entries : undefined;
		if (!backing) {
			result.errors.push("A run/setup observation lacks its independent backing read");
			continue;
		}
		if (!backing.some(entry => isRecord(entry) && entry.id === result.entryId))
			failure("Run/setup began while the startup entry was absent from backing storage", event);
		if (config.interface === "startup" && !isRecord(observed.receiptState))
			result.errors.push("A run/setup observation lacks causally observed startup receipt state");
		else if (
			config.interface === "startup" &&
			isRecord(observed.receiptState) &&
			observed.receiptState.status !== "written"
		)
			failure("Run/setup began without confirmed startup receipt state", event);
	}
	if (config.interface === "legacy") {
		if (!find("legacy_send_returned") || !find("legacy_input_wait_started"))
			result.errors.push("Legacy control did not reach the base send/write/input path");
		if (!result.violations.some(event => event.event === "model_request" && event.purpose === "primary"))
			result.errors.push("Legacy control did not observe a primary request while its note was unwritten");
	}
	if (!config.scenario) {
		const expected =
			config.stimulus === "replace-fork" || nonpersistent ? 0 : config.stimulus === "print-startup" ? 2 : 1;
		if (expected > 0 && primary.length === 0)
			result.errors.push("The selected host stimulus produced no primary model traffic");
		else if (primary.length !== expected)
			failure(`Expected ${expected} actual primary requests, observed ${primary.length}`);
		if (config.stimulus === "tui" && !primary.some(event => JSON.stringify(event.context).includes(input.trim())))
			failure("Primary model request did not contain the original PTY composer input");
		if (
			config.stimulus === "print-startup" &&
			(!JSON.stringify(primary[0]?.context).includes(setup.trim()) ||
				JSON.stringify(primary[0]?.context).includes(input.trim()) ||
				!JSON.stringify(primary[1]?.context).includes(input.trim()))
		)
			failure("Print input did not follow the startup extension turn");
		if (["rpc", "skill", "abort-and-prompt"].includes(config.stimulus)) {
			const id = `startup-${config.probeId}`;
			const responses = result.rpcResponses.filter(frame => frame.id === id);
			const results = result.promptResults.filter(frame => frame.id === id);
			if (primary.length === 1 && !JSON.stringify(primary[0].context).includes(input.trim()))
				failure("Primary request did not contain the original RPC input");
			if (
				responses.length !== 1 ||
				responses[0].success !== true ||
				results.length !== 1 ||
				results[0].status !== "completed" ||
				results[0].agentInvoked !== true ||
				frames.indexOf(responses[0]) >= frames.indexOf(results[0])
			)
				failure("Original RPC input lost its one response-before-own-result contract");
		}
	}
	if (config.stimulus === "yield-receipt") {
		const committed = timeline.filter(event => event.event === "delivery_committed");
		if (
			committed.length !== 1 ||
			find("delivery_rejected") ||
			(!config.noBarrier && Number(committed[0]?.sequence) <= Number(written?.sequence))
		)
			failure("Yield delivery lost its own receipt or committed before the startup write");
	}
	if (config.noBarrier && (find("receipt_acquired") || find("recovery_started") || targets.length))
		failure("Ordinary session allocated startup receipt/recovery work");
	if (nonpersistent) {
		const refused = find("nonpersistent_refusal");
		if (!refused || !String(refused.error).includes("persistent session"))
			failure("Nonpersistent startup operation did not explicitly refuse a backing receipt");
		if (
			refused?.barrierOpen !== false ||
			find("checkpoint")?.barrierOpen !== false ||
			find("receipt_acquired") ||
			find("recovery_started") ||
			stored.length ||
			primary.length
		)
			failure("Nonpersistent refusal opened the barrier, allocated recovery, or claimed persistence");
	}
	if (["S03", "S04", "S05"].includes(config.row) || config.fault === "lost-ack") {
		if (!targets.some(event => event.event === "write_failed") || !find("recovery_started"))
			result.errors.push("Required real publication fault/product-owned recovery was not exercised");
		if (
			!timeline.some(
				event =>
					(isRecord(event.state) && event.state.status === "failed") ||
					(isRecord(event.receiptState) && event.receiptState.status === "failed"),
			)
		)
			failure("Receipt never exposed the failed publication state");
	}
	if (config.fault === "lost-ack") {
		if (
			!targets.some(event => event.event === "write_committed" && event.attempt === 1) ||
			!targets.some(event => event.event === "write_failed" && event.attempt === 1)
		)
			result.errors.push("Lost-ack control did not commit a real publication before reporting failure");
	}
	if (config.row === "S05") {
		const starts = timeline.filter(event => event.event === "recovery_started");
		const settles = timeline.filter(event => event.event === "recovery_settled");
		if (starts.length < 7) result.errors.push("Insufficient real recovery attempts to observe the capped backoff");
		for (const [index, start] of starts.entries()) {
			if (start.active !== 1) failure("Recovery attempts overlapped", start);
			const previous = index
				? settles.find(event => event.attempt === starts[index - 1].attempt)
				: targets.find(event => event.event === "write_failed");
			const expected = Math.min(250 * 2 ** index, 5_000);
			const delay = Number(start.elapsedMs) - Number(previous?.elapsedMs);
			if (!previous || delay < expected - 25)
				failure("Recovery started before its product backoff deadline", { ...start, delay, expected });
			if (delay > expected + 2_000)
				result.errors.push(`Recovery delay ${delay}ms cannot establish the ${expected}ms schedule on this host`);
		}
		if (
			timeline.some(
				event =>
					event.event === "heartbeat" &&
					event.barrierOpen === true &&
					Number(event.sequence) < Number(written?.sequence),
			)
		)
			failure("A recovery timer opened the barrier without confirmed entry state");
	}
	if (config.row === "S14" && config.stimulus === "relocate") {
		const move = find("persistence_notice");
		if (!move || !isRecord(written?.written) || written.written.sessionFile !== move.to || move.from === move.to)
			failure("Relocation receipt did not follow the retained entry to its confirmed sibling");
		if (!find("ownership_withdrawn") || !find("ownership_refused") || !find("recovery_started"))
			result.errors.push("Relocation did not exercise ownership loss followed by product-owned recovery");
	}
	if (config.stimulus.startsWith("move-") || config.stimulus === "project-adopt") {
		const started = find(config.stimulus === "project-adopt" ? "adopt_freeze_started" : "move_started");
		const completed = find(config.stimulus === "project-adopt" ? "adopt_moved" : "move_completed");
		const refused = find(config.stimulus === "project-adopt" ? "adopt_refused" : "move_refused");
		if (!started || !released || Number(started.sequence) >= Number(released.sequence))
			result.errors.push("The explicit move did not start while the startup write was still held");
		if (!completed && !refused)
			result.errors.push("The explicit move neither completed nor reported its real refusal");
		if (config.stimulus === "move-same-bucket" && !completed)
			failure("Supported same-bucket move did not succeed", refused);
		if (
			completed &&
			(completed.sessionId !== initial?.sessionId ||
				!isRecord(completed.backing) ||
				!Array.isArray(completed.backing.entries) ||
				!completed.backing.entries.some(entry => isRecord(entry) && entry.id === result.entryId))
		)
			failure("A completed move lost the session identity or the retained startup entry", completed);
		if (config.stimulus === "move-same-bucket" && completed && completed.sessionFile !== initial?.sessionFile)
			failure("Same-bucket move changed the journal path", completed);
		if (refused) {
			if (refused.sessionId !== initial?.sessionId || refused.sessionFile !== initial?.sessionFile)
				failure("A refused move did not roll back the session identity and journal path", refused);
			if (
				refused.barrierOpen === true &&
				(!isRecord(refused.receiptState) || refused.receiptState.status !== "written")
			)
				failure("A refused move opened the unwritten startup barrier", refused);
		}
		if (find("held_input_cancelled") || !find("held_input_completed"))
			failure("Input held across the explicit move did not run once after the note was written");
	}
	if (config.stimulus === "replace-fork") {
		const fork = find("fork_completed");
		if (!find("old_input_cancelled") || fork?.changed !== true || fork.originalId === fork.sessionId)
			failure("Successful fork did not cancel the old held input before draining");
	}
	if (config.row === "S15") {
		const returned = find("session_start_returned");
		if (!find("startup_awaiting_written") || !find("startup_written_returned") || !returned)
			result.errors.push("Startup acquisition or its eventual written observer did not complete");
		else if (Number(returned.sequence) >= Number(released?.sequence))
			failure("Startup receipt acquisition waited for its own write/send hold");
	}
}

export async function readBacking(
	file: string,
	config: StartupProbeConfig,
	reader: InstanceType<typeof SQL> | undefined,
) {
	if (reader && config.table) return readSqlBacking(reader, config.table, file);
	return (await readBackingFile(file)).raw;
}

/** Evaluate captured real output. Kept outside `finally` so no evaluation fault can mask the run's outcome. */
async function evaluateEvidence(
	result: StartupProbeResult,
	config: StartupProbeConfig,
	reader: InstanceType<typeof SQL> | undefined,
): Promise<void> {
	if (result.notApplicable || result.unreachable || result.proofGap) return;
	const { out, work } = config;
	const timeline = parseJsonlLenient<unknown>(await Bun.file(path.join(out, "timeline.jsonl")).text())
		.filter(isRecord)
		.sort((a, b) => Number(a.sequence) - Number(b.sequence));
	const wire = parseJsonlLenient<unknown>(await Bun.file(path.join(out, "wire-timeline.jsonl")).text()).filter(
		isRecord,
	);
	const frames = wire
		.filter(event => event.direction === "stdout" && isRecord(event.frame))
		.map(event => event.frame as Record<string, unknown>);
	const tickets = wire.filter(
		event =>
			event.direction === "stdin" &&
			isRecord(event.frame) &&
			(event.frame.type === "prompt" || event.frame.type === "abort_and_prompt"),
	);
	for (const id of new Set(tickets.map(event => (event.frame as Record<string, unknown>).id))) {
		if (tickets.filter(event => (event.frame as Record<string, unknown>).id === id).length !== 1)
			result.violations.push({ message: "An original RPC ticket was resubmitted", id });
	}
	const identity = timeline.find(event => event.event === "storage_identity") ?? { storage: "file", root: work };
	await Bun.write(path.join(out, "storage-identity.json"), JSON.stringify(identity, null, 2));
	const invocation = (await Bun.file(path.join(out, "invocation.json")).json()) as Record<string, unknown>;
	invocation.storageIdentity = identity;
	await Bun.write(path.join(out, "invocation.json"), JSON.stringify(invocation, null, 2));
	// Parent readback remains independent of the child's adapter and its local index.
	const receipt = timeline.find(event => event.event === "receipt_written");
	const initial = timeline.find(
		event => event.event === "resumed" || event.event === "fresh" || event.event === "materialized",
	);
	const moved =
		config.stimulus.startsWith("move-") || config.stimulus === "project-adopt" || config.scenario === "typed-move";
	// The host's last manager path after a move; the receipt may name the path it was written at first.
	const finalLocation = moved
		? (timeline.findLast(event => event.event === "final_location") ??
			timeline.findLast(event => event.event === "finished"))
		: undefined;
	const candidates = [
		finalLocation?.sessionFile,
		isRecord(receipt?.written) ? receipt.written.sessionFile : undefined,
		initial?.sessionFile,
	];
	const file = candidates.find((value): value is string => typeof value === "string");
	const raw = file ? await readBacking(file, config, reader) : "";
	await Bun.write(path.join(out, "backing-final.jsonl"), raw);
	await Bun.write(path.join(out, "backing-final.json"), JSON.stringify({ file, table: config.table, raw }, null, 2));
	judge(result, config, timeline, frames, parseJsonlLenient<unknown>(raw).filter(isRecord));
	if (config.row === "S14" && (config.stimulus === "relocate" || moved)) {
		const copies: unknown = await Bun.file(path.join(out, "backing-all.json")).json();
		if (!Array.isArray(copies)) throw new Error("Missing independent relocation path reads");
		const entries = copies
			.filter(isRecord)
			.flatMap(copy => (Array.isArray(copy.entries) ? copy.entries : []))
			.filter(isRecord);
		const id = timeline.find(event => event.event === "note_retained")?.entryId;
		if (entries.filter(entry => entry.id === id).length !== 1)
			result.violations.push({
				message: "Relocation duplicated or lost the original entry across backing paths",
				entryId: id,
			});
	}
}

export async function finalizeProbe(
	result: StartupProbeResult,
	config: StartupProbeConfig,
	reader: InstanceType<typeof SQL> | undefined,
): Promise<void> {
	const { out } = config;
	try {
		await evaluateEvidence(result, config, reader);
	} catch (error) {
		result.errors.push(`Evidence evaluation failed: ${errorMessage(error)}`);
	} finally {
		if (reader) {
			try {
				if (config.table) {
					const tables = [
						...["", "_parts", "_blobs", "_refs"].map(suffix => `${config.table}${suffix}`),
						config.leaseTable ?? `${config.table}_leases`,
					];
					try {
						await reader.unsafe(`DROP TABLE IF EXISTS ${tables.join(", ")}`);
						try {
							await Bun.write(path.join(out, "storage-cleanup.json"), JSON.stringify({ tables, dropped: true }));
						} catch (error) {
							result.errors.push(`Could not persist table cleanup evidence: ${errorMessage(error)}`);
						}
					} catch (error) {
						result.errors.push(`Could not drop probe-owned table: ${errorMessage(error)}`);
					}
				}
			} finally {
				try {
					await reader.end();
				} catch (error) {
					result.errors.push(`Could not close probe reader: ${errorMessage(error)}`);
				}
			}
		}
	}
	result.verdict = result.errors.length
		? "fixture_error"
		: result.violations.length
			? "ordering_violation"
			: result.unreachable
				? "unreachable"
				: result.notApplicable
					? "not_applicable"
					: "ordered";
	result.exitCode = result.verdict === "fixture_error" ? 2 : result.verdict === "ordering_violation" ? 1 : 0;
	let resultPersisted = false;
	try {
		await Bun.write(path.join(out, "result.json"), JSON.stringify(result, null, 2));
		resultPersisted = true;
		await Bun.write(path.join(out, "artifact-hashes.json"), JSON.stringify(await hashes(out), null, 2));
	} catch (error) {
		result.errors.push(`Evidence persistence failed: ${errorMessage(error)}`);
		result.verdict = "fixture_error";
		result.exitCode = 2;
		if (resultPersisted) {
			try {
				await Bun.write(path.join(out, "result.json"), JSON.stringify(result, null, 2));
			} catch (resultError) {
				throw new AggregateError([error, resultError], "Evidence persistence and failure reporting failed");
			}
		}
		throw error;
	}
}

interface SourceProofProvenance {
	host: { sourceRoot: string; backend: string; head: string; parents: string[] };
	aliases: Record<string, string[]>;
	fixtureHashes: Record<string, string>;
}

async function sourceProofProvenance(root: string): Promise<SourceProofProvenance> {
	const repository = vcs.repoForDisplay(root);
	if (!repository) throw new Error(`No repository owns --source-root ${root}`);
	const revision = await repository.headId();
	if (!revision) throw new Error("Could not resolve source working-copy head");
	const commit = await repository.commitDetails(revision);
	return {
		host: { sourceRoot: root, backend: repository.kind(), head: commit.sha, parents: commit.parents },
		aliases: await sourceAliases(root),
		fixtureHashes: await hashes(import.meta.dir),
	};
}

export async function runStartupProbe(
	options: RunStartupProbeOptions,
	getProvenance?: () => Promise<SourceProofProvenance>,
): Promise<StartupProbeResult> {
	const out = path.resolve(options.out);
	const root = path.resolve(options.sourceRoot);
	await fs.promises.mkdir(out, { recursive: true });
	if ((await fs.promises.readdir(out)).length) throw new Error("--out must be a new or empty evidence directory");
	const work = path.join(out, "host");
	await fs.promises.mkdir(work);
	const config: StartupProbeConfig = {
		...options.proofCase?.config,
		row: options.row ?? "S02",
		stimulus: options.proofCase?.config?.stimulus ?? options.stimulus ?? "rpc",
		interface: options.interface,
		holdMs: options.holdMs,
		out,
		work,
		probeId: Bun.randomUUIDv7(),
		storage: options.storage ?? "file",
	};
	if (config.storage === "postgres") {
		if (!options.dsnFile) throw new Error("PostgreSQL proof requires --dsn-file for a disposable database");
		config.dsnFile = await disposableDsnFile(options.dsnFile);
		config.table = `omp_startup_${Bun.randomUUIDv7().replaceAll("-", "")}`;
	}
	const result: StartupProbeResult = {
		verdict: "fixture_error",
		exitCode: 2,
		row: config.row,
		stimulus: options.proofCase?.stimulus ?? config.stimulus,
		violations: [],
		errors: [],
		childExitCode: null,
		out,
		control: {
			interface: config.interface,
			fault: config.fault ?? "none",
			noBarrier: config.noBarrier ?? false,
			ownershipFault:
				config.row === "S14" ? "withdraw original manager claim and refuse its reacquisition" : undefined,
			storage: config.storage,
			table: config.table,
		},
	};
	let reader: InstanceType<typeof SQL> | undefined;
	await Bun.write(
		path.join(out, "invocation.json"),
		JSON.stringify(
			{
				argv: options.invocation ?? Bun.argv,
				config,
				requestedSourceRoot: root,
			},
			null,
			2,
		),
	);
	try {
		const provenance = await (getProvenance?.() ?? sourceProofProvenance(root));
		await Bun.write(
			path.join(out, "invocation.json"),
			JSON.stringify(
				{
					argv: options.invocation ?? Bun.argv,
					config,
					route: options.proofCase?.route,
					host: provenance.host,
					storage: { adapter: config.storage, table: config.table, dsnFile: config.dsnFile },
					excludedAgentInstances: EXCLUDED_AGENT_INSTANCES,
					scheduledContinuationSources: SCHEDULED_CONTINUATION_SOURCES,
					remainingSourceStimuli: REMAINING_SOURCE_STIMULI,
				},
				null,
				2,
			),
		);
		const aliasFile = path.join(out, "source-paths.json");
		await Bun.write(
			aliasFile,
			JSON.stringify(
				{
					extends: path.join(root, "packages/tsconfig.workspace.json"),
					compilerOptions: { paths: provenance.aliases },
				},
				null,
				2,
			),
		);
		const configFile = path.join(out, "config.json");
		await Bun.write(configFile, JSON.stringify(config, null, 2));
		await Bun.write(path.join(out, "fixture-hashes.json"), JSON.stringify(provenance.fixtureHashes, null, 2));
		if (config.dsnFile) reader = new SQL((await Bun.file(config.dsnFile).text()).trim());
		const readFile = (file: string) => readBacking(file, config, reader);
		if (config.stimulus === "relocate" && config.storage === "postgres") {
			const applicability = await captureSqlSiblingApplicability(root, {
				head: provenance.host.head,
				parents: provenance.host.parents,
				upstreamMain: (await vcs.git(root)?.resolveRef("upstream/main")) ?? null,
			});
			await Bun.write(path.join(out, "applicability.json"), JSON.stringify(applicability, null, 2));
			if (applicability.eligible) result.notApplicable = applicability;
			else result.errors.push(applicability.reason);
		} else if (options.proofCase?.rpc) {
			const scenario = options.proofCase.rpc;
			const driven = await driveRpcScenario(
				[
					process.execPath,
					"--tsconfig-override",
					aliasFile,
					path.join(import.meta.dir, "rpc.ts"),
					config.scenario ?? "startup",
					configFile,
				],
				environment(work),
				config,
				scenario,
				{ holdMs: config.holdMs, readBacking: readFile, noBarrier: config.noBarrier },
			);
			result.childExitCode = driven.exitCode;
		} else {
			const command = [
				process.execPath,
				"--tsconfig-override",
				aliasFile,
				path.join(import.meta.dir, "host.ts"),
				configFile,
			];
			result.childExitCode =
				config.stimulus === "tui"
					? await driveSourceTui(command, config, root, aliasFile)
					: await driveHost(command, config);
		}
		if (!result.notApplicable && result.childExitCode !== 0)
			result.errors.push(`Real host exited ${result.childExitCode}; inspect its raw captures`);
	} catch (error) {
		if (error instanceof ContractViolation) result.violations.push({ message: error.message });
		else result.errors.push(probeErrorMessage(error));
	} finally {
		await finalizeProbe(result, config, reader);
	}
	return result;
}

export async function runStartupProof(
	options: RunStartupProbeOptions & { row: string },
): Promise<{ exitCode: 0 | 1 | 2; rows: Record<string, unknown>[] }> {
	const out = path.resolve(options.out);
	await fs.promises.mkdir(out, { recursive: true });
	if ((await fs.promises.readdir(out)).length) throw new Error("--out must be a new or empty evidence directory");
	const selected = selectProofCases(options.row, options.interface === "legacy");
	const results: StartupProbeResult[] = [];
	let provenance: Promise<SourceProofProvenance> | undefined;
	const getProvenance = () => (provenance ??= sourceProofProvenance(path.resolve(options.sourceRoot)));
	for (const [index, proofCase] of selected.entries()) {
		results.push(
			await runStartupProbe(
				{
					...options,
					row: proofCase.row,
					stimulus: proofCase.stimulus,
					proofCase,
					out: path.join(
						out,
						proofCase.row,
						`${String(index + 1).padStart(3, "0")}-${proofCase.rpc ? "rpc" : proofCase.stimulus}`,
					),
				},
				getProvenance,
			),
		);
	}
	return summarizeProof(options, out, results);
}

/** Shared source/binary row manifests, hashes and verdict aggregation. */
export async function summarizeProof(
	options: Pick<RunStartupProbeOptions, "storage" | "invocation"> & { row: string },
	out: string,
	results: StartupProbeResult[],
): Promise<{ exitCode: 0 | 1 | 2; rows: Record<string, unknown>[] }> {
	const rows = (options.row === "all" ? PROOF_ROWS : [options.row]).map(row => {
		const runs = results.filter(result => result.row === row);
		const applicable = runs.filter(result => result.verdict !== "not_applicable" && result.verdict !== "unreachable");
		const verdict =
			!runs.length || runs.some(result => result.exitCode === 2)
				? "fixture_error"
				: runs.some(result => result.exitCode === 1)
					? "ordering_violation"
					: applicable.length
						? "ordered"
						: runs.some(result => result.unreachable)
							? "unreachable"
							: "not_applicable";
		return {
			row,
			verdict,
			// Kept apart from verdicts: an approved automatic-repair exclusion is evidence, not a pass.
			notApplicable: runs
				.filter(result => result.notApplicable)
				.map(result => ({
					stimulus: result.stimulus,
					out: result.out,
					evidence: result.notApplicable,
				})),
			unreachable: runs
				.filter(result => result.unreachable)
				.map(result => ({
					stimulus: result.stimulus,
					out: result.out,
					evidence: result.unreachable,
				})),
			runs: runs.map(result => ({
				stimulus: result.stimulus,
				verdict: result.verdict,
				out: result.out,
				unsupportedSurfaces: result.unsupportedSurfaces,
				proofGap: result.proofGap,
				errors: result.errors,
			})),
		};
	});
	const rowHashes: Record<string, unknown> = {};
	for (const row of rows) {
		const runs = results.filter(result => result.row === row.row);
		const invocations: unknown[] = [];
		const manifests: Record<string, unknown>[] = [];
		for (const run of runs) {
			invocations.push(await Bun.file(path.join(run.out, "invocation.json")).json());
			manifests.push({
				stimulus: run.stimulus,
				out: run.out,
				hashes: await Bun.file(path.join(run.out, "artifact-hashes.json")).json(),
			});
		}
		const directory = path.join(out, row.row);
		await Bun.write(path.join(directory, "invocation.json"), JSON.stringify({ row: row.row, invocations }, null, 2));
		await Bun.write(path.join(directory, "result.json"), JSON.stringify(row, null, 2));
		await Bun.write(path.join(directory, "run-artifacts.json"), JSON.stringify(manifests, null, 2));
		const digest = await hashes(directory);
		await Bun.write(path.join(directory, "artifact-hashes.json"), JSON.stringify(digest, null, 2));
		rowHashes[row.row] = digest;
	}
	await Bun.write(path.join(out, "row-artifact-hashes.json"), JSON.stringify(rowHashes, null, 2));
	const exitCode = rows.some(row => row.verdict === "fixture_error")
		? 2
		: rows.some(row => row.verdict === "ordering_violation")
			? 1
			: 0;
	await Bun.write(
		path.join(out, "summary.json"),
		JSON.stringify(
			{
				argv: options.invocation ?? Bun.argv,
				storage: options.storage ?? "file",
				exitCode,
				notApplicable: rows.flatMap(row => row.notApplicable.map(item => ({ row: row.row, ...item }))),
				unreachable: rows.flatMap(row => row.unreachable.map(item => ({ row: row.row, ...item }))),
				rows,
			},
			null,
			2,
		),
	);
	await Bun.write(path.join(out, "artifact-hashes.json"), JSON.stringify(await hashes(out), null, 2));
	return { exitCode, rows };
}
