import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { BuildOptions } from "../../../src/driver/build.ts";
import type { FrozenModule, FrozenWorkload } from "./records.ts";

interface Head {
	readonly modules: ReadonlyArray<Pick<FrozenModule, "id" | "imports">>;
}

// The frozen revision's driver resolves exports, optional requires, and built-ins exactly
// as the program imports them. Capture pre-analysis text and the resolved graph it publishes.
export async function discover(
	root: string,
	directory: string,
	name: string,
	entry: string,
): Promise<FrozenWorkload> {
	const load = (file: string) => pathToFileURL(path.join(root, "src", file)).href;
	const { build } = (await import(
		load("driver/build.ts")
	)) as typeof import("../../../src/driver/build.ts");
	const { JobHandler } = (await import(
		load("driver/job.ts")
	)) as typeof import("../../../src/driver/job.ts");
	const { Store } = (await import(
		load("store/store.ts")
	)) as typeof import("../../../src/store/store.ts");
	const handle = JobHandler.prototype.handle;
	const putRecord = Store.prototype.putRecord;
	const sources = new Map<string, Omit<FrozenModule, "imports">>();
	let head: Head | undefined;
	JobHandler.prototype.handle = function (request, onShape) {
		if (request.type === "compile") {
			const { moduleId, role, source, commonJS, sourceBuiltin } = request;
			sources.set(moduleId, {
				id: moduleId,
				role,
				text: new TextDecoder().decode(source),
				...(commonJS === undefined ? {} : { commonJS }),
				...(sourceBuiltin === undefined ? {} : { sourceBuiltin }),
			});
		}
		return handle.call(this, request, onShape);
	};
	Store.prototype.putRecord = function (kind, key, value) {
		if (kind === "product") head = value as Head;
		putRecord.call(this, kind, key, value);
	};
	try {
		const options: BuildOptions = {
			entry: path.join(root, entry),
			projectRoot: root,
			output: path.join(directory, `${name}.image`),
			store: path.join(directory, `${name}.store`),
			product: "portable",
			persistence: "full",
			schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		};
		await build(options);
	} finally {
		JobHandler.prototype.handle = handle;
		Store.prototype.putRecord = putRecord;
	}
	if (head === undefined)
		throw new Error(`${name}: driver did not publish the source graph`);
	// The generated asset keeps the extraction directory in both its module id and its
	// source. Pin that directory before compiling, so the object retains a stable literal.
	const rootInId = JSON.stringify(root).slice(1, -1);
	const rootInSource = JSON.stringify(rootInId).slice(1, -1);
	const frozenRoot = "/maligator/frozen";
	const isAsset = (id: string) => id.startsWith("maligator:embed:");
	const stableId = (id: string) => (isAsset(id) ? id.replace(rootInId, frozenRoot) : id);
	const modules = head.modules.map(({ id, imports }) => {
		const source = sources.get(id);
		if (source === undefined) throw new Error(`${name}: driver did not open ${id}`);
		return {
			...source,
			id: stableId(id),
			text: isAsset(id) ? source.text.replace(rootInSource, frozenRoot) : source.text,
			imports: imports.map(({ specifier, module }) => ({
				specifier,
				module: stableId(module),
			})),
		};
	});
	return { name, entry, modules };
}

if (process.argv[1] === import.meta.filename) {
	const [, , root, directory, request, output] = process.argv;
	const workloads = JSON.parse(readFileSync(request!, "utf8")) as Array<{
		name: string;
		entry: string;
	}>;
	const frozen: Array<FrozenWorkload> = [];
	for (const { name, entry } of workloads)
		frozen.push(await discover(root!, directory!, name, entry));
	writeFileSync(output!, JSON.stringify(frozen));
}
