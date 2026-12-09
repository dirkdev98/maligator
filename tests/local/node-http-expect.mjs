import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";

// Speaks raw HTTP so the interim heads and the connection's fate stay observable.
// The tests compare this program's stdout under Node with a native build.

function parse(text, closed) {
	const interim = [];
	let rest = text;
	for (;;) {
		const end = rest.indexOf("\r\n\r\n");
		if (end < 0) return { interim, final: null };
		const lines = rest.slice(0, end).split("\r\n");
		const headers = {};
		for (const line of lines.slice(1)) {
			const colon = line.indexOf(":");
			headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
		}
		rest = rest.slice(end + 4);
		const status = Number(lines[0].split(" ")[1]);
		if (status >= 100 && status < 200) {
			interim.push(lines.join("|"));
			continue;
		}
		let body;
		if (headers["content-length"] !== undefined) {
			const length = Number(headers["content-length"]);
			if (rest.length < length) return { interim, final: null };
			body = rest.slice(0, length);
		} else if (headers["transfer-encoding"] === "chunked") {
			body = "";
			let cursor = rest;
			for (;;) {
				const sizeEnd = cursor.indexOf("\r\n");
				if (sizeEnd < 0) return { interim, final: null };
				const size = Number.parseInt(cursor.slice(0, sizeEnd), 16);
				if (cursor.length < sizeEnd + 2 + size + 2) return { interim, final: null };
				if (size === 0) break;
				body += cursor.slice(sizeEnd + 2, sizeEnd + 2 + size);
				cursor = cursor.slice(sizeEnd + 2 + size + 2);
			}
		} else if (closed) {
			body = rest;
		} else {
			return { interim, final: null };
		}
		return { interim, final: { line: lines[0], headers, body } };
	}
}

async function exchange(port, label, { head, body = "", waitForContinue = false }) {
	const socket = connect(port, "127.0.0.1");
	await once(socket, "connect");
	let received = "";
	let closed = false;
	let sentBody = !body;
	socket.write(head);
	if (!waitForContinue && body) {
		socket.write(body);
		sentBody = true;
	}
	const final = await new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`${label}: no final response`)),
			5000,
		);
		const check = () => {
			const parsed = parse(received, closed);
			if (!sentBody && parsed.interim.some((line) => line.startsWith("HTTP/1.1 100 "))) {
				sentBody = true;
				socket.write(body);
			}
			if (parsed.final || closed) {
				clearTimeout(timer);
				resolve(parsed);
			}
		};
		socket.on("data", (chunk) => {
			received += chunk.toString("latin1");
			check();
		});
		socket.on("close", () => {
			closed = true;
			check();
		});
		socket.on("error", () => undefined);
	});
	if (!closed) {
		await Promise.race([
			once(socket, "close"),
			new Promise((resolve) => setTimeout(resolve, 300)),
		]);
	}
	socket.destroy();
	console.log(
		JSON.stringify({
			label,
			interim: final.interim,
			final: final.final?.line,
			connection: final.final?.headers.connection,
			body: final.final?.body,
			bodySent: sentBody,
			closed,
		}),
	);
}

async function listen(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
}

const upload = (expect, version = "1.1") =>
	`PUT /upload HTTP/${version}\r\nHost: storage.example\r\nContent-Length: 6\r\nExpect: ${expect}\r\n\r\n`;

const plain = createServer((request, response) => {
	console.log(
		`plain request ${request.method} ${request.url} expect=${request.headers.expect}`,
	);
	let body = "";
	request.setEncoding("latin1");
	request.on("data", (chunk) => (body += chunk));
	request.on("end", () => response.end(`stored ${body}`));
});
const plainPort = await listen(plain);
await exchange(plainPort, "automatic continue", {
	head: upload("100-continue"),
	body: "object",
	waitForContinue: true,
});
await exchange(plainPort, "continue token in a list", {
	head: upload("fictional, 100-Continue"),
	body: "object",
	waitForContinue: true,
});
await exchange(plainPort, "unmet expectation", {
	head: upload("fictional-extension"),
	body: "object",
});
await exchange(plainPort, "HTTP/1.0 expectation", {
	head: upload("100-continue", "1.0"),
	body: "object",
});
plain.close();

const checked = createServer(() => console.log("checked request event"));
checked.on("checkContinue", (request, response) => {
	console.log(`checkContinue ${request.url} ${request.headers["content-length"]}`);
	response.writeContinue(function written() {
		console.log(`writeContinue callback ${arguments.length} ${arguments[0]}`);
	});
	response.writeProcessing();
	let body = "";
	request.setEncoding("latin1");
	request.on("data", (chunk) => (body += chunk));
	request.on("end", () => response.end(`checked ${body}`));
});
checked.on("checkExpectation", (request, response) => {
	console.log(`checkExpectation ${request.headers.expect}`);
	response.statusCode = 400;
	response.end(`refused ${request.headers.expect}`);
});
const checkedPort = await listen(checked);
await exchange(checkedPort, "checkContinue", {
	head: upload("100-continue"),
	body: "object",
	waitForContinue: true,
});
await exchange(checkedPort, "checkExpectation", {
	head: upload("fictional-extension"),
	body: "object",
});
checked.close();

const refusing = createServer(() => console.log("refusing request event"));
refusing.on("checkContinue", (request, response) => {
	console.log(`refusing ${request.headers["content-length"]}`);
	response.statusCode = 413;
	response.end("too large");
});
const refusingPort = await listen(refusing);
await exchange(refusingPort, "final answer without continue", {
	head: upload("100-continue"),
	body: "object",
	waitForContinue: true,
});
refusing.close();

const hinting = createServer((request, response) => {
	for (const hints of [
		null,
		{ link: 5 },
		{ link: "</fictional.css>" + " ; rel=preload" },
	]) {
		try {
			response.writeEarlyHints(hints);
		} catch (error) {
			console.log(`writeEarlyHints ${error.name} ${error.code}`);
		}
	}
	response.writeEarlyHints({ link: [] }, () => console.log("empty hints callback"));
	response.writeEarlyHints(
		{
			link: ["</fictional.css>; rel=preload; as=style", '</fictional.js>; rel="preload"'],
			"x-trace": "fictional",
		},
		() => console.log("writeEarlyHints callback"),
	);
	response.end("hinted");
});
const hintingPort = await listen(hinting);
await exchange(hintingPort, "early hints", {
	head: "GET /page HTTP/1.1\r\nHost: storage.example\r\n\r\n",
});
hinting.close();
