import type { DefinitionHost, ResolvedBuildConfig } from "./build-config.ts";
import { FfiInputs } from "./ffi/inputs.ts";

/** Loads the project's config, which runs one that computes its value. */
export type ConfigLoader = (
	watched: Pick<DefinitionHost, "observe" | "signal">,
) => Promise<ResolvedBuildConfig>;

/**
 * The project's config, loaded once and again only when a file it is computed from
 * changes, whether loading it worked or not. A config may have effects, so an edit of
 * the application, or a build tried again, never runs it.
 */
export class ObservedConfig {
	readonly #load: ConfigLoader;
	readonly #signal: AbortSignal | undefined;
	#config: Promise<ResolvedBuildConfig> | undefined;
	#inputs = new FfiInputs();
	#files: ReadonlyArray<string> = [];
	/** Edited while the config was loading, so what it was computed from is gone. */
	#stale: string | undefined;

	constructor(load: ConfigLoader, signal?: AbortSignal) {
		this.#load = load;
		this.#signal = signal;
	}

	get files(): ReadonlyArray<string> {
		return this.#files;
	}

	changedInputs(): Array<string> {
		const changed = this.#stale ?? this.#inputs.changed();
		return changed === undefined ? [] : [changed];
	}

	/** The same promise until an input changes. */
	current(): Promise<ResolvedBuildConfig> {
		if (this.#config !== undefined && this.changedInputs().length === 0)
			return this.#config;
		const inputs = (this.#inputs = new FfiInputs());
		this.#files = [];
		this.#stale = undefined;
		const config = this.#load({
			...(this.#signal === undefined ? {} : { signal: this.#signal }),
			observe: (observed) => {
				this.#files = observed.map((file) => file.path);
				inputs.observe(this.#files);
				this.#stale = observed.find(
					({ path: file, digest }) => inputs.digest(file) !== digest,
				)?.path;
			},
		});
		this.#config = config;
		config.catch(() => {
			// Nothing would load it again after a failure from before it read a file.
			if (this.#config === config && this.#files.length === 0) this.#config = undefined;
		});
		return config;
	}
}
