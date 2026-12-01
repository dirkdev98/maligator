import assert from "node:assert/strict";
import dns from "node:dns";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const mode = process.env.MAL_FAMILY_CASE;
const host = mode === "https-success" ? "localhost" : "service.example";
const v4 = { address: "127.0.0.1", family: 4 };
const v6 = { address: "::1", family: 6 };
const alternate = { address: "0:0:0:0:0:0:0:1", family: 6 };
let records = [v6, alternate, v6, v4];

function lookup(name, options, done) {
	assert.equal(name, host);
	if (options.all) process.nextTick(done, null, records);
	else process.nextTick(done, null, records[0].address, records[0].family);
}

function observe(socket, port) {
	const events = [];
	const failures = [];
	for (const event of [
		"connectionAttempt",
		"connectionAttemptFailed",
		"connectionAttemptTimeout",
	]) {
		socket.on(event, (ip, target, family, error) => {
			assert.equal(target, port);
			assert.equal(family, net.isIP(ip));
			events.push([event, ip, socket.autoSelectFamilyAttemptedAddresses?.length]);
			if (error) failures.push(error);
		});
	}
	socket.on("lookup", (_err, ip) => events.push(["lookup", ip]));
	socket.on("connect", () => events.push(["connect"]));
	socket.on("ready", () => events.push(["ready"]));
	return { events, failures };
}

async function refusal(client) {
	return (await once(client, "error"))[0];
}

function checkAggregate(error, port, expected) {
	assert.ok(error instanceof AggregateError);
	assert.equal(error.code, expected[0][1]);
	assert.deepEqual(
		error.errors.map((e) => [e.address, e.code, e.port, e.syscall]),
		expected.map(([ip, code]) => [ip, code, port, "connect"]),
	);
}

function delayCompletion() {
	const deadline = performance.now() + 40;
	while (performance.now() < deadline) {
		// Keep the loopback completion pending past the 10 ms attempt deadline.
	}
}

async function exercise() {
	const reply = (_req, res) => res.end("connected");
	const server =
		mode === "https-success"
			? https.createServer(
					{
						cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
						key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
					},
					reply,
				)
			: http.createServer(reply);
	await new Promise((resolve) => server.listen(0, v4.address, resolve));
	const port = server.address().port;
	const close = () => new Promise((resolve) => server.close(resolve));
	dns.lookup = lookup;
	if (mode === "fallback") {
		const socket = net.connect({ host, port });
		const { events } = observe(socket, port);
		await once(socket, "ready");
		assert.deepEqual(events, [
			...records.map(({ address }) => ["lookup", address]),
			["connectionAttempt", v6.address, 0],
			["connectionAttemptFailed", v6.address, 1],
			["connectionAttempt", v4.address, 1],
			["connect"],
			["ready"],
		]);
		assert.deepEqual(
			socket.autoSelectFamilyAttemptedAddresses,
			[v6, v4].map((r) => r.address + ":" + port),
		);
		socket.destroy();
		await close();
		return;
	}
	if (mode === "http-success" || mode === "https-success" || mode === "fetch-success") {
		const transport = mode === "https-success" ? https : http;
		const ca =
			mode === "https-success"
				? readFileSync("tests/fixtures/tls/localhost-cert.pem")
				: undefined;
		const body =
			mode === "fetch-success"
				? await (await fetch("http://" + host + ":" + port)).text()
				: await new Promise((resolve, reject) => {
						dns.lookup = () => {
							throw new Error("unexpected default resolver");
						};
						transport
							.get({ host, port, agent: false, ca, lookup }, (res) => {
								let data = "";
								res.on("data", (chunk) => (data += chunk));
								res.on("end", () => resolve(data));
							})
							.on("error", reject);
					});
		assert.equal(body, "connected");
		await close();
		return;
	}
	await close();
	if (mode === "deadline" || mode === "override") {
		records = [v6, v4];
		net.setDefaultAutoSelectFamilyAttemptTimeout(mode === "deadline" ? 1 : 60_000);
		if (mode === "deadline")
			assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 10);
		const socket = new net.Socket();
		const { events } = observe(socket, port);
		socket.once("connectionAttempt", () => {
			process.nextTick(delayCompletion);
		});
		socket.connect({
			host,
			port,
			autoSelectFamilyAttemptTimeout: mode === "override" ? 1 : undefined,
		});
		checkAggregate(await refusal(socket), port, [
			[v6.address, "ETIMEDOUT"],
			[v4.address, "ECONNREFUSED"],
		]);
		assert.deepEqual(events.slice(2), [
			["connectionAttempt", v6.address, 0],
			["connectionAttemptTimeout", v6.address, 1],
			["connectionAttempt", v4.address, 1],
			["connectionAttemptFailed", v4.address, 2],
		]);
		return;
	}
	if (mode === "http-deadline") {
		const request = http.get({
			host,
			port,
			agent: false,
			autoSelectFamilyAttemptTimeout: 10,
			lookup(_name, _options, done) {
				process.nextTick(() => {
					done(null, [v6, v4]);
					delayCompletion();
				});
			},
		});
		checkAggregate(await refusal(request), port, [
			[v6.address, "ETIMEDOUT"],
			[v4.address, "ECONNREFUSED"],
		]);
		return;
	}
	if (mode === "http-single" || mode === "fetch-single") {
		net.setDefaultAutoSelectFamily(false);
		const error =
			mode === "http-single"
				? await refusal(http.get({ host, port, agent: false }))
				: (await fetch("http://" + host + ":" + port).catch((e) => e)).cause;
		assert.equal(error.code, "ECONNREFUSED");
		assert.equal(error.address, v6.address);
		assert.equal(error.errors, undefined);
		return;
	}
	if (mode === "single") {
		net.setDefaultAutoSelectFamily(false);
		const socket = net.connect({ host, port });
		const { failures } = observe(socket, port);
		const error = await refusal(socket);
		assert.equal(error, failures[0]);
		assert.equal(error.address, v6.address);
		assert.equal(error.errors, undefined);
		assert.equal(socket.autoSelectFamilyAttemptedAddresses, undefined);
		return;
	}
	if (mode === "cancel") {
		const socket = net.connect({ host, port });
		const { events } = observe(socket, port);
		socket.on("connectionAttemptFailed", () => socket.destroy());
		await once(socket, "close");
		assert.deepEqual(events.slice(records.length), [
			["connectionAttempt", v6.address, 0],
			["connectionAttemptFailed", v6.address, 1],
		]);
		return;
	}
	const expected = [v6, v4, alternate].map((r) => [r.address, "ECONNREFUSED"]);
	if (mode === "http-error" || mode === "https-error") {
		const transport = mode === "http-error" ? http : https;
		checkAggregate(
			await refusal(transport.get({ host, port, agent: false })),
			port,
			expected,
		);
	} else if (mode === "fetch-error") {
		const error = await fetch("http://" + host + ":" + port).catch((e) => e);
		assert.ok(error instanceof TypeError);
		assert.equal(error.message, "fetch failed");
		checkAggregate(error.cause, port, expected);
	} else if (mode === "aggregate") {
		const socket = net.connect({ host, port });
		const { failures } = observe(socket, port);
		const error = await refusal(socket);
		checkAggregate(error, port, expected);
		assert.equal(failures.length, expected.length);
		for (let i = 0; i < failures.length; i++) assert.equal(error.errors[i], failures[i]);
	} else throw new Error("Unknown family-selection case " + mode);
}

await exercise();
console.log("family selection passed");
