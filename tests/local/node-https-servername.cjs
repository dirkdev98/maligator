const assert = require("node:assert/strict");
const https = require("node:https");
const tls = require("node:tls");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");

const port = Number(process.env.HTTPS_PORT);
function request(host, options = {}) {
	return new Promise((resolve, reject) => {
		const req = https.request({ host, port, agent: false, ...options }, (res) => {
			let body = "";
			res.on("data", (chunk) => {
				body += chunk;
			});
			res.on("end", () => {
				const [serverName, connection] = JSON.parse(body);
				resolve({
					serverName,
					connection,
					clientName: req.socket.servername,
					authorized: req.socket.authorized,
					authorizationError: req.socket.authorizationError,
				});
			});
		});
		req.on("error", reject);
		req.end();
	});
}

async function names() {
	for (const [options, expected] of [
		[{}, "localhost"],
		[{ servername: "" }, false],
		[{ servername: "LOCALHOST" }, "LOCALHOST"],
	]) {
		const reply = await request("localhost", options);
		assert.equal(reply.serverName, expected);
		assert.equal(reply.clientName, expected);
	}
	const agent = new https.Agent({ servername: "localhost" });
	try {
		const reply = await request("127.0.0.1", { agent, servername: "wrong.example" });
		assert.equal(reply.serverName, "localhost");
	} finally {
		agent.destroy();
	}
}

async function verification() {
	for (const [host, options, expectedHost] of [
		["127.0.0.1", {}, "127.0.0.1"],
		["127.0.0.1", { servername: "" }, "127.0.0.1"],
		["localhost", { servername: "wrong.example" }, "wrong.example"],
	]) {
		await assert.rejects(request(host, options), {
			code: "ERR_TLS_CERT_ALTNAME_INVALID",
			host: expectedHost,
		});
	}
	assert.throws(
		() => https.request({ host: "localhost", port, servername: "127.0.0.1" }),
		{ code: "ERR_INVALID_ARG_VALUE" },
	);
	assert.throws(() => https.request({ host: "localhost", port, servername: true }), {
		code: "ERR_INVALID_ARG_TYPE",
	});
}

async function pool() {
	const agent = new https.Agent({ keepAlive: true });
	try {
		const host = "127.0.0.1";
		const first = await request(host, { agent, servername: "localhost" });
		const second = await request(host, { agent, headers: { Host: "LOCALHOST:" + port } });
		assert.equal(first.serverName, "localhost");
		assert.equal(second.serverName, "LOCALHOST");
		assert.notEqual(second.connection, first.connection);
		await assert.rejects(request(host, { agent, servername: "wrong.example" }), {
			code: "ERR_TLS_CERT_ALTNAME_INVALID",
			host: "wrong.example",
		});
		assert.equal(
			(await request(host, { agent, headers: { Host: "localhost" } })).connection,
			first.connection,
		);
		assert.equal(
			(await request(host, { agent, servername: "LOCALHOST" })).connection,
			second.connection,
		);
	} finally {
		agent.destroy();
	}
}

function tlsConnection(options) {
	return new Promise((resolve, reject) => {
		const socket = tls.connect({ host: "127.0.0.1", port, ...options });
		socket.once("error", reject);
		socket.once("secureConnect", () => {
			const verdict = [socket.authorized, socket.authorizationError];
			socket.destroy();
			resolve(verdict);
		});
	});
}

