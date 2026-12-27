import type { DynamicSourcePolicy, SourceFiles } from "../dynamic-source.ts";
import { analyzeLoweredModule } from "../source.ts";
import type { AnalyzedModule } from "../source.ts";
import { rejectionError } from "./entries-diagnostics.ts";
import { fileGoal, parseModuleGoal } from "./module-goal.ts";
import type { SelectedModule } from "./module-goal.ts";
import { lowerCandidateModule } from "./module.ts";
import { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";

/** How much text the files can have together whose parses wait for their compilation. */
const WAITING_LENGTH = 2 ** 22;

interface WaitingFile extends SelectedModule {
	readonly text: string;
}

/**
 * The files that a running program loads. Without a `type` in its package only its syntax says
 * how to load a file, so that has to be parsed before it is compiled, which for a CommonJS file
 * is only when it runs. Its parse waits here for that.
 */
export class LoadedFiles implements SourceFiles {
	/** By path, the one that waits longest first. */
	readonly #waiting = new Map<string, WaitingFile>();
	#waitingLength = 0;

	/** Whether Node loads the file at `path`, whose package has this `type`, as CommonJS. */
	loadsCommonJS(path: string, type: unknown, read: () => string): boolean {
		const goal = fileGoal(path, type);
		return goal === "detect"
			? this.#parse(path, read()).format === "commonjs"
			: goal === "commonjs";
	}

	/** The JavaScript of a CommonJS file, for the search for the names that it exports. */
	javaScript(path: string, text: string): string {
		const { parsed } =
			this.#waitingFor(path, text) ?? this.#parse(path, text, "commonjs");
		return parsed instanceof Rejection ? text : (parsed.typeEdits?.render(text) ?? text);
	}

	/**
	 * Analyzes the file at `path`, or the module that a `data:` URL is. `id` names it after the
	 * source root of its image.
	 */
	analyze(
		id: string,
		path: string,
		text: string,
		policy: DynamicSourcePolicy,
		commonJS: boolean,
	): AnalyzedModule {
		const format = commonJS ? "commonjs" : "module";
		let parsed;
		// `module._compile` takes the text of a JSON file as well, which isn't parsed here.
		if (!commonJS || !path.endsWith(".json")) {
			let found = this.#waitingFor(path, text);
			// It can also compile a file as CommonJS that would load as a module.
			if (found?.format !== format) found = this.#parse(path, text, format);
			this.#drop(path);
			parsed = found.parsed;
		}
		if (parsed instanceof Rejection)
			throw rejectionError(parsed, { file: id, text, commonJS });
		return analyzeLoweredModule(
			lowerCandidateModule(
				id,
				"entry",
				text,
				{
					loaded: true,
					...(commonJS ? { commonJS: [] } : {}),
					...(policy.mutablePrimordials ? { mutablePrimordials: true } : {}),
				},
				{ parsed },
			),
		);
	}

	#waitingFor(path: string, text: string): WaitingFile | undefined {
		const found = this.#waiting.get(path);
		return found?.text === text ? found : undefined;
	}

	#parse(
		path: string,
		text: string,
		goal: Parameters<typeof parseModuleGoal>[2] = "detect",
	): WaitingFile {
		this.#drop(path);
		const file: WaitingFile = {
			...parseModuleGoal(path, text, goal, new NameTable(0), {
				runtimeImports: true,
				directEval: true,
			}),
			text,
		};
		this.#waiting.set(path, file);
		this.#waitingLength += text.length;
		for (const waiting of this.#waiting.keys()) {
			if (this.#waitingLength <= WAITING_LENGTH) break;
			this.#drop(waiting);
		}
		return file;
	}

	#drop(path: string): void {
		const file = this.#waiting.get(path);
		if (file === undefined) return;
		this.#waiting.delete(path);
		this.#waitingLength -= file.text.length;
	}
}
