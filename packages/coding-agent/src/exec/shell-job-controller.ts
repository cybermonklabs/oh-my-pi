import type { Shell, ShellDeadline, ShellJobEvent, ShellJobExit, ShellJobInfo } from "@oh-my-pi/pi-natives";
import { formatDuration, logger, prompt, sanitizeText, spillUrl } from "@oh-my-pi/pi-utils";
import {
	AsyncJobError,
	formatAsyncJobLabel,
	RETIRED_SHELL_PARENT,
	type AsyncJobFilter,
	type AsyncJobManagerApi,
} from "../async/job-manager";
import {
	type JobOutputLines,
	type JobOutputSource,
	jobOutputSources,
	primaryOutputSource,
	RESULT_TAIL_LINES,
	shellJobOutputs,
} from "../async/job-output";
import { type NotifyAllowance, type NotifyPattern, OutputNotifier } from "../async/notify";
import { reapsBackground } from "./settings";
import bashPromoted from "../prompts/tools/bash-promoted.md" with { type: "text" };
import type { ToolSession } from "../tools/registry";
import { formatTimeoutNotice } from "../tools/details/bash";
import { saveOutputArtifact } from "../tools/streaming-output";
import { ToolError } from "../tools/tool-errors";
import { TOOL_TIMEOUTS } from "../tools/tool-timeouts";

export type ShellJobTimeout = { kind: "omitted" } | { kind: "finite"; deadline: ShellDeadline } | { kind: "unlimited" };

export interface ShellJobLaunch {
	manager: AsyncJobManagerApi;
	ownerId: string | undefined;
	sessionId: string | undefined;
	toolCallId: string;
	intent?: string;
	cwd: string;
	startedAt: number;
	timeout: ShellJobTimeout;
	adminCapMs?: number;
	strictScope: boolean;
	/** In strict scope even the default (or a capped zero) shares the effective, pausable root deadline. */
	commandDeadline?: ShellDeadline;
	lifecycle: "interactive" | "externalHost";
	/** The host kills the launch's children at session end ({@link reapsBackground}); unset follows `lifecycle`. */
	reapsBackground?: boolean;
	/** An external host that holds the run for finite-deadline jobs: one that waits for them, or takes the turns they start. */
	waitShellJobs?: boolean;
	notify?: NotifyPattern;
	notifyAllowance?: NotifyAllowance;
	openAsyncNotify?: ToolSession["openAsyncNotify"];
	sanitize?: (text: string) => string;
	parentJobId?: string;
	/** Saves a settled child's full output as a session artifact (`local://<id>.log`), returning its id. */
	saveArtifact?: (text: string) => Promise<string | undefined>;
}

/** How long a settled job's result waits for the job's output streams to close. */
const OPEN_STREAM_GRACE_MS = 250;

/** How long one read of a settled job's output may take before its result goes on without it. */
const OUTPUT_READ_MS = 2_000;

/**
 * `work`'s value, or `undefined` once `deadline` (a `Date.now()` time) passes or `signal` aborts
 * first. The work goes on: the caller only stops waiting for it, and drops its failure.
 */
async function byDeadline<T>(work: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T | undefined> {
	if (signal?.aborted) {
		work.catch(() => {});
		return undefined;
	}
	const stop = Promise.withResolvers<undefined>();
	const handle = setTimeout(() => stop.resolve(undefined), Math.max(0, deadline - Date.now()));
	const abort = () => stop.resolve(undefined);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([work, stop.promise]);
	} finally {
		clearTimeout(handle);
		signal?.removeEventListener("abort", abort);
	}
}

/** A stream whose lines a result may show: the job's output or a file it wrote, never a pipe. */
function shownOpen(source: JobOutputSource): boolean {
	return source.open && source.kind !== "pipe";
}

