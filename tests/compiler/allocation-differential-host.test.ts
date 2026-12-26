import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { WEB_GLOBAL_INSTALLERS } from "../../src/driver/image/optional-globals.generated.ts";
import { buildsNative } from "../poc/support.ts";
import {
	agreeWithNode,
	buildNative,
	buildPortable,
	run,
	RUN_TIMEOUT_MS,
	runners,
	workspace,
	setupAllocationTests,
} from "./allocation-testing.ts";

setupAllocationTests();

describe.skipIf(!buildsNative)("allocated registers against spill-only frames", () => {
	test("named host imports read a file and digest its bytes without exposing globals", async () => {
		const { entry: input } = workspace("ficus\n", "sample.txt");
		await agreeWithNode(
			`
import { readFileSync as read } from "node:fs"
import { createHash as hash } from "node:crypto"
const input = read(process.argv[2], "utf8")
console.log(input.trim(), hash("sha256").update(input).digest("hex"))
console.log(typeof readFileSync, typeof createHash)
`,
			undefined,
			[[input]],
		);
	});
});

describe.skipIf(!buildsNative)("Node built-in modules", () => {
	test("assert imports and both require spellings share a callable module with strict assertions", async () => {
		await agreeWithNode(
			{
				"main.js": `
				import assert, { AssertionError, strict } from "node:assert";
				import strictAssert, { deepEqual, equal } from "assert/strict";
				import * as namespace from "node:assert/strict";
				import loaded from "./load.cjs";
				console.log(assert === loaded.assert, strictAssert === loaded.strictAssert);
				console.log(strict === strictAssert, namespace.default === strictAssert);
				console.log(namespace.deepEqual === deepEqual, strictAssert.equal === equal);
				console.log(assert.ok === strictAssert.ok, assert.ok === assert);
				console.log(equal === assert.strictEqual, strictAssert.equal === strictAssert.strictEqual);
				assert("nonempty");
				assert.equal(1, "1");
				deepEqual({ fruit: ["pear"] }, { fruit: ["pear"] });
				try {
					equal(1, "1");
				} catch (error) {
					console.log(error instanceof AssertionError, error.code);
				}
			`,
				"load.cjs": `module.exports = {
				assert: require("assert"),
				strictAssert: require("node:assert/strict"),
			};`,
			},
			undefined,
			[[]],
		);
	});
	test("events imports share the EventEmitter constructor and delivery order with require", async () => {
		await agreeWithNode(
			{
				"main.js": `
				import Events, { EventEmitter, listenerCount } from "node:events";
				import loaded from "./load.cjs";
				console.log(Events === loaded, Events === EventEmitter, loaded.listenerCount === listenerCount);
				const emitter = new EventEmitter();
				emitter.once("fruit", (value) => console.log("once", value));
				emitter.on("fruit", (value) => console.log("each", value));
				console.log(listenerCount(emitter, "fruit"));
				emitter.emit("fruit", "pear");
				emitter.emit("fruit", "fig");
				console.log(listenerCount(emitter, "fruit"));
			`,
				"load.cjs": `module.exports = require("events");`,
			},
			undefined,
			[[]],
		);
	});

	test.each(["main.mjs", "main.cjs"])(
		"provides Buffer without an import in %s",
		async (entry) => {
			await agreeWithNode(
				`const bytes = Buffer.from("fig", "utf8");
			console.log(Buffer.isBuffer(bytes), bytes.toString("hex"));`,
				undefined,
				[[]],
				entry,
			);
		},
	);

	test("created require loads and resolves CommonJS and JSON relative to the importing URL", async () => {
		await agreeWithNode(
			{
				"src/main.mjs": `
					import Module, { builtinModules, createRequire as makeRequire, isBuiltin } from "node:module";
					const load = makeRequire(import.meta.url);
					const other = makeRequire(import.meta.url);
					console.log(builtinModules.includes("tls"), isBuiltin("node:dns/promises"), isBuiltin("fig"));
					console.log(load("module") === Module, load.resolve("node:path"));
					console.log(load.resolve("./fruit.cjs").endsWith("/src/fruit.cjs"));
					const fruit = load("./fruit.cjs");
					console.log(fruit.name, fruit === other("./fruit.cjs"), load("./fruit.json").color);
				`,
				"src/fruit.cjs": 'module.exports = { name: "fig" };',
				"src/fruit.json": '{"color":"purple"}',
			},
			undefined,
			[[]],
			"src/main.mjs",
		);
	});

	test("created require shares cached children through its own synthetic parent", async () => {
		await agreeWithNode(
			{
				"main.mjs": `import { createRequire } from "node:module";
					const load = createRequire(import.meta.url);
					const other = createRequire(import.meta.url);
					const child = load("./child.cjs");
					load("./child.cjs");
					const another = other("./another.cjs");
					other("./child.cjs");
					console.log(load.main === undefined, "main" in load);
					console.log(child.parent.filename === import.meta.filename, child.parent.loaded);
					console.log(child.parent !== another.parent, child.parent.children.length,
						another.parent.children.length, another.parent.children[1] === child);`,
				"child.cjs": "module.exports = module;",
				"another.cjs": "module.exports = module;",
			},
			undefined,
			[[]],
			"main.mjs",
		);
	});

	test("created require from CommonJS points to the entry module", async () => {
		await agreeWithNode(
			`const { createRequire } = require("node:module");
			const load = createRequire(__filename);
			console.log(load.main === module, load.main === require.main);`,
			undefined,
			[[]],
			"main.cjs",
		);
	});

	test("an edited caller adds a local edge to an existing created require", async () => {
		const space = workspace({ "orchard/fruit.json": '{"name":"fig"}' });
		const anchor = path.join(path.dirname(space.entry), "orchard", "anchor.cjs");
		const output = path.join(space.root, "app");
		for (const request of ["node:path", "./fruit.json"]) {
			writeFileSync(
				space.entry,
				`import { createRequire } from "node:module";
				const load = createRequire(${JSON.stringify(pathToFileURL(anchor).href)});
				function caller() {
					console.log(load.resolve(${JSON.stringify(request)}));
				}
				caller();`,
			);
			await buildNative(space, output);
			expect(run(output, [])).toEqual(run(process.execPath, [space.entry]));
		}
	});

	test("TLS named exports share the constructor and context factory with CommonJS", async () => {
		await agreeWithNode(
			{
				"main.js": `import tls, { TLSSocket, createSecureContext } from "node:tls";
					import loaded from "./load.cjs";
					console.log(tls === loaded, TLSSocket === loaded.TLSSocket,
						createSecureContext() instanceof tls.SecureContext);`,
				"load.cjs": 'module.exports = require("tls");',
			},
			undefined,
			[[]],
		);
	});

	test("DNS promise lookup shares exports with node:dns and resolves a numeric address", async () => {
		await agreeWithNode(
			`import dns from "node:dns";
			import promises, { lookup } from "node:dns/promises";
			console.log(dns.promises === promises);
			lookup("127.0.0.1").then(({ address, family }) => console.log(address, family));`,
			undefined,
			[[]],
		);
	});

	test("stream promise pipeline resolves after delivering the input", async () => {
		await agreeWithNode(
			`import stream, { Readable, Writable } from "node:stream";
			import { pipeline } from "node:stream/promises";
			console.log(stream.promises.pipeline === pipeline);
			let text = "";
			const output = new Writable({ write(chunk, encoding, done) { text += chunk; done(); } });
			pipeline(Readable.from(["fig", " pear"]), output).then(() => console.log(text));`,
			undefined,
			[[]],
		);
	});

	test("buffer imports share the constructor with require and preserve view and encoding behavior", async () => {
		await agreeWithNode(
			{
				"main.js": `
				import buffer, { Blob, Buffer, isUtf8 } from "node:buffer";
				import loaded from "./load.cjs";
				console.log(buffer === loaded, Buffer === loaded.Buffer, isUtf8 === loaded.isUtf8);
				const bytes = Buffer.from("café");
				const alias = bytes.subarray(1, 3);
				alias[0] = 117;
				const blob = new Blob([bytes]);
				console.log(Buffer.isBuffer(alias), isUtf8(bytes), bytes.toString("hex"), blob.size);
			`,
				"load.cjs": `module.exports = require("buffer");`,
			},
			undefined,
			[[]],
		);
	});

	test("util imports share helpers with require and preserve inspection and equality", async () => {
		await agreeWithNode(
			{
				"main.js": `
				import util, { inspect, isDeepStrictEqual } from "util";
				import loaded from "./load.cjs";
				console.log(util === loaded, inspect === loaded.inspect, isDeepStrictEqual === loaded.isDeepStrictEqual);
				const value = { fruit: ["pear", "fig"] };
				console.log(inspect(value));
				console.log(isDeepStrictEqual(value, { fruit: ["pear", "fig"] }));
				console.log(isDeepStrictEqual(value, { fruit: ["fig", "pear"] }));
			`,
				"load.cjs": `module.exports = require("node:util");`,
			},
			undefined,
			[[]],
		);
	});
	test("util MIME parameters are iterable without an application Map read", async () => {
		await agreeWithNode(
			`
			import { MIMEType } from "node:util";
			const type = new MIMEType('text/plain; charset=UTF-8');
			console.log(type.essence, type.params.get("charset"));
			for (const entry of type.params) console.log(entry.join("="));
		`,
			undefined,
			[[]],
		);
	});

	test("HTTP imports share constructors with require and exchange a local request and response", async () => {
		await agreeWithNode(
			{
				"main.js": `
				import http, { createServer, get, IncomingMessage } from "node:http";
				import loaded from "./load.cjs";
				console.log(http === loaded, createServer === loaded.createServer, get === loaded.get);
				const server = createServer((request, response) => {
					console.log(request instanceof IncomingMessage, request.method, request.url);
					response.writeHead(201, { "Content-Type": "text/plain" });
					response.end("pear");
				});
				server.listen(0, "127.0.0.1", () => {
					get({ host: "127.0.0.1", port: server.address().port, path: "/fruit", agent: false }, (response) => {
						let body = "";
						response.on("data", (chunk) => { body += chunk.toString(); });
						response.on("end", () => {
							console.log(response.statusCode, response.headers["content-type"], body);
							server.close();
						});
					});
				});
			`,
				"load.cjs": `module.exports = require("http");`,
			},
			undefined,
			[[]],
		);
	});

	test("net imports share socket APIs with require and transfer bytes over loopback", async () => {
		await agreeWithNode(
			{
				"main.js": `
				import net, { Socket, createConnection, createServer, isIP } from "net";
				import * as namespace from "node:net";
				import loaded from "./load.cjs";
				console.log(net === loaded, namespace.default === net, namespace.Socket === Socket);
				console.log(createConnection === loaded.connect, isIP("127.0.0.1"), isIP("::1"));
				const server = createServer((socket) => socket.end("fig"));
				server.listen(0, "127.0.0.1", () => {
					const client = createConnection(server.address().port, "127.0.0.1");
					console.log(client instanceof Socket);
					let body = "";
					client.on("data", (chunk) => { body += chunk.toString(); });
					client.on("end", () => {
						console.log(body);
						server.close();
					});
				});
			`,
				"load.cjs": `module.exports = require("node:net");`,
			},
			undefined,
			[[]],
		);
	});

	test("stream imports share constructors with require and finish after delivering data", async () => {
		await agreeWithNode(
			{
				"main.js": `
				import stream, { PassThrough, Readable, finished } from "node:stream";
				import loaded from "./load.cjs";
				console.log(stream === loaded, PassThrough === loaded.PassThrough, finished === loaded.finished);
				const output = new PassThrough();
				output.setEncoding("utf8");
				let body = "";
				output.on("data", (chunk) => { body += chunk; });
				finished(output, (error) => console.log(error === undefined, body));
				Readable.from(["fig", " pear"]).pipe(output);
			`,
				"load.cjs": `module.exports = require("stream");`,
			},
			undefined,
			[[]],
		);
	});
});

