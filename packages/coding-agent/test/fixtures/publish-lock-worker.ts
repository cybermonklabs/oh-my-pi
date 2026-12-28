// Rewrites the session file a test posts and never leaves that publish: once the body is renamed into place, with the
// publish lock still held, it answers "published" and stays there until the test stops it, or with `exit` ends itself.
import { FileSessionStorage } from "../../src/session/session-storage";

export interface PublishLockRequest {
	readonly file: string;
	readonly content: string;
	readonly exit: boolean;
}

declare const self: Worker;

self.onmessage = (event: MessageEvent<PublishLockRequest>) => {
	const { file, content, exit } = event.data;
	const storage = new FileSessionStorage();
	const renameSync = storage.renameSync.bind(storage);
	storage.renameSync = (source, target) => {
		renameSync(source, target);
		postMessage("published");
		if (exit) process.exit(1);
		for (;;) Bun.sleepSync(10);
	};
	storage.writeTextSync(file, content);
};