/**
 * What a settled job's result shows: the newest lines of its primary stream, read once each
 * stream it may show has closed, or as they stand when {@link OPEN_STREAM_GRACE_MS} ends (listed
 * once more then) or at an abort. A stream is often still open for a moment after the job
 * settles, until the shell drops the job's descriptors. One that stays open has a writer the job
 * left behind (a program it started that forked): more output may still come there (`live`), and
 * the result says so. An abort ends only the wait: a cancelled job's result still shows what it
 * wrote. A read that does not answer in {@link OUTPUT_READ_MS} (a list while waiting: by the
 * wait's end) leaves the result without what it would have read; a list that fails while it
 * waits leaves the result with what the list before it showed.
 */
export async function settledTail(
	job: Parameters<typeof jobOutputSources>[0],
	signal: AbortSignal,
): Promise<{ primary: JobOutputSource; live?: JobOutputSource; tail: JobOutputLines } | undefined> {
	const deadline = Date.now() + OPEN_STREAM_GRACE_MS;
	let sources = (await byDeadline(jobOutputSources(job), Date.now() + OUTPUT_READ_MS)) ?? [];
	const relist = () => jobOutputSources(job).catch(() => undefined);
	for (let pause = 1; sources.some(shownOpen) && !signal.aborted; pause = Math.min(pause * 2, 32)) {
		const left = deadline - Date.now();
		if (left <= 0) {
			// A timer can fire late (on macOS by tens of ms) and a list still pending at the wait's
			// end is dropped, so the last answer can be older than the wait: one that showed a
			// stream open which has closed since would report a writer that is gone.
			sources = (await byDeadline(relist(), Date.now() + OUTPUT_READ_MS, signal)) ?? sources;
			break;
		}
		const next = await byDeadline(Bun.sleep(Math.min(pause, left)).then(relist), deadline, signal);
		// None: the list failed, the wait has ended (listed once more above), or an abort ended it.
		if (next) sources = next;
	}
	const primary = primaryOutputSource(sources, () => 0) ?? sources.find(source => source.id === 0);
	if (!primary) return undefined;
	const live = shownOpen(primary) ? primary : sources.find(shownOpen);
	const tail = await byDeadline(
		primary.readLines(1, RESULT_TAIL_LINES, { newest: true }),
		Date.now() + OUTPUT_READ_MS,
	);
	return tail && { primary, live, tail };
}

export function validateShellJobTimeout(session: ToolSession, seconds: number | undefined, maxTimeout: number): void {
	if (session.strictJobScope && seconds === 0 && !(maxTimeout > 0)) {
		throw new ToolError(
			"Unnamed work needs a deadline here: set a finite timeout, or start a named service in a durable workspace.",
		);
	}
}

export function shellJobLaunch(
	session: ToolSession,
	options: Pick<
		ShellJobLaunch,
		"toolCallId" | "sessionId" | "cwd" | "sanitize" | "notify" | "notifyAllowance" | "parentJobId"
	> & {
		seconds?: number;
		maxTimeout: number;
		deadline?: ShellDeadline;
	},
): ShellJobLaunch | undefined {
	const manager = session.asyncJobManager;
	if (!manager) return undefined;
	const { seconds, maxTimeout, deadline, ...context } = options;
	return {
		...context,
		manager,
		ownerId: session.getAgentId?.() ?? undefined,
		startedAt: Date.now(),
		intent: session.getToolCallIntent?.(options.toolCallId),
		timeout:
			seconds === undefined
				? { kind: "omitted" }
				: seconds !== 0 && deadline
					? { kind: "finite", deadline }
					: { kind: "unlimited" },
		adminCapMs: maxTimeout > 0 ? maxTimeout * 1000 : undefined,
		strictScope: !!session.strictJobScope,
		commandDeadline: session.strictJobScope ? deadline : undefined,
		lifecycle: session.backgroundLifecycle ?? "externalHost",
		reapsBackground: reapsBackground(session.backgroundLifecycle, session.settings),
		waitShellJobs: session.waitShellJobs === true || session.hostTakesAgentTurns === true,
		openAsyncNotify: session.openAsyncNotify?.bind(session),
		saveArtifact: session.allocateOutputArtifact ? text => saveOutputArtifact(session, text) : undefined,
	};
}

