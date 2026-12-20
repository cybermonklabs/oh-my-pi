import { expect, test } from "bun:test";
import * as net from "node:net";
import { startCountingProxy, type DataRowRecord, type StatementRecord } from "./postgres-counting-proxy";

function message(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(5);
	header.write(type);
	header.writeInt32BE(body.length + 4, 1);
	return Buffer.concat([header, body]);
}

function columns(): Buffer {
	const count = Buffer.alloc(2);
	count.writeInt16BE(3);
	return message(
		"T",
		Buffer.concat([
			count,
			...[
				["start_offset", 20, 1],
				["content", 17, 0],
				["cut", 17, 1],
			].map(([name, oid, format]) => {
				const descriptor = Buffer.alloc(18);
				descriptor.writeInt32BE(Number(oid), 6);
				descriptor.writeInt16BE(-1, 10);
				descriptor.writeInt32BE(-1, 12);
				descriptor.writeInt16BE(Number(format), 16);
				return Buffer.concat([Buffer.from(`${name}\0`), descriptor]);
			}),
		]),
	);
}

function row(): Buffer {
	const offset = Buffer.alloc(8);
	offset.writeBigInt64BE(4096n);
	const count = Buffer.alloc(2);
	count.writeInt16BE(3);
	return message(
		"D",
		Buffer.concat([
			count,
			...[offset, Buffer.from("\\x616263"), Buffer.from([0, 255])].map(value => {
				const size = Buffer.alloc(4);
				size.writeInt32BE(value.length);
				return Buffer.concat([size, value]);
			}),
		]),
	);
}

test("proxy observes every typed returned row before forwarding and keeps reservation ordinals", async () => {
	const observed: DataRowRecord[] = [];
	const statements: StatementRecord[] = [];
	const upstream = net.createServer(socket => {
		let startup = true;
		socket.on("data", () => {
			if (startup) {
				startup = false;
				socket.write(message("Z", Buffer.from("I")));
				return;
			}
			socket.write(
				Buffer.concat([
					columns(),
					row(),
					row(),
					message("C", Buffer.from("SELECT 2\0")),
					message("Z", Buffer.from("I")),
				]),
			);
		});
	});
	const ready = Promise.withResolvers<void>();
	upstream.listen(0, "127.0.0.1", ready.resolve);
	await ready.promise;
	const address = upstream.address();
	if (!address || typeof address === "string") throw new Error("No fixture address");
	const proxy = await startCountingProxy({
		upstreamHost: "127.0.0.1",
		upstreamPort: address.port,
		onDataRow: value => observed.push(value),
		onStatement: value => statements.push(value),
		strict: true,
	});
	const client = net.connect(proxy.port, proxy.host);
	try {
		let frames = 0;
		const received = Promise.withResolvers<void>();
		client.on("data", (chunk: Buffer) => {
			if (++frames === 1) {
				client.write(message("Q", Buffer.from("/* replay-reservation:7 */ SELECT fixture\0")));
				return;
			}
			expect(observed).toHaveLength(2);
			expect(chunk.includes(Buffer.from("SELECT 2"))).toBe(true);
			received.resolve();
		});
		const startup = Buffer.alloc(9);
		startup.writeInt32BE(9);
		startup.writeInt32BE(196608, 4);
		client.write(startup);
		await received.promise;
		expect(observed.map(item => [item.connection, item.execution, item.reservation, item.ordinal, item.row])).toEqual(
			[
				[1, 1, 7, 1, 1],
				[1, 1, 7, 1, 2],
			],
		);
		expect(observed[0]!.fields.map(field => field.value)).toEqual([4096n, Buffer.from("abc"), Buffer.from([0, 255])]);
		expect(observed[0]!.fields.map(field => [field.name, field.typeOid, field.format, field.wireBytes])).toEqual([
			["start_offset", 20, 1, 8],
			["content", 17, 0, 8],
			["cut", 17, 1, 2],
		]);
		expect(statements[0]!.rows).toBe(2);
	} finally {
		client.destroy();
		await proxy.close();
		upstream.close();
	}
});

