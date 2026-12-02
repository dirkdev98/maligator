import { readFileSync } from "node:fs";
import * as net from "node:net";
import * as tls from "node:tls";

const pem = (name) => readFileSync("tests/fixtures/tls/" + name + ".pem");
const context = tls.createSecureContext({
	cert: pem("localhost-server-cert"),
	key: pem("localhost-server-key"),
	ca: pem("client-ca-cert"),
});
const identity = {
	cert: Buffer.concat([pem("client-cert"), pem("client-ca-cert")]),
	key: pem("client-key"),
	ca: pem("localhost-cert"),
	servername: "localhost",
};

async function upgrade(bare) {
	const events = [];
	let peer;
	const server = net.createServer((raw) => {
		raw.once("data", (hello) => {
			if (hello.toString() !== "STARTTLS\r\n") throw Error("missing plaintext greeting");
			raw.write("READY\r\n");
			const socket = new tls.TLSSocket(raw, {
				isServer: true,
				secureContext: context,
				requestCert: true,
				rejectUnauthorized: true,
			});
			socket.on("secure", () => {
				const chain = socket.getPeerCertificate(true);
				peer = chain.subject.CN + " / " + chain.issuerCertificate.subject.CN;
			});
			socket.on("secureConnect", () => {
				throw Error("server emitted secureConnect");
			});
			socket.once("data", (chunk) => socket.end("reply " + chunk));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const raw = net.connect(server.address().port, "127.0.0.1");
	await new Promise((resolve) => raw.on("connect", resolve));
	raw.write("STARTTLS\r\n");
	await new Promise((resolve) =>
		raw.once("data", (ready) => {
			if (ready.toString() !== "READY\r\n")
				throw Error("missing plaintext acknowledgement");
			resolve();
		}),
	);
	const socket = bare
		? new tls.TLSSocket(raw, identity)
		: tls.connect({ ...identity, socket: raw });
	events.push(socket !== raw, socket.encrypted, socket.authorized);
	socket.prependListener("secure", () => events.push("before", socket.authorized));
	socket.on("secureConnect", () => events.push("secureConnect", socket.authorized));
	socket.once("secure", () => {
		events.push("secure", socket.authorized);
		socket.write("encrypted");
	});
	if (bare)
		setImmediate(() => {
			events.push("start");
			socket._start();
		});
	let body = "";
	socket.on("data", (chunk) => {
		body += chunk;
	});
	await new Promise((resolve) => socket.on("close", resolve));
	await new Promise((resolve) => server.close(resolve));
	console.log(bare ? "constructor" : "connect", JSON.stringify(events), peer, body);
}

await upgrade(true);
await upgrade(false);

let received = false;
const passive = net.createServer((socket) => {
	socket.on("data", () => {
		received = true;
	});
});
await new Promise((resolve) => passive.listen(0, "127.0.0.1", resolve));
const raw = net.connect(passive.address().port, "127.0.0.1");
await new Promise((resolve) => raw.on("connect", resolve));
const pending = new tls.TLSSocket(raw);
const closed = new Promise((resolve) => pending.on("close", resolve));
pending.destroy();
await closed;
await new Promise((resolve) => passive.close(resolve));
console.log("cancelled before start", received);
