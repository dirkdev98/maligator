import type { ImportFact, ModuleOutline, TargetOptions } from "../compiler/compile.ts";
import type { Diagnostic } from "../compiler/diagnostics.ts";
import type { ModuleRole } from "../compiler/graph.ts";

/**
 * Messages between the coordinator and the worker that owns a module's families.
 * A request carries source bytes and facts; a reply carries only the outline,
 * summaries and store handles of emitted records, never lowered bodies or code.
 */

export interface CompileRequest {
	readonly type: "compile";
	readonly job: number;
	readonly moduleId: string;
	readonly role: ModuleRole;
	readonly digest: string;
	readonly source: Uint8Array;
	/** Families to emit; null emits every family whose facts are available. */
	readonly want: ReadonlyArray<string> | null;
	/** Facts per family, when the coordinator already resolved them. */
	readonly facts: Readonly<Record<string, ReadonlyArray<ImportFact>>>;
	readonly target: TargetOptions;
}

/** Emits families that a previous compile request on the same worker left pending. */
export interface EmitRequest {
	readonly type: "emit";
	readonly job: number;
	readonly moduleId: string;
	readonly digest: string;
	readonly facts: Readonly<Record<string, ReadonlyArray<ImportFact>>>;
	readonly target: TargetOptions;
}

export type JobRequest = CompileRequest | EmitRequest;

/** The output handle of one emitted family. */
export interface FamilyOutput {
	readonly name: string;
	readonly symbol: string;
	/** Store digest of the complete MH_OBJECT. */
	readonly object: string;
	readonly objectSize: number;
	/** Digest of the unplaced `__text` bytes, before the linker applies relocations. */
	readonly text: string;
	readonly textSize: number;
	readonly relocations: number;
	readonly worker: number;
}

export interface JobStats {
	bodyOpens: number;
	parses: number;
	lowerings: number;
	emissions: number;
	blobWrites: number;
	bytesWritten: number;
	analyzeMs: number;
	emitMs: number;
}

export type JobReply =
	| {
			readonly ok: true;
			readonly job: number;
			readonly threadId: number;
			readonly outline?: ModuleOutline;
			readonly emitted: ReadonlyArray<FamilyOutput>;
			readonly pending: ReadonlyArray<string>;
			readonly stats: JobStats;
	  }
	| {
			readonly ok: false;
			readonly job: number;
			readonly threadId: number;
			readonly diagnostics?: ReadonlyArray<Diagnostic>;
			readonly error?: string;
	  };
