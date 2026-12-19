import { analyzeModule, emitFamily } from "../compiler/compile.ts";
import type { AnalyzedModule, ImportFact, TargetOptions } from "../compiler/compile.ts";
import { isCompileError } from "../compiler/diagnostics.ts";
import { sha256, Store } from "../store/store.ts";
import type { FamilyOutput, JobReply, JobRequest, JobStats } from "./protocol.ts";

/**
 * Runs compile jobs for the modules a worker owns. The analyzed module, with its
 * lowered SSA, stays resident here between the outline and the emission of
 * families that waited for import facts, so the body never crosses threads.
 */
export class JobHandler {
	readonly #store: Store;
	readonly #threadId: number;
	readonly #resident = new Map<string, AnalyzedModule>();

	constructor(storeRoot: string, threadId: number) {
		this.#store = new Store(storeRoot);
		this.#threadId = threadId;
	}

	handle(request: JobRequest): JobReply {
		const stats: JobStats = {
			bodyOpens: 0,
			parses: 0,
			lowerings: 0,
			emissions: 0,
			blobWrites: 0,
			bytesWritten: 0,
			analyzeMs: 0,
			emitMs: 0,
		};
		try {
			const key = `${request.moduleId}@${request.digest}`;
			let module = this.#resident.get(key);
			if (request.type === "compile") {
				const started = performance.now();
				stats.bodyOpens++;
				if (sha256(request.source) !== request.digest) {
					throw new Error(
						`${request.moduleId}: source bytes do not match digest ${request.digest}`,
					);
				}
				module = analyzeModule(
					request.moduleId,
					request.role,
					new TextDecoder().decode(request.source),
				);
				stats.parses++;
				stats.lowerings += module.families.size;
				stats.analyzeMs = performance.now() - started;
				this.#resident.set(key, module);
			} else if (!module) {
				throw new Error(`${key} is not resident on thread ${this.#threadId}`);
			}

			const wanted =
				request.type === "compile" && request.want !== null
					? new Set(request.want)
					: null;
			const emitted: Array<FamilyOutput> = [];
			const pending: Array<string> = [];
			const started = performance.now();
			for (const family of module.outline.families) {
				if (request.type === "emit" && !(family.name in request.facts)) continue;
				if (wanted !== null && !wanted.has(family.name)) continue;
				const facts = family.consumes.length === 0 ? [] : request.facts[family.name];
				if (facts === undefined) {
					pending.push(family.name);
					continue;
				}
				emitted.push(this.#emit(module, family.name, facts, request.target, stats));
			}
			stats.emitMs = performance.now() - started;
			if (pending.length === 0) this.#resident.delete(key);
			return {
				ok: true,
				job: request.job,
				threadId: this.#threadId,
				...(request.type === "compile" ? { outline: module.outline } : {}),
				emitted,
				pending,
				stats,
			};
		} catch (error) {
			if (isCompileError(error)) {
				return {
					ok: false,
					job: request.job,
					threadId: this.#threadId,
					diagnostics: error.diagnostics,
				};
			}
			return {
				ok: false,
				job: request.job,
				threadId: this.#threadId,
				error: error instanceof Error ? (error.stack ?? error.message) : String(error),
			};
		}
	}

	#emit(
		module: AnalyzedModule,
		name: string,
		facts: ReadonlyArray<ImportFact>,
		target: TargetOptions,
		stats: JobStats,
	): FamilyOutput {
		const family = emitFamily(module, name, facts, target);
		stats.emissions++;
		const stored = this.#store.putBlob(family.object);
		if (stored.written) {
			stats.blobWrites++;
			stats.bytesWritten += family.object.length;
		}
		return {
			name,
			symbol: family.symbol,
			object: stored.digest,
			objectSize: family.object.length,
			text: sha256(family.text),
			textSize: family.text.length,
			relocations: family.relocations,
			worker: this.#threadId,
		};
	}
}
