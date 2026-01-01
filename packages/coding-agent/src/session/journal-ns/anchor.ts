/**
 * The host reservation anchor (design N1): one per-OS-account directory outside every profile and state root,
 * provisioned offline, whose location native code resolves. It holds the session-ID reservations and the offline
 * migration lock, and every initialized directory's registry names its identity. The online path never creates it.
 *
 * Layout: `A/registry` (role `reservations`), `A/allocations`, `A/ids/<idKey>.<nonce>.lease`, `A/migration.lease`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/test-runtime";
import { errorCode, type NsRefusal } from "./errors";
import { type FileIdentity, journalNsNative } from "./native";

/** Under the Bun test runtime only, this variable names the anchor directory in place of the platform one. */
export const TEST_RESERVATION_ANCHOR_ENV = "OMP_TEST_RESERVATION_ANCHOR";

export const ANCHOR_FORMAT = "omp-ns-anchor/1";

export interface ReservationAnchor {
	readonly path: string;
	readonly account: string;
	readonly state: "ok" | "missing" | "wrong-owner" | "insecure-mode" | "unsupported";
}

/** `A/registry`: written once, by the offline activation under the anchor's gate. */
export interface AnchorRegistry {
	readonly format: typeof ANCHOR_FORMAT;
	readonly registryId: string;
	readonly dir: FileIdentity;
	readonly role: "reservations";
	readonly account: string;
	readonly allocationLog: FileIdentity;
	readonly migrationLease: FileIdentity;
}

/** An activated anchor: provisioned as required, with a registry naming this directory. */
export interface ActiveAnchor {
	readonly anchor: ReservationAnchor;
	readonly identity: FileIdentity;
	readonly registry: AnchorRegistry;
}

/** The paths of the anchor's own records. */
export function anchorPath(anchor: ReservationAnchor, ...parts: string[]): string {
	return path.join(anchor.path, ...parts);
}

/**
 * The state of the test override at `dir`. Where the platform carries a POSIX owner and mode (every Unix), they are
 * checked here, as native code checks the platform anchor. Where it does not (Windows, whose anchor the native layer
 * checks by owner SID and DACL), the entry itself is the check: an absent path is `missing` and anything but a
 * directory is `insecure-mode`, and the account is the user name the process runs as.
 */
function testAnchor(dir: string): ReservationAnchor {
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	const account = uid === undefined ? os.userInfo().username : String(uid);
	let stat: fs.Stats | undefined;
	try {
		stat = journalNsNative().anchorStat(dir);
	} catch {
		return { path: dir, account, state: "insecure-mode" };
	}
	if (!stat) return { path: dir, account, state: "missing" };
	if (!stat.isDirectory()) return { path: dir, account, state: "insecure-mode" };
	if (uid === undefined) return { path: dir, account, state: "ok" };
	if (stat.uid !== uid) return { path: dir, account, state: "wrong-owner" };
	if ((stat.mode & 0o077) !== 0) return { path: dir, account, state: "insecure-mode" };
	return { path: dir, account, state: "ok" };
}

/**
 * The reservation anchor this process uses and whether it is usable as provisioned. Never creates it. Under the Bun
 * test runtime `OMP_TEST_RESERVATION_ANCHOR` names it (owner and mode checked here, as native code checks the
 * platform anchor); elsewhere the variable is ignored.
 */
export function resolveReservationAnchor(): ReservationAnchor {
	const override = isBunTestRuntime() ? process.env[TEST_RESERVATION_ANCHOR_ENV] : undefined;
	if (override) return testAnchor(path.resolve(override));
	return journalNsNative().reservationAnchor();
}

/**
 * The offline command that provisions and activates `anchor`, as the platform runs it: `install` on Unix, `mkdir`
 * with `icacls` on Windows, each granting the account alone write rights on the directory. `undefined` where the
 * platform names no anchor location, since no command can then provision one.
 */
export function provisionCommand(
	anchor: ReservationAnchor,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (anchor.path === "") return undefined;
	if (platform !== "win32") {
		return `sudo install -d -m 0700 -o ${anchor.account} ${anchor.path} && omp session init-file-storage --apply`;
	}
	// icacls names an account by SID with a leading asterisk, and a user by name without one.
	const trustee = /^S-\d/.test(anchor.account) ? `*${anchor.account}` : anchor.account;
	return (
		`mkdir "${anchor.path}" && icacls "${anchor.path}" /inheritance:r /grant:r "${trustee}:(OI)(CI)F"` +
		" && omp session init-file-storage --apply"
	);
}

/** The refusal every writer returns for an anchor it cannot use: the anchor and the exact provisioning command. */
export function anchorRefusal(anchor: ReservationAnchor, reason?: string): NsRefusal {
	const rerun = provisionCommand(anchor);
	const state =
		anchor.path === ""
			? "this platform names no session reservation anchor"
			: `the session reservation anchor is ${anchor.state}`;
	return {
		kind: "lock-domain-unavailable",
		dir: anchor.path,
		reason: reason ?? state,
		...(rerun === undefined ? {} : { rerun }),
	};
}