async function identity() {
	const wrongName = "alias.example";
	const pinError = new Error("certificate pin changed");
	let calls = 0;
	function check(name, cert) {
		assert.equal(name, wrongName);
		assert.equal(this.servername, wrongName);
		assert.equal(cert.subject.CN, "localhost");
		assert.equal(cert.subjectaltname, "DNS:localhost");
		assert.ok(Buffer.isBuffer(cert.raw));
		assert.equal(
			createHash("sha256").update(cert.pubkey).digest("base64"),
			process.env.HTTPS_PUBKEY_PIN,
		);
		calls++;
		return pinError;
	}
	const options = { servername: wrongName, checkServerIdentity: check };
	for (const checkServerIdentity of [undefined, null, "wrong"]) {
		const invalid = { checkServerIdentity, port };
		assert.throws(() => tls.connect(invalid), { code: "ERR_INVALID_ARG_TYPE" });
		const invalidAgent = new https.Agent(invalid);
		assert.throws(() => https.request({ host: "localhost", port, agent: invalidAgent }), {
			code: "ERR_INVALID_ARG_TYPE",
		});
	}

	await assert.rejects(tlsConnection(options), (error) => error === pinError);
	assert.deepEqual(await tlsConnection({ ...options, rejectUnauthorized: false }), [
		false,
		pinError.message,
	]);
	assert.equal(calls, 2);

	const untrusted = {
		...options,
		ca: readFileSync("tests/fixtures/tls/client-ca-cert.pem", "utf8"),
	};
	await assert.rejects(tlsConnection(untrusted), {
		code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	});
	assert.deepEqual(await tlsConnection({ ...untrusted, rejectUnauthorized: false }), [
		false,
		"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	]);
	assert.equal(calls, 2);

	const agent = new https.Agent({ keepAlive: true });
	try {
		const accepted = { ...options, agent, checkServerIdentity: () => undefined };
		await request("127.0.0.1", accepted);
		const errors = [];
		await new Promise((resolve, reject) => {
			const req = https.request(
				{ host: "127.0.0.1", port, path: "/pinned", ...options, agent },
				() => {
					reject(new Error("received a response after pin rejection"));
				},
			);
			req.on("error", (error) => errors.push(["request", error === pinError]));
			req.on("socket", (socket) => {
				socket.on("secureConnect", () =>
					reject(new Error("accepted a rejected identity")),
				);
				socket.on("error", (error) => errors.push(["socket", error === pinError]));
				socket.on("close", resolve);
			});
			req.end();
		}).then((hadError) => assert.equal(hadError, true));
		assert.deepEqual(errors, [
			["request", true],
			["socket", true],
		]);
	} finally {
		agent.destroy();
	}
	pinError.code = "EPIN";
	const relaxedAgent = new https.Agent({
		...options,
		keepAlive: true,
		rejectUnauthorized: false,
	});
	try {
		const first = await request("127.0.0.1", { agent: relaxedAgent });
		const second = await request("127.0.0.1", { agent: relaxedAgent });
		assert.equal(second.connection, first.connection);
		assert.equal(second.authorized, false);
		assert.equal(second.authorizationError, pinError.code);
	} finally {
		relaxedAgent.destroy();
	}
	const pinnedAgent = new https.Agent(options);
	try {
		await assert.rejects(
			request("127.0.0.1", { agent: pinnedAgent, checkServerIdentity: () => undefined }),
			(error) => error === pinError,
		);
	} finally {
		pinnedAgent.destroy();
	}
	assert.equal(calls, 5);
}
async function sessions(tls12) {
	const fresh = new https.Agent();
	assert.equal(fresh.maxCachedSessions, 100);
	let checks = 0;
	const policy = {
		keepAlive: false,
		checkServerIdentity() {
			checks++;
		},
	};
	const agent = new https.Agent({ ...policy, maxCachedSessions: 2 });
	const disabled = new https.Agent({ ...policy, maxCachedSessions: 0 });
	const other = new https.Agent(policy);
	async function connect(agent, servername, removeCacheListener = false, extra = {}) {
		const events = [];
		let secureTurnEnded = false;
		const options = { host: "127.0.0.1", port, servername, agent, ...extra };
		return new Promise((resolve, reject) => {
			const req = https.get(options, (res) => {
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => {
					const resumed = JSON.parse(body)[2];
					assert.equal(req.reusedSocket, false);
					assert.equal(req.socket.isSessionReused(), resumed);
					if (servername === "untrusted.test") {
						assert.equal(req.socket.authorized, false);
						assert.equal(
							req.socket.authorizationError,
							"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
						);
					}
					if (resumed) assert.equal(events[0], "secure");
					else assert.deepEqual(events.slice(0, 2), ["secure", "session"]);
					resolve(resumed);
				});
			});
			req.on("error", reject);
			req.on("socket", (socket) => {
				if (removeCacheListener) socket.removeAllListeners("session");
				socket.on("secureConnect", () => {
					events.push("secure");
					queueMicrotask(() => {
						secureTurnEnded = true;
					});
				});
				socket.on("session", (token) => {
					assert.ok(Buffer.isBuffer(token));
					assert.ok(token.length > 0);
					if (tls12) assert.equal(secureTurnEnded, false);
					events.push("session");
				});
			});
		});
	}
	try {
		assert.equal(await connect(agent, "one.test", true), false);
		assert.equal(await connect(agent, "one.test"), false);
		assert.equal(await connect(agent, "one.test"), true);
		assert.equal(checks, 2);
		assert.equal(await connect(other, "one.test"), false);
		assert.equal(await connect(disabled, "one.test"), false);
		assert.equal(await connect(disabled, "one.test"), false);
		if (tls12) {
			assert.equal(await connect(agent, "two.test"), false);
			assert.equal(await connect(agent, "one.test"), true);
			assert.equal(await connect(agent, "three.test"), false);
			assert.equal(await connect(agent, "two.test"), true);
			assert.equal(await connect(agent, "one.test"), false);
		}
		const relaxed = new https.Agent({
			ca: readFileSync("tests/fixtures/tls/client-ca-cert.pem", "utf8"),
			rejectUnauthorized: false,
			checkServerIdentity() {
				throw new Error("untrusted chain reached identity callback");
			},
		});
		try {
			assert.equal(await connect(relaxed, "untrusted.test"), false);
			assert.equal(await connect(relaxed, "untrusted.test"), true);
		} finally {
			relaxed.destroy();
		}
		if (tls12) {
			await connect(agent, "close.test");
			const forced = new Error("close this socket");
			await new Promise((resolve, reject) => {
				const req = https.get({
					host: "127.0.0.1",
					port,
					servername: "close.test",
					agent,
				});
				req.on("error", (err) => {
					if (err !== forced) reject(err);
				});
				req.on("socket", (socket) => {
					socket.once("secureConnect", () => req.destroy(forced));
					socket.once("close", resolve);
				});
			});
			assert.equal(await connect(agent, "close.test"), false);
		}
		const perRequest = {
			checkServerIdentity() {
				checks++;
			},
		};
		assert.equal(await connect(fresh, "one.test", false, perRequest), false);
		assert.equal(await connect(fresh, "one.test", false, perRequest), false);
	} finally {
		for (const owner of [fresh, agent, disabled, other]) owner.destroy();
	}
}
const cases = {
	names,
	verification,
	pool,
	identity,
	sessions12: () => sessions(true),
	sessions13: () => sessions(false),
};
cases[process.env.HTTPS_CASE]()
	.then(() => console.log("PASS"))
	.catch((error) => {
		console.error(error.stack);
		process.exitCode = 1;
	});
