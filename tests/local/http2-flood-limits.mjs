// What a hostile HTTP/2 peer sees from node:http2, and what the application sees, for
// the attacks nghttp2 bounds and the options that tune those bounds. Raw-frame peers
// make each attack exact; tests/native/http2-flood-limits.test.ts compares the output
// with Node's. `serve` runs a server for raw-frame checks where the runtime departs from
// Node on purpose, and prints its port.
import * as http2 from "node:http2";
import * as net from "node:net";

const DATA = 0x0;
const HEADERS = 0x1;
const RST_STREAM = 0x3;
const SETTINGS = 0x4;
const PING = 0x6;
const GOAWAY = 0x7;
const WINDOW_UPDATE = 0x8;
const CONTINUATION = 0x9;
const END_STREAM = 0x1;
const ACK = 0x1;
const END_HEADERS = 0x4;
const CANCEL = 0x8;
const FLOW_CONTROL_ERROR = 0x3;
const MAX_WINDOW = 2 ** 31 - 1;
const PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1");
const MARKER = Buffer.from("finished");

function frame(type, flags, stream, payload = Buffer.alloc(0)) {
	const header = Buffer.alloc(9);
	header.writeUIntBE(payload.length, 0, 3);
	header[3] = type;
	header[4] = flags;
	header.writeUInt32BE(stream, 5);
	return Buffer.concat([header, payload]);
}

function u32(value) {
	const bytes = Buffer.alloc(4);
	bytes.writeUInt32BE(value);
	return bytes;
}

/** A GET of `target` as literals that leave the HPACK dynamic table alone, then `extra`. */
function request(target, extra = Buffer.alloc(0)) {
	return Buffer.concat([
		Buffer.from([0x82, 0x86, 0x04, target.length]),
		Buffer.from(target, "latin1"),
		Buffer.from([0x01, 0x01, 0x78]),
		extra,
	]);
}

/** `count` fields `xx: 1`, literal without indexing. */
function fields(count) {
	return Buffer.concat(
		Array.from({ length: count }, () => Buffer.from([0x00, 2, 0x78, 0x78, 1, 0x31])),
	);
}

/** A literal with incremental indexing: adds `name: value` to the peer's dynamic table. */
function indexed(name, value) {
	return Buffer.concat([
		Buffer.from([0x40, name.length]),
		Buffer.from(name, "latin1"),
		Buffer.from([value.length]),
		Buffer.from(value, "latin1"),
	]);
}

function parseFrames(bytes) {
	const frames = [];
	let offset = 0;
	while (bytes.length - offset >= 9) {
		const length = bytes.readUIntBE(offset, 3);
		if (bytes.length - offset - 9 < length) break;
		frames.push({
			type: bytes[offset + 3],
			flags: bytes[offset + 4],
			stream: bytes.readUInt32BE(offset + 5) & 0x7fffffff,
			payload: bytes.subarray(offset + 9, offset + 9 + length),
		});
		offset += 9 + length;
	}
	return frames;
}

/**
 * An h2c server whose sessions log their errors. `/ok` is answered, `/empty` answered
 * without a body, `/body` answered with 1000 bytes once the request body starts,
 * `/shrink` held after asking the peer for an INITIAL_WINDOW_SIZE of 50, and every other
 * stream held open, as a slow handler would.
 */