test("strict proxy refuses an encrypted unmeasurable connection", async () => {
	const failures: string[] = [];
	const upstream = net.createServer(socket => socket.once("data", () => socket.write("S")));
	const ready = Promise.withResolvers<void>();
	upstream.listen(0, "127.0.0.1", ready.resolve);
	await ready.promise;
	const address = upstream.address();
	if (!address || typeof address === "string") throw new Error("No fixture address");
	const proxy = await startCountingProxy({
		upstreamHost: "127.0.0.1",
		upstreamPort: address.port,
		strict: true,
		onProtocolError: failure => failures.push(failure.code),
	});
	const client = net.connect(proxy.port, proxy.host);
	try {
		const closed = Promise.withResolvers<void>();
		client.once("close", closed.resolve);
		const ssl = Buffer.alloc(8);
		ssl.writeInt32BE(8);
		ssl.writeInt32BE(80877103, 4);
		client.write(ssl);
		await closed.promise;
		expect(failures).toEqual(["encrypted-connection"]);
	} finally {
		client.destroy();
		await proxy.close();
		upstream.close();
	}
});

function int16(...values: number[]): Buffer {
	const buffer = Buffer.alloc(values.length * 2);
	values.forEach((value, index) => buffer.writeInt16BE(value, index * 2));
	return buffer;
}

function int32(...values: number[]): Buffer {
	const buffer = Buffer.alloc(values.length * 4);
	values.forEach((value, index) => buffer.writeInt32BE(value, index * 4));
	return buffer;
}

function int64(value: bigint): Buffer {
	const buffer = Buffer.alloc(8);
	buffer.writeBigInt64BE(value);
	return buffer;
}

test("proxy keeps an execute's declared parameter types, bound formats and lengths, and decodes binary scalars", async () => {
	const statements: StatementRecord[] = [];
	const upstream = net.createServer(socket => {
		let startup = true;
		socket.on("data", () => {
			if (startup) {
				startup = false;
				socket.write(message("Z", Buffer.from("I")));
				return;
			}
			socket.write(
				Buffer.concat([
					message("1", Buffer.alloc(0)),
					message("2", Buffer.alloc(0)),
					message("C", Buffer.from("SELECT 0\0")),
					message("Z", Buffer.from("I")),
				]),
			);
		});
	});
	const ready = Promise.withResolvers<void>();
	upstream.listen(0, "127.0.0.1", ready.resolve);
	await ready.promise;
	const address = upstream.address();
	if (!address || typeof address === "string") throw new Error("No fixture address");
	const proxy = await startCountingProxy({
		upstreamHost: "127.0.0.1",
		upstreamPort: address.port,
		onStatement: value => statements.push(value),
		strict: true,
	});
	const client = net.connect(proxy.port, proxy.host);
	try {
		const long = "p".repeat(600);
		let frames = 0;
		const received = Promise.withResolvers<void>();
		client.on("data", () => {
			if (++frames > 1) {
				received.resolve();
				return;
			}
			client.write(
				Buffer.concat([
					message(
						"P",
						Buffer.concat([Buffer.from("s1\0SELECT $1, $2, $3, $4\0"), int16(4), int32(20, 0, 17, 20)]),
					),
					message(
						"B",
						Buffer.concat([
							Buffer.from("\0s1\0"),
							int16(4, 0, 0, 1, 1),
							int16(4),
							int32(4),
							Buffer.from("4096"),
							int32(600),
							Buffer.from(long),
							int32(2),
							Buffer.from([0, 255]),
							int32(8),
							int64(1_048_576n),
							int16(0),
						]),
					),
					message("E", Buffer.concat([Buffer.from("\0"), int32(0)])),
					message("S", Buffer.alloc(0)),
				]),
			);
		});
		const startup = Buffer.alloc(9);
		startup.writeInt32BE(9);
		startup.writeInt32BE(196608, 4);
		client.write(startup);
		await received.promise;
		expect(statements).toHaveLength(1);
		expect(statements[0]!.paramTypes).toEqual([20, 0, 17, 20]);
		expect(statements[0]!.paramFormats).toEqual([0, 0, 1, 1]);
		expect(statements[0]!.paramBytes).toEqual([4, 600, 2, 8]);
		expect(statements[0]!.params[0]).toBe("4096");
		expect(statements[0]!.params[1]!.length).toBeLessThan(600);
		expect(statements[0]!.params[2]).toBe("<binary 2 bytes>");
		expect(statements[0]!.params[3]).toBe("1048576");
	} finally {
		client.destroy();
		await proxy.close();
		upstream.close();
	}
});
