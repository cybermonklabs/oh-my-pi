/**
 * A PostgreSQL server that speaks just enough of the protocol for tests of the store's PostgreSQL client: it trusts
 * every login, answers each simple query as the test says, can end a connection with a `FATAL` while no statement
 * is in flight, and keeps the messages each connection sent. No database is needed.
 */
import type { Socket } from "bun";

const encoder = new TextEncoder();

function cString(text: string): Uint8Array {
	return encoder.encode(`${text}\0`);
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

/** A backend message: its type byte, its length (itself included) in 4 bytes, then its body. */
function backend(type: string, body: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + body.byteLength);
	out[0] = type.charCodeAt(0);
	new DataView(out.buffer).setInt32(1, 4 + body.byteLength);
	out.set(body, 5);
	return out;
}

const AUTHENTICATION_OK = backend("R", new Uint8Array(4));
const readyForQuery = (status: "I" | "T") => backend("Z", encoder.encode(status));
function fatal(sqlstate: string, text: string): Uint8Array {
	return backend(
		"E",
		concat([cString("SFATAL"), cString("VFATAL"), cString(`C${sqlstate}`), cString(`M${text}`), new Uint8Array(1)]),
	);
}

/** A `FATAL` the fake sends: its SQLSTATE and message. */
export interface Fatal {
	sqlstate: string;
	text: string;
}

/** How the fake answers a simple query: a command tag and the transaction status after it, a `FATAL`, or a cut. */
export type Answer = { tag: string; status: "I" | "T" } | { fatal: Fatal } | "cut";

export interface FakeConnection {
	readonly socket: Socket<FakeState>;
	/** Resolves once the fake's socket closed. */
	readonly closed: Promise<void>;
	/** The messages the client sent after its startup, in order: `Q <query>` for a simple query, `X` for a Terminate. */
	readonly messages: string[];
}

interface FakeState {
	buffer: Uint8Array;
	starting: boolean;
	closed: PromiseWithResolvers<void>;
	messages: string[];
}

export interface FakePostgres {
	/** The URL the store's client opens the fake with. */
	readonly url: string;
	/** Every connection the fake accepted, in order. */
	readonly connections: readonly FakeConnection[];
	/** Every simple query, on any connection, in order. */
	readonly queries: readonly string[];
	/** End the newest connection with `error` while no statement is in flight; resolves once the fake's socket closed, which says nothing of when the client reads it. */
	endIdle(error: Fatal): Promise<void>;
	/** Resolves once `count` connections have opened. */
	opened(count: number): Promise<void>;
	stop(): void;
}

/** Start a fake server that answers each simple query as `answer` says. */
export function fakePostgres(answer: (query: string) => Answer): FakePostgres {
	const connections: FakeConnection[] = [];
	const queries: string[] = [];
	const waits: Array<{ count: number; resolve: () => void }> = [];
	const listener = Bun.listen<FakeState>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				const closed = Promise.withResolvers<void>();
				const messages: string[] = [];
				socket.data = { buffer: new Uint8Array(0), starting: true, closed, messages };
				connections.push({ socket, closed: closed.promise, messages });
				for (const wait of waits.filter(wait => connections.length >= wait.count)) wait.resolve();
			},
			data(socket, data) {
				const state = socket.data;
				state.buffer = concat([state.buffer, new Uint8Array(data)]);
				for (;;) {
					const view = new DataView(state.buffer.buffer, state.buffer.byteOffset, state.buffer.byteLength);
					if (state.starting) {
						if (state.buffer.byteLength < 8 || state.buffer.byteLength < view.getInt32(0)) return;
						state.buffer = state.buffer.subarray(view.getInt32(0));
						state.starting = false;
						socket.write(concat([AUTHENTICATION_OK, readyForQuery("I")]));
						continue;
					}
					if (state.buffer.byteLength < 5 || state.buffer.byteLength < 1 + view.getInt32(1)) return;
					const type = String.fromCharCode(state.buffer[0] as number);
					const body = state.buffer.subarray(5, 1 + view.getInt32(1));
					state.buffer = state.buffer.subarray(1 + view.getInt32(1));
					if (type === "X") {
						state.messages.push("X");
						return void socket.end();
					}
					if (type !== "Q") throw new Error(`the fake server answers simple queries only, not ${type}`);
					const query = new TextDecoder().decode(body.subarray(0, body.indexOf(0)));
					state.messages.push(`Q ${query}`);
					queries.push(query);
					const reply = answer(query);
					if (reply === "cut") return void socket.end();
					if ("fatal" in reply) {
						socket.end(fatal(reply.fatal.sqlstate, reply.fatal.text));
						return;
					}
					socket.write(concat([backend("C", cString(reply.tag)), readyForQuery(reply.status)]));
				}
			},
			close(socket) {
				socket.data.closed.resolve();
			},
		},
	});
	return {
		url: `postgres://fake@127.0.0.1:${listener.port}/fake?sslmode=disable`,
		connections,
		queries,
		async endIdle(error) {
			const connection = connections.at(-1);
			if (!connection) throw new Error("no connection to end");
			connection.socket.end(fatal(error.sqlstate, error.text));
			await connection.closed;
		},
		opened(count) {
			const { promise, resolve } = Promise.withResolvers<void>();
			if (connections.length >= count) resolve();
			else waits.push({ count, resolve });
			return promise;
		},
		stop: () => listener.stop(true),
	};
}
