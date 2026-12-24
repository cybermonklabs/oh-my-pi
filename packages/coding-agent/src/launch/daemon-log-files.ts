/** A daemon's output log files in `<runtimeDir>/daemons/<name>/`, read by its broker and, when the broker does not answer, by clients. */
import * as fs from "node:fs/promises";
import { isEnoent, sanitizeText } from "@oh-my-pi/pi-utils";
import {
	truncateHead,
	truncateHeadBytes,
	truncateTail,
	truncateTailBytes,
} from "@oh-my-pi/pi-tui/tools/streaming-output";

export const DAEMON_LOG_FILE = "output.log";
/** What {@link DAEMON_LOG_FILE} held before its last rotation (its size cap, or a relaunch). */
export const DAEMON_PREVIOUS_LOG_FILE = "output.previous.log";
/** Bytes read from each log file, from its end or, for a head read, its start. */
const LOG_READ_BYTES = 2 * 1024 * 1024;

export interface DaemonLogFilesRead {
	text: string;
	/** The raw bytes, for a terminal replay of PTY output. */
	terminalOutput: string;
}

async function fileTextSlice(filePath: string, head: boolean): Promise<string> {
	try {
		const stat = await fs.stat(filePath);
		const file = Bun.file(filePath);
		if (stat.size <= LOG_READ_BYTES) return await file.text();
		return head
			? await file.slice(0, LOG_READ_BYTES).text()
			: await file.slice(Math.max(0, stat.size - LOG_READ_BYTES)).text();
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

/**
 * The last (or, with `head`, first) `lines` lines of a daemon's output, the previous log
 * file's before the current one's, kept to the lines `grep` matches when it is given.
 */
export async function readDaemonLogFiles(
	logPath: string,
	previousPath: string,
	head: boolean,
	lines: number,
	grep?: string,
): Promise<DaemonLogFilesRead> {
	const [previous, current] = await Promise.all([fileTextSlice(previousPath, head), fileTextSlice(logPath, head)]);
	const combined = `${previous}${previous && current && !previous.endsWith("\n") ? "\n" : ""}${current}`;
	const terminalOutput = head
		? truncateHeadBytes(combined, LOG_READ_BYTES).text
		: truncateTailBytes(combined, LOG_READ_BYTES).text;
	let text = sanitizeText(terminalOutput);
	if (grep) {
		let pattern: RegExp;
		try {
			pattern = new RegExp(grep, "u");
		} catch (error) {
			throw new Error(`Invalid log regex: ${error instanceof Error ? error.message : String(error)}`);
		}
		text = text
			.split("\n")
			.filter(line => pattern.test(line))
			.join("\n");
	}
	const options = { maxLines: lines, maxBytes: 256 * 1024 };
	return {
		text: head ? truncateHead(text, options).content : truncateTail(text, options).content,
		terminalOutput,
	};
}
