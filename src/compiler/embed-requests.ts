import { ASSET_PRODUCER_MODES } from "../../contracts/platform/asset-producer-use.ts";
import type {
	EmbedProducerUse,
	ProducerCommand,
} from "../../contracts/platform/asset-producer-use.ts";
import type {
	EmbedProducer,
	EmbedRequest,
	EmbedWatchProducer,
} from "../asset-producers.ts";
import type { ImportRecord } from "./analyzed-module.ts";
import { CompileError } from "./diagnostics.ts";
import { locate } from "./lowered-declaration.ts";
import type { ModuleBinding } from "./module-names.ts";
import { lineStarts, spelledIn } from "./source-locations.ts";

export const EMBED_REQUEST_PREFIX = "maligator:embed?";
export const EMBED_MODULE_PREFIX = "maligator:embed:";

export type EmbedKind = "embedFile" | "embedDirectory";

/** Decoded literal facts for embed arguments only. Positions are offsets in the original text. */
export type EmbedLiteral = { readonly start: number } & (
	| { readonly kind: "string"; readonly value: string }
	| { readonly kind: "boolean"; readonly value: boolean }
	| { readonly kind: "strings"; readonly values: ReadonlyArray<string> }
	| { readonly kind: "object"; readonly properties: ReadonlyArray<EmbedProperty> }
	| { readonly kind: "other" }
);

export type EmbedProperty = { readonly start: number } & (
	| { readonly name: string; readonly value: EmbedLiteral }
	| { readonly name: undefined }
);

/** A committed call whose callee resolves to the corresponding asset import. */
export interface EmbedCall {
	readonly kind: EmbedKind;
	readonly start: number;
	readonly end: number;
	readonly optional: boolean;
	readonly arguments: ReadonlyArray<EmbedLiteral>;
}

export interface BoundEmbedRequest {
	readonly local: string;
	readonly origin: { readonly start: number; readonly end: number };
	readonly binding: Extract<ModuleBinding, { kind: "import" }>;
	readonly record: ImportRecord;
}

type Fail = (offset: number, message: string) => never;

/**
 * Binds asset imports in call source order. The record's location reproduces the
 * control's outline. The origin belongs to the actual call for lowering and diagnostics.
 * Validate calls in reference visitation order so the first rejected call is stable.
 */
export function bindEmbedRequests(
	file: string,
	source: string,
	calls: ReadonlyArray<EmbedCall>,
	lines?: Int32Array,
): Array<BoundEmbedRequest> {
	if (calls.length === 0) return [];
	const fail: Fail = (offset, message) => {
		const { line, column } = locate(lines ?? lineStarts(source), offset);
		throw new CompileError([{ file, line, column: column + 1, message }]);
	};
	const requests = calls.map((call) => ({ call, request: embedRequest(call, fail) }));
	requests.sort((left, right) => left.call.start - right.call.start);
	let prefix = "$_e";
	while (spelledIn(source, [prefix], undefined, "asset-name").size > 0) prefix += "_";
	// The control adds a line break and one semicolon before concatenating the imports.
	// An LF completes a trailing CR instead of adding another line.
	let line = (lines ?? lineStarts(source)).length + (source.endsWith("\r") ? 0 : 1);
	let column = 2;
	return requests.map(({ call, request }, index) => {
		const local = `${prefix}${index}`;
		const specifier = EMBED_REQUEST_PREFIX + JSON.stringify(request);
		const declaration = `import ${local} from `;
		const record: ImportRecord = {
			specifier,
			line,
			column: column + declaration.length,
			names: ["default"],
		};
		const quoted = JSON.stringify(specifier);
		const breaks = lineStarts(quoted);
		if (breaks.length === 1) column += declaration.length + quoted.length + 1;
		else {
			line += breaks.length - 1;
			column = quoted.length - breaks.at(-1)! + 2;
		}
		return {
			local,
			origin: { start: call.start, end: call.end },
			binding: { kind: "import", specifier, imported: "default" },
			record,
		};
	});
}

function embedRequest(call: EmbedCall, fail: Fail): EmbedRequest {
	const { kind, start } = call;
	if (call.optional) fail(start, `${kind} cannot be called optionally`);
	if (call.arguments.length > 2) fail(start, `${kind} takes at most two arguments`);
	const [argument, options] = call.arguments;
	if (argument?.kind !== "string")
		fail(start, `${kind} needs a string literal specifier, resolved like an import`);
	if (argument.value.length === 0) fail(start, `${kind} needs a non-empty specifier`);
	return {
		kind: kind === "embedFile" ? "file" : "directory",
		specifier: argument.value,
		...(options === undefined ? {} : literalOptions(options, kind, fail)),
	};
}

type PlainProperty = EmbedProperty & {
	readonly name: string;
	readonly value: EmbedLiteral;
};

function plainProperties(
	literal: EmbedLiteral,
	what: string,
	fail: Fail,
): ReadonlyArray<PlainProperty> {
	if (literal.kind !== "object") fail(literal.start, `${what} must be an object literal`);
	// The control validates all property shapes before it interprets any option value.
	const malformed = literal.properties.find((property) => property.name === undefined);
	if (malformed) fail(malformed.start, `${what} must have plain literal properties`);
	return literal.properties as ReadonlyArray<PlainProperty>;
}

