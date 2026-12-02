import { readFileSync } from "node:fs";
import * as https from "node:https";

function pem(name) {
	const bytes = readFileSync("tests/fixtures/tls/" + name + ".pem");
	return Buffer.concat([Buffer.from("!"), bytes, Buffer.from("!")]).subarray(
		1,
		bytes.length + 1,
	);
}
const clientCA = pem("client-ca-cert");
const client = {
	cert: Buffer.concat([pem("client-cert"), clientCA]),
	key: pem("client-key"),
};
const serverCredentials = {
	key: pem("localhost-server-key"),
	cert: pem("localhost-server-cert"),
};
const serverCA = pem("localhost-cert");

async function exchange(label, policy, identity, agentCredentials) {
	let socketAtHandshake;
	let connections = 0;
	const server = https.createServer(
		{ ...serverCredentials, requestCert: true, ...policy },
		(req, res) => {
			const socket = req.socket;
			const leaf = socket.getPeerCertificate();
			const full = socket.getPeerCertificate(true);
			const issuer = full.issuerCertificate;
			res.end(
				JSON.stringify([
					socket === socketAtHandshake,
					socket.authorized,
					socket.authorizationError,
					leaf.subject?.CN,
					leaf.issuerCertificate === undefined,
					issuer?.subject.CN,
					issuer ? issuer.issuerCertificate === issuer : null,
				]),
			);
		},
	);
	server.on("secureConnection", (socket) => {
		socketAtHandshake = socket;
		connections++;
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const agent = new https.Agent({
		keepAlive: true,
		...(agentCredentials ? identity : {}),
	});
	try {
		const body = await new Promise((resolve) => {
			const req = https.get(
				{
					agent,
					host: "127.0.0.1",
					servername: "localhost",
					port: server.address().port,
					ca: serverCA,
					...(agentCredentials ? {} : identity),
				},
				(res) => {
					let text = "";
					res.on("data", (chunk) => {
						text += chunk;
					});
					res.on("end", () => resolve(text));
				},
			);
			req.on("error", () => resolve("rejected"));
		});
		console.log(label, connections, body);
	} finally {
		agent.destroy();
		await new Promise((resolve) => server.close(resolve));
	}
}

await exchange("trusted", { ca: clientCA }, client, true);
await exchange("permitted", { ca: serverCA, rejectUnauthorized: false }, client, false);
await exchange("absent", { ca: clientCA, rejectUnauthorized: false }, {}, false);
await exchange("strict", { ca: clientCA }, {}, false);
await exchange("default roots", {}, {}, false);
await exchange("empty roots", { ca: [], rejectUnauthorized: false }, client, false);
