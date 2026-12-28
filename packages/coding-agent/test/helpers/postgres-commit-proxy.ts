/**
 * A TCP proxy in front of a PostgreSQL server that holds or loses one COMMIT. It reads the client's messages, finds
 * the COMMIT of the transaction that sent given words (in a statement or a bound value), and treats that one message,
 * or the server's answer to it, as the armed {@link CommitFault} says. Everything else passes unchanged.
 *
 * It reads plain connections only (`sslmode=disable`).
 */
import * as net from "node:net";

export type CommitFault =
	/** The COMMIT waits here until `release()`: the server has the statements and has committed nothing. */
	| "hold"
	/** The server commits, and its answer waits here until `release()`. */
	| "hold-answer"
	/** The connection ends, and the server never gets the COMMIT. */
	| "cut-before"
	/** The connection ends once the server has answered the COMMIT, and the client never gets that answer. */
	| "cut-after";

export interface ArmedCommit {
	/**
	 * Resolves, with all that the transaction sent, once the fault has met its COMMIT: `hold` has it, the server has
	 * answered it (`hold-answer`, `cut-after`), or the connection has ended without it (`cut-before`).
	 */
	readonly met: Promise<string>;
	release(): void;
}

export interface CommitProxy {
	/** The server's DSN, through this proxy. */
	readonly dsn: string;
	/** How long every COMMIT waits here before the server gets it, as a slow server would take. */
	commitDelayMs: number;
	/** Arm `fault` for the next COMMIT of a transaction that sent `words`. */
	onCommit(words: string, fault: CommitFault): ArmedCommit;
	/** The local ports of the connections to the server, closed ones included. */
	upstreamPorts(): number[];
	close(): Promise<void>;
}

interface Armed extends ArmedCommit {
	readonly words: string;
	readonly fault: CommitFault;
	readonly meet: (sent: string) => void;
	readonly released: Promise<void>;
}

/** The codes of an SSLRequest and a GSSENCRequest; the server answers either with one byte, and startup goes on. */
const ENCRYPTION_REQUESTS = new Set([80877103, 80877104]);

/** Whether `answer` holds a whole ReadyForQuery, the end of the server's answer to a simple query. */
function isAnswered(answer: Buffer): boolean {
	let offset = 0;
	while (answer.length - offset >= 5) {
		const end = offset + 1 + answer.readInt32BE(offset + 1);
		if (answer.length < end) return false;
		if (answer[offset] === "Z".charCodeAt(0)) return true;
		offset = end;
	}
	return false;
}

export async function startCommitProxy(serverDsn: string): Promise<CommitProxy> {
	const server = new URL(serverDsn);
	const sockets = new Set<net.Socket>();
	const ports: number[] = [];
	let armed: Armed | undefined;

	const listener = net.createServer(client => {
		const upstream = net.connect(Number(server.port || 5432), server.hostname);
		upstream.once("connect", () => ports.push(upstream.localPort!));
		sockets.add(client).add(upstream);
		const end = (): void => {
			client.destroy();
			upstream.destroy();
			sockets.delete(client);
			sockets.delete(upstream);
		};
		for (const socket of [client, upstream]) socket.on("close", end).on("error", end);

		let unread = Buffer.alloc(0);
		let started = false;
		/** What the open transaction has sent. */
		let sent: Buffer[] = [];
		/** The server's answer to a COMMIT whose fault wants it, until it is whole. */
		let answer: { bytes: Buffer; whole: () => void } | undefined;
		// One message after the other, so a COMMIT that waits keeps the rest behind it.
		let forwarding = Promise.resolve();

		const forward = async (message: Buffer): Promise<void> => {
			if (!started) {
				started = !ENCRYPTION_REQUESTS.has(message.readInt32BE(4));
				upstream.write(message);
				return;
			}
			const query = message[0] === "Q".charCodeAt(0) ? message.toString("utf8", 5, message.length - 1).trim() : "";
			if (/^begin\b/i.test(query)) sent = [];
			if (!/^commit;?$/i.test(query)) {
				sent.push(message);
				upstream.write(message);
				return;
			}
			const transaction = Buffer.concat(sent).toString("utf8");
			sent = [];
			const met = armed && transaction.includes(armed.words) ? armed : undefined;
			if (!met) {
				if (proxy.commitDelayMs > 0) await Bun.sleep(proxy.commitDelayMs);
				if (!upstream.destroyed) upstream.write(message);
				return;
			}
			armed = undefined;
			if (met.fault === "cut-before") {
				end();
				met.meet(transaction);
				return;
			}
			if (met.fault === "hold") {
				met.meet(transaction);
				await met.released;
				if (!upstream.destroyed) upstream.write(message);
				return;
			}
			const whole = Promise.withResolvers<void>();
			answer = { bytes: Buffer.alloc(0), whole: whole.resolve };
			upstream.write(message);
			await whole.promise;
			const { bytes } = answer;
			answer = undefined;
			if (met.fault === "cut-after") end();
			met.meet(transaction);
			if (met.fault === "cut-after") return;
			await met.released;
			if (!client.destroyed) client.write(bytes);
		};

		client.on("data", chunk => {
			unread = Buffer.concat([unread, Buffer.from(chunk)]);
			for (;;) {
				const typed = started ? 1 : 0;
				if (unread.length < typed + 4) return;
				const length = typed + unread.readInt32BE(typed);
				if (unread.length < length) return;
				const message = unread.subarray(0, length);
				unread = unread.subarray(length);
				// Startup decides how the next message reads, and never waits.
				if (started) forwarding = forwarding.then(() => forward(message));
				else void forward(message);
			}
		});
		upstream.on("data", chunk => {
			if (!answer) {
				client.write(chunk);
				return;
			}
			answer.bytes = Buffer.concat([answer.bytes, Buffer.from(chunk)]);
			if (isAnswered(answer.bytes)) answer.whole();
		});
	});
	const listening = Promise.withResolvers<void>();
	listener.once("error", listening.reject);
	listener.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;

	const dsn = new URL(serverDsn);
	dsn.hostname = "127.0.0.1";
	dsn.port = String((listener.address() as net.AddressInfo).port);
	const proxy: CommitProxy = {
		dsn: dsn.toString(),
		commitDelayMs: 0,
		onCommit(words, fault) {
			if (armed) throw new Error(`A fault is armed while the one for "${armed.words}" still waits for its COMMIT`);
			const met = Promise.withResolvers<string>();
			const released = Promise.withResolvers<void>();
			armed = {
				words,
				fault,
				met: met.promise,
				meet: met.resolve,
				release: released.resolve,
				released: released.promise,
			};
			return armed;
		},
		upstreamPorts: () => [...ports],
		close() {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			listener.close(() => closed.resolve());
			return closed.promise;
		},
	};
	return proxy;
}
