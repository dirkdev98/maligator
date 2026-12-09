import { readFileSync } from "node:fs";
import * as http2 from "node:http2";
import * as https from "node:https";
import * as tls from "node:tls";

const fixture = (name) => readFileSync("tests/fixtures/tls/" + name);
const passphrase = "correct horse";
const clientPfx = fixture("pfx-client.p12");
const tripleDesPfx = fixture("pfx-client-3des.p12");
const legacyPfx = fixture("pfx-client-legacy.p12");
const serverPfx = fixture("pfx-server.p12");
const clientCA = fixture("pfx-client-ca-cert.pem");
const serverCA = fixture("localhost-cert.pem");

/**
 * Re-encodes a DER PFX with BER indefinite lengths and its auth-safe OCTET STRING split into
 * two segments, as some exporters write it.
 * @param {Buffer} der
 */
function indefiniteLengths(der) {
	const header = (offset) => {
		const first = der[offset + 1];
		const count = first & 0x80 ? first & 0x7f : 0;
		const length = count ? der.readUIntBE(offset + 2, count) : first;
		return { body: offset + 2 + count, end: offset + 2 + count + length };
	};
	const indefinite = (tag, ...parts) =>
		Buffer.concat([Buffer.from([tag, 0x80]), ...parts, Buffer.from([0, 0])]);
	const segment = (bytes) =>
		Buffer.concat([
			Buffer.from([0x04, 0x82, bytes.length >> 8, bytes.length & 0xff]),
			bytes,
		]);
	const pfx = header(0);
	const version = header(pfx.body);
	const contentInfo = header(version.end);
	const contentType = header(contentInfo.body);
	const octets = header(header(contentType.end).body);
	const content = der.subarray(octets.body, octets.end);
	const half = content.length >> 1;
	return indefinite(
		0x30,
		der.subarray(pfx.body, version.end),
		indefinite(
			0x30,
			der.subarray(contentInfo.body, contentType.end),
			indefinite(
				0xa0,
				indefinite(
					0x24,
					segment(content.subarray(0, half)),
					segment(content.subarray(half)),
				),
			),
		),
		der.subarray(contentInfo.end, pfx.end),
	);
}

const failure = (error) => JSON.stringify([error.name, error.code, error.message]);
const listen = (server) =>
	new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(server.address().port)),
	);
const peer = (socket) => {
	const certificate = socket.getPeerCertificate(true);
	return [
		socket.authorized,
		certificate.subject?.CN,
		certificate.issuerCertificate?.subject.CN,
	];
};

for (const [label, options] of [
	["OpenSSL 3 default", { pfx: clientPfx, passphrase }],
	["3DES", { pfx: tripleDesPfx, passphrase }],
	["BER", { pfx: indefiniteLengths(clientPfx), passphrase }],
	["legacy RC2", { pfx: legacyPfx, passphrase }],
	["wrong passphrase", { pfx: clientPfx, passphrase: "wrong" }],
	["missing passphrase", { pfx: clientPfx }],
	["garbage", { pfx: Buffer.from("not a PKCS#12 file") }],
	["PEM", { pfx: clientCA }],
	["number", { pfx: 42 }],
	["numeric passphrase", { pfx: clientPfx, passphrase: 5 }],
	["Buffer passphrase", { pfx: clientPfx, passphrase: Buffer.from(passphrase) }],
	["array", { pfx: [tripleDesPfx, { buf: clientPfx }], passphrase }],
	[
		"array own passphrase",
		{ pfx: [{ buf: clientPfx, passphrase }], passphrase: "wrong" },
	],
	["array wrong passphrase", { pfx: [{ buf: clientPfx, passphrase: "wrong" }] }],
]) {
	try {
		tls.createSecureContext(options);
		console.log("context", label, "loads");
	} catch (error) {
		console.log("context", label, failure(error));
	}
}

for (const [api, connect] of [
	["TLS", tls.connect],
	["HTTPS", https.get],
]) {
	try {
		connect({ host: "127.0.0.1", port: 1, pfx: clientPfx, passphrase: "wrong" });
		console.log(api, "wrong passphrase accepted");
	} catch (error) {
		console.log(api, "wrong passphrase", failure(error));
	}
}

{
	let serverView;
	const server = tls.createServer(
		{ pfx: serverPfx, passphrase, requestCert: true, ca: clientCA },
		(socket) => {
			serverView = peer(socket);
			socket.end("hello");
		},
	);
	const port = await listen(server);
	const [clientView, data] = await new Promise((resolve, reject) => {
		let view;
		let text = "";
		const socket = tls.connect(
			{
				host: "127.0.0.1",
				port,
				servername: "localhost",
				ca: serverCA,
				pfx: [{ buf: tripleDesPfx, passphrase }],
			},
			() => (view = peer(socket)),
		);
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => (text += chunk));
		socket.on("end", () => resolve([view, text]));
		socket.on("error", reject);
	});
	console.log("TLS server sees", JSON.stringify(serverView));
	console.log("TLS client sees", JSON.stringify(clientView), data);
	server.close();
}

{
	const server = https.createServer(
		{ pfx: serverPfx, passphrase, requestCert: true, ca: clientCA },
		(req, res) => res.end(JSON.stringify(peer(req.socket))),
	);
	const port = await listen(server);
	const agent = new https.Agent({ pfx: clientPfx, passphrase });
	for (const [label, options] of [
		["request options", { pfx: tripleDesPfx, passphrase }],
		["agent", { agent }],
	]) {
		const body = await new Promise((resolve, reject) => {
			https
				.get(
					{ host: "127.0.0.1", port, servername: "localhost", ca: serverCA, ...options },
					(res) => {
						let text = "";
						res.setEncoding("utf8");
						res.on("data", (chunk) => (text += chunk));
						res.on("end", () => resolve(text));
					},
				)
				.on("error", reject);
		});
		console.log("HTTPS", label, body);
	}
	agent.destroy();
	server.close();
}

{
	const server = http2.createSecureServer({
		pfx: serverPfx,
		passphrase,
		requestCert: true,
		ca: clientCA,
	});
	server.on("stream", (stream) => {
		stream.respond({ ":status": 200 });
		stream.end(JSON.stringify(peer(stream.session.socket)));
	});
	const port = await listen(server);
	const session = http2.connect(`https://127.0.0.1:${port}`, {
		servername: "localhost",
		ca: serverCA,
		pfx: clientPfx,
		passphrase,
	});
	const body = await new Promise((resolve, reject) => {
		const request = session.request({ ":path": "/" });
		let text = "";
		request.setEncoding("utf8");
		request.on("data", (chunk) => (text += chunk));
		request.on("end", () => resolve(text));
		request.on("error", reject);
		request.end();
	});
	console.log("HTTP/2 server sees", body);
	session.close();
	server.close();
}
