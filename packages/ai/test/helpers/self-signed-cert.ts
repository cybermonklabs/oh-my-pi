/**
 * A self-signed certificate for a local TLS server in a test, made when the test runs so no key is committed: a P-256
 * key and an X.509 v3 certificate for `localhost` and 127.0.0.1, valid from an hour ago for a day.
 */
import * as crypto from "node:crypto";

/** DER length octets of `n`. */
function derLength(n: number): Buffer {
	if (n < 0x80) return Buffer.from([n]);
	const bytes: number[] = [];
	for (let value = n; value > 0; value >>= 8) bytes.unshift(value & 0xff);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
	const body = Buffer.concat(parts);
	return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const sequence = (...parts: Buffer[]): Buffer => der(0x30, ...parts);

function objectId(dotted: string): Buffer {
	const [first, second, ...rest] = dotted.split(".").map(Number);
	const bytes = [first * 40 + second];
	for (const arc of rest) {
		const chunk = [arc & 0x7f];
		for (let value = arc >> 7; value > 0; value >>= 7) chunk.unshift(0x80 | (value & 0x7f));
		bytes.push(...chunk);
	}
	return der(0x06, Buffer.from(bytes));
}

const generalizedTime = (date: Date): Buffer =>
	der(0x18, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`));

export function selfSignedCertificate(): { cert: string; key: string } {
	const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const ecdsaWithSha256 = sequence(objectId("1.2.840.10045.4.3.2"));
	const name = sequence(der(0x31, sequence(objectId("2.5.4.3"), der(0x0c, Buffer.from("localhost")))));
	const subjectAltName = sequence(
		objectId("2.5.29.17"),
		der(0x04, sequence(der(0x82, Buffer.from("localhost")), der(0x87, Buffer.from([127, 0, 0, 1])))),
	);
	const now = Date.now();
	const serial = crypto.randomBytes(8);
	serial[0] = 0x01;
	const tbs = sequence(
		der(0xa0, der(0x02, Buffer.from([2]))),
		der(0x02, serial),
		ecdsaWithSha256,
		name,
		sequence(generalizedTime(new Date(now - 3_600_000)), generalizedTime(new Date(now + 86_400_000))),
		name,
		publicKey.export({ type: "spki", format: "der" }),
		der(0xa3, sequence(subjectAltName)),
	);
	const signature = crypto.sign("sha256", tbs, privateKey);
	const certificate = sequence(tbs, ecdsaWithSha256, der(0x03, Buffer.from([0]), signature));
	const lines = certificate.toString("base64").match(/.{1,64}/g) ?? [];
	return {
		cert: `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`,
		key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	};
}