describe.skipIf(!buildsNative)("Node native host installers", () => {
	test.each([
		[
			"zlib decompresses gzip data",
			`import { gzipSync, gunzipSync } from "node:zlib";
			 console.log(gunzipSync(gzipSync("fig and pear")).toString());`,
		],
		[
			"https agents inherit from HTTP agents",
			`import https, { Agent } from "node:https";
			 import { Agent as HttpAgent } from "node:http";
			 console.log(https.globalAgent instanceof Agent, new Agent() instanceof HttpAgent);`,
		],
		[
			"crypto computes a one-shot digest",
			`import { hash } from "node:crypto";
			 console.log(hash("sha256", "fig and pear"));`,
		],
		[
			"fs exposes file metadata",
			`import { statSync } from "node:fs";
			 console.log(statSync(process.argv[1]).isFile());`,
		],
		[
			"fs/promises resolves a file metadata promise",
			`import { stat } from "node:fs/promises";
			 stat(process.argv[1]).then((entry) => console.log(entry.isFile()));`,
		],
		[
			"path normalizes dot segments",
			`import path from "path";
			 console.log(path.join("/shop", "fruit", "..", "pears"));`,
		],
		[
			"path/win32 normalizes Windows separators",
			String.raw`import { normalize } from "node:path/win32";
			 console.log(normalize("C:\\shop/fruit/../pears"));`,
		],
		[
			"path/posix shares the explicit POSIX object",
			`import explicit from "node:path/posix";
			 import { posix } from "node:path";
			 console.log(explicit === posix);`,
		],
		[
			"url decodes paths escaped by pathToFileURL",
			`import { fileURLToPath, pathToFileURL } from "node:url";
			 console.log(fileURLToPath(pathToFileURL("/tmp/fig # pear")));`,
		],
		[
			"os identifies the platform",
			`import { platform } from "node:os";
			 console.log(platform());`,
		],
		[
			"string_decoder buffers a split UTF-8 character",
			`import { Buffer } from "node:buffer";
			 import { StringDecoder } from "node:string_decoder";
			 const bytes = Buffer.from("é");
			 const decoder = new StringDecoder("utf8");
			 console.log(decoder.write(bytes.subarray(0, 1)), decoder.end(bytes.subarray(1)));`,
		],
		[
			"child_process captures a synchronous child's output",
			`import { spawnSync } from "node:child_process";
			 const child = spawnSync("/bin/sh", ["-c", "printf pears"], { encoding: "utf8" });
			 console.log(child.stdout, child.status);`,
		],
		[
			"querystring preserves repeated parameters",
			`import { parse } from "node:querystring";
			 console.log(JSON.stringify(parse("fruit=fig&fruit=pear")));`,
		],
		[
			"timers exports the live global immediate scheduler",
			`import { setImmediate as schedule } from "node:timers";
			 schedule(() => console.log(schedule === setImmediate));`,
		],
		[
			"timers/promises resolves the supplied value",
			`import { setImmediate } from "node:timers/promises";
			 setImmediate("pear").then((value) => console.log(value));`,
		],
		[
			"worker_threads transfers a message through a port",
			`import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
			 const channel = new MessageChannel();
			 channel.port1.postMessage({ fruit: "pear" });
			 console.log(receiveMessageOnPort(channel.port2).message.fruit);
			 channel.port1.close();
			 channel.port2.close();`,
		],
		[
			"worker_threads exposes undefined worker data on the main thread",
			`import { workerData } from "node:worker_threads";
			 console.log(workerData);`,
		],
	])("%s", async (_behavior, source) => {
		await agreeWithNode(source, undefined, [[]]);
	});
});

