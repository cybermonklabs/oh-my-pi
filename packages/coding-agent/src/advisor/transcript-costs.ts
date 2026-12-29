import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { visitEntriesFromFileStream } from "../session/session-loader";
import { defaultSessionStorage, retryRacedRead, type SessionStorage } from "../session/session-storage";
import {
	ADVISOR_TRANSCRIPT_FILENAME,
	ADVISOR_TRANSCRIPT_STEM,
	isAdvisorTranscriptName,
	JSONL_SUFFIX,
} from "./transcript-names";

/** Controls resume-time advisor transcript cost restoration. */
export interface LoadAdvisorTranscriptCostsOptions {
	/** Resolves once active recorder writes are paused at the snapshot boundary. */
	beforeSnapshot?: Promise<unknown>;
	/**
	 * Runs synchronously after every transcript's byte length has been captured
	 * and before parsing begins. Callers release recorder write barriers at this
	 * boundary; later appends remain excluded from the captured disk totals.
	 */
	onSnapshot?: () => void;
	/** Stop metadata discovery and transcript parsing when the owning session is gone. */
	shouldContinue?: () => boolean;
	/**
	 * When provided, receives the distinct providers that billed each advisor
	 * slug (populated only for slugs with nonzero cost), so callers can
	 * re-derive subscription attribution from persisted spend without a second
	 * scan (#10129).
	 */
	providersBySlug?: Map<string, Set<string>>;
	/** Storage holding the owning session's advisor transcripts; omitted uses the process default. */
	storage?: SessionStorage;
	/**
	 * `false`: list the transcripts from the storage's index as it stands, loading the
	 * session's own subdirectory only when the storage has not loaded it. Default `true`:
	 * refresh that subdirectory first, so a shared store (`session.storage: sql`) shows the
	 * transcripts another process wrote since this one loaded it. A caller passes `false`
	 * when no other process can have written a transcript this process has not loaded: a
	 * launch whose session held no entry when it got it (a session that ran no turn has no
	 * advisor transcript).
	 */
	refresh?: boolean;
}

interface AdvisorTranscriptCostFileSnapshot {
	file: string;
	slug: string;
	maxBytes: number;
}

/**
 * Sum advisor spend already persisted next to a primary session transcript,
 * keyed by advisor slug.
 *
 * Each transcript is read only through the byte length captured before
 * `onSnapshot` runs. This fixed prefix lets resume reconcile the persisted
 * total with advisor turns billed while the asynchronous scan is running,
 * without either dropping or double-counting those concurrent turns.
 *
 * Only the session's own advisors count: subagent advisors write to
 * `<session>/<SubId>/__advisor.jsonl`, and their spend belongs to the subagent,
 * not to this roster. Hence the scan stays at the top level of the directory.
 *
 * Read from the owning session's storage (`options.storage`), where the advisor
 * recorder writes its transcripts: under `session.storage: sql` they are rows,
 * so a local directory scan would miss persisted spend.
 */
export async function loadAdvisorTranscriptCosts(
	sessionFile: string | undefined,
	options: LoadAdvisorTranscriptCostsOptions = {},
): Promise<Map<string, number>> {
	await options.beforeSnapshot;
	const storage = options.storage ?? defaultSessionStorage();
	const snapshots: AdvisorTranscriptCostFileSnapshot[] = [];
	if (sessionFile?.endsWith(JSONL_SUFFIX)) {
		const directory = sessionFile.slice(0, -JSONL_SUFFIX.length);
		let files: string[] = [];
		if (storage.listPrefixSync) {
			// A key-indexed store reads only the advisor transcripts of the session's own subdirectory:
			// `__advisor.jsonl` and `__advisor.<slug>.jsonl` share the key prefix `<subdirectory>/__advisor`, one range
			// read that leaves the subagent transcripts beside them unread.
			const prefix = path.join(directory, ADVISOR_TRANSCRIPT_STEM);
			if (options.refresh !== false) await storage.refresh?.({ prefixes: [prefix] });
			else await storage.load?.({ prefixes: [prefix] });
			try {
				files = storage.listPrefixSync(prefix);
			} catch (err) {
				logger.debug("advisor transcript listing failed", { err: String(err) });
			}
		} else {
			// Only the session's own subdirectory holds its transcripts.
			if (options.refresh !== false) await storage.refresh?.({ dirs: [directory] });
			else await storage.load?.({ dirs: [directory] });
			try {
				files = storage.listFilesSync(directory, "*.jsonl");
			} catch (err) {
				logger.debug("advisor transcript listing failed", { err: String(err) });
			}
		}
		for (const file of files) {
			if (options.shouldContinue?.() === false) break;
			const name = path.basename(file);
			if (!isAdvisorTranscriptName(name)) continue;
			try {
				snapshots.push({
					file,
					slug:
						name === ADVISOR_TRANSCRIPT_FILENAME
							? ""
							: name.slice(`${ADVISOR_TRANSCRIPT_STEM}.`.length, -JSONL_SUFFIX.length),
					maxBytes: storage.statSync(file).size,
				});
			} catch {}
		}
	}
	options.onSnapshot?.();

	const costs = new Map<string, number>();
	for (const snapshot of snapshots) {
		let total = 0;
		const providers = new Set<string>();
		const usageOrigins = new Set<string>();
		let validHeader: boolean | undefined;
		try {
			// A full rewrite between two chunks fails the read: read it again from its start.
			await retryRacedRead(() => {
				total = 0;
				providers.clear();
				usageOrigins.clear();
				validHeader = undefined;
				return visitEntriesFromFileStream(
					snapshot.file,
					entry => {
						const isObject = typeof entry === "object" && entry !== null;
						if (validHeader === undefined) {
							validHeader = isObject && entry.type === "session" && typeof entry.id === "string";
							return;
						}
						// A syntactically valid but non-object entry (e.g. a bare
						// `null` line) must cost only itself, not crash entry.type
						// access and discard everything accumulated for this transcript.
						if (!validHeader || !isObject || entry.type !== "message") return;
						const message = entry.message;
						if (!message || typeof message !== "object" || message.role !== "assistant") return;
						// One malformed usage block must cost that entry only, not the
						// whole transcript's total.
						const total_ = message.usage?.cost?.total;
						if (typeof total_ === "number" && Number.isFinite(total_)) {
							const origin = entry.copyOf ?? entry.id;
							if (origin !== undefined && usageOrigins.has(origin)) return;
							if (origin !== undefined) usageOrigins.add(origin);
							total += total_;
							if (total_ > 0 && typeof message.provider === "string" && message.provider) {
								providers.add(message.provider);
							}
						}
					},
					{ maxBytes: snapshot.maxBytes, shouldContinue: options.shouldContinue, storage },
				);
			});
		} catch (err) {
			logger.debug("advisor transcript cost read failed", { file: path.basename(snapshot.file), err: String(err) });
			continue;
		}
		if (total > 0) {
			costs.set(snapshot.slug, total);
			if (options.providersBySlug && providers.size > 0) options.providersBySlug.set(snapshot.slug, providers);
		}
	}
	return costs;
}
