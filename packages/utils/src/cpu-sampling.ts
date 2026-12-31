import type { Profiler } from "node:inspector";
import { performance } from "node:perf_hooks";

export interface CpuSamplingSession {
	startedAt: number;
	stop(): Promise<{ profile: Profiler.Profile; elapsedMs: number; stopMs: number }>;
}

// Bun's sampling profiler is shared by inspector sessions on this thread.
let owned = false;

export function tryStartCpuSampling(intervalUs: number): Promise<CpuSamplingSession> | undefined {
	if (owned) return;
	owned = true;
	return start(intervalUs);
}

async function start(intervalUs: number): Promise<CpuSamplingSession> {
	try {
		const { Session } = await import("node:inspector/promises");
		const session = new Session();
		try {
			session.connect();
			await session.post("Profiler.enable");
			await session.post("Profiler.setSamplingInterval", { interval: intervalUs });
			const startedAt = performance.now();
			await session.post("Profiler.start");
			let stopped = false;
			return {
				startedAt,
				async stop() {
					if (stopped) throw new Error("CPU sampling has already stopped");
					stopped = true;
					const stoppingAt = performance.now();
					try {
						const { profile } = await session.post("Profiler.stop");
						return { profile, elapsedMs: stoppingAt - startedAt, stopMs: performance.now() - stoppingAt };
					} finally {
						try {
							await session.post("Profiler.disable");
						} finally {
							try {
								session.disconnect();
							} finally {
								owned = false;
							}
						}
					}
				},
			};
		} catch (error) {
			session.disconnect();
			throw error;
		}
	} catch (error) {
		owned = false;
		throw error;
	}
}
