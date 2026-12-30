/**
 * Fake PostgreSQL and MySQL servers that refuse every connection with a server
 * error of their caller's choosing: a SQLSTATE, an error number and a message,
 * which a row may plant a sentinel in to see where that text travels. Each
 * `refusing*` call starts one and returns a connection URL for it, with a
 * password no refusal may echo; {@link stopRefusingServers} stops the ones a
 * row started, from its `afterEach`.
 */

/** The servers started since the last {@link stopRefusingServers}. */
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];

/** Stop every server a row started, closing the connections they still hold. */
export function stopRefusingServers(): void {
	for (const server of servers.splice(0)) server.stop(true);
}

/** A connection URL for a fake server, with a password that no refusal may echo. */
export function fakeServerUrl(scheme: string, port: number, query = ""): string {
	const url = new URL(`${scheme}://127.0.0.1:${port}/sessions${query}`);
	url.username = "app";
	url.password = "hunter2";
	return url.href;
}

/**
 * A PostgreSQL server that answers each connection's startup message with one
 * FATAL `ErrorResponse` carrying `sqlState`, as a server that is starting up,
 * has no connection slot left, or refuses a password answers, and closes it.
 * Returns a connection URL for it.
 */
export function refusingPostgres(sqlState: string, message: string): string {
	const fields = new TextEncoder().encode(`SFATAL\0VFATAL\0C${sqlState}\0M${message}\0\0`);
	const response = new Uint8Array(5 + fields.length);
	response[0] = 0x45; // 'E': ErrorResponse, then a length that counts itself
	new DataView(response.buffer).setInt32(1, 4 + fields.length);
	response.set(fields, 5);
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data(socket) {
				socket.write(response);
				socket.end();
			},
		},
	});
	servers.push(server);
	return fakeServerUrl("postgres", server.port, "?sslmode=disable");
}

/** One MySQL protocol packet: a three-byte little-endian payload length, the sequence id, the payload. */
function mysqlPacket(sequence: number, payload: Uint8Array): Uint8Array {
	const packet = new Uint8Array(4 + payload.length);
	packet.set([payload.length & 0xff, (payload.length >>> 8) & 0xff, (payload.length >>> 16) & 0xff, sequence]);
	packet.set(payload, 4);
	return packet;
}

/**
 * A MySQL server that sends its handshake and answers the client's reply with
 * one `ERR` packet carrying `errno` and `sqlState`, as a server that refuses a
 * login or has no connection left answers, and closes the connection. Returns
 * a connection URL for it.
 */
export function refusingMysql(errno: number, sqlState: string, message: string): string {
	const text = new TextEncoder();
	// CLIENT_PROTOCOL_41 (which puts the SQLSTATE in an ERR packet), SECURE_CONNECTION and PLUGIN_AUTH among them.
	const capabilities = 0x81bff7ff;
	const handshake = Uint8Array.from([
		10, // protocol version
		...text.encode("8.0.36\0"),
		// connection id
		1,
		0,
		0,
		0,
		...text.encode("abcdefgh\0"), // auth data, first 8 bytes, and a filler
		// capabilities, low half
		capabilities & 0xff,
		(capabilities >>> 8) & 0xff,
		0x21, // character set
		// status
		2,
		0,
		// capabilities, high half
		(capabilities >>> 16) & 0xff,
		capabilities >>> 24,
		21, // auth data length
		...new Uint8Array(10),
		...text.encode("ijklmnopqrst\0"), // auth data, the rest
		...text.encode("mysql_native_password\0"),
	]);
	const refusal = Uint8Array.from([0xff, errno & 0xff, errno >>> 8, ...text.encode(`#${sqlState}${message}`)]);
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				socket.write(mysqlPacket(0, handshake));
			},
			data(socket) {
				socket.write(mysqlPacket(2, refusal));
				socket.end();
			},
		},
	});
	servers.push(server);
	return fakeServerUrl("mysql", server.port);
}
