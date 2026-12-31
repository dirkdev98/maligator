import type { EvalPolicy } from "../build-config-values.ts";
import type { FamilySummary, ModuleOutline } from "../compiler/analyzed-module.ts";
import type { TargetOptions } from "../compiler/compile.ts";
import type { CopyableBody } from "../compiler/copies.ts";
import type { Diagnostic } from "../compiler/diagnostics.ts";
import type { FamilyInputs } from "../compiler/facts.ts";
import type { FrontendSourceStats } from "../compiler/frontend-profile.ts";
import type { FileGoal } from "../compiler/frontend/module-goal.ts";
import type { ModuleRole } from "../compiler/graph.ts";
import { inputText } from "../compiler/input-text.ts";
import type { LimitsName } from "../compiler/limits.ts";
import type { ModuleGraphFacts, ModuleLinks } from "../compiler/module-graph.ts";
import type { NodeSurfacePlatform } from "../compiler/node-host.ts";
import type { RequestAliases } from "../compiler/request-names.ts";
import { sha256 } from "../store/store.ts";
import type { FileIdentity } from "../store/store.ts";
import type { BatchInput, BatchOutput } from "./family-batch.ts";

/**
 * Messages between the coordinator and the participant that owns a module's
 * families. A request carries source bytes, facts and the output it is for; a reply
 * carries the outline, summaries and store handles of emitted records. Family
 * batches have their own short-lived messages under the same job identity.
 */

/** What a build produces: an executable linked against a runtime pack, or a portable image. */
export type ProductKind = "native" | "portable";

/**
 * Test-only. The encoder and the publication step of one output throw when a build enters
 * them, so a build of the other output proves it did no work for this one. With
 * `contradict-entries`, every private entry turns out not to keep what it was chosen for.
 * With `contradict-fields`, an entry that returns the fields of an object is also called
 * where the caller keeps the object, which only taking that object apart can find out.
 * With `contradict-arguments`, callers pass the fields of an object in another order than
 * the entry gets them, or leave out the only one.
 * With `forget-callees`, a job that finds a family's inputs itself leaves out the callees.
 * With `ignore-bindings`, a declaration whose text didn't change keeps its record whatever
 * its names stand for now.
 */
export const OUTPUT_FAULTS = [
	"refuse-native-output",
	"refuse-portable-output",
	"contradict-entries",
	"contradict-fields",
	"contradict-arguments",
	"forget-callees",
	"ignore-bindings",
] as const;
export type OutputFault = (typeof OUTPUT_FAULTS)[number];

/**
 * The output a job emits families for. A job enters only that output's encoder, so
 * a build does no work for the product it was not asked for; the target exists only
 * for machine code.
 */
export type OutputRequest = (
	| { readonly kind: "native"; readonly target: TargetOptions }
	| { readonly kind: "portable"; readonly preciseRoots?: true; readonly realms?: true }
) & {
	readonly mutablePrimordials?: true;
	readonly evalPolicy?: Exclude<EvalPolicy, false>;
	readonly limits?: Exclude<LimitsName, "standard">;
};

export function nodeSurfacePlatform(
	output: OutputRequest,
): NodeSurfacePlatform | undefined {
	if (output.kind === "native")
		return output.target.arch === "x86-64" || output.target.format === "elf"
			? "linux"
			: "darwin";
	const platform = process.platform;
	return platform === "darwin" || platform === "linux" ? platform : undefined;
}

/**
 * Whether an output copies no function's body to its callers, as `planFamily` plans it. The
 * inputs of its families then leave out the bodies, which an edit would else change.
 */
export function keepsCalls(output: OutputRequest): boolean {
	return output.kind === "portable" || output.target.realms === true;
}

/**
 * The families an output consists of. Only direct calls enter the Number version of a
 * function, so an output that keeps its calls goes without. The coordinator and the jobs both
 * ask here, since a module's bucket holds exactly the families the coordinator counts.
 */
export function familiesOf(
	outline: ModuleOutline,
	output: OutputRequest,
): ReadonlyArray<FamilySummary> {
	return keepsCalls(output)
		? outline.families.filter(({ entry }) => !entry?.kindVersion)
		: outline.families;
}

/**
 * Names the inputs of a family. An output carries the one a job emitted it from, and the
 * coordinator files the output under the one it found itself, only when they are the same.
 */
export function inputsDigest(inputs: FamilyInputs): string {
	return sha256(
		inputText(inputs, (body) => {
			let digest = bodyDigests.get(body.op);
			if (digest === undefined) {
				digest = sha256(JSON.stringify({ ...body, inputs: undefined }));
				bodyDigests.set(body.op, digest);
			}
			return digest;
		}),
	);
}

