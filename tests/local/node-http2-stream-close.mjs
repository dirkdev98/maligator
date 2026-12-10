// node:http2 header list limits, Http2Stream#close and Http2Session#close as clients
// such as got and undici observe them. Each peer logs separately, so the interleaving of the two
// cannot reorder output.
import * as http2 from "node:http2";
import * as net from "node:net";

const { NGHTTP2_CANCEL, NGHTTP2_INTERNAL_ERROR } = http2.constants;

async function withServer(options, onStream, run, onSession) {
	const server = http2.createServer(options);
	const sessions = [];
	server.on("session", (session) => {
		sessions.push(session);
		onSession?.(session);
	});
	server.on("stream", onStream);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const client = http2.connect(`http://127.0.0.1:${server.address().port}`);
	await run(client, sessions);
	client.close();
	await new Promise((resolve) => server.close(resolve));
}

function request(client, headers, log) {
	const req = client.request({ ":path": "/", ...headers });
	req.on("response", (head) => log.push(`response ${head[":status"]}`));
	req.on("error", (error) => log.push(`error ${error.code} ${error.message}`));
	req.resume();
	return new Promise((resolve) =>
		req.on("close", () => {
			log.push(`close rstCode=${req.rstCode}`);
			resolve();
		}),
	);
}

async function headerLimit(name, settings, bytes) {
	const log = [];
	const serverLog = [];
	const onStream = (stream, headers) => {
		serverLog.push(`server stream x-big=${(headers["x-big"] ?? "").length}`);
		stream.respond({ ":status": 200 });
		stream.end();
	};
	await withServer(
		settings ? { settings } : {},
		onStream,
		async (client, sessions) => {
			await new Promise((resolve) => client.once("remoteSettings", resolve));
			log.push(
				`client remoteSettings maxHeaderListSize=${client.remoteSettings.maxHeaderListSize}`,
			);
			await request(client, { "x-big": "a".repeat(bytes) }, log);
			await request(client, {}, log);
			log.push(
				`client localSettings maxHeaderListSize=${client.localSettings.maxHeaderListSize}`,
			);
			log.push(
				`server localSettings maxHeaderListSize=${sessions[0].localSettings.maxHeaderListSize}`,
			);
		},
		(session) =>
			session.once("remoteSettings", (remote) =>
				serverLog.push(
					`server remoteSettings maxHeaderListSize=${remote.maxHeaderListSize}`,
				),
			),
	);
	console.log(`-- ${name}`);
	for (const line of [...log, ...serverLog]) console.log(line);
}

function watch(log, label, stream) {
	const state = () =>
		`destroyed=${stream.destroyed} closed=${stream.closed} rstCode=${stream.rstCode} aborted=${stream.aborted}`;
	for (const name of ["aborted", "close", "error"])
		stream.on(name, (error) =>
			log.push(`${label} ${name}${name === "error" ? ` ${error.code}` : ""} ${state()}`),
		);
	return state;
}

async function streamClose(name, onServerStream, onClientResponse, endRequest = true) {
	const log = [];
	const serverLog = [];
	const onStream = (stream) =>
		onServerStream?.(stream, watch(serverLog, "server", stream), serverLog);
	await withServer({}, onStream, async (client) => {
		const req = client.request(
			{ ":path": "/", ":method": endRequest ? "GET" : "POST" },
			{ endStream: endRequest },
		);
		const state = watch(log, "client", req);
		req.on("response", () => onClientResponse?.(req, state, log));
		req.resume();
		await new Promise((resolve) => req.on("close", resolve));
		await new Promise((resolve) => setTimeout(resolve, 50));
	});
	console.log(`-- ${name}`);
	for (const line of [...log, ...serverLog]) console.log(line);
}

const respond = (stream) => stream.respond({ ":status": 200 });

await headerLimit("default limit, small head", undefined, 10);
await headerLimit("default limit, 70000-byte head", undefined, 70000);
await headerLimit(
	"advertised limit 1000, 2000-byte head",
	{ maxHeaderListSize: 1000 },
	2000,
);

await streamClose(
	"client close(CANCEL) after the response",
	respond,
	(req, state, log) => {
		req.close(NGHTTP2_CANCEL, () => log.push(`client callback ${state()}`));
		log.push(`client after close() ${state()}`);
	},
);
await streamClose("client close() after the response", respond, (req, state, log) => {
	req.close();
	log.push(`client after close() ${state()}`);
});
await streamClose(
	"client close(CANCEL) with the request body open",
	respond,
	(req, state, log) => {
		req.close(NGHTTP2_CANCEL);
		log.push(`client after close() ${state()}`);
	},
	false,
);
await streamClose(
	"server close(INTERNAL_ERROR) before responding",
	(stream, state, log) => {
		stream.close(NGHTTP2_INTERNAL_ERROR);
		log.push(`server after close() ${state()}`);
	},
);
await streamClose("server close() after ending the response", (stream, state, log) => {
	respond(stream);
	stream.end("x");
	stream.close();
	log.push(`server after close() ${state()}`);
});

// A closed session reads until its peer ends the connection. A raw peer answers the
// client's GOAWAY with a PING: a session that released its socket at once would make
// the kernel answer that PING with a reset, which can discard output the peer has not
// read yet.
{
	const log = [];
	const peer = net.createServer((socket) => {
		socket.write(Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0]));
		let received = Buffer.alloc(0);
		let pinged = false;
		socket.on("data", (bytes) => {
			received = Buffer.concat([received, bytes]);
			for (let offset = 24; !pinged && received.length - offset >= 9;) {
				const type = received[offset + 3];
				offset += 9 + received.readUIntBE(offset, 3);
				if (type === 7 && offset <= received.length) {
					pinged = true;
					socket.write(Buffer.from([0, 0, 8, 6, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]));
				}
			}
		});
		socket.on("end", () => log.push("peer end"));
		socket.on("error", (error) => log.push(`peer error ${error.code}`));
		socket.on("close", () => {
			log.push("peer close");
			peer.close();
		});
	});
	await new Promise((resolve) => peer.listen(0, "127.0.0.1", resolve));
	const client = http2.connect(`http://127.0.0.1:${peer.address().port}`);
	client.on("connect", () => client.close());
	await new Promise((resolve) => peer.on("close", resolve));
	console.log("session close() with a late peer frame:", log.join(", "));
}
