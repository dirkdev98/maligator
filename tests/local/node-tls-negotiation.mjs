import { readFileSync } from "node:fs";
// Negotiation options real clients pass to tls.connect, and the session API that resumes them.
import tls from "node:tls";

const dir = new URL("../fixtures/tls/", import.meta.url);
const key = readFileSync(new URL("localhost-server-key.pem", dir));
const cert = readFileSync(new URL("localhost-server-cert.pem", dir));
const ca = readFileSync(new URL("localhost-cert.pem", dir));

async function withServer(options, run) {
	const server = tls.createServer({ key, cert, ...options }, (socket) => {
		socket.end(`${socket.getProtocol()} ${socket.getCipher().name}`);
	});
	server.on("tlsClientError", () => {});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		await run(server.address().port);
	} finally {
		server.close();
	}
}

function connect(port, label, extra, describe = () => "") {
	return new Promise((resolve) => {
		let socket;
		const sessions = [];
		try {
			socket = tls.connect({
				host: "127.0.0.1",
				port,
				servername: "localhost",
				ca,
				...extra,
			});
		} catch (error) {
			console.log(`${label}: throws ${error.name} ${error.code} ${error.message}`);
			resolve();
			return;
		}
		let data = "";
		socket.on("session", (session) => sessions.push(session));
		socket.on("data", (chunk) => (data += chunk));
		socket.on("end", () => {
			const cipher = socket.getCipher();
			console.log(
				`${label}: ${socket.getProtocol()} ${cipher.name} ${cipher.standardName} reused=${socket.isSessionReused()} server=[${data}]${describe(socket, sessions)}`,
			);
			resolve(sessions.at(-1));
		});
		socket.on("error", (error) => {
			console.log(`${label}: error ${error.code}`);
			resolve();
		});
	});
}

await withServer({}, async (port) => {
	await connect(port, "minVersion TLSv1", { minVersion: "TLSv1" });
	await connect(port, "minVersion TLSv1.3", { minVersion: "TLSv1.3" });
	await connect(port, "maxVersion TLSv1.2", { maxVersion: "TLSv1.2" });
	await connect(port, "maxVersion TLSv1.1", { maxVersion: "TLSv1.1" });
	await connect(port, "min above max", { minVersion: "TLSv1.3", maxVersion: "TLSv1.2" });
	await connect(port, "minVersion foo", { minVersion: "foo" });
	await connect(port, "maxVersion 5", { maxVersion: 5 });
	await connect(port, "secureProtocol TLSv1_2_method", {
		secureProtocol: "TLSv1_2_method",
	});
	await connect(port, "secureProtocol SSLv23_method", {
		secureProtocol: "SSLv23_method",
	});
	await connect(port, "secureProtocol TLS_method", { secureProtocol: "TLS_method" });
	await connect(port, "secureProtocol TLSv1_method", { secureProtocol: "TLSv1_method" });
	await connect(port, "secureProtocol foo", { secureProtocol: "foo" });
	await connect(port, "secureProtocol SSLv3_method", { secureProtocol: "SSLv3_method" });
	await connect(port, "secureProtocol with minVersion", {
		secureProtocol: "TLSv1_2_method",
		minVersion: "TLSv1.2",
	});

	await connect(port, "ciphers default", { ciphers: tls.DEFAULT_CIPHERS });
	await connect(port, "ciphers TLS 1.2 name", {
		ciphers: "ECDHE-RSA-AES256-GCM-SHA384",
		maxVersion: "TLSv1.2",
	});
	await connect(port, "ciphers TLS 1.3 name", {
		ciphers: "TLS_CHACHA20_POLY1305_SHA256",
	});
	await connect(port, "ciphers alias", {
		ciphers: "ECDHE+CHACHA20",
		maxVersion: "TLSv1.2",
	});
	await connect(port, "ciphers exclusion", {
		ciphers: "HIGH:!AES128:!CHACHA20",
		maxVersion: "TLSv1.2",
	});
	await connect(port, "ciphers garbage", { ciphers: "garbage" });
	await connect(port, "ciphers unknown TLS 1.3", { ciphers: "TLS_FOO" });
	await connect(port, "ciphers separators", { ciphers: ":" });
	await connect(port, "ciphers number", { ciphers: 5 });

	const key = (socket) => ` key=${JSON.stringify(socket.getEphemeralKeyInfo())}`;
	await connect(port, "ecdhCurve auto", { ecdhCurve: "auto" });
	await connect(port, "ecdhCurve P-256", { ecdhCurve: "P-256" }, key);
	await connect(port, "ecdhCurve secp384r1", { ecdhCurve: "secp384r1" }, key);
	await connect(port, "ecdhCurve X25519", { ecdhCurve: "X25519" }, key);
	await connect(port, "ecdhCurve bogus", { ecdhCurve: "bogus" });
	await connect(port, "ecdhCurve number", { ecdhCurve: 3 });

	const shared = (socket) => ` shared=${JSON.stringify(socket.getSharedSigalgs())}`;
	await connect(
		port,
		"sigalgs rsa_pss_rsae_sha256",
		{ sigalgs: "rsa_pss_rsae_sha256" },
		shared,
	);
	await connect(
		port,
		"sigalgs RSA-PSS+SHA384",
		{ sigalgs: "RSA-PSS+SHA384:ECDSA+SHA256" },
		shared,
	);
	await connect(port, "sigalgs bogus", { sigalgs: "bogus" });
	await connect(port, "sigalgs empty", { sigalgs: "" });
});