const bodyDigests = new WeakMap<CopyableBody["op"], string>();

/**
 * Compiles a module, in as many requests as it takes to find what the module depends on. The
 * participant parks the module between them: first when a CommonJS module passes on the names
 * of others, until `commonJS` has those, and then when the module is bound, until `graphFacts`
 * tells what the graph makes of it. A request that has both from the start is one job.
 */
export interface CompileRequest {
	readonly type: "compile";
	readonly job: number;
	readonly moduleId: string;
	readonly role: ModuleRole;
	readonly goal: FileGoal;
	readonly commonJS?: ReadonlyArray<string>;
	readonly ffiModule?: true;
	readonly sourceBuiltin?: string;
	readonly script?: "sloppy" | "strict";
	/** What the module is placed with. Without it, the reply has the links of the module. */
	readonly graphFacts?: ModuleGraphFacts;
	/**
	 * The job that parked the module. A participant without what that job left compiles the
	 * module from the start, so a request is complete in itself.
	 */
	readonly resumes?: number;
	readonly digest: string;
	readonly source: Uint8Array;
	frontendSource?: string;
	readonly aliases?: RequestAliases;
	/**
	 * Family summaries of a revision of this module that the coordinator holds a
	 * record of; declarations they still describe are not lowered unless emitted.
	 */
	readonly previous: ReadonlyArray<FamilySummary>;
	/** Private entries that this build found it can't keep, by symbol. */
	readonly contradicted?: ReadonlyArray<string>;
	/**
	 * Families to emit. Null emits every family when the inputs of all of them follow from
	 * the module alone, and none otherwise, so that the one emit job that follows writes
	 * the module's complete link input. An empty list only returns the outline and
	 * keeps the module resident.
	 */
	readonly want: ReadonlyArray<string> | null;
	/** Inputs per family, when the coordinator already resolved them. */
	readonly facts: Readonly<Record<string, FamilyInputs>>;
	readonly output: OutputRequest;
	/** How to restore bodies from an earlier version and save this version for later builds. */
	readonly resident?: ResidentRequest;
}

/**
 * A participant goes on from the version of a module that it has itself. This says what it
 * does without one, and with the version it is about to parse.
 */
export interface ResidentRequest {
	/** Only published generations can supply family snapshots. */
	readonly acceptedFamilies?: ReadonlyArray<readonly [number, number]>;
	/** The build trace that owns a later save of this version. */
	readonly traceGeneration?: number;
	/** The key of an earlier version in the store, which may not have it. */
	readonly stored?: string;
	/** A later build of the same session can need the version. */
	readonly keep?: true;
	/**
	 * The key to store the version under, as a participant without it can need it, also one of
	 * another process. That follows from the revision of the source and not from what is stored,
	 * so the reply doesn't wait for it; see `SaveMessage`.
	 */
	readonly store?: string;
}

/**
 * Emits families of a module resident on the same participant: ones a compile
 * request left out, or ones the coordinator chose after reading the outline.
 */
interface EmitRequest {
	readonly type: "emit";
	readonly job: number;
	readonly moduleId: string;
	readonly digest: string;
	readonly facts: Readonly<Record<string, FamilyInputs>>;
	readonly output: OutputRequest;
}

/** Checks a re-export target whose format or TypeScript erasure needs the worker parser. */
interface ScanCommonJSRequest {
	readonly type: "scan-commonjs";
	readonly job: number;
	readonly moduleId: string;
	readonly digest: string;
	readonly source: Uint8Array;
	readonly goal: Exclude<FileGoal, "module">;
	readonly frontendSource?: string;
	readonly output: OutputRequest;
}

export type JobRequest = (CompileRequest | EmitRequest | ScanCommonJSRequest) & {
	/** Pins a job's emitted segment through the build that will consume it. */
	readonly storePin?: string;
};

/** A source revision of a module, as residency knows it. */
export interface ModuleHandle {
	readonly moduleId: string;
	readonly digest: string;
}

/**
 * Drops resident modules. Not a job: it has no reply, and a helper handles it after
 * every job posted before it. The coordinator releases a module once its families
 * are decided, and whatever is left when a build ends.
 */
export interface ReleaseMessage {
	readonly release: ReadonlyArray<ModuleHandle>;
}

/**
 * Has a helper store the versions of modules that its jobs left for that. The coordinator asks
 * once a build has all of its records, so no job of that build waits for it. Only a hint: a
 * version that is lost before it is stored costs a whole parse of its module at the next edit.
 */