function isIdentity(value: unknown): value is FileIdentity {
	if (typeof value !== "object" || value === null || !("volume" in value) || !("fileId" in value)) return false;
	return typeof value.volume === "string" && typeof value.fileId === "string";
}

/** `A/registry` as a record, or what is wrong with it. */
export function parseAnchorRegistry(text: string): AnchorRegistry | string {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return "the anchor registry is not valid JSON";
	}
	if (typeof value !== "object" || value === null) return "the anchor registry is not an object";
	const record: Partial<Record<keyof AnchorRegistry, unknown>> = value;
	if (record.format !== ANCHOR_FORMAT) return `the anchor registry format is not ${ANCHOR_FORMAT}`;
	if (typeof record.registryId !== "string" || record.registryId === "") return "the anchor registry has no id";
	if (record.role !== "reservations") return "the anchor registry role is not reservations";
	if (typeof record.account !== "string") return "the anchor registry names no account";
	if (!isIdentity(record.dir) || !isIdentity(record.allocationLog) || !isIdentity(record.migrationLease)) {
		return "the anchor registry names no identities";
	}
	return {
		format: ANCHOR_FORMAT,
		registryId: record.registryId,
		dir: { volume: record.dir.volume, fileId: record.dir.fileId },
		role: "reservations",
		account: record.account,
		allocationLog: { volume: record.allocationLog.volume, fileId: record.allocationLog.fileId },
		migrationLease: { volume: record.migrationLease.volume, fileId: record.migrationLease.fileId },
	};
}

/**
 * `anchor`'s registry for the directory whose handle reported `identity`: `undefined` when the anchor was never
 * activated, else the registry, which must name this directory and this account.
 */
export function readAnchorRegistry(
	anchor: ReservationAnchor,
	identity: FileIdentity,
): AnchorRegistry | undefined | NsRefusal {
	let text: string;
	try {
		text = fs.readFileSync(anchorPath(anchor, "registry"), "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		return anchorRefusal(anchor, `the anchor registry is unreadable: ${errorCode(error) ?? "error"}`);
	}
	const registry = parseAnchorRegistry(text);
	if (typeof registry === "string") return anchorRefusal(anchor, registry);
	if (registry.dir.volume !== identity.volume || registry.dir.fileId !== identity.fileId) {
		return anchorRefusal(anchor, "the anchor registry belongs to another directory");
	}
	if (registry.account !== anchor.account) return anchorRefusal(anchor, "the anchor registry names another account");
	return registry;
}

/** The anchor's identity as its route reaches it now, or a refusal. */
export function anchorIdentity(anchor: ReservationAnchor): FileIdentity | NsRefusal {
	const found = journalNsNative().identity(anchor.path, true);
	if (!found) return anchorRefusal({ ...anchor, state: "missing" });
	if (found.kind !== "directory") return anchorRefusal(anchor, "the session reservation anchor is not a directory");
	return { volume: found.volume, fileId: found.fileId };
}

/** The anchor this process uses, which must be provisioned and activated. Never creates or changes anything. */
export function activeAnchor(): ActiveAnchor | NsRefusal {
	const anchor = resolveReservationAnchor();
	if (anchor.state !== "ok") return anchorRefusal(anchor);
	const identity = anchorIdentity(anchor);
	if ("kind" in identity) return identity;
	const registry = readAnchorRegistry(anchor, identity);
	if (registry === undefined) return anchorRefusal(anchor, "the session reservation anchor is not activated");
	if ("kind" in registry) return registry;
	return { anchor, identity, registry };
}

/** What a directory registry records about the anchor it was activated against. */
export interface ReservationBinding {
	readonly anchor: FileIdentity;
	readonly account: string;
}

/**
 * Whether this process may mutate a directory activated against `binding`: the anchor it uses now must be usable
 * and be that anchor. A process using another anchor (another account, another host domain) refuses.
 */
export function anchorBindingRefusal(dir: string, binding: ReservationBinding): NsRefusal | undefined {
	const anchor = resolveReservationAnchor();
	if (anchor.state !== "ok") return anchorRefusal(anchor);
	const identity = anchorIdentity(anchor);
	if ("kind" in identity) return identity;
	if (
		identity.volume !== binding.anchor.volume ||
		identity.fileId !== binding.anchor.fileId ||
		anchor.account !== binding.account
	) {
		const rerun = provisionCommand(anchor);
		return {
			kind: "lock-domain-unavailable",
			dir,
			reason: `the directory was activated against another session reservation anchor than ${anchor.path}`,
			...(rerun === undefined ? {} : { rerun }),
		};
	}
	return undefined;
}