async function serve(options) {
	const server = http2.createServer(options);
	const state = {
		server,
		handled: 0,
		errors: [],
		streamErrors: [],
		headers: [],
		closed: [],
	};
	server.on("stream", (stream, headers) => {
		state.handled++;
		state.headers.push(headers);
		stream.on("error", (error) => state.streamErrors.push(`${stream.id} ${error.code}`));
		if (headers[":path"] === "/ok") {
			stream.respond({ ":status": 200 });
			stream.end("ok");
		} else if (headers[":path"] === "/empty") {
			stream.respond({ ":status": 204 }, { endStream: true });
		} else if (headers[":path"] === "/body") {
			stream.once("data", () => {
				stream.respond({ ":status": 200 });
				stream.end(Buffer.alloc(1000, 0x61));
			});
		} else if (headers[":path"] === "/shrink") {
			stream.session.settings({ initialWindowSize: 50 });
		}
	});
	server.on("session", (session) => {
		session.on("error", (error) => state.errors.push(error.code));
		state.closed.push(new Promise((resolve) => session.on("close", resolve)));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	state.port = server.address().port;
	return state;
}

/**
 * Speaks raw HTTP/2 to the server: the preface, SETTINGS (acknowledging the server's
 * unless `ack` is false), `attack`, then a PING. The exchange ends when the PING comes
 * back, which proves the server handled everything before it, or the connection closes.
 */
function exchange(state, attack, { ack = true } = {}) {
	return new Promise((resolve) => {
		const socket = net.connect(state.port, "127.0.0.1");
		let received = Buffer.alloc(0);
		let answered = false;
		socket.on("error", () => {});
		socket.on("close", () =>
			resolve({ frames: parseFrames(received), closed: !answered }),
		);
		socket.on("data", (chunk) => {
			received = Buffer.concat([received, chunk]);
			if (answered) return;
			const frames = parseFrames(received);
			if (
				frames.some((f) => f.type === PING && f.flags & ACK && f.payload.equals(MARKER))
			) {
				answered = true;
				// Ending instead of destroying lets the server read the close cleanly, where a
				// reset would surface as ECONNRESET.
				socket.end();
			}
		});
		socket.on("connect", () => {
			socket.write(
				Buffer.concat([
					PREFACE,
					frame(SETTINGS, 0, 0),
					ack ? frame(SETTINGS, ACK, 0) : Buffer.alloc(0),
					attack,
					frame(PING, 0, 0, MARKER),
				]),
			);
		});
	});
}

/** A raw HTTP/2 peer that writes in phases, each once the server's frames pass a check. */
function rawPeer(port) {
	const socket = net.connect(port, "127.0.0.1");
	let received = Buffer.alloc(0);
	let closed = false;
	let wake = () => {};
	socket.on("error", () => {});
	socket.on("data", (chunk) => {
		received = Buffer.concat([received, chunk]);
		wake();
	});
	socket.on("close", () => {
		closed = true;
		wake();
	});
	return {
		write: (bytes) => socket.write(bytes),
		frames: () => parseFrames(received),
		/** Resolves once `check` holds for the frames so far or the connection closes. */
		async until(check) {
			while (!closed && !check(parseFrames(received)))
				await new Promise((resolve) => (wake = resolve));
		},
		end: () => socket.end(),
	};
}

async function finished(state) {
	await new Promise((resolve) => state.server.close(resolve));
	await Promise.all(state.closed);
}

function goaway(frames) {
	const found = frames.find((f) => f.type === GOAWAY);
	return found === undefined ? "none" : String(found.payload.readUInt32BE(4));
}

function resets(frames, code) {
	return frames.filter((f) => f.type === RST_STREAM && f.payload.readUInt32BE(0) === code)
		.length;
}

function dataBytes(frames, stream) {
	return frames
		.filter((f) => f.type === DATA && f.stream === stream)
		.reduce((sum, f) => sum + f.payload.length, 0);
}

function pinged(frames) {
	return frames.some((f) => f.type === PING && f.flags & ACK && f.payload.equals(MARKER));
}

function answered(frames, stream) {
	return frames.some((f) => f.type === HEADERS && f.stream === stream);
}

/** Runs one attack on a fresh server and prints what both sides saw. */
async function attackOnce(label, options, attack, describe, exchangeOptions) {
	const state = await serve(options);
	const { frames } = await exchange(state, attack, exchangeOptions);
	await finished(state);
	console.log(`${label}: ${describe(frames, state)} errors=[${state.errors}]`);
}

const settingsEntries = (count) =>
	frame(
		SETTINGS,
		0,
		0,
		Buffer.concat(Array.from({ length: count }, () => Buffer.from([0, 1, 0, 0, 16, 0]))),
	);
const emptyData = (count) =>
	Buffer.concat([
		frame(HEADERS, END_HEADERS, 1, request("/")),
		...Array.from({ length: count }, () => frame(DATA, 0, 1)),
	]);
const heldStreams = (count) =>
	Buffer.concat(
		Array.from({ length: count }, (_, i) =>
			frame(HEADERS, END_HEADERS, 1 + 2 * i, request("/")),
		),
	);
const rapidResets = (count) =>
	Buffer.concat(
		Array.from({ length: count }, (_, i) =>
			Buffer.concat([
				frame(HEADERS, END_STREAM | END_HEADERS, 1 + 2 * i, request("/")),
				frame(RST_STREAM, 0, 1 + 2 * i, u32(CANCEL)),
			]),
		),
	);
const continued = (continuations) => {
	const block = request("/ok");
	return Buffer.concat([
		frame(HEADERS, END_STREAM, 1, block.subarray(0, 1)),
		...Array.from({ length: continuations - 1 }, () => frame(CONTINUATION, 0, 1)),
		frame(CONTINUATION, END_HEADERS, 1, block.subarray(1)),
	]);
};
const withFields = (count) =>
	frame(HEADERS, END_STREAM | END_HEADERS, 1, request("/ok", fields(count)));
const goawayOnly = (frames) => `goaway=${goaway(frames)}`;
const answeredOrReset = (frames) =>
	answered(frames, 1) ? "answered" : `reset ENHANCE_YOUR_CALM=${resets(frames, 0xb)}`;

async function settingsLimits() {
	await attackOnce("32 SETTINGS entries", {}, settingsEntries(32), goawayOnly);
	await attackOnce("33 SETTINGS entries", {}, settingsEntries(33), goawayOnly);
	await attackOnce(
		"maxSettings 2, 2 entries",
		{ maxSettings: 2 },
		settingsEntries(2),
		goawayOnly,
	);
	await attackOnce(
		"maxSettings 2, 3 entries",
		{ maxSettings: 2 },
		settingsEntries(3),
		goawayOnly,
	);
}

async function invalidFrameLimits() {
	await attackOnce("1001 empty DATA frames", {}, emptyData(1001), goawayOnly);
	await attackOnce("1002 empty DATA frames", {}, emptyData(1002), goawayOnly);
	const options = { maxSessionInvalidFrames: 2 };
	await attackOnce(
		"maxSessionInvalidFrames 2, 3 empty DATA",
		options,
		emptyData(3),
		goawayOnly,
	);
	await attackOnce(
		"maxSessionInvalidFrames 2, 4 empty DATA",
		options,
		emptyData(4),
		goawayOnly,
	);
	await attackOnce(
		"refusals past an unacknowledged limit count as invalid frames",
		{ settings: { maxConcurrentStreams: 2 }, maxSessionInvalidFrames: 3 },
		heldStreams(10),
		(frames) => `REFUSED_STREAM=${resets(frames, 0x7)} goaway=${goaway(frames)}`,
		{ ack: false },
	);
}

async function memoryLimits() {
	await attackOnce(
		"1500 held streams within the default maxSessionMemory",
		{},
		heldStreams(1500),
		(frames, state) =>
			`handled=${state.handled} resets=${resets(frames, 0xb)} goaway=${goaway(frames)}`,
	);
	// Node refuses maxSessionRejectedStreams + 1 streams in a row before it fails the
	// session. When the budget runs out between a stream and its header fields, it also
	// resets that admitted stream, which does not count as refused. Where the budget runs
	// out follows the size of Node's native stream state, so Node resets 4 streams here
	// on Linux and 3 on macOS.
	await attackOnce(
		"held streams past maxSessionMemory 1, maxSessionRejectedStreams 2",
		{ maxSessionMemory: 1, maxSessionRejectedStreams: 2 },
		heldStreams(3000),
		(frames) => {
			const calm = resets(frames, 0xb);
			return `ENHANCE_YOUR_CALM=${calm === 3 || calm === 4 ? "3 or 4" : calm} goaway=${goaway(frames)}`;
		},
	);
	// A peer that never reads while its requests get header-only answers grows the
	// output the session cannot write; Node counts that output against the budget.
	const state = await serve({ maxSessionMemory: 1 });
	const socket = net.connect(state.port, "127.0.0.1");
	socket.on("error", () => {});
	await new Promise((resolve) => socket.on("connect", resolve));
	socket.pause();
	let closed = false;
	socket.on("close", () => (closed = true));
	socket.write(Buffer.concat([PREFACE, frame(SETTINGS, 0, 0), frame(SETTINGS, ACK, 0)]));
	for (let batch = 0, id = 1; batch < 100 && !closed; batch++) {
		const requests = [];
		for (let i = 0; i < 2000; i++, id += 2)
			requests.push(frame(HEADERS, END_STREAM | END_HEADERS, id, request("/empty")));
		if (!socket.write(Buffer.concat(requests)))
			await new Promise((resolve) => {
				socket.once("drain", resolve);
				socket.once("close", resolve);
			});
	}
	socket.destroy();
	await finished(state);
	console.log(`a reader that never reads header-only answers: errors=[${state.errors}]`);
}

async function headerFieldLimits() {
	await attackOnce("128 header fields", {}, withFields(124), answeredOrReset);
	await attackOnce("129 header fields", {}, withFields(125), answeredOrReset);
	await attackOnce(
		"maxHeaderListPairs 10, 10 fields",
		{ maxHeaderListPairs: 10 },
		withFields(6),
		answeredOrReset,
	);
	await attackOnce(
		"maxHeaderListPairs 10, 11 fields",
		{ maxHeaderListPairs: 10 },
		withFields(7),
		answeredOrReset,
	);
	await attackOnce(
		"maxHeaderListPairs 1, 4 fields",
		{ maxHeaderListPairs: 1 },
		withFields(0),
		answeredOrReset,
	);
}

async function resetAndFloodLimits() {
	await attackOnce("1100 rapid resets", {}, rapidResets(1100), goawayOnly);
	const limited = { streamResetBurst: 5, streamResetRate: 1 };
	await attackOnce(
		"streamResetBurst 5, rate 1, 5 resets",
		limited,
		rapidResets(5),
		goawayOnly,
	);
	await attackOnce(
		"streamResetBurst 5, rate 1, 10 resets",
		limited,
		rapidResets(10),
		goawayOnly,
	);
	await attackOnce(
		"streamResetBurst 5 alone, 10 resets",
		{ streamResetBurst: 5 },
		rapidResets(10),
		goawayOnly,
	);
	await attackOnce("8 CONTINUATION frames", {}, continued(8), (frames) =>
		answered(frames, 1) ? "answered" : `goaway=${goaway(frames)}`,
	);
	await attackOnce("9 CONTINUATION frames", {}, continued(9), goawayOnly);
	await attackOnce(
		"5000 PINGs in one write",
		{},
		Buffer.concat(Array.from({ length: 5000 }, () => frame(PING, 0, 0, Buffer.alloc(8)))),
		goawayOnly,
	);
}

/** Writes each phase once the previous one's check holds, then waits for a PING. */
async function phased(label, phases, describe) {
	const state = await serve({});
	const peer = rawPeer(state.port);
	for (const [bytes, check] of phases) {
		peer.write(bytes);
		await peer.until(check);
	}
	peer.write(frame(PING, 0, 0, MARKER));
	await peer.until(pinged);
	// Before the server closes, which may add a GOAWAY of its own.
	const frames = peer.frames();
	peer.end();
	await finished(state);
	console.log(`${label}: ${describe(frames, state)}`);
}

const windowSize = (size) => frame(SETTINGS, 0, 0, Buffer.from([0, 4, ...u32(size)]));
const grant = (stream, increment) => frame(WINDOW_UPDATE, 0, stream, u32(increment));
const opening = (...frames) =>
	Buffer.concat([PREFACE, frame(SETTINGS, 0, 0), frame(SETTINGS, ACK, 0), ...frames]);
const startBody = (stream) =>
	Buffer.concat([
		frame(HEADERS, END_HEADERS, stream, request("/body")),
		frame(DATA, 0, stream, Buffer.from("x")),
	]);

async function windowChanges() {
	await phased(
		"queued data resumes after a negative stream window",
		[
			[opening(windowSize(100), startBody(1)), (frames) => dataBytes(frames, 1) >= 100],
			[
				windowSize(40),
				(frames) =>
					frames.filter((frame) => frame.type === SETTINGS && frame.flags & ACK).length >=
					3,
			],
			[
				grant(1, 80),
				(frames) =>
					dataBytes(frames, 1) >= 120 ||
					frames.some(
						(frame) =>
							frame.type === DATA && frame.stream === 1 && frame.flags & END_STREAM,
					),
			],
		],
		(frames, state) =>
			`data=${dataBytes(frames, 1)} goaway=${goaway(frames)} errors=[${state.errors}]`,
	);
	const raised = (increment, size) =>
		Buffer.concat([
			frame(HEADERS, END_HEADERS, 1, request("/")),
			grant(1, increment),
			windowSize(size),
		]);
	await attackOnce(
		"INITIAL_WINDOW_SIZE taking an open stream's window to the maximum",
		{},
		raised(MAX_WINDOW - 65536, 65536),
		goawayOnly,
	);
	await attackOnce(
		"INITIAL_WINDOW_SIZE taking an open stream's window past the maximum",
		{},
		raised(MAX_WINDOW - 65535, 65536),
		(frames) =>
			`FLOW_CONTROL_ERROR=${resets(frames, FLOW_CONTROL_ERROR)} goaway=${goaway(frames)}`,
	);
	// Stream 3 starts with the larger surplus and spends 1000 bytes of it, which leaves
	// stream 1's the one a raise of 700 takes past the maximum.
	const surplus = MAX_WINDOW - 65535 - 600;
	await phased(
		"INITIAL_WINDOW_SIZE past the maximum for the stream left with the largest surplus",
		[
			[
				opening(
					frame(HEADERS, END_HEADERS, 1, request("/")),
					grant(1, surplus),
					frame(HEADERS, END_HEADERS, 3, request("/body")),
					grant(3, surplus + 500),
					frame(DATA, 0, 3, Buffer.from("x")),
				),
				(frames) => dataBytes(frames, 3) >= 1000,
			],
			[windowSize(65535 + 700), () => true],
		],
		(frames, state) =>
			`FLOW_CONTROL_ERROR=${resets(frames, FLOW_CONTROL_ERROR)} goaway=${goaway(frames)} errors=[${state.errors}]`,
	);
	// Node fails the connection where the runtime resets the stream; both refuse the upload.
	await phased(
		"an acknowledged smaller INITIAL_WINDOW_SIZE bounds an open stream's upload",
		[
			[
				opening(frame(HEADERS, END_HEADERS, 1, request("/shrink"))),
				(frames) =>
					frames.filter((f) => f.type === SETTINGS && !(f.flags & ACK)).length >= 2,
			],
			[
				Buffer.concat([frame(SETTINGS, ACK, 0), frame(DATA, 0, 1, Buffer.alloc(60))]),
				() => true,
			],
		],
		(frames) =>
			`refused=${resets(frames, FLOW_CONTROL_ERROR) > 0 || goaway(frames) === String(FLOW_CONTROL_ERROR)}`,
	);
}

async function secondHeadersWithoutEndStream() {
	// The second HEADERS adds x-b to the dynamic table, which stream 3 then refers to.
	await attackOnce(
		"a second HEADERS without END_STREAM",
		{},
		Buffer.concat([
			frame(HEADERS, END_HEADERS, 1, request("/")),
			frame(HEADERS, END_HEADERS, 1, indexed("x-b", "2")),
			frame(HEADERS, END_STREAM | END_HEADERS, 3, request("/ok", Buffer.from([0xbe]))),
		]),
		(frames, state) =>
			`PROTOCOL_ERROR=${resets(frames, 0x1)} stream3=${answered(frames, 3) ? "answered" : "missing"} ` +
			`x-b=${state.headers[1]?.["x-b"]} streamErrors=[${state.streamErrors}]`,
	);
}

/** A client against a raw server that answers its first request with `answer`. */
async function clientSees(label, answer) {
	const server = net.createServer((socket) => {
		let received = Buffer.alloc(0);
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			received = Buffer.concat([received, chunk]);
			if (received.length < PREFACE.length) return;
			const head = parseFrames(received.subarray(PREFACE.length)).find(
				(f) => f.type === HEADERS,
			);
			if (head === undefined || socket.answered) return;
			socket.answered = true;
			socket.write(Buffer.concat([frame(SETTINGS, 0, 0), ...answer(head.stream)]));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const log = [];
	const client = http2.connect(`http://127.0.0.1:${server.address().port}`);
	client.on("error", (error) => log.push(`session error ${error.code}`));
	const req = client.request({ ":path": "/" });
	req.on("headers", (headers) => log.push(`headers ${headers[":status"]}`));
	req.on("response", (headers) => log.push(`response ${headers[":status"]}`));
	req.on("trailers", (trailers) => log.push(`trailers x=${trailers.x}`));
	req.on("error", (error) => log.push(`error ${error.code} ${error.message}`));
	req.resume();
	req.end();
	await new Promise((resolve) => req.on("close", resolve));
	log.push(`close rstCode=${req.rstCode}`);
	client.close();
	await new Promise((resolve) => server.close(resolve));
	console.log(`${label}: ${log.join(" | ")}`);
}

async function clientHeads() {
	const status = (code) => Buffer.from([0x08, 3, ...Buffer.from(String(code))]);
	const x = Buffer.from([0x00, 1, 0x78, 1, 0x31]);
	await clientSees("client: a second head without END_STREAM", (id) => [
		frame(HEADERS, END_HEADERS, id, status(200)),
		frame(HEADERS, END_HEADERS, id, x),
	]);
	await clientSees("client: an informational head, the response and trailers", (id) => [
		frame(HEADERS, END_HEADERS, id, status(103)),
		frame(HEADERS, END_HEADERS, id, status(200)),
		frame(HEADERS, END_STREAM | END_HEADERS, id, x),
	]);
}

function optionValidation() {
	for (const [name, value] of [
		["maxSessionInvalidFrames", -1],
		["maxSessionInvalidFrames", 1.5],
		["maxSessionInvalidFrames", "3"],
		["maxSessionRejectedStreams", 2 ** 32],
	]) {
		try {
			http2.createServer({ [name]: value }).close();
			console.log(`${name} ${String(value)}: accepted`);
		} catch (error) {
			console.log(`${name} ${String(value)}: ${error.code} ${error.message}`);
		}
	}
}

if (process.argv[2] === "serve") {
	const state = await serve({});
	console.log(`PORT ${state.port}`);
} else {
	optionValidation();
	await settingsLimits();
	await invalidFrameLimits();
	await memoryLimits();
	await headerFieldLimits();
	await resetAndFloodLimits();
	await windowChanges();
	await secondHeadersWithoutEndStream();
	await clientHeads();
}
