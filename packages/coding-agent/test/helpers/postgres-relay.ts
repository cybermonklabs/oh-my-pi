/**
 * A TCP relay to a real PostgreSQL server that passes every byte through and, once the server sends a FATAL, writes
 * the wire a pooler in front of that server writes: PgBouncer in transaction mode passes the server's FATAL on and
 * then sends its own. It reads the server's messages, so the server must take a connection without TLS.
 */
import * as net from "node:net";

/** A backend ErrorResponse of `severity` with `sqlstate` and `text`. */
export function errorResponse(severity: "ERROR" | "FATAL" | "PANIC", sqlstate: string, text: string): Buffer {
	const body = Buffer.from(`S${severity}\0V${severity}\0C${sqlstate}\0M${text}\0\0`);
	const head = Buffer.alloc(5);
	head.write("E", 0);
	head.writeInt32BE(body.length + 4, 1);
	return Buffer.concat([head, body]);
}

/** What PgBouncer 1.22 and later sends a client after its server connection ends mid-transaction (server.c). */
export const POOLER_SERVER_ENDED = errorResponse("FATAL", "08P01", "server conn crashed?");

/** Whether the backend message `message` is an ErrorResponse of severity FATAL. */
function isFatal(message: Buffer): boolean {
	return message[0] === 0x45 && message.subarray(5).toString("latin1").split("\0").includes("SFATAL");
}

export interface PostgresRelayOptions {
	/** Sent to the client right before the server's FATAL. */
	beforeFatal?: Buffer;
	/** Sent to the client instead of the server's FATAL. */
	replaceFatal?: Buffer;
	/**
	 * What the relay does once it passed the server's FATAL on: `pooler` sends {@link POOLER_SERVER_ENDED} and closes
	 * at once; `pooler-at-next-request` closes the server's side only, and sends {@link POOLER_SERVER_ENDED} and
	 * closes when the client next sends anything, which it does not pass on; `close` closes.
	 */
	afterFatal: "pooler" | "pooler-at-next-request" | "close";
}

export interface PostgresRelay extends AsyncDisposable {
	/** The server's URL with the relay's address as its only address, and `sslmode=disable`. */
	readonly url: string;
	/** Resolves once the relay passed a server's FATAL on. */
	readonly fatalPassed: Promise<void>;
	/** Bytes clients sent after the server's FATAL, which the relay did not pass on. */
	readonly heldBytes: () => number;
}

/**
 * Relay to the server `url` names, whose address postgres.js 4.4.0 reads from the `host` and `port` parameters before
 * the URL's own (index.js `parseOptions`).
 */
export async function postgresRelay(url: string, options: PostgresRelayOptions): Promise<PostgresRelay> {
	const given = new URL(url);
	const upstream = {
		host: given.searchParams.get("host") || given.hostname,
		port: Number(given.searchParams.get("port") || given.port || 5432),
	};
	const sockets = new Set<net.Socket>();
	const fatalPassed = Promise.withResolvers<void>();
	let held = 0;
	const listener = net.createServer(client => {
		const server = net.connect(upstream);
		let holding = false;
		for (const socket of [client, server]) {
			sockets.add(socket);
			socket.on("error", () => undefined);
			socket.on("close", () => {
				sockets.delete(socket);
				server.destroy();
				if (!holding || socket === client) client.destroy();
			});
		}
		client.pipe(server);
		let pending = Buffer.alloc(0);
		server.on("data", (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk]);
			while (pending.length >= 5 && pending.length >= 1 + pending.readInt32BE(1)) {
				const message = pending.subarray(0, 1 + pending.readInt32BE(1));
				pending = pending.subarray(message.length);
				if (!isFatal(message)) {
					client.write(message);
					continue;
				}
				if (options.beforeFatal) client.write(options.beforeFatal);
				client.write(options.replaceFatal ?? message);
				fatalPassed.resolve();
				if (options.afterFatal === "pooler-at-next-request") {
					holding = true;
					client.unpipe(server);
					server.destroy();
					client.once("data", (data: Buffer) => {
						held += data.length;
						client.end(POOLER_SERVER_ENDED);
					});
					client.resume();
					return;
				}
				server.destroy();
				if (options.afterFatal === "pooler") client.end(POOLER_SERVER_ENDED);
				else client.end();
				return;
			}
		});
	});
	const listening = Promise.withResolvers<void>();
	listener.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const relayed = new URL(url);
	relayed.host = `127.0.0.1:${(listener.address() as net.AddressInfo).port}`;
	relayed.searchParams.delete("host");
	relayed.searchParams.delete("port");
	relayed.searchParams.set("sslmode", "disable");
	return {
		url: relayed.href,
		fatalPassed: fatalPassed.promise,
		heldBytes: () => held,
		async [Symbol.asyncDispose]() {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			listener.close(() => closed.resolve());
			await closed.promise;
		},
	};
}
