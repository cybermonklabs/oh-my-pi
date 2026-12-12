import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, isRecord, parseJsonlLenient, withTimeout } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import { SQL } from "bun";
import { sha256File } from "../../../src/utils/file-hash";
import { BINARY_CONFIG_ENV, type BinaryProbeConfig } from "./binary-host";
import type { WireFrame } from "../../helpers/raw-rpc";
import { selectProofCases, type ProofCase } from "./proof-cases";
import { driveRpcScenario } from "./rpc-driver";
import { ContractViolation } from "./rpc-scenarios";
import {
	type RunStartupProbeOptions,
	type StartupProbeResult,
	disposableDsnFile,
	driveHost,
	environment,
	finalizeProbe,
	hashes,
	readBacking as readProbeBacking,
	summarizeProof,
} from "./run";
import input from "./input.md" with { type: "text" };
import { searchAdoptionSurface, searchHeaderRecoverySurface } from "./adoption-surface";
import { captureSqlSiblingApplicability, type SourceRevision } from "./sql-applicability";
import { captureBinaryArrival, mergeBinaryTimelines } from "./binary-timeline";
import { probeErrorMessage } from "./evidence";

const fixture = path.join(import.meta.dir, "binary-host.ts");

type RunBinaryProbeOptions = Omit<RunStartupProbeOptions, "sourceRoot"> & { binary: string };

interface BinaryProofProvenance {
	host: {
		binary: string;
		sha256: string;
		version: string;
		versionExitCode: number;
		sourceRoot?: string;
		revision?: string;
		revisionEvidence: string;
	};
	fixtureHashes: Record<string, string>;
}

async function binaryProofProvenance(options: RunBinaryProbeOptions, work: string): Promise<BinaryProofProvenance> {
	const binary = path.resolve(options.binary);
	const version = Bun.spawnSync([binary, "--version"], { env: environment(work), timeout: 30_000 });
	return {
		host: {
			binary,
			sha256: await sha256File(binary),
			version: version.stdout.toString().trim(),
			versionExitCode: version.exitCode,
			sourceRoot: options.binarySourceRoot,
			revision: options.binaryRevision,
			revisionEvidence: "Caller-supplied exact binary source export; not inferred from the version string",
		},
		fixtureHashes: await hashes(import.meta.dir),
	};
}

function binaryMode(proofCase: ProofCase, stimulus: string): BinaryProbeConfig["binaryMode"] {
	if (stimulus === "acp") return "acp";
	if (proofCase.rpc) return "scenario";
	if (["rpc", "skill", "abort-and-prompt"].includes(stimulus)) return "rpc";
	if (stimulus === "print" || stimulus === "print-startup") return "print";
	if (stimulus === "tui") return "tui";
	return "internal";
}

/** The binary revision's CLI SQL defaults (`sql-session-storage.ts` DEFAULT_TABLE / DEFAULT_LEASE_TABLE). */
const BINARY_DEFAULT_SQL_TABLE = "omp_session_files";
const BINARY_DEFAULT_SQL_LEASE_TABLE = "omp_session_leases";