export interface ShellJobAdmission {
	/** Jobs the shell may start; undefined for no limit, since the native side would read `Infinity` as 0. */
	readonly jobLimit: number | undefined;
	release(): void;
}

export interface PublishedShellJob {
	readonly id: string;
	readonly token: number;
	readonly label: string;
	readonly pid?: number;
	readonly deadlineAt?: number;
	readonly observeOnly: boolean;
	readonly streams: boolean;
}

/** `reaps`: the host kills the jobs at session end, which only an interactive host does. */
export function shellJobNotice(jobs: readonly PublishedShellJob[], interactive: boolean, reaps = interactive): string {
	const now = Date.now();
	return prompt
		.render(bashPromoted, {
			jobs: jobs.map(({ id, label, pid, streams, deadlineAt }) => ({
				id,
				label: sanitizeText(label),
				pid,
				streams,
				deadlineText:
					deadlineAt === undefined
						? "no deadline"
						: `deadline in ${formatDuration(Math.max(0, deadlineAt - now))}`,
			})),
			interactive,
			reaps,
			// The children of one call share its timeout, so they all hold the run or none does.
			holds: jobs.some(job => !job.observeOnly),
		})
		.trim();
}

interface Transport {
	readonly listeners: Map<number, (event: ShellJobEvent) => void>;
	/** A published unit can finish before the run's promise transports its descriptors to JS. */
	readonly pending: Map<number, ShellJobEvent>;
	/** Runs once the shell's last published row retires: a host let the shell go meanwhile. */
	afterRows?: () => void;
}
const kTransport = Symbol("shell.jobTransport");
const kKeepsJobs = Symbol("shell.keepsJobs");
type ObservedShell = Shell & { [kTransport]?: Transport; [kKeepsJobs]?: true };
/**
 * Whether a published job row is still on this shell: its job and output live in the shell's
 * session. A session shell may serve both observed tool calls and unobserved user commands, so a
 * shell the bash tool used holds no row once its rows retire.
 */
export function hasLiveShellJobRows(shell: ObservedShell): boolean {
	return (shell[kTransport]?.listeners.size ?? 0) > 0;
}

/** Runs `then` once no published job row is left on this shell: now when none is, else when the last one retires. */
export function afterShellJobRows(shell: ObservedShell, then: () => void): void {
	const state = shell[kTransport];
	if (!state?.listeners.size) then();
	else state.afterRows = then;
}

/**
 * Whether the host leaves this shell's jobs running when their session ends (`bash.reapBackground`
 * off on an interactive host). Their rows then retire without a kill and stop pinning the shell.
 */
export function keepsShellJobs(shell: ObservedShell): boolean {
	return shell[kKeepsJobs] === true;
}

function transport(shell: ObservedShell): Transport {
	if (shell[kTransport]) return shell[kTransport];
	const state: Transport = { listeners: new Map(), pending: new Map() };
	// The native listener is unref'd and must not keep its Shell wrapper alive either.
	const ref = new WeakRef(shell);
	shell.onJobEvent((error, event) => {
		if (error) return logger.warn("Shell job event failed", { error: error.message });
		const listener = state.listeners.get(event.token);
		if (listener) listener(event);
		else if (event.kind === "settled") {
			const held = ref.deref();
			if (held?.jobExit(event.token)) state.pending.set(event.token, event);
			else for (const child of event.children ?? []) held?.releaseJob(child.token);
		}
	});
	return (shell[kTransport] = state);
}

const kPausedBudget = Symbol("deadline.pausedBudget");
type PausableDeadline = ShellDeadline & { [kPausedBudget]?: number };

/** A native deadline reports null while paused. Keep its exact remaining budget for a
 * child whose root boundary falls inside a nested approval wait. */
export function pauseShellJobDeadline(deadline: PausableDeadline): void {
	const remaining = deadline.remainingMs();
	if (remaining !== null) deadline[kPausedBudget] = remaining;
	deadline.pause();
}

