import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

// SERVER is the command that runs this program again, as the server of one request.
const { SERVER, SERVED } = process.env;

const endings = {
	"process.exit()": () => process.exit(3),
	"process.exit() a tick later": () => process.nextTick(() => process.exit(3)),
	"an uncaught error": () => {
		throw new Error("after the answer");
	},
};
const answers = {
	small: (response) => response.end("answer"),
	large: (response) => response.end("line\n".repeat(20_000) + "last line"),
	unfinished: (response) => response.write("partial"),
};

/** Answers one request, ends this process and leaves the client whatever was sent. */
function serve({ secure, answer, ending }) {
	const listener = (_, response) => {
		response.sendDate = false;
		answers[answer](response);
		endings[ending]();
	};
	const server = secure
		? https.createServer(
				{
					key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
					cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
				},
				listener,
			)
		: http.createServer(listener);
	server.listen(0, "127.0.0.1", () => console.log(server.address().port));
}

/** What a client gets from a server in a process of its own, and how that process exits. */
async function request(served) {
	const [command, ...args] = JSON.parse(SERVER);
	const child = spawn(command, args, {
		env: { ...process.env, SERVED: JSON.stringify(served) },
		stdio: ["ignore", "pipe", "ignore"],
	});
	const exited = new Promise((resolve) => child.once("exit", resolve));
	const port = await new Promise((resolve) =>
		child.stdout.once("data", (chunk) => resolve(Number(String(chunk)))),
	);
	const received = await new Promise((resolve) => {
		const client = (served.secure ? https : http).get(
			{ port, host: "127.0.0.1", rejectUnauthorized: false, agent: false },
			(response) => {
				let body = "";
				response.setEncoding("utf8").on("data", (chunk) => (body += chunk));
				response.on("error", (error) => resolve(error.code));
				response.on("end", () => resolve([body.length, body.slice(-9)]));
			},
		);
		client.on("error", (error) => resolve(error.code));
	});
	return [received, await exited];
}

if (SERVED) serve(JSON.parse(SERVED));
else {
	const runs = [false, true].flatMap((secure) =>
		Object.keys(answers).flatMap((answer) =>
			Object.keys(endings).map(async (ending) => {
				const result = await request({ secure, answer, ending });
				return `${secure ? "https" : "http"} ${answer}, ${ending}: ${JSON.stringify(result)}`;
			}),
		),
	);
	for (const line of await Promise.all(runs)) console.log(line);
}
