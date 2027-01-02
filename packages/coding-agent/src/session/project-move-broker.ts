import { errorMessage } from "@oh-my-pi/pi-utils";
import { CliUsageError } from "@oh-my-pi/pi-utils/cli";
import { daemonClient, probeDaemon } from "../daemon/client";
import type { DaemonClient } from "../daemon/protocol";
import {
	type ProjectKeyMove,
	type ProjectPathMove,
	SESSION_LEASES_CAPABILITY,
	SESSION_LEASES_KIND,
	type SessionOwnerInfo,
} from "./move-control";

/** The phase of a move a resumed coordinator takes over. */
export type ResumedMovePhase = "preparing" | "publishing" | "committed";

/** What `resumeMove` found: a move the caller now coordinates, or the outcome of one it cannot resume. */
export type ResumedMove =
	| { broker: ProjectMoveBroker; phase: ResumedMovePhase }
	| { state: "finished" | "aborted" | "unknown" };

/** A move's profile fence and acknowledged runtime operations, on one dedicated daemon connection. */
export class ProjectMoveBroker {
	private constructor(
		private readonly client: DaemonClient,
		/** The move's token: a SQL store's request for this move names it to the daemon (`confirmMove`). */
		readonly token: string,
		readonly owners: readonly SessionOwnerInfo[],
	) {}

	/**
	 * No compatible lease daemon means an uncoordinated move; a capable daemon's refusal is binding. A durable move (a
	 * move of SQL-stored sessions) is saved by the daemon, so a crash leaves it for `omp mv --recover`; `also` names
	 * other spellings of the sessions directory the move fences too.
	 */
	static async begin(
		profile: string,
		{ durable = false, also = [] }: { durable?: boolean; also?: readonly string[] } = {},
	): Promise<ProjectMoveBroker | undefined> {
		const client = await probeDaemon({ strict: true, capability: SESSION_LEASES_CAPABILITY });
		if (!client) return undefined;
		try {
			const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile, ...(durable && { durable }), ...(also.length > 0 && { also }) },
			);
			return new ProjectMoveBroker(client, token, owners);
		} catch (error) {
			client.close();
			throw error;
		}
	}

	/**
	 * Take over the durable move `token` of the sessions directory `profile` after its coordinator was lost, starting
	 * the daemon when none runs. The daemon refuses while the move's coordinator still runs or another caller resumed
	 * it. Throws when no daemon with this module version can be reached.
	 */
	static async resume(profile: string, token: string): Promise<ResumedMove> {
		const client = await daemonClient("startup-only");
		try {
			if (client.welcome.caps[SESSION_LEASES_KIND] !== SESSION_LEASES_CAPABILITY.version) {
				throw new Error("The running OMP daemon cannot resume a project move; restart it and retry");
			}
			const resumed = await client.call<{ phase: ResumedMovePhase } | { state: "finished" | "aborted" | "unknown" }>(
				SESSION_LEASES_KIND,
				"resumeMove",
				{ profile, token },
			);
			if ("state" in resumed) {
				client.close();
				return resumed;
			}
			return { broker: new ProjectMoveBroker(client, token, []), phase: resumed.phase };
		} catch (error) {
			client.close();
			throw error;
		}
	}

	/** Reserve session ids and wait for every affected live writer to park and drain. */
	freeze(ids: readonly string[]): Promise<void> {
		return this.client.call(SESSION_LEASES_KIND, "freeze", { token: this.token, ids });
	}

	/** A disconnected coordinator is no longer proof that the original paths remain valid. */
	publishing(): Promise<void> {
		return this.client.call(SESSION_LEASES_KIND, "publishing", { token: this.token });
	}

	/**
	 * Wait for the writers to adopt their relocated cwd, journal and artifacts before thawing. `keys` are the exact
	 * SQL journal keys the move gave new keys. Sending the same maps again reaches only the writers that have not
	 * adopted them yet.
	 */
	moved(paths: readonly ProjectPathMove[], keys?: readonly ProjectKeyMove[]): Promise<void> {
		return this.client.call(SESSION_LEASES_KIND, "moved", { token: this.token, paths, ...(keys && { keys }) });
	}

	/** Thaw only when the committed or rolled-back location is known; otherwise leave recovery to the broker. */
	async close({ thaw, movedTo, failure }: { thaw: boolean; movedTo?: string; failure?: unknown }): Promise<void> {
		try {
			if (thaw) await this.client.call(SESSION_LEASES_KIND, "endMove", { token: this.token });
		} catch (error) {
			const detail = `Thaw was not confirmed: ${errorMessage(error)}`;
			if (failure !== undefined) throw new AggregateError([failure, error], `${errorMessage(failure)}. ${detail}`);
			if (movedTo) throw new CliUsageError(`Moved to ${movedTo}. ${detail}. Do not repeat the move.`);
			throw error;
		} finally {
			this.client.close();
		}
	}
}
