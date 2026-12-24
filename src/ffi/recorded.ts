import type { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	artifactActionKey,
	artifactOutput,
	publishArtifactAction,
	readArtifactAction,
} from "../artifact-store.ts";
import { maligatorCacheDirectory } from "../cache-root.ts";
import { writeSourceChunks } from "../generated-source.ts";
import { FfiInputs } from "./inputs.ts";
import type { RecordedInputs } from "./inputs.ts";
import { ffiProducerIdentity } from "./producer-identity.ts";

export interface RecordedAnswer<Value> {
	readonly stage: Parameters<typeof ffiProducerIdentity>[0];
	readonly protocol: number;
	/** Everything the answer depends on besides files. */
	readonly request: unknown;
	encode: (value: Value) => Iterable<string>;
	decode: (data: Buffer) => Value;
	/**
	 * Asks a compiler or another tool, and passes on every path that decided the answer,
	 * also those where nothing was. `complete` is false when it depends on more than that.
	 */
	ask: (observe: (files: ReadonlyArray<string>) => void) => {
		value: Value;
		complete: boolean;
	};
}

/**
 * The answer another process got to the same request, as long as each path that decided
 * it still holds what it held, and a new one otherwise. Checking reads the files' `stat`
 * and starts no process. `inputs` receives the paths either way.
 */
export function recordedAnswer<Value>(
	{ stage, protocol, request, encode, decode, ask }: RecordedAnswer<Value>,
	inputs: FfiInputs,
): Value {
	const root = maligatorCacheDirectory();
	const producer = ffiProducerIdentity(stage, protocol);
	const key = artifactActionKey(producer, request);
	const action = readArtifactAction(root, stage, producer, key);
	if (action !== undefined) {
		const known = new FfiInputs(
			JSON.parse(
				readFileSync(artifactOutput(action, "inputs.json").path, "utf8"),
			) as RecordedInputs,
		);
		if (known.changed() === undefined) {
			inputs.adopt(known);
			return decode(readFileSync(artifactOutput(action, "answer").path));
		}
	}
	const found = new FfiInputs();
	const { value, complete } = ask((files) => {
		found.observe(files);
		inputs.adopt(found);
	});
	if (!complete || found.changed() !== undefined) return value;
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-answer-"));
	try {
		const publications = ["answer", "inputs.json"].map((name) => ({
			name,
			file: path.join(directory, name),
		}));
		writeSourceChunks(publications[0]!.file, encode(value));
		writeFileSync(publications[1]!.file, JSON.stringify(found.record()));
		publishArtifactAction(root, stage, producer, key, publications);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
	return value;
}