export function embedPatternError(pattern: string): string | undefined {
	if (
		pattern.length === 0 ||
		pattern.includes("\\") ||
		pattern.includes("\0") ||
		pattern.startsWith("/") ||
		pattern
			.split("/")
			.some((segment) => segment === "" || segment === "." || segment === "..")
	)
		return `invalid pattern '${pattern}'`;
	return undefined;
}

function literalOptions(
	literal: EmbedLiteral,
	kind: EmbedKind,
	fail: Fail,
): Omit<EmbedRequest, "kind" | "specifier"> {
	const allowed =
		kind === "embedFile"
			? ["build", "watch", "use"]
			: ["include", "exclude", "dot", "build", "watch", "use"];
	const options: {
		include?: ReadonlyArray<string>;
		exclude?: ReadonlyArray<string>;
		dot?: true;
		build?: EmbedProducer;
		watch?: EmbedWatchProducer;
		use?: EmbedProducerUse;
	} = {};
	let useStart = literal.start;
	for (const { name, value, start } of plainProperties(
		literal,
		`${kind} options`,
		fail,
	)) {
		if (!allowed.includes(name))
			fail(start, `unknown ${kind} option '${name}' (allowed: ${allowed.join(", ")})`);
		if (name === "include" || name === "exclude") {
			if (value.kind !== "strings")
				fail(value.start, `${kind} option '${name}' must be an array of string literals`);
			const patterns = value.values;
			if (name === "include" && patterns.length === 0)
				fail(value.start, `${kind} option 'include' needs at least one pattern`);
			for (const pattern of patterns) {
				const error = embedPatternError(pattern);
				if (error !== undefined) fail(value.start, `${kind} option '${name}': ${error}`);
			}
			if (name === "exclude" && patterns.length === 0) continue;
			options[name] = patterns;
		} else if (name === "dot") {
			if (value.kind !== "boolean")
				fail(value.start, `${kind} option 'dot' must be a boolean literal`);
			// oxlint-disable-next-line maligator/monomorphic-objects -- Absent options must stay absent in the request.
			if (value.value) options.dot = true;
		} else if (name === "build" || name === "watch") {
			options[name] = producerOptions(value, `${kind} option '${name}'`, name, fail);
		} else {
			useStart = value.start;
			// oxlint-disable-next-line maligator/monomorphic-objects -- Absent options must stay absent in the request.
			options.use = useOptions(value, kind, fail);
		}
	}
	for (const [command, choice] of Object.entries(options.use ?? {}))
		if (choice !== "existing" && options[choice] === undefined)
			fail(
				useStart,
				`${kind} option 'use.${command}' selects '${choice}', which the declaration does not define`,
			);
	return options;
}

function producerOptions(
	literal: EmbedLiteral,
	what: string,
	kind: "build" | "watch",
	fail: Fail,
): EmbedWatchProducer {
	let command: ReadonlyArray<string> | undefined;
	let cwd: string | undefined;
	let url: string | undefined;
	for (const { name, value, start } of plainProperties(literal, what, fail)) {
		if (name === "command") {
			if (value.kind !== "strings" || value.values.length === 0 || value.values[0] === "")
				fail(value.start, `${what}.command must be a non-empty array of string literals`);
			command = value.values;
		} else if (name === "cwd") {
			if (value.kind !== "string" || value.value.length === 0)
				fail(value.start, `${what}.cwd must be a non-empty string literal`);
			cwd = value.value;
		} else if (name === "url" && kind === "watch") {
			if (value.kind !== "string" || !/^https?:\/\/[^/]/.test(value.value))
				fail(value.start, `${what}.url must be an http or https URL literal`);
			url = value.value;
		} else {
			fail(
				start,
				`unknown ${what} property '${name}' (allowed: command, cwd${kind === "watch" ? ", url" : ""})`,
			);
		}
	}
	if (command === undefined) fail(literal.start, `${what} needs a command`);
	return {
		command,
		...(cwd === undefined ? {} : { cwd }),
		...(url === undefined ? {} : { url }),
	};
}

function useOptions(
	literal: EmbedLiteral,
	kind: EmbedKind,
	fail: Fail,
): EmbedProducerUse {
	const use: EmbedProducerUse = {};
	for (const { name, value, start } of plainProperties(
		literal,
		`${kind} option 'use'`,
		fail,
	)) {
		if (!Object.hasOwn(ASSET_PRODUCER_MODES, name))
			fail(
				start,
				`unknown ${kind} option 'use.${name}' (allowed: ${Object.keys(ASSET_PRODUCER_MODES).join(", ")})`,
			);
		const choice = value.kind === "string" ? value.value : undefined;
		const choices: ReadonlyArray<string> = ASSET_PRODUCER_MODES[name as ProducerCommand];
		if (!choices.some((mode) => mode === choice))
			fail(
				value.start,
				`${kind} option 'use.${name}' must be ${choices.map((entry) => `"${entry}"`).join(", ")}`,
			);
		Object.assign(use, { [name]: choice });
	}
	return use;
}
