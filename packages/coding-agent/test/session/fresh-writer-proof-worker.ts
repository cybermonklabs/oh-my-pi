/**
 * The second process of `fresh-writer-proof.test.ts`.
 *
 * `create <dir> <id>`: make a session under the caller-supplied id `id` in `dir`, take its writer lease and put it
 * on disk, reporting on one line whether it got a lease, with the lease's basis and the journal it wrote or the
 * refusal it met, and holding whatever it got until stdin closes.
 * `hold <dir> <id> <file>`: take this process's writer claim on session `id` at `file`, report whether the store
 * gave it with its ownership lease, and hold it until stdin closes.
 */
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, unleasedClaimError } from "../../src/session/session-storage";
import { WriterLease } from "../../src/session/writer-lease";

const [action, root, id, file] = Bun.argv.slice(2);
if (!root || !id) throw new Error("missing fixture arguments");
const storage = new FileSessionStorage();
if (action === "create") {
	const manager = SessionManager.create(root, root, storage, { sessionId: id, suppressBreadcrumb: true });
	try {
		const lease = await manager.confirmWriterLease();
		await manager.ensureOnDisk();
		console.log(
			JSON.stringify({
				wrote: true,
				basis: lease instanceof WriterLease ? lease.basis : "none",
				file: manager.getSessionFile(),
			}),
		);
	} catch (error) {
		console.log(JSON.stringify({ wrote: false, refusal: (error as Error).message }));
	}
	// Hold what this process got until the test lets it go, so two processes given the same id overlap.
	await new Response(Bun.stdin.stream()).text();
	await manager.close();
} else {
	if (!file) throw new Error("missing fixture session path");
	const release = storage.claimSession(id, file, { writer: true });
	try {
		console.log(release === null ? "blocked" : unleasedClaimError(release) ? "unleased" : "held");
	} finally {
		if (release) await new Response(Bun.stdin.stream()).text();
		release?.();
	}
}
