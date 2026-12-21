/**
 * An authoritative repair publishes the session whole to settle a failure its writes left uncertain. A repair that
 * lands settles the failure. One whose own write is refused leaves the failure indeterminate, and later appends that
 * land do not settle it: the repair owed a whole write, which only a later whole write of the session makes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { installFullDisk } from "../helpers/refusing-session-stores";

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: 1 };
}

/** A session this manager wrote itself, on file storage, with one turn. */
async function ownSession(dir: TempDir): Promise<{ manager: SessionManager; file: string }> {
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	await manager.ensureOnDisk();
	manager.appendMessage(userTurn("first"));
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	return { manager, file };
}

/** Append a turn the disk refuses: the failure is latched and the turn is not saved. Returns the turn's id. */
function refusedTurn(manager: SessionManager): string {
	vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
		throw Object.assign(new Error("ENOSPC: synthetic append failure"), { code: "ENOSPC" });
	});
	try {
		return manager.appendMessage(userTurn("refused by the disk"));
	} finally {
		vi.restoreAllMocks();
	}
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the failure an authoritative repair settles", () => {
	it("is cleared once the repair's whole write of the session lands", async () => {
		using dir = TempDir.createSync("@omp-repair-latch-");
		const { manager, file } = await ownSession(dir);
		const refused = refusedTurn(manager);
		const before = manager.getPersistenceFailure();

		await manager.recoverPersistenceFromCurrentState();
		const after = manager.getPersistenceFailure();
		const stored = parseSessionContent(fs.readFileSync(file, "utf8"))
			.entries.map(entry => entry.id)
			.includes(refused);
		await manager.close();

		expect({ before: before !== undefined, after, stored }).toEqual({ before: true, after: undefined, stored: true });
	});

	it("stays latched after later appends land when the repair's own write was refused, until close writes the session whole", async () => {
		using dir = TempDir.createSync("@omp-repair-latch-");
		const { manager, file } = await ownSession(dir);
		const refused = refusedTurn(manager);
		// The repair's whole write is refused too, so its read-back finds a file without the refused turn.
		installFullDisk(fpath => fpath === file);
		const repair = await manager.recoverPersistenceFromCurrentState().then(
			() => undefined,
			(error: unknown) => error,
		);
		vi.restoreAllMocks();
		const later = manager.appendMessage(userTurn("after the refused repair"));
		await manager.flush();
		const appended = parseSessionContent(fs.readFileSync(file, "utf8")).entries.map(entry => entry.id);
		const latched = manager.getPersistenceFailure();
		await manager.close();

		expect({
			repair: repair instanceof SessionPersistenceIndeterminateError,
			appended: appended.includes(refused) && appended.includes(later),
			latched: latched === repair,
			closed: manager.getPersistenceFailure(),
		}).toEqual({ repair: true, appended: true, latched: true, closed: undefined });
	});
});