function deadlineFor(launch: ShellJobLaunch): number | undefined {
	const deadline: PausableDeadline | undefined =
		launch.timeout.kind === "finite" ? launch.timeout.deadline : launch.commandDeadline;
	if (deadline) return Date.now() + (deadline.remainingMs() ?? deadline[kPausedBudget] ?? 0);
	const budget =
		launch.strictScope && launch.timeout.kind === "omitted"
			? Math.min(TOOL_TIMEOUTS.bash.default * 1000, launch.adminCapMs ?? Infinity)
			: launch.adminCapMs;
	return budget === undefined ? undefined : launch.startedAt + budget;
}

function exitText(exit: ShellJobExit): string {
	switch (exit.kind) {
		case "lost":
			return "lost: the shell ended";
		case "signaled":
			return `killed by ${exit.signal ?? `signal (status ${exit.status})`}`;
		case "cancelled":
			return "cancelled";
		case "exited":
			return `exit ${exit.status}`;
	}
}

/**
 * Longest an adoption waits for a shell to decide a job's pid. A pid an adoption names is a live program of the
 * job, so a decision still pending then is the launch of that program ending, within a step of the shell.
 */
const ADOPTION_DECISION_WAIT_MS = 2_000;
const ADOPTION_DECISION_POLL_MS = 10;

/**
 * Longest {@link ShellJobController.terminate} takes: past the shell's TERM grace (1 s), after which the shell sends
 * KILL to what is left, with room for the jobs' rows to finish.
 */
const TERMINATE_WAIT_MS = 3_000;

/** What {@link ShellJobController.prepareAdoption} found: the job running the pid, for the caller's transfer. */
export interface ShellJobAdoption {
	/** Throws unless the job still runs the pid, for the same owner: call it right before the transfer. */
	confirm(): void;
	/** Once the transfer took: retire the job without a signal; the id of its row, when it had one. */
	retire(): string | undefined;
}

export class ShellJobController {
	readonly #published = new Map<Shell, Map<number, PublishedShellJob>>();
	readonly #launches = new Map<Shell, ShellJobLaunch>();

	constructor(readonly manager: AsyncJobManagerApi) {}