export interface SaveMessage {
	readonly save: true;
}

/** What became of one version of a module that a job left for the store. */
export interface SavedVersion {
	readonly traceGeneration?: number;
	/** How many bytes it added to the store, or undefined if it couldn't be stored. */
	readonly bytes: number | undefined;
}

export interface SavedMessage {
	readonly saved: SavedVersion;
}

/**
 * A helper's first message: who it is, the store its jobs write to and the test-only
 * faults it injects. Separate from the worker's startup, so helpers can load the
 * compiler before the build knows its store. The identity travels here because the
 * native host assigns `Worker.id` only once the thread exists, after its startup data
 * was cloned.
 */
export interface InitMessage {
	readonly init: {
		/** The helper's participant number in the scheduler, 1 and up. */
		readonly participant: number;
		/** The host's identity of the thread, which replies and emitted families carry. */
		readonly threadId: number;
		readonly storeRoot: string;
		/** Shared with the coordinator; see `claimJob`. */
		readonly claims: Int32Array;
		readonly familySlots: Int32Array;
		readonly familyBatchUs: number;
		readonly familySliceMs: number;
		readonly fault?: string;
		/** Test-only, on every participant; see `OUTPUT_FAULTS`. */
		readonly outputFault?: OutputFault;
	};
}

/** Asks a helper for its totals; it keeps running until the coordinator ends it. */
export interface CloseMessage {
	readonly close: true;
}

/** The output handle of one emitted family, whatever its output. */
interface EmittedArtifact {
	readonly name: string;
	readonly symbol: string;
	/** SHA-256 of the family's artifact: an MH_OBJECT, or a portable record. */
	readonly object: string;
	readonly objectSize: number;
	/** The store segment holding the artifact, and the artifact's offset inside it. */
	readonly segment: string;
	readonly offset: number;
	/**
	 * Where the artifact holds its definition row's origin. The artifact carries the
	 * origin its declaration had when it was emitted; a build that links it for a
	 * declaration that has since moved writes the current one there.
	 */
	readonly origin: number;
	/** Symbols the artifact defines, and those it needs besides the pack's helpers. */
	readonly defines: ReadonlyArray<string>;
	readonly references: ReadonlyArray<string>;
	/** Digest of the inputs it was emitted from; see `inputsDigest`. */
	readonly inputs: string;
	/** Thread that emitted the family; trace-only, never part of a record. */
	readonly worker: number;
}

interface NativeFamilyOutput extends EmittedArtifact {
	readonly kind: "native";
	/** Digest of the unplaced `__text` bytes, before the linker applies relocations. */
	readonly text: string;
	readonly textSize: number;
	readonly patch?: {
		readonly sites: string;
		readonly helpers: ReadonlyArray<string>;
	};
	readonly relocations: number;
	/** The layouts that its code looks for, whose numbers the link gives it. */
	readonly layouts?: ReadonlyArray<string>;
}

interface PortableFamilyOutput extends EmittedArtifact {
	readonly kind: "portable";
}

export type FamilyOutput = NativeFamilyOutput | PortableFamilyOutput;

export interface JobStats {
	/** Module sources opened and parsed. */
	bodyOpens: number;
	parses: number;
	/** Top-level declarations lowered, each with its closures. */
	bodyLoads: number;
	/** Families lowered to SSA. */
	lowerings: number;
	/** Families lowered to machine code, and families encoded as portable records. */
	emissions: number;
	portableEmissions: number;
	segmentWrites: number;
	bytesWritten: number;
	analyzeMs: number;
	emitMs: number;
}

export type JobReply = (
	| {
			readonly ok: true;
			readonly job: number;
			readonly threadId: number;
			readonly outline?: ModuleOutline;
			/** Of a module that waits for `CompileRequest.graphFacts`. */
			readonly links?: ModuleLinks;
			/** Of a module that waits for `CompileRequest.commonJS`, or of a scan. */
			readonly commonJSDiscovery?: {
				readonly exports: ReadonlyArray<string>;
				readonly reexports: ReadonlyArray<string>;
			};
			readonly emitted: ReadonlyArray<FamilyOutput>;
			/** The segment holding the emitted objects, as the job wrote or compared it. */
			readonly segment?: { readonly digest: string; readonly identity: FileIdentity };
			readonly stats: JobStats;
	  }
	| {
			readonly ok: false;
			readonly job: number;
			readonly threadId: number;
			readonly diagnostics?: ReadonlyArray<Diagnostic>;
			/** A compiler defect, kept apart from other failures so callers can still tell it from infrastructure errors. */
			readonly verification?: { readonly subject: string; readonly rule: string };
			/** An `EntryContradiction`, which the build answers by doing without the entry. */
			readonly contradiction?: { readonly symbol: string; readonly message: string };
			/** A `DiskFullError`, by the place it names. */
			readonly diskFull?: { readonly place: string | undefined };
			readonly error?: string;
	  }
) & {
	frontend?: FrontendSourceStats;
	familyOwner?: { readonly remoteFamilies: number; readonly waitedMs: number };
};

