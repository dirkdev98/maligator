import { readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { deserialize, serialize } from "node:v8";
import type { TargetOptions } from "../../../src/compiler/compile.ts";
import { analyzeModule } from "../../../src/compiler/source.ts";
import { JobHandler } from "../../../src/driver/job.ts";
import { readPackManifest } from "../../../src/driver/pack.ts";
import type { CompileRequest, JobReply } from "../../../src/driver/protocol.ts";
import { segmentPayload, sha256, Store } from "../../../src/store/store.ts";
import type { GeneratedGraph } from "./graph.ts";
import { median, round, scratchDirectory } from "./harness.ts";

/**
 * What crosses threads when an owner hands a compiled module back, in the two
 * designs section 3 compares. The driver sends the outline with store handles and
 * keeps the lowered body resident on its owner. The alternative returns the
 * complete body, the lowered module and every object's bytes, so any participant
 * could emit or store it; when emission then lands elsewhere, the body crosses
 * once more. Both are measured on every module of a graph with the real compiler,
 * in one thread: message bytes and a `v8.serialize`/`deserialize` round trip, the
 * clone work `postMessage` does. The end-to-end cost of the body design is
 * projected from these numbers, not run.
 */
export function probeTransfer(graph: GeneratedGraph, pack: string) {
	const manifest = readPackManifest(pack);
	const target: TargetOptions =
		manifest.target === "aarch64-apple-darwin"
			? { arch: "arm64", minimumOs: manifest.minimumOs, sdk: manifest.sdk.version }
			: manifest.target === "aarch64-unknown-linux-gnu"
				? { arch: "arm64", format: "elf" }
				: { arch: "x86-64" };
	const storeRoot = scratchDirectory("transfer");
	try {
		const store = new Store(storeRoot);
		const handler = new JobHandler(storeRoot, 0);
		const totals = {
			modules: 0,
			jobMs: 0,
			handles: { requestBytes: 0, replyBytes: 0, codecMs: 0 },
			bodies: {
				replyBytes: 0,
				codecMs: 0,
				bodyBytes: 0,
				objectBytes: 0,
				bodyRequestCodecMs: 0,
			},
		};
		let job = 0;
		for (const file of graph.files) {
			if (!file.endsWith(".js")) continue;
			const source = readFileSync(path.join(graph.root, file));
			const role = file === "main.js" ? "entry" : "dependency";
			const request: CompileRequest = {
				type: "compile",
				job: ++job,
				moduleId: file,
				role,
				digest: sha256(source),
				source,
				previous: [],
				want: null,
				facts: {},
				output: { kind: "native", target },
				reportShape: false,
			};
			const started = performance.now();
			const reply = handler.handle(request);
			totals.jobMs += performance.now() - started;
			if (!reply.ok) throw new Error(`${file}: ${JSON.stringify(reply)}`);
			handler.release([{ moduleId: file, digest: request.digest }]);
			const analyzed = analyzeModule(file, role, source.toString("utf8"), {
				digest: sha256,
			});
			// A receiving participant needs the lowered data behind the compiler's accessors.
			const body = {
				outline: analyzed.outline,
				text: analyzed.text,
				requestCells: analyzed.requestCells,
				families: analyzed.outline.families.map(({ name }) => ({
					name,
					ir: analyzed.family(name),
					positions: analyzed.positions(name),
					callSites: analyzed.callSites(name),
					revisits: analyzed.revisits(name),
					growth: analyzed.growth(name),
					entry: analyzed.entry(name),
					origin: analyzed.origin(name),
				})),
			};
			const objects = reply.emitted.map((output) => {
				const segment = store.readSegment(output.segment);
				const bytes =
					segment &&
					segmentPayload(segment, {
						offset: output.offset,
						length: output.objectSize,
						digest: output.object,
					});
				if (!bytes)
					throw new Error(`${file}#${output.name}: object missing from the store`);
				return bytes;
			});
			const bodiesReply: JobReply & { body: unknown; objects: Array<Uint8Array> } = {
				...reply,
				body,
				objects,
			};
			const requestCodec = codec(request);
			const handlesCodec = codec(reply);
			const bodiesCodec = codec(bodiesReply);
			const bodyRequest = codec({
				type: "emit",
				job,
				moduleId: file,
				body,
				facts: {},
				target,
			});
			totals.modules++;
			totals.handles.requestBytes += requestCodec.bytes;
			totals.handles.replyBytes += handlesCodec.bytes;
			totals.handles.codecMs += requestCodec.ms + handlesCodec.ms;
			totals.bodies.replyBytes += bodiesCodec.bytes;
			totals.bodies.codecMs += requestCodec.ms + bodiesCodec.ms;
			totals.bodies.bodyBytes += serialize(body).length;
			totals.bodies.objectBytes += objects.reduce((sum, bytes) => sum + bytes.length, 0);
			totals.bodies.bodyRequestCodecMs += bodyRequest.ms;
		}
		return {
			modules: totals.modules,
			jobMs: round(totals.jobMs),
			handles: {
				requestBytes: totals.handles.requestBytes,
				replyBytes: totals.handles.replyBytes,
				codecMs: round(totals.handles.codecMs, 2),
				shareOfJobTime: round(totals.handles.codecMs / totals.jobMs, 4),
			},
			bodies: {
				replyBytes: totals.bodies.replyBytes,
				bodyBytes: totals.bodies.bodyBytes,
				objectBytes: totals.bodies.objectBytes,
				codecMs: round(totals.bodies.codecMs, 2),
				shareOfJobTime: round(totals.bodies.codecMs / totals.jobMs, 4),
				/** Projected: one more body transfer per module when its emission runs elsewhere. */
				withRemoteEmitMs: round(
					totals.bodies.codecMs + totals.bodies.bodyRequestCodecMs,
					2,
				),
				withRemoteEmitShare: round(
					(totals.bodies.codecMs + totals.bodies.bodyRequestCodecMs) / totals.jobMs,
					4,
				),
			},
		};
	} finally {
		rmSync(storeRoot, { recursive: true, force: true });
	}
}

/** The median of three round trips. */
function codec(message: unknown): { bytes: number; ms: number } {
	const times: Array<number> = [];
	let bytes = 0;
	for (let attempt = 0; attempt < 3; attempt++) {
		const started = performance.now();
		const encoded = serialize(message);
		deserialize(encoded);
		times.push(performance.now() - started);
		bytes = encoded.length;
	}
	return { bytes, ms: median(times) };
}
