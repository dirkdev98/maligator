import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { readFileSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { createHistogram } from "node:perf_hooks";
import { MessageChannel } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { serve } from "maligator:http";

function registerWatch(directory, resolve) {
	const marker = { value: readFileSync(join(directory, "marker"), "utf8") };
	watch(directory, function (_event, file) {
		if (file !== "changed.txt") return;
		this.close();
		resolve(marker.value);
	});
}

export async function collectWithLiveWatch(directory) {
	spawnSync("true");
	randomBytes(1);
	createHistogram().record(1);
	gzipSync("root sources");
	const { port1, port2 } = new MessageChannel();
	port1.close();
	port2.close();
	new Socket().destroy();
	createServer();
	const udp = createSocket("udp4");
	await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve));
	udp.close();
	await lookup("localhost", 4);
	await new Promise((resolve) => setImmediate(resolve));

	const server = serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => new Response("ready"),
	});
	try {
		const url = `http://127.0.0.1:${server.port}`;
		const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
		socket.close();
		await (await fetch(url)).text();
	} finally {
		await server.close();
	}

	writeFileSync(join(directory, "marker"), "filesystem callback survived collection");
	// The watcher owns the callback and its marker after registerWatch returns.
	const changed = new Promise((resolve) => registerWatch(directory, resolve));
	await new Promise((resolve) => setImmediate(resolve));
	globalThis.__mal_collect_garbage();

	const edited = join(directory, "changed.txt");
	let revision = 0;
	// Repeat the write in case the watcher coalesces the first event.
	const edits = setInterval(() => writeFileSync(edited, String(++revision)), 25);
	try {
		return await changed;
	} finally {
		clearInterval(edits);
	}
}