async function readyFile(file: string, timeoutMs: number): Promise<Record<string, unknown>> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		try {
			const value: unknown = await Bun.file(file).json();
			if (isRecord(value)) return value;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${path.basename(file)}`);
		await Bun.sleep(25);
	}
}

/**
 * Real newline-delimited ACP through the binary's own stdio. On PostgreSQL the first
 * `session/new` is an excluded warm-up that arms the storage-only factory hand-off; the
 * second is the only measured session. The prompt is sent after the startup write is held.
 */
async function driveBinaryAcp(
	command: string[],
	env: Record<string, string | undefined>,
	config: BinaryProbeConfig,
): Promise<number> {
	await Bun.write(
		path.join(config.out, "capture-layout.json"),
		JSON.stringify(
			{
				acp: ["acp-client-to-host.raw", "acp-host-to-client.raw"],
				stderr: "stderr.raw",
				wire: "wire-timeline.jsonl",
			},
			null,
			2,
		),
	);
	const wire = fs.openSync(path.join(config.out, "wire-timeline.jsonl"), "wx");
	const log = (direction: string, frame: unknown) =>
		fs.writeSync(wire, `${JSON.stringify({ at: Date.now(), direction, frame })}\n`);
	const child = Bun.spawn(command, { cwd: config.work, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const stderr = Bun.write(path.join(config.out, "stderr.raw"), child.stderr);
	const toHost = new WritableStream<Uint8Array>({
		async write(chunk) {
			fs.appendFileSync(path.join(config.out, "acp-client-to-host.raw"), chunk);
			child.stdin.write(chunk);
			await child.stdin.flush();
		},
		close() {
			child.stdin.end();
		},
	});
	const fromHost = child.stdout.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				fs.appendFileSync(path.join(config.out, "acp-host-to-client.raw"), chunk);
				controller.enqueue(chunk);
			},
		}),
	);
	const client: Client = {
		requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
		sessionUpdate: async update => {
			log("acp-session-update", update);
		},
	};
	const connection = new ClientSideConnection(() => client, ndJsonStream(toHost, fromHost));
	const readyTimeout = config.holdMs + 60_000;
	try {
		await withTimeout(
			(async () => {
				log("acp-request", await connection.initialize({ protocolVersion: 1, clientCapabilities: {} }));
				if (config.storage === "postgres") {
					const warmup = await connection.newSession({ cwd: config.work, mcpServers: [] });
					log("acp-warmup-session", { ...warmup, measured: false });
					const ready = await readyFile(path.join(config.work, "acp-warmup-ready.json"), readyTimeout);
					if (ready.error || ready.strictManagerIdentity !== true)
						throw new Error(
							`ACP SQL warm-up failed: ${String(ready.error ?? "strict identity was not observed")}`,
						);
				}
				const opened = await connection.newSession({ cwd: config.work, mcpServers: [] });
				log("acp-measured-session", { ...opened, measured: true });
				const ready = await readyFile(path.join(config.work, "acp-measured-ready.json"), readyTimeout);
				if (ready.error || ready.strictManagerIdentity !== true || ready.sessionId !== opened.sessionId)
					throw new Error(
						`ACP measured session was not captured with strict identity: ${String(ready.error ?? "")}`,
					);
				if (!config.noBarrier) {
					const held = await readyFile(path.join(config.work, "acp-startup-held.json"), readyTimeout);
					if (held.error) throw new Error(`ACP startup hold failed: ${String(held.error)}`);
				}
				const prompt = { sessionId: opened.sessionId, prompt: [{ type: "text" as const, text: input }] };
				log("acp-stimulus", prompt);
				log("acp-prompt-result", await connection.prompt(prompt));
			})(),
			config.holdMs + 120_000,
			"Binary ACP host did not complete the measured session",
		);
	} finally {
		await toHost.close().catch(() => undefined);
		try {
			await withTimeout(child.exited, 60_000, "Binary ACP host did not exit after stdin EOF");
		} catch {
			child.kill("SIGKILL");
			await child.exited;
		}
		await Promise.allSettled([stderr, connection.closed]);
		fs.closeSync(wire);
	}
	return child.exitCode ?? 1;
}

function lastUserText(messages: unknown): string {
	if (!Array.isArray(messages)) return "";
	const last = messages.findLast(
		message => isRecord(message) && (message.role === "user" || message.role === "developer"),
	);
	if (!isRecord(last)) return "";
	if (typeof last.content === "string") return last.content;
	if (!Array.isArray(last.content)) return "";
	return last.content.map(part => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
}

function completion(text: string): Response {
	const created = Math.floor(Date.now() / 1000);
	const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
		`data: ${JSON.stringify({ id: "startup-proof", object: "chat.completion.chunk", created, model: "probe", choices, ...extra })}\n\n`;
	return new Response(
		chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]) +
			chunk([{ index: 0, delta: {}, finish_reason: "stop" }]) +
			chunk([], { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) +
			"data: [DONE]\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	);
}

/** The driver's loopback model endpoint for one binary run. */
interface ProbeRecorder {
	url: string;
	stop(): void;
}

/**
 * Loopback model endpoint for the binary's registered provider. Every request is a real HTTP
 * request from the binary; before answering, the driver reads the backing store independently
 * and records it. Outcomes mirror the shared RPC fixture's scripted model.
 */
function startRecorder(
	config: BinaryProbeConfig,
	readBacking: (file: string) => Promise<string>,
	observe: { frame?: (frame: WireFrame) => void },
): ProbeRecorder {
	const file = path.join(config.out, "recorder.jsonl");
	const firstModel = Promise.withResolvers<void>();
	let finish: (() => void) | undefined;
	let calls = 0;
	const sessionFiles = (): string[] => {
		const files = new Set<string>();
		let timeline: Record<string, unknown>[] = [];
		try {
			timeline = parseJsonlLenient<unknown>(fs.readFileSync(path.join(config.out, "timeline.jsonl"), "utf8")).filter(
				isRecord,
			);
		} catch {
			// The host has not written its first observation yet.
		}
		for (const event of timeline) {
			if (typeof event.sessionFile === "string") files.add(event.sessionFile);
			if (isRecord(event.written) && typeof event.written.sessionFile === "string")
				files.add(event.written.sessionFile);
		}
		if (config.storage !== "postgres") {
			const names = new Set(Array.from(files, file => path.basename(file)));
			for (const name of names) {
				for (const match of new Bun.Glob(`**/${name}`).scanSync({ cwd: config.work, absolute: true }))
					files.add(match);
			}
		}
		return [...files];
	};
	const note = async (
		arrival: { at: number; observedHost: Record<string, unknown> },
		purpose: "primary" | "setup",
		context: unknown,
		text: string,
	) => {
		const reads = await Promise.all(
			sessionFiles().map(async target => ({ file: target, raw: await readBacking(target) })),
		);
		const backing = {
			file: reads[0]?.file,
			raw: reads[0]?.raw ?? "",
			entries: reads.flatMap(read => parseJsonlLenient<unknown>(read.raw).filter(isRecord)),
			others: reads.slice(1),
		};
		fs.appendFileSync(
			file,
			`${JSON.stringify({ event: "model_request", observer: "loopback-recorder", purpose, ...arrival, readCompletedAt: Date.now(), context, text, backing })}\n`,
		);
		observe.frame?.(
			purpose === "primary"
				? {
						type: "notice",
						level: "info",
						source: "startup-rpc-model",
						message: JSON.stringify({ call: ++calls, text }),
					}
				: { type: "notice", level: "info", source: "startup-rpc-setup", message: "setup model request" },
		);
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/control/first-model") {
				await firstModel.promise;
				return new Response("observed");
			}
			if (url.pathname === "/control/finish") {
				finish?.();
				return new Response("finished");
			}
			const arrival = captureBinaryArrival(config.out);
			if (url.pathname === "/v1/systemone") {
				const body: unknown = await request.json();
				await note(arrival, "setup", body, "native prewalk judgment");
				return Response.json({
					model: "startup-probe-judge",
					answers: {
						route: {
							type: "choice",
							choice: "direct",
							probabilities: { prewalk: 0.05, primary: 0.1, direct: 0.85 },
							confidence: 0.85,
						},
					},
					usage: { input_tokens: 8, output_tokens: 2 },
				});
			}
			if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
			const body = (await request.json()) as Record<string, unknown>;
			const text = lastUserText(body.messages);
			const signal = request.signal;
			const hold = text.includes("long turn") ? Promise.withResolvers<void>() : undefined;
			const onAbort = () => hold?.resolve();
			if (hold) {
				finish = hold.resolve;
				signal.addEventListener("abort", onAbort, { once: true });
				if (signal.aborted) hold.resolve();
			}
			try {
				await note(arrival, "primary", body.messages, text);
				firstModel.resolve();
				if (hold) await hold.promise;
			} finally {
				signal.removeEventListener("abort", onAbort);
				if (hold && finish === hold.resolve) finish = undefined;
			}
			if (text.includes("owned failure"))
				return Response.json(
					{ error: { message: "owned RPC failure", type: "invalid_request_error" } },
					{ status: 400 },
				);
			return completion(text.includes("Return the startup") ? "startup probe completed" : "RPC probe completed");
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

export async function runBinaryProbe(
	options: RunBinaryProbeOptions & { proofCase: ProofCase },
	getProvenance?: (work: string) => Promise<BinaryProofProvenance>,
): Promise<StartupProbeResult> {
	const out = path.resolve(options.out);
	await fs.promises.mkdir(out, { recursive: true });
	if ((await fs.promises.readdir(out)).length) throw new Error("--out must be a new or empty evidence directory");
	const work = path.join(out, "host");
	await fs.promises.mkdir(work);
	const proofCase = options.proofCase;
	const storage = options.storage ?? "file";
	const stimulus = proofCase.config?.stimulus ?? proofCase.stimulus;
	const config: BinaryProbeConfig = {
		...proofCase.config,
		row: proofCase.row,
		stimulus,
		interface: options.interface,
		holdMs: options.holdMs,
		nativeCostRefusal: proofCase.rpc?.name.startsWith("P06") ?? false,
		modelId: stimulus === "header-recovery" ? "google/gemini-3.5-flash" : "probe",
		out,
		work,
		probeId: Bun.randomUUIDv7(),
		storage,
		endpoint: "",
		binaryMode: binaryMode(proofCase, stimulus),
	};
	const result: StartupProbeResult = {
		verdict: "fixture_error",
		exitCode: 2,
		row: config.row,
		stimulus: proofCase.stimulus,
		violations: [],
		errors: [],
		childExitCode: null,
		out,
		control: {
			interface: config.interface,
			fault: config.fault ?? "none",
			noBarrier: config.noBarrier ?? false,
			storage,
		},
	};
	let reader: InstanceType<typeof SQL> | undefined;
	let recorder: ProbeRecorder | undefined;
	await Bun.write(
		path.join(out, "invocation.json"),
		JSON.stringify(
			{
				argv: options.invocation ?? Bun.argv,
				route: proofCase.route,
				config,
				host: { binary: path.resolve(options.binary) },
			},
			null,
			2,
		),
	);
	try {
		if (storage === "postgres") {
			if (!options.dsnFile) throw new Error("PostgreSQL proof requires --dsn-file for a disposable database");
			config.dsnFile = await disposableDsnFile(options.dsnFile);
			if (stimulus === "acp") {
				// ACP SQL must use the binary's own default store/table; the fixture store shares it.
				config.table = BINARY_DEFAULT_SQL_TABLE;
				config.leaseTable = BINARY_DEFAULT_SQL_LEASE_TABLE;
			} else config.table = `omp_startup_${Bun.randomUUIDv7().replaceAll("-", "")}`;
			reader = new SQL((await Bun.file(config.dsnFile).text()).trim());
		}
		const provenance = await (getProvenance?.(work) ?? binaryProofProvenance(options, work));
		const binary = provenance.host.binary;
		await Bun.write(
			path.join(out, "invocation.json"),
			JSON.stringify(
				{
					argv: options.invocation ?? Bun.argv,
					route: proofCase.route,
					config,
					...provenance,
					storage: { adapter: storage, table: config.table, dsnFile: config.dsnFile },
				},
				null,
				2,
			),
		);
		const revision: SourceRevision | undefined = options.binaryRevision
			? { head: options.binaryRevision, parents: [], upstreamMain: null }
			: undefined;
		if (stimulus === "project-adopt") {
			if (!options.binarySourceRoot || !revision) {
				result.proofGap = "Project-adopt reachability requires --binary-source-root and --binary-revision";
				throw new Error(result.proofGap);
			}
			const surface = await searchAdoptionSurface(options.binarySourceRoot, revision);
			await Bun.write(path.join(out, "adoption-surface.json"), JSON.stringify(surface, null, 2));
			if (!surface.hits.length) {
				result.unreachable = surface;
				await finalizeProbe(result, config, reader);
				return result;
			}
			result.proofGap =
				"Adoption code is present at the supplied revision, but no real binary coordinator route has been driven";
			throw new Error(result.proofGap);
		}
		if (stimulus === "header-recovery") {
			if (!options.binarySourceRoot || !revision) {
				result.proofGap = "Header-recovery reachability requires --binary-source-root and --binary-revision";
				throw new Error(result.proofGap);
			}
			const surface = await searchHeaderRecoverySurface(options.binarySourceRoot, revision);
			await Bun.write(path.join(out, "header-recovery-surface.json"), JSON.stringify(surface, null, 2));
			if (!surface.hits.length) {
				result.unreachable = surface;
				await finalizeProbe(result, config, reader);
				return result;
			}
		}
		if (stimulus === "relocate" && storage === "postgres") {
			if (!options.binarySourceRoot || !revision) {
				result.proofGap = "Automatic SQL sibling applicability requires --binary-source-root and --binary-revision";
				throw new Error(result.proofGap);
			}
			const applicability = await captureSqlSiblingApplicability(options.binarySourceRoot, revision);
			await Bun.write(path.join(out, "applicability.json"), JSON.stringify(applicability, null, 2));
			if (applicability.eligible) {
				result.notApplicable = applicability;
				await finalizeProbe(result, config, reader);
				return result;
			}
		}
		const readBacking = (file: string) => readProbeBacking(file, config, reader);
		const observe: { frame?: (frame: WireFrame) => void } = {};
		recorder = startRecorder(config, readBacking, observe);
		config.endpoint = recorder.url;
		const configFile = path.join(out, "config.json");
		await Bun.write(configFile, JSON.stringify(config, null, 2));
		const settingsFile = path.join(out, "config.yml");
		await Bun.write(
			settingsFile,
			JSON.stringify(
				{
					autoResume: false,
					startup: { setupWizard: false },
					spelling: { autocomplete: "off" },
					session: { storage: config.binaryMode === "acp" && storage === "postgres" ? "sql" : "file" },
					compaction: { enabled: false },
					retry: { enabled: false },
					todo: { enabled: false },
					advisor: { enabled: false },
					prewalk: { auto: "suggest", enabled: false },
					modelRoles: { judge: "typesafe/startup-probe-judge" },
					...(stimulus === "header-recovery"
						? { model: { loopGuard: { enabled: true, toolCallReminder: true } } }
						: {}),
				},
				null,
				2,
			),
		);
		// Real project skill discovery for the `/skill:` RPC route.
		await Bun.write(
			path.join(work, ".omp", "skills", "startup-probe", "SKILL.md"),
			Bun.file(path.join(import.meta.dir, "SKILL.md")),
		);
		const common = [
			"--no-lsp",
			"--no-extensions",
			"--no-rules",
			"--no-context-files",
			"--no-title",
			"--model",
			`startup-proof/${config.modelId}`,
			"--config",
			settingsFile,
			"-e",
			fixture,
			...(stimulus === "nonpersistent" ? ["--no-session"] : []),
		];
		const env = {
			[BINARY_CONFIG_ENV]: configFile,
			TYPESAFE_BASE_URL: recorder.url,
			TYPESAFE_API_KEY: "startup-probe-judge-not-a-secret",
		};
		switch (config.binaryMode) {
			case "scenario": {
				const scenario = proofCase.rpc;
				if (!scenario) throw new Error("Scenario mode without a shared RPC scenario");
				const driven = await driveRpcScenario(
					[binary, "--mode", "rpc", "--no-ui", ...common],
					{ ...environment(work), ...env },
					config,
					scenario,
					{ holdMs: config.holdMs, readBacking, noBarrier: config.noBarrier },
					frame => {
						observe.frame = frame;
					},
				);
				result.childExitCode = driven.exitCode;
				break;
			}
			case "print":
				result.childExitCode = await driveHost([binary, "--mode", "json", "-p", ...common, input.trim()], config, {
					env,
				});
				break;
			case "tui":
				result.childExitCode = await driveHost([binary, ...common], config, { env });
				break;
			case "rpc":
				result.childExitCode = await driveHost([binary, "--mode", "rpc", "--no-ui", ...common], config, { env });
				break;
			case "internal":
				result.childExitCode = await driveHost([binary, "--mode", "rpc", "--no-ui", ...common], config, {
					env,
					stdinUntil: "internal-done",
				});
				break;
			case "acp":
				result.childExitCode = await driveBinaryAcp(
					[binary, "--mode", "acp", ...common],
					{
						...environment(work),
						...env,
						// The CLI default SQL store, same disposable database and source-bound tables.
						...(storage === "postgres"
							? { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: config.dsnFile }
							: {}),
					},
					config,
				);
				break;
		}
		if (result.childExitCode !== 0)
			result.errors.push(`Binary host exited ${result.childExitCode}; inspect its raw captures`);
	} catch (error) {
		if (error instanceof ContractViolation) result.violations.push({ message: error.message });
		else result.errors.push(probeErrorMessage(error));
	} finally {
		recorder?.stop();
	}
	try {
		if (!result.proofGap) {
			await mergeBinaryTimelines(out);
			const timeline = parseJsonlLenient<unknown>(await Bun.file(path.join(out, "timeline.jsonl")).text()).filter(
				isRecord,
			);
			const setupCalls = timeline.filter(event => event.event === "model_request" && event.purpose === "setup");
			result.control = {
				...result.control,
				setupSentinel: {
					route: "native prewalk.auto=suggest → TypeSafe judgment → /v1/systemone",
					status: setupCalls.length ? "observed" : "unavailable",
					reason: setupCalls.length
						? undefined
						: "No native judgment request was observed on this binary and stimulus",
					requests: setupCalls.length,
				},
			};
			if (
				config.interface === "startup" &&
				["sdk", "rpc", "print", "tui", "skill"].includes(stimulus) &&
				!config.scenario &&
				!setupCalls.length
			)
				result.errors.push(
					"Binary proof gap: native setup-model sentinel was unavailable for an ordinary prompt control",
				);
			if (stimulus === "header-recovery" && !timeline.some(event => event.event === "header_guard_fired"))
				result.errors.push("Binary proof gap: the captured header callback did not activate the production guard");
		}
	} catch (error) {
		result.errors.push(`Could not merge binary and recorder observations: ${probeErrorMessage(error)}`);
	}
	await finalizeProbe(result, config, reader);
	return result;
}

export async function runBinaryProof(
	options: RunBinaryProbeOptions & { row: string },
): Promise<{ exitCode: 0 | 1 | 2; rows: Record<string, unknown>[] }> {
	const out = path.resolve(options.out);
	await fs.promises.mkdir(out, { recursive: true });
	if ((await fs.promises.readdir(out)).length) throw new Error("--out must be a new or empty evidence directory");
	const results: StartupProbeResult[] = [];
	let provenance: Promise<BinaryProofProvenance> | undefined;
	const getProvenance = (work: string) => (provenance ??= binaryProofProvenance(options, work));
	const selected = selectProofCases(options.row, options.interface === "legacy");
	if (options.interface !== "legacy") {
		for (const row of ["I09", "S02", "S13"]) {
			if (options.row === "all" || options.row === row)
				selected.push({
					row,
					stimulus: "header-recovery",
					route: "captured production assistant interceptor → Gemini header-runaway guard → continuation",
					config: { noBarrier: row === "S13" },
				});
		}
	}
	for (const [index, proofCase] of selected.entries()) {
		results.push(
			await runBinaryProbe(
				{
					...options,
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
