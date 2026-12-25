import * as fs from "node:fs";

/**
 * Puts `text` at `file` whole. A reader in another process may poll the file and parse what it reads, and a write in
 * place creates or truncates the file before it fills it, so that reader can get an empty or torn text. A rename puts
 * the whole text in place at once: the reader gets the file before it or the file after it.
 */
export function publishReplayFile(file: string, text: string): void {
	const temporary = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, text, { mode: 0o600 });
	fs.renameSync(temporary, file);
}

/**
 * The lines its writer ended in `text`, read from a file another process appends lines to: the text through its last
 * newline. A read while the writer runs can stop inside the line it is appending.
 */
export function endedReplayLines(text: string): string {
	return text.slice(0, text.lastIndexOf("\n") + 1);
}