for (const maxVersion of ["TLSv1.3", "TLSv1.2"]) {
	await withServer({}, async (port) => {
		const first = await connect(
			port,
			`${maxVersion} full handshake`,
			{ maxVersion },
			(socket, sessions) =>
				` session=${sessions.length > 0 && Buffer.isBuffer(socket.getSession())}`,
		);
		await connect(port, `${maxVersion} resumed`, { maxVersion, session: first });
		await connect(port, `${maxVersion} stale session`, {
			maxVersion,
			session: Buffer.alloc(16),
		});
		await connect(port, `${maxVersion} session null`, { maxVersion, session: null });
		await connect(port, `${maxVersion} session undefined`, {
			maxVersion,
			session: undefined,
		});
	});
}

// Node asks OpenSSL for sessions only once a listener exists, after a TLS 1.2 handshake's ticket.
await withServer({}, async (port) => {
	await new Promise((resolve) => {
		const options = {
			host: "127.0.0.1",
			port,
			servername: "localhost",
			ca,
			maxVersion: "TLSv1.2",
		};
		const socket = tls.connect(options, () => {
			let late = false;
			socket.on("session", () => (late = true));
			socket.on("data", () => {});
			socket.on("end", () => {
				console.log(
					`TLSv1.2 late session listener: event=${late} getSession=${Buffer.isBuffer(socket.getSession())}`,
				);
				resolve();
			});
		});
	});
});

await withServer({ maxVersion: "TLSv1.2" }, async (port) => {
	await connect(port, "server maxVersion TLSv1.2", {});
});
await withServer({ minVersion: "TLSv1.3" }, async (port) => {
	await connect(port, "server minVersion TLSv1.3", {});
});
await withServer(
	{ ciphers: "ECDHE-RSA-AES256-GCM-SHA384", maxVersion: "TLSv1.2" },
	async (port) => {
		await connect(port, "server ciphers", {});
	},
);
const preference = "ECDHE-RSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256";
const clientPreference = {
	maxVersion: "TLSv1.2",
	ciphers: "ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-CHACHA20-POLY1305",
};
for (const honorCipherOrder of [undefined, true, false]) {
	await withServer({ ciphers: preference, honorCipherOrder }, async (port) => {
		await connect(port, `server honorCipherOrder ${honorCipherOrder}`, clientPreference);
	});
}
const context = tls.createSecureContext({
	ca,
	maxVersion: "TLSv1.2",
	ciphers: "ECDHE-RSA-AES256-GCM-SHA384",
});
await withServer({}, async (port) => {
	await connect(port, "secureContext policy", {
		secureContext: context,
		ciphers: "garbage",
	});
});
for (const options of [
	{ ciphers: "garbage" },
	{ minVersion: "TLSv1.5" },
	{ ecdhCurve: "nope" },
	{ maxVersion: "TLSv1.1" },
]) {
	try {
		tls.createSecureContext(options);
		console.log(`createSecureContext ${JSON.stringify(options)}: ok`);
	} catch (error) {
		console.log(
			`createSecureContext ${JSON.stringify(options)}: ${error.name} ${error.code} ${error.message}`,
		);
	}
}
console.log(
	`defaults ${tls.DEFAULT_MIN_VERSION} ${tls.DEFAULT_MAX_VERSION} ${tls.DEFAULT_ECDH_CURVE}`,
);
console.log(`DEFAULT_CIPHERS ${tls.DEFAULT_CIPHERS}`);

const https = await import("node:https");
const http2 = await import("node:http2");
{
	// A raw TLS server reports what the https client negotiated.
	const server = tls.createServer({ key, cert, maxVersion: "TLSv1.2" }, (socket) => {
		socket.once("data", () => {
			const body = `${socket.getProtocol()} ${socket.getCipher().name}`;
			socket.end(
				`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
			);
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	for (const options of [
		{ ciphers: "ECDHE-RSA-CHACHA20-POLY1305" },
		{ secureProtocol: "TLSv1_2_method", ecdhCurve: "P-384" },
		{ session: null },
	]) {
		await new Promise((resolve) => {
			const request = https.get(
				{
					host: "127.0.0.1",
					port,
					servername: "localhost",
					ca,
					agent: false,
					...options,
				},
				(response) => {
					let body = "";
					response.on("data", (chunk) => (body += chunk));
					response.on("end", () => {
						console.log(`https ${JSON.stringify(options)}: ${body}`);
						resolve();
					});
				},
			);
			request.on("error", (error) => {
				console.log(`https ${JSON.stringify(options)}: error ${error.code}`);
				resolve();
			});
		});
	}
	try {
		https
			.get({ host: "127.0.0.1", port, ca, agent: false, ciphers: "garbage" })
			.on("error", () => {});
		console.log("https garbage ciphers: no throw");
	} catch (error) {
		console.log(`https garbage ciphers: ${error.code}`);
	}
	server.close();
}
{
	const server = http2.createSecureServer({
		key,
		cert,
		ciphers: "ECDHE-RSA-AES256-GCM-SHA384:TLS_AES_128_GCM_SHA256",
	});
	server.on("stream", (stream) => {
		stream.respond({ ":status": 200 });
		stream.end(
			`${stream.session.socket.getProtocol()} ${stream.session.socket.getCipher().name}`,
		);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	for (const options of [{}, { maxVersion: "TLSv1.2" }]) {
		await new Promise((resolve) => {
			const client = http2.connect(`https://localhost:${server.address().port}`, {
				ca,
				...options,
			});
			client.on("error", (error) => {
				console.log(`http2 ${JSON.stringify(options)}: error ${error.code}`);
				resolve();
			});
			const stream = client.request({ ":path": "/" });
			let body = "";
			stream.on("data", (chunk) => (body += chunk));
			stream.on("end", () => {
				console.log(`http2 ${JSON.stringify(options)}: ${body}`);
				client.close();
				resolve();
			});
		});
	}
	server.close();
}