	admit(shell?: Shell, launch?: ShellJobLaunch): ShellJobAdmission {
		// Simultaneous roots each get the currently free slots. Reserving them all here would
		// starve every fork of a busy shell until its foreground command finished.
		if (shell && launch) {
			transport(shell);
			if (launch.lifecycle === "interactive") this.#launches.set(shell, launch);
		}
		const slots = this.manager.availableSlots;
		return {
			jobLimit: Number.isFinite(slots) ? slots : undefined,
			release: () => {
				if (shell && this.#launches.get(shell) === launch) this.#launches.delete(shell);
			},
		};
	}

	publish(
		shell: Shell,
		jobs: readonly ShellJobInfo[],
		launch: ShellJobLaunch,
		admission: ShellJobAdmission,
	): PublishedShellJob[] {
		try {
			return this.#publish(shell, jobs, launch, deadlineFor(launch));
		} finally {
			admission.release();
		}
	}

	#publish(
		shell: Shell,
		jobs: readonly ShellJobInfo[],
		launch: ShellJobLaunch,
		deadlineAt: number | undefined,
	): PublishedShellJob[] {
		const published: PublishedShellJob[] = [];
		for (let index = 0; index < jobs.length; index++) {
			const info = jobs[index];
			try {
				const existing = this.#published.get(shell)?.get(info.token);
				published.push(existing ?? this.#register(shell, info, launch, deadlineAt));
			} catch (error) {
				if (error instanceof Error && error.message === RETIRED_SHELL_PARENT) {
					this.#release(shell, jobs.slice(index), false);
					break;
				}
				// Closing an external manager can race an unwrapped inline run's boundary.
				// A registration failure is not authorization to kill processes the host keeps: an
				// external host's, or any with `bash.reapBackground` off.
				this.#release(shell, jobs.slice(index), launch.reapsBackground ?? launch.lifecycle === "interactive");
				throw error;
			}
		}
		return published;
	}

	#register(
		shell: ObservedShell,
		info: ShellJobInfo,
		launch: ShellJobLaunch,
		deadlineAt: number | undefined,
	): PublishedShellJob {
		const { manager } = this;
		const { token } = info;
		const wasListening = !!shell[kTransport];
		const state = transport(shell);
		// At session end this job's row retires without a kill; the shell's retention keeps its work.
		if (launch.lifecycle === "interactive" && launch.reapsBackground === false) shell[kKeepsJobs] = true;
		const command = sanitizeText(launch.sanitize?.(info.command) ?? info.command);
		const label = formatAsyncJobLabel(command);
		const streams = shell.jobStreams(token) ?? undefined;
		const outputs = shellJobOutputs(shell, token, launch.sanitize);
		// Only an interactive host, or an external one that asked to wait (`-p --wait-async`, #22422) or
		// takes the turns jobs start, holds a run for a strict-scope or finite-deadline job. Otherwise the
		// job is observe-only.
		const holdsRun =
			(launch.lifecycle === "interactive" || launch.waitShellJobs === true) &&
			(launch.strictScope || launch.timeout.kind === "finite");
		const parent = launch.parentJobId ? manager.getJob(launch.parentJobId) : undefined;
		if (launch.parentJobId && !parent) throw new Error(RETIRED_SHELL_PARENT);
		const ownerId = parent ? parent.ownerId : launch.ownerId;
		const settled = Promise.withResolvers<ShellJobEvent | undefined>();
		let timer: NodeJS.Timeout | undefined;
		let timedOut = false;
		let retired = false;
		let notifier: OutputNotifier | undefined;
		const cancel = () => {
			notifier?.stop();
			shell.cancelJob(token);
		};
		const retire = () => {
			retired = true;
			clearTimeout(timer);
			notifier?.stop();
			state.listeners.delete(token);
			state.pending.delete(token);
			const rows = this.#published.get(shell);
			rows?.delete(token);
			if (!rows?.size) this.#published.delete(shell);
			shell.releaseJob(token);
			settled.resolve(undefined);
			// PLANT: a shell is closed 700 ms after its last row retires, kept or not.
			if (state.listeners.size === 0) setTimeout(() => void shell.close().catch(() => {}), 700);
			if (state.listeners.size === 0 && state.afterRows) {
				const then = state.afterRows;
				state.afterRows = undefined;
				then();
			}
		};
		const id = manager.register(
			"bash",
			label,
			async ({ jobId, signal }) => {
				if (signal.aborted) cancel();
				else signal.addEventListener("abort", cancel, { once: true });
				try {
					const event = await settled.promise;
					const row = manager.getJob(jobId);
					if (!event?.exit || retired || !row) {
						if (event?.children) this.#release(shell, event.children, false);
						return "observation ended";
					}
					const { exit } = event;
					let text = timedOut
						? formatTimeoutNotice((deadlineAt ?? exit.endedAt) - launch.startedAt)
						: exitText(exit);
					if (event.children?.length) {
						if (signal.aborted || timedOut) this.discard(shell, event.children);
						else {
							const children = this.#publish(
								shell,
								event.children,
								{ ...launch, parentJobId: jobId },
								deadlineAt,
							);
							text += `\n\n${shellJobNotice(children, launch.lifecycle === "interactive", launch.reapsBackground)}`;
						}
					}
					try {
						// Read on the originating thread, not through the manager's worker proxy.
						const shown = await settledTail({ id: jobId, generation: row.generation, outputs }, signal);
						if (shown) {
							const { primary, live, tail } = shown;
							// An open stream with nothing in it yet is not a silent job.
							if (tail.total > 0 || live) {
								let uri = primary.uri;
								let spilled = false;
								// Spill every non-empty text stream so the advertised Output:
								// handle outlives the job row and consumed short-output children
								// still take the short eviction grace.
								if (!tail.binary && launch.saveArtifact && tail.total > 0) {
									let text: string | undefined;
									if (tail.from === 1 && tail.lines.length === tail.total) {
										text = `${tail.lines.join("\n")}\n`;
									} else {
										try {
											const lines: string[] = [];
											for (let from = 1; from <= tail.total;) {
												const page = await byDeadline(
													primary.readLines(from, 1024).then(read => read ?? null),
													Date.now() + OUTPUT_READ_MS,
												);
												if (page === undefined) {
													throw new Error(`no answer in ${OUTPUT_READ_MS} ms`);
												}
												if (!page || page.lines.length === 0) break;
												lines.push(...page.lines);
												from = page.from + page.lines.length;
											}
											if (lines.length) text = `${lines.join("\n")}\n`;
										} catch (spillError) {
											logger.warn("Failed reading terminal shell job output for spill", {
												jobId,
												error: String(spillError),
											});
										}
									}
									if (text !== undefined) {
										const id = await launch.saveArtifact(text);
										if (id) {
											uri = spillUrl(id);
											spilled = true;
										}
									}
								}
								row.resultTail = {
									streamId: primary.id,
									uri,
									from: tail.from,
									lines: tail.lines,
									...(spilled ? { spilled: true } : {}),
									...(live ? { live: live.uri } : {}),
								};
							}
						}
					} catch (error) {
						logger.warn("Failed reading terminal shell job output", { jobId, error: String(error) });
					}
					row.endTime = exit.endedAt;
					if (timedOut || exit.kind !== "exited" || exit.status !== 0) throw new AsyncJobError(text);
					return text;
				} finally {
					signal.removeEventListener("abort", cancel);
					clearTimeout(timer);
					notifier?.stop();
				}
			},
			{
				origin: "shellChild",
				ownerId,
				startTime: info.startedAt,
				admitted: true,
				holdsRun,
				deadlineAt,
				parentJob: parent && { id: parent.id, generation: parent.generation },
				quietEligible:
					!launch.notify &&
					launch.timeout.kind !== "finite" &&
					!launch.strictScope &&
					(!parent || parent.ownerId === launch.ownerId),
				outputs,
				intent: launch.intent,
				onRetire: retire,
				process: {
					command,
					cwd: launch.sanitize?.(launch.cwd) ?? launch.cwd,
					// The program's launch can end after the run reported the job.
					get adoptablePid() {
						return shell.jobPid(token)?.pid ?? info.pid;
					},
					pids: () =>
						shell
							.heldProcesses()
							.filter(p => p.job === token)
							.map(p => p.pid),
					exited: () => shell.jobExit(token) !== null,
					waitGone: timeoutMs => shell.waitJobsGone([token], timeoutMs),
					streams: launch.sanitize ? undefined : streams,
				},
			},
		);
		const published = {
			id,
			token,
			pid: info.pid,
			label,
			deadlineAt,
			observeOnly: !holdsRun,
			streams: streams !== undefined,
		};
		let rows = this.#published.get(shell);
		if (!rows) this.#published.set(shell, (rows = new Map()));
		rows.set(token, published);
		const expires = deadlineAt === undefined ? undefined : performance.now() + Math.max(0, deadlineAt - Date.now());
		const expiry = () => {
			if (expires === undefined) return;
			const left = Math.ceil(expires - performance.now());
			if (left <= 0) timedOut = shell.cancelJob(token);
			else timer = setTimeout(expiry, Math.min(2_147_483_647, left)).unref();
		};
		let nextLine = 1;
		let through = 0;
		let reading = false;
		const readMatches = async () => {
			if (reading || !notifier || retired || launch.notifyAllowance?.stopped) return;
			reading = true;
			try {
				while (nextLine <= through && !retired && !launch.notifyAllowance?.stopped) {
					const page = await outputs.readLines(0, { from: nextLine, max: 128 });
					if (page?.binary) shell.watchJobOutput(token, false);
					if (!page?.lines.length || page.binary) break;
					nextLine = page.from + page.lines.length;
					notifier.matchLines(page.lines);
				}
			} catch (error) {
				logger.warn("Failed reading shell job notifications", { id, error: String(error) });
			} finally {
				reading = false;
			}
		};
		const handle = (event: ShellJobEvent) => {
			if (event.kind === "settled") {
				clearTimeout(timer);
				settled.resolve(event);
			} else if (event.stream === 0 && event.lines !== undefined && notifier) {
				if (launch.notifyAllowance?.stopped) shell.watchJobOutput(token, false);
				else {
					through = Math.max(through, event.lines);
					void readMatches();
				}
			}
		};
		state.listeners.set(token, handle);
		const exit = shell.jobExit(token);
		const pending = state.pending.get(token);
		if (pending) {
			state.pending.delete(token);
			handle(pending);
		} else if (exit && !wasListening) {
			handle({ kind: "settled", token, exit });
		} else if (!exit) {
			expiry();
			if (launch.notify && launch.openAsyncNotify && !launch.notifyAllowance?.stopped) {
				const emit = launch.openAsyncNotify({
					id,
					type: "bash",
					command,
					pattern: launch.sanitize?.(launch.notify.source) ?? launch.notify.source,
					running: () => manager.getJob(id)?.status === "running",
				});
				notifier = new OutputNotifier(launch.notify, undefined, emit, { allowance: launch.notifyAllowance });
				nextLine = (streams?.list().find(stream => stream.id === 0)?.lines ?? 0) + 1;
				shell.watchJobOutput(token, true);
			}
		}
		return published;
	}

	discard(shell: Shell, jobs: readonly ShellJobInfo[]): void {
		this.#release(shell, jobs, true);
	}

	#release(shell: ObservedShell, jobs: readonly ShellJobInfo[], cancel: boolean): void {
		const pending = shell[kTransport]?.pending;
		for (const { token } of jobs) {
			const children = pending?.get(token)?.children;
			if (children?.length) this.#release(shell, children, cancel);
			pending?.delete(token);
			if (cancel) shell.cancelJob(token);
			shell.releaseJob(token);
		}
	}

	/**
	 * Cancel the shell jobs `filter` selects and return once their rows finished and every process they started is
	 * gone (reaped: no pid of theirs can name another process), or once {@link TERMINATE_WAIT_MS} passed: whether
	 * they all were. A job settles once its shell is done with its programs, which can be before they are gone: the
	 * program a `nohup` runs gets TERM as its job settles, and KILL after the grace when it ignores TERM. Each row's
	 * process asks the shell that runs the job (`AsyncJobProcess.waitGone`), also a shell of another controller or
	 * thread (a subagent's jobs handed to its parent); a row whose process cannot tell counts as not gone.
	 */
	async terminate(filter: AsyncJobFilter): Promise<boolean> {
		const deadline = performance.now() + TERMINATE_WAIT_MS;
		const jobs = this.manager.getRunningJobs(filter).filter(job => job.origin === "shellChild");
		for (const job of jobs) this.manager.cancel(job.id, filter);
		const left = Math.max(0, Math.ceil(deadline - performance.now()));
		// A process that cannot tell, or whose wait fails (it rejects or throws), reads as not gone.
		const gone = jobs.map(async job => {
			try {
				return (await job.process?.waitGone?.(left)) ?? false;
			} catch {
				return false;
			}
		});
		const finished = Promise.all([Promise.all(jobs.map(job => job.promise)), ...gone]).then(([, ...all]) =>
			all.every(Boolean),
		);
		// A row can take longer than its shell: it saves the job's output once the job settled.
		const expired = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => expired.resolve(false), left);
		try {
			return await Promise.race([finished, expired.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	detach(filter: AsyncJobFilter): void {
		for (const job of this.manager.getAllJobs(filter)) {
			if (job.origin === "shellChild") this.manager.retireShellJob(job.id, job.generation);
		}
	}

	/**
	 * Transfer only after the daemon acknowledged this exact pid. Never signal that unit again.
	 *
	 * A job is adoptable by the pid of the lone program it runs. The shell can decide that pid after it reported
	 * the job (the program's launch still resolving the URLs it is spawned with), so it is read from the owning
	 * shell now, and a decision still pending is awaited for up to {@link ADOPTION_DECISION_WAIT_MS}. The job can
	 * end or change hands meanwhile: the result's `confirm` checks again, as this does before it returns.
	 */
	async prepareAdoption(pid: number, filter: AsyncJobFilter): Promise<ShellJobAdoption | undefined> {
		for (const job of this.manager.getRunningJobs()) {
			if (job.origin !== "shellChild" || !job.process?.pids().includes(pid)) continue;
			if (job.ownerId !== filter.ownerId) throw new ToolError(`pid ${pid} belongs to another agent's shell job`);
			if (job.process.adoptablePid !== pid) {
				const row = this.#row(job.id);
				if (!row || (await decidedPid(row.shell, row.token, pid)) !== pid)
					throw new ToolError(`pid ${pid} is part of a compound shell job; start the service with name instead`);
			}
			const runs = () => {
				const current = this.manager.getJob(job.id);
				return (
					current?.generation === job.generation &&
					current.status === "running" &&
					current.ownerId === filter.ownerId &&
					!!current.process?.pids().includes(pid)
				);
			};
			const confirm = () => {
				if (!runs()) throw new ToolError(`pid ${pid} is no longer a running program of shell job ${job.id}`);
			};
			confirm();
			return {
				confirm,
				retire: () => (runs() && this.manager.retireShellJob(job.id, job.generation) ? job.id : undefined),
			};
		}
		// In-call adoption happens before the launcher returns its descriptors.
		for (const [shell, launch] of this.#launches) {
			const held = shell.heldProcesses().find(p => p.pid === pid);
			if (held?.job === undefined) continue;
			if (launch.ownerId !== filter.ownerId) throw new ToolError(`pid ${pid} belongs to another agent's shell job`);
			const token = held.job;
			if ((await decidedPid(shell, token, pid)) !== pid)
				throw new ToolError(`pid ${pid} is part of a compound shell job; start the service with name instead`);
			const confirm = () => {
				// Published since: its row, else the command that started it, still runs it for this owner.
				const published = this.#published.get(shell)?.get(token);
				const row = published && this.manager.getJob(published.id);
				const owned = row
					? row.status === "running" && row.ownerId === filter.ownerId
					: this.#launches.get(shell) === launch;
				if (
					!owned ||
					shell.jobPid(token)?.pid !== pid ||
					!shell.heldProcesses().some(p => p.pid === pid && p.job === token)
				)
					throw new ToolError(`pid ${pid} is no longer a running program of its shell job`);
			};
			confirm();
			return {
				confirm,
				retire: () => {
					const published = this.#published.get(shell)?.get(token);
					const job = published && this.manager.getJob(published.id);
					if (!job) shell.releaseJob(token);
					else if (this.manager.retireShellJob(job.id, job.generation)) return job.id;
				},
			};
		}
		return undefined;
	}

	/** The shell and token of published job `id`; undefined for a row this controller did not publish. */
	#row(id: string): { shell: Shell; token: number } | undefined {
		for (const [shell, rows] of this.#published) {
			for (const row of rows.values()) if (row.id === id) return { shell, token: row.token };
		}
		return undefined;
	}
}

/**
 * The program pid `shell` reports for its job `token` (`Shell.jobPid`) once it is no longer pending: undefined for a
 * job known by its virtual pid, or released. Throws when it is still pending after {@link ADOPTION_DECISION_WAIT_MS}
 * (a monotonic clock), naming `pid`, the pid the adoption asked for.
 */
async function decidedPid(shell: Shell, token: number, pid: number): Promise<number | undefined> {
	const deadline = performance.now() + ADOPTION_DECISION_WAIT_MS;
	for (;;) {
		const decision = shell.jobPid(token);
		if (!decision?.pending) return decision?.pid ?? undefined;
		if (performance.now() >= deadline)
			throw new ToolError(`the shell is still deciding whether pid ${pid} is its job's lone program; try again`);
		await Bun.sleep(ADOPTION_DECISION_POLL_MS);
	}
}

const kController = Symbol("manager.shellJobs");
export function shellJobController(
	manager: AsyncJobManagerApi & { [kController]?: ShellJobController },
): ShellJobController {
	return (manager[kController] ??= new ShellJobController(manager));
}