/**
 * Who asked for a job. The coordinator accepts at most one reply per job, and only
 * from the attempt and generation it is still waiting for, so a duplicated, late or
 * replayed reply can never replace a newer result.
 */
export interface JobIdentity {
	/** Random per scheduler instance; a reply from another session is foreign. */
	readonly session: string;
	/** Build number within the session; a watch session increments it per rebuild. */
	readonly generation: number;
	readonly job: number;
	readonly attempt: number;
}

/**
 * Whether the calling thread runs the work that a posted message asks for. A posted message
 * can't be recalled, so the coordinator leaves a token of it in a shared cell, and whoever
 * swaps that out first has the work: the helper that reaches the message, or the
 * coordinator that finds another participant without work. The helper then skips the
 * message, also when the cell holds a later message's token by that time.
 */
export function claimJob(claims: Int32Array, cell: number, token: number): boolean {
	return Atomics.compareExchange(claims, cell, token, 0) === token;
}

/**
 * Where a posted job waits to be claimed. The token is the post's and not the job's: a job
 * that was taken back can be posted to the same helper again, into the cell it left, before
 * the helper reaches the first message, which then must not run it.
 */
export interface JobClaim {
	readonly cell: number;
	readonly token: number;
}

/** What a thread posts to a worker. Timestamps are epoch milliseconds, comparable across threads. */
export interface RequestEnvelope {
	readonly identity: JobIdentity;
	readonly request: JobRequest;
	readonly postedAt: number;
	/** Decides who runs a job which any participant may run; see `claimJob`. */
	readonly claim?: JobClaim;
	/** Test-only delay before the worker starts the job, to perturb completion order. */
	readonly delayMs?: number;
	readonly shareFamilies?: true;
}

export interface ReplyEnvelope {
	readonly identity: JobIdentity;
	readonly reply: JobReply;
	readonly startedAt: number;
	readonly finishedAt: number;
	/** CPU the worker thread spent on the job, in microseconds. */
	readonly cpuUs: number;
}

/**
 * A helper's answer to its init message: it loaded the compiler and can take jobs.
 * Module startup alone does not make a helper ready; it echoes the identity it was
 * given, so the coordinator knows the thread it started is the one answering.
 */
export interface ReadyMessage {
	readonly ready: true;
	readonly participant: number;
	readonly threadId: number;
	readonly at: number;
}

/** A worker's totals, posted when the pool closes it. `postMs` includes serializing replies. */
export interface WorkerTotals {
	readonly totals: true;
	readonly threadId: number;
	readonly jobs: number;
	readonly cpuUs: number;
	readonly postMs: number;
}

/** A batch can change hands only inside the same module attempt. */
export interface BatchIdentity extends JobIdentity {
	readonly batch: number;
}

/** All participants see cancellation, the idle hint and the bounded transport reservations. */
export const FAMILY_CANCELLED = 0;
export const FAMILY_IDLE = 1;
export const FAMILY_KILL = 2;
export const FIRST_FAMILY_SLOT = 3;
export const FAMILY_SLOTS = 8;
/** Reserve up to 128 MiB across relayed inputs and outputs, below the native queue limits. */
export const FAMILY_WIRE_LIMIT = (128 * 2 ** 20) / FAMILY_SLOTS / 2;
export const FAMILY_CANCEL = -1;
export const FAMILY_TAKEN_BACK = -2;

export interface FamilyOffer {
	readonly familyOffer: BatchIdentity;
	readonly slot: number;
	readonly claim: Int32Array;
	readonly input: BatchInput;
	readonly costUs: number;
}

export interface FamilyAssignment {
	readonly familyBatch: BatchIdentity;
	readonly claim: Int32Array;
	readonly input: BatchInput;
	readonly delayMs?: number;
	readonly kill?: true;
}

export interface FamilyReply {
	readonly familyDone: BatchIdentity;
	readonly output?: BatchOutput;
	readonly families: number;
	readonly operations: number;
	readonly cpuUs: number;
	readonly codecMs: number;
	readonly startedAt: number;
	readonly finishedAt: number;
}
