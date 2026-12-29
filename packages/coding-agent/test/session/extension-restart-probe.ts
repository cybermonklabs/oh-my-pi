/**
 * One process of a session that is started again. `write <extension> <dir>` writes a session whose record is built under
 * the extension's reducer; `open <extension> <session file>` opens it as a resume does and admits that record. The
 * extension is a module's path, several joined by the path delimiter, `none`, or `inline` for a host's factory, which has
 * no module. Prints the session file, whether the entries before the compaction's cut were left unread, and what the log
 * says of a refused record.
 */
import * as path from "node:path";
import {
	ExtensionRuntime,
	loadExtensionFromFactory,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";

const [mode, extension, target] = process.argv.slice(2);
if (!extension || !target) throw new Error("Usage: extension-restart-probe write|open <extension> <dir|session file>");
if (extension === "inline") {
	const reducer: SessionReducer<{ count: number }, number> = {
		id: "test.extension-restart.inline",
		version: 1,
		scope: "file",
		retains: "the count of entries",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } => state !== null && typeof state === "object" && "count" in state,
	};
	await loadExtensionFromFactory(
		pi => pi.registerSessionReducer(reducer),
		process.cwd(),
		new EventBus(),
		new ExtensionRuntime(),
	);
} else if (extension !== "none") {
	const { errors } = await loadExtensions(extension.split(path.delimiter), process.cwd(), new EventBus());
	if (errors.length > 0) throw new Error(JSON.stringify(errors));
}
const storage = new FileSessionStorage();
if (mode === "write") {
	const manager = SessionManager.create(target, target, storage, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	const ids: string[] = [];
	for (let n = 0; n < 320; n++) {
		ids.push(manager.appendMessage({ role: "user", content: `pad${n} `.repeat(570), timestamp: Date.now() }));
	}
	manager.appendCompaction("summary of the padding", undefined, ids.at(-25)!, 1_000);
	const file = manager.getSessionFile()!;
	await manager.close();
	console.log(JSON.stringify({ file }));
} else {
	const manager = await SessionManager.open(target, path.dirname(target), storage, { suppressBreadcrumb: true });
	if (manager.isHistoryLoaded()) throw new Error("Expected a partial open");
	const refusals: unknown[] = [];
	logger.registerLogSink(event => {
		if (event.message.startsWith("Session read whole")) refusals.push(event.context);
	});
	await manager.admitHistory();
	console.log(JSON.stringify({ file: target, partial: !manager.isHistoryLoaded(), refusals }));
	await manager.close();
}
process.exit(0);