describe.skipIf(!buildsNative)("Node built-in module edges", () => {
	test("named reexports keep the built-in function binding", async () => {
		await agreeWithNode(
			{
				"main.js": `import { stat } from "./barrel.js";
				import { statSync } from "node:fs";
				console.log(stat === statSync);`,
				"barrel.js": `export { statSync as stat } from "node:fs";`,
			},
			undefined,
			[[]],
		);
	});

	test("star reexports expose built-in named exports without the default", async () => {
		await agreeWithNode(
			{
				"main.js": `import * as paths from "./barrel.js";
				console.log(paths.join("fruit", "pear"), typeof paths.default);`,
				"barrel.js": `export * from "node:path";`,
			},
			undefined,
			[[]],
		);
	});

	test("namespace reexports share the built-in namespace", async () => {
		await agreeWithNode(
			{
				"main.js": `import { paths } from "./barrel.js";
				import * as direct from "node:path";
				console.log(paths === direct);`,
				"barrel.js": `export * as paths from "path";`,
			},
			undefined,
			[[]],
		);
	});

	test("dynamic built-in imports fulfill with a reusable namespace", async () => {
		await agreeWithNode(
			`
			import("node:path").then((first) => {
				import("path").then((second) => console.log(first === second, first.join("fruit", "pear")));
			});
		`,
			undefined,
			[[]],
		);
	});
});

