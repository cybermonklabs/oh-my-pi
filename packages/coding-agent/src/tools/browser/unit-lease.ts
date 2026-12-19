/**
 * Each browser consumer owns a connection-bound lease. A reconnect retakes only
 * the launch this handle uses; a replacement is never started or kept alive.
 */
import type { DaemonSnapshot } from "@oh-my-pi/pi-tui/tools/daemon";
import { logger } from "@oh-my-pi/pi-utils";
import type { DaemonBrokerClient } from "../../launch/client";
import { describeQuietly } from "../../launch/ensure";
import type { DaemonOpenRequest, DaemonOpenResult } from "../../launch/protocol";

export class UnitLease {
	readonly generation: number;
	readonly #client: DaemonBrokerClient;
	readonly #request: DaemonOpenRequest;
	readonly #daemon: DaemonSnapshot;
	readonly #unsubscribe: () => void;
	#lease: string | undefined;
	#released = false;
	#retakeVersion = 0;

	constructor(client: DaemonBrokerClient, request: DaemonOpenRequest, result: DaemonOpenResult) {
		if (!result.lease) throw new Error("The daemon broker granted no browser lease");
		this.#client = client;
		this.#request = request;
		this.#daemon = result.daemon;
		this.generation = result.generation;
		this.#lease = result.lease;
		this.#unsubscribe = client.onReconnect(() => {
			void this.#retake();
		});
	}

	get daemon(): DaemonSnapshot {
		return this.#daemon;
	}

	async #retake(): Promise<void> {
		const version = ++this.#retakeVersion;
		this.#lease = undefined;
		const name = this.#request.spec.name;
		const current = await describeQuietly(this.#client, name, "Shared browser");
		if (
			this.#released ||
			version !== this.#retakeVersion ||
			!current ||
			current.state === "exited" ||
			current.state === "failed" ||
			current.id !== this.#daemon.id ||
			current.startedAt !== this.#daemon.startedAt
		) {
			return;
		}
		try {
			const reopened = await this.#client.request({
				op: "open",
				...this.#request,
				replace: false,
				awaitReady: false,
				lease: true,
				id: this.#daemon.id,
				startedAt: this.#daemon.startedAt,
				generation: this.generation,
			});
			if (reopened.op !== "open") throw new Error(`Unexpected broker response ${reopened.op}`);
			if (
				this.#released ||
				version !== this.#retakeVersion ||
				reopened.daemon.id !== this.#daemon.id ||
				reopened.daemon.startedAt !== this.#daemon.startedAt ||
				reopened.generation !== this.generation
			) {
				if (reopened.lease) await this.#client.request({ op: "release", lease: reopened.lease });
				return;
			}
			this.#lease = reopened.lease;
		} catch (error) {
			logger.debug("Failed to retake browser lease", {
				name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Idempotent and best-effort; only the broker's idle policy may stop Chrome. The release request always goes
	 * out; `signal` only ends the wait for its reply, so an aborted caller returns at once.
	 */
	async release(signal?: AbortSignal): Promise<void> {
		if (this.#released) return;
		this.#released = true;
		this.#unsubscribe();
		const lease = this.#lease;
		this.#lease = undefined;
		if (!lease) return;
		const released = this.#client.request({ op: "release", lease }).then(
			() => {},
			(error: unknown) => {
				logger.debug("Failed to release browser lease", {
					name: this.#request.spec.name,
					error: error instanceof Error ? error.message : String(error),
				});
			},
		);
		if (!signal) return released;
		if (signal.aborted) return;
		const aborted = Promise.withResolvers<void>();
		const onAbort = () => aborted.resolve();
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.race([released, aborted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}
}
