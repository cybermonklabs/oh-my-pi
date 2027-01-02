import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ipcEndpoint, TouchBroker, TouchOwner } from "@oh-my-pi/pi-natives";
import { errorMessage, logger, postmortem } from "@oh-my-pi/pi-utils";
import { daemonClient } from "./client";
import { daemonDisabled, daemonTokenPath, daemonTouchEndpoint, testRunnerWithoutDaemonDir } from "./paths";
import type { DaemonClient } from "./protocol";

/** The writer capability for one tool step; close it when the step ends. */
export interface DaemonTouchRoute {
	sock: string;
	id: string;
	close(): void;
}

interface OwnerLink {
	/** Routes go to this process's own broker ({@link hostLocalBroker}), not the daemon's. */
	local: boolean;
	sock: string;
	pending: Promise<TouchOwner>;
	owner?: TouchOwner;
	startup?: DaemonClient;
}

let shared: OwnerLink | undefined;
/**
 * The daemon's owner link after the daemon turned off in this process: kept open, so routes of
 * steps already running finish on it; new routes go to this process's own broker. Closed at exit.
 */
let retired: OwnerLink | undefined;
let exitCleanup = false;

/** A touch broker this process hosts while the daemon is turned off: its endpoint and token. */
interface LocalBroker {
	sock: string;
	token: string;
}

let localBroker: Promise<LocalBroker> | undefined;

/**
 * Start this process's own touch broker, once, in a private temp dir that the process removes at
 * exit. Writers then report to this process instead of the daemon.
 */
function hostLocalBroker(): Promise<LocalBroker> {
	localBroker ??= (async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-touch-"));
		const sock = ipcEndpoint(dir, "touch");
		const token = crypto.randomUUID();
		try {
			const broker = await TouchBroker.listen(sock, token, () => {});
			postmortem.register("local-touch-broker", () => {
				broker.stopAccepting();
				void broker.close();
				fs.rmSync(dir, { recursive: true, force: true });
			});
			return { sock, token };
		} catch (error) {
			fs.rmSync(dir, { recursive: true, force: true });
			localBroker = undefined;
			throw error;
		}
	})();
	return localBroker;
}

function releaseStartup(link: OwnerLink): void {
	link.startup?.close();
	link.startup = undefined;
}

function closeLink(link: OwnerLink): void {
	link.owner?.close();
	releaseStartup(link);
}

function disconnect(): void {
	if (!shared) return;
	closeLink(shared);
	shared = undefined;
}

function closeAll(): void {
	disconnect();
	if (retired) closeLink(retired);
	retired = undefined;
}

/** The owner link for the daemon's broker at `sock`, or for this process's own broker when `sock` is undefined. */
function getLink(sock: string | undefined): OwnerLink {
	const local = sock === undefined;
	if (shared && shared.local === local && (local || shared.sock === sock) && !shared.owner?.closed) return shared;
	if (local && shared && !shared.local && !retired) {
		retired = shared;
		shared = undefined;
	} else {
		disconnect();
	}
	const tokenPath = daemonTokenPath();
	const link: OwnerLink = { local, sock: sock ?? "", pending: local ? connectLocal() : connect() };
	shared = link;
	if (!exitCleanup) {
		postmortem.register("daemon-touch-owner", closeAll);
		exitCleanup = true;
	}
	return link;

	async function connectLocal(): Promise<TouchOwner> {
		const local = await hostLocalBroker();
		if (shared !== link) throw new Error("Touch endpoint changed during startup");
		link.sock = local.sock;
		const owner = await TouchOwner.connect(local.sock, local.token);
		if (shared !== link) {
			owner.close();
			throw new Error("Touch endpoint changed during authentication");
		}
		link.owner = owner;
		return owner;
	}

	async function connect(): Promise<TouchOwner> {
		const startup = await daemonClient("startup-only");
		try {
			if (shared !== link) throw new Error("Touch endpoint changed during startup");
			link.startup = startup;
			const token = (await Bun.file(tokenPath).text()).trim();
			const owner = await TouchOwner.connect(link.sock, token);
			if (shared !== link) {
				owner.close();
				throw new Error("Touch endpoint changed during authentication");
			}
			link.owner = owner;
			return owner;
		} catch (error) {
			startup.close();
			link.startup = undefined;
			throw error;
		}
	}
}

/**
 * Open a route for one tool step; missing touch tracking must not fail the tool. A test process gets
 * no route unless a test set a private daemon dir: opening one starts the user's daemon. A TCP
 * address alone does not count, because the route's endpoint and token live in the daemon dir.
 * While the daemon is turned off, routes go to a broker this process hosts.
 */
export async function openDaemonTouch(step: string): Promise<DaemonTouchRoute | undefined> {
	if (testRunnerWithoutDaemonDir()) return undefined;
	let link: OwnerLink | undefined;
	try {
		link = getLink(daemonDisabled() ? undefined : daemonTouchEndpoint());
		const owner = await link.pending;
		const id = await owner.open(step);
		return { sock: link.sock, id, close: () => owner.revoke(id) };
	} catch (error) {
		if (link && shared === link && (!link.owner || link.owner.closed)) disconnect();
		logger.debug("Daemon touch route unavailable", { error: errorMessage(error) });
		return undefined;
	} finally {
		// Once open has returned, the route itself keeps the daemon alive.
		if (link) releaseStartup(link);
	}
}