describe.skipIf(!buildsNative)("Web platform globals", () => {
	test.each([
		[
			"Request, Response and Headers bodies clone and read as text",
			`const request = new Request("http://example.test/basket", {
  method: "POST",
  body: "fig and pear",
  headers: { "x-fruit": "fig" },
})
const copy = request.clone()
const headers = new Headers({ "content-type": "text/plain" })
headers.append("x-crate", "pear")
const response = new Response("quince", { status: 201, headers })
Promise.all([request.text(), copy.text(), response.clone().text(), Response.json({ fruit: "fig" }).json()]).then(
  ([original, cloned, text, json]) =>
    console.log(request.method, request.url, request.headers.get("x-fruit"), original, cloned,
      request.bodyUsed, copy.bodyUsed, response.status, [...response.headers].join(";"), text, json.fruit),
)
`,
		],
		[
			"Blob, File and FormData keep their parts",
			`const blob = new Blob(["fig", " and ", "pear"], { type: "text/plain" })
const file = new File(["quince"], "quince.txt", { type: "text/plain", lastModified: 7 })
const form = new FormData()
form.append("fruit", "fig")
form.append("fruit", "pear")
form.set("basket", file)
blob.slice(4, 7).text().then((slice) =>
  console.log(blob.size, blob.type, slice, file.name, file.size, file.lastModified, file instanceof Blob,
    form.getAll("fruit").join(), form.get("basket").name, [...form.keys()].join()),
)
`,
		],
		[
			"atob, btoa and structuredClone round-trip values",
			`const encoded = btoa("fig and pear")
const source = { fruit: ["fig", "pear"], count: 3, nested: { ripe: true } }
source.self = source
const copy = structuredClone(source)
console.log(encoded, atob(encoded), copy !== source, copy.self === copy, copy.fruit.join(), copy.nested.ripe)
try {
  structuredClone(() => 1)
} catch (error) {
  console.log(error.name)
}
`,
		],
		[
			"Event, EventTarget and AbortController dispatch and abort",
			`const target = new EventTarget()
const seen = []
target.addEventListener("ripe", (event) => seen.push(event.type + ":" + event.detail), { once: true })
target.dispatchEvent(new CustomEvent("ripe", { detail: "fig" }))
target.dispatchEvent(new CustomEvent("ripe", { detail: "pear" }))
const controller = new AbortController()
controller.signal.addEventListener("abort", () => seen.push("aborted:" + controller.signal.reason))
controller.abort("enough")
const event = new Event("fall", { cancelable: true })
event.preventDefault()
console.log(seen.join(), controller.signal.aborted, event.defaultPrevented, new DOMException("late", "AbortError").name)
`,
		],
		[
			"a Response body reads as a ReadableStream the program never names",
			`const body = new Response("fig and pear").body
const reader = body.getReader()
const decoder = new TextDecoder()
const chunks = []
function pump() {
  return reader.read().then(({ value, done }) => {
    if (done) return console.log(chunks.join(""), body.constructor.name, body.locked)
    chunks.push(decoder.decode(value, { stream: true }))
    return pump()
  })
}
pump()
`,
		],
		[
			"CompressionStream and DecompressionStream round-trip gzip",
			`const text = "fig and pear ".repeat(20)
const compressed = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))
new Response(compressed).arrayBuffer().then((bytes) => {
  const restored = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Response(restored).text().then((back) => console.log(back === text, bytes.byteLength < text.length))
})
`,
		],
		[
			"URLPattern matches and captures path groups",
			`const pattern = new URLPattern({ pathname: "/fruit/:name" })
console.log(pattern.test("http://example.test/fruit/fig"), pattern.exec("http://example.test/fruit/pear").pathname.groups.name, pattern.pathname)
`,
		],
		[
			"crypto fills random values and digests through crypto.subtle",
			`const bytes = crypto.getRandomValues(new Uint8Array(12))
crypto.subtle.digest("SHA-256", new TextEncoder().encode("fig and pear")).then((digest) =>
  console.log(bytes.length, typeof crypto.subtle, crypto instanceof Crypto, crypto.randomUUID().length,
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")),
)
`,
		],
	])("%s", async (_behavior, source) => {
		await agreeWithNode(source, undefined, [[]]);
	});

	test("every Web global the runtime declares has Node's type", async () => {
		const names = [...WEB_GLOBAL_INSTALLERS.keys()];
		await agreeWithNode(
			`console.log([${names.map((name) => `typeof ${name}`).join(", ")}].join())\n`,
			undefined,
			[[]],
		);
	});

	test("fetch sends a request to a loopback server and reads its response", async () => {
		const server = spawn(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`import { createServer } from "node:http";
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    response.setHeader("content-type", "text/plain");
    response.end(request.method + " " + request.url + " " + body);
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		try {
			const [port] = (await once(server.stdout, "data")) as [Buffer];
			await agreeWithNode(
				`fetch("http://127.0.0.1:" + process.argv[2] + "/basket?fruit=fig", { method: "POST", body: "pear" })
  .then((response) => response.text().then((text) => console.log(response.status, response.headers.get("content-type"), text)))
`,
				undefined,
				[[port.toString().trim()]],
			);
		} finally {
			server.kill();
		}
	});
});

describe.skipIf(!buildsNative)("portable runner handoff", () => {
	test("an added installer preserves arguments, environment, streams and exit status", async () => {
		const space = workspace(`
			import { readFileSync } from "node:fs";
			process.stdout.write(process.argv[2] + " " + readFileSync(0, "utf8"));
			process.stderr.write(process.env.MAL_PORTABLE_HANDOFF_NOTE);
			process.exitCode = 23;
		`);
		const image = await buildPortable(space);
		const options = {
			encoding: "utf8" as const,
			env: { ...process.env, MAL_PORTABLE_HANDOFF_NOTE: "pear" },
			input: "fig",
			timeout: RUN_TIMEOUT_MS,
		};
		const capture = (command: string, entry: string) => {
			const { stdout, stderr, status } = spawnSync(command, [entry, "fruit"], options);
			return { stdout, stderr, status };
		};
		expect(capture(runners.runner, image)).toEqual(
			capture(process.execPath, space.entry),
		);
	});

	test("an added installer preserves the program's terminating signal", async () => {
		const space = workspace(`
			import { platform } from "node:os";
			if (platform() === process.platform) process.kill(process.pid, "SIGKILL");
		`);
		const image = await buildPortable(space);
		expect(run(runners.runner, [image])).toEqual(run(process.execPath, [space.entry]));
	});
});
