import { readFileSync } from "node:fs";
import * as https from "node:https";
import * as tls from "node:tls";

const pem = (name) => readFileSync("tests/fixtures/tls/" + name + ".pem");

for (const [label, credentials] of [
	["cert", { cert: Buffer.from("invalid PEM") }],
	["key", { key: Buffer.from("invalid key") }],
	["mismatch", { cert: pem("client-cert"), key: pem("self-signed-key") }],
]) {
	for (const [api, connect] of [
		["TLS", tls.connect],
		["HTTPS", https.get],
	]) {
		try {
			const socketOrRequest = connect({ host: "127.0.0.1", port: 1, ...credentials });
			socketOrRequest.on("error", () => {});
			socketOrRequest.destroy();
			console.log(api, label, "accepted");
		} catch (error) {
			console.log(api, label, error.code);
		}
	}
}
