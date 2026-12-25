import { readFileSync, statSync } from "node:fs";
import { artifactDigest, fileIdentity, settledFileIdentity } from "../artifact-store.ts";

interface InputState {
	/** The file's digest, or what is there instead of a file. */
	readonly content: string;
	/** Stands for the content while the file reports it; absent when it cannot. */
	readonly identity?: string;
}

function readState(file: string, known?: InputState): InputState {
	try {
		const stats = statSync(file);
		if (!stats.isFile()) return { content: "directory" };
		const identity = fileIdentity(stats);
		if (known?.identity === identity) return known;
		const readAt = Date.now();
		const content = artifactDigest(readFileSync(file));
		return settledFileIdentity(stats, readAt) ? { content, identity } : { content };
	} catch {
		// Preparing the libraries reports why a path it needs cannot be read.
		return { content: "unreadable" };
	}
}

export type RecordedInputs = ReadonlyArray<readonly [file: string, state: InputState]>;

/**
 * The paths a preparation of C libraries depended on, as it first found them. They
 * include paths where nothing was, such as an earlier place on the include path where
 * a header would win over the one used. A preparation that fails leaves the inputs it
 * got to, so a watch session can wait for an edit that may fix it.
 */
export class FfiInputs {
	readonly #states: Map<string, InputState>;

	/** `recorded` is what a preparation in another process depended on. */
	constructor(recorded: RecordedInputs = []) {
		this.#states = new Map(recorded);
	}

	record(): RecordedInputs {
		return [...this.#states];
	}

	observe(files: Iterable<string>): void {
		for (const file of files)
			if (!this.#states.has(file)) this.#states.set(file, readState(file));
	}

	/** Takes over what `inputs` found, without reading its files again. */
	adopt(inputs: FfiInputs): void {
		for (const [file, state] of inputs.#states)
			if (!this.#states.has(file)) this.#states.set(file, state);
	}

	/** The digest `file` had when it was observed, or null when there was no file to read. */
	digest(file: string): string | null {
		const { content } = this.#observed(file);
		return content === "directory" || content === "unreadable" ? null : content;
	}

	/** Whether `file` was observed as the file with `digest`, or for null, as nothing at all. */
	held(file: string, digest: string | null): boolean {
		return this.#observed(file).content === (digest ?? "unreadable");
	}

	#observed(file: string): InputState {
		const state = this.#states.get(file);
		if (state === undefined) throw new Error(`${file} was not observed`);
		return state;
	}

	/** An input that changed since it was observed. Reads only files whose `stat` changed. */
	changed(): string | undefined {
		for (const [file, known] of this.#states) {
			const current = readState(file, known);
			if (current.content !== known.content) return file;
			this.#states.set(file, current);
		}
		return undefined;
	}
}
