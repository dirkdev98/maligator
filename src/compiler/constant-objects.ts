import type { ModuleOutline } from "./analyzed-module.ts";
import { importOf, Root } from "./calls.ts";
import { resolveExport } from "./exports.ts";
import type { ExportScope } from "./exports.ts";
import type { ConstantExpression } from "./facts.ts";
import type { ProgramWork } from "./program-work.ts";
import { slotPlace } from "./value-flow.ts";
import type { Use, Uses } from "./value-flow.ts";

/**
 * Objects that hold constants, such as `const Kind = { word: 0, space: 1 }`. A read of
 * `Kind.word` is the constant itself as long as nothing in the program can change the
 * object, which this decides from what `describeFlow` recorded about every use of it.
 *
 * Each module tells by itself what its own code may change, so an answer about an object
 * joins what separate modules say, and an edit only asks the modules it touched again.
 */

/** The object literal of plain data properties that a module-level name always stands for. */
export interface ConstantObject {
	readonly name: string;
	readonly slot: number;
	/** Whether no code of the program runs in its module before the object is made. */
	readonly early: boolean;
	/** `Object.freeze` gets the literal before anything else can. */
	readonly frozen?: true;
	/**
	 * Whether the runtime keeps it in a table, as it does any object with an array index for a
	 * key. That says whether the values are still those of the literal.
	 */
	readonly table?: true;
	/** Whether code can find `undefined` in its place, as before the declaration of a `var`. */
	readonly late?: true;
	/** The properties whose initializers can be constants. */
	readonly fields: ReadonlyArray<readonly [name: string, value: ConstantExpression]>;
}

/** The properties a family reads by name of what one binding holds. */
export interface MemberReads {
	/** Null for a cell of the same module. */
	readonly specifier: string | null;
	readonly name: string;
	readonly fields: ReadonlyArray<string>;
}

/** The name that stands for every object a module exports. */
export const EVERY_OBJECT = "*";

/**
 * The names under which an object can have a function that the language calls with the
 * object as `this`. One that defines any of them is never taken for a constant object, so
 * a conversion of it only runs what `Object.prototype` holds.
 */
export const CALLED_WITH_OBJECT: ReadonlySet<string> = new Set([
	"hasOwnProperty",
	"isPrototypeOf",
	"propertyIsEnumerable",
	"toJSON",
	"toLocaleString",
	"toString",
	"valueOf",
]);

/** Whether a use can neither change a constant object nor hand it to code that might. */
function onlyLooks(use: Use, own: string | undefined): boolean {
	switch (use[0]) {
		// An object literal isn't a function, so a call of it throws.
		case "call":
		case ".":
		case "[":
			return true;
		case "(":
			return CALLED_WITH_OBJECT.has(use[1]);
		case ">":
			return use[1] === own;
		default:
			return false;
	}
}

function leavesAlone(uses: Uses, own?: string): boolean {
	return uses !== 0 && uses.every((use) => onlyLooks(use, own));
}

const ownChanges = new WeakMap<ModuleOutline, ReadonlySet<string>>();

/** The constant objects of a module that its own code may change, or lets out. */
export function changesOwn(
	outline: ModuleOutline,
	work?: ProgramWork,
): ReadonlySet<string> {
	let changed = ownChanges.get(outline);
	if (changed === undefined) {
		const found = new Set<string>();
		const bySlot = new Map(
			outline.objects?.map(({ slot, name }) => [slotPlace(slot), name]) ?? [],
		);
		work?.indexed(bySlot.size > 0 ? outline.families.length : 0);
		if (bySlot.size > 0)
			for (const { flow } of outline.families)
				for (const [place, uses] of Object.entries(flow?.reads ?? {})) {
					const name = bySlot.get(place);
					if (name !== undefined && !leavesAlone(uses, place)) found.add(name);
				}
		ownChanges.set(outline, (changed = found));
	}
	return changed;
}

/**
 * The constant objects of other modules that a module may change or let out: per module
 * their names, or `EVERY_OBJECT` where it gets hold of a whole module.
 */
export function changesImported(
	scope: Pick<ExportScope, "exportsOf" | "resolve" | "read" | "work">,
	outline: ModuleOutline,
): ReadonlyMap<string, ReadonlySet<string>> {
	const changed = new Map<string, Set<string>>();
	const add = (module: string, name: string) => {
		const names = changed.get(module);
		if (names === undefined) changed.set(module, new Set([name]));
		else names.add(name);
	};
	const letsOut = (specifier: string, importer = outline.id) => {
		const target = scope.resolve(importer, specifier);
		if (target === undefined) return;
		const reached = new Set([target]);
		for (const module of reached) {
			add(module, EVERY_OBJECT);
			for (const { interface: entry } of scope.exportsOf(module) ?? []) {
				if (
					entry.kind !== "star" &&
					entry.kind !== "reexport" &&
					entry.kind !== "namespace"
				)
					continue;
				const next = scope.resolve(module, entry.specifier);
				if (next !== undefined) reached.add(next);
			}
		}
	};
	const letsOutBinding = (specifier: string, name: string) => {
		const target = scope.resolve(outline.id, specifier);
		const found = target === undefined ? undefined : resolveExport(scope, target, name);
		if (found === undefined || found === "ambiguous") return;
		if (found.interface.kind === "state") {
			if (found.interface.object) add(found.module, found.name);
		} else if (found.interface.kind === "namespace") letsOut(specifier);
	};
	const evaluates = outline.families.some(({ calls }) => calls?.evaluates === true);
	for (const { specifier, dynamic, phase, require, resolveOnly } of outline.imports)
		if (
			!resolveOnly &&
			(evaluates || dynamic || phase !== undefined || require !== undefined)
		)
			letsOut(specifier);
	for (const { interface: entry } of outline.exports)
		if (entry.kind === "namespace") letsOut(entry.specifier);
	for (const { flow } of outline.families)
		for (const [place, uses] of Object.entries(flow?.reads ?? {})) {
			if (place.startsWith(Root.import)) {
				if (leavesAlone(uses)) continue;
				const [name, specifier] = importOf(place);
				letsOutBinding(specifier, name);
			} else if (place.startsWith(Root.namespace)) {
				const specifier = place.slice(1);
				if (uses === 0 || uses.some(([kind]) => kind !== ".")) letsOut(specifier);
				else
					for (const use of uses)
						if (use[0] === "." && !leavesAlone(use[2])) letsOutBinding(specifier, use[1]);
			}
		}
	return changed;
}

/** What the modules of a program may change of each other's constant objects. */
export class ObjectChanges {
	readonly #byModule = new Map<string, ReadonlyMap<string, ReadonlySet<string>>>();

	/** Takes in what a module may change, in the place of what it did before. */
	set(id: string, changed: ReadonlyMap<string, ReadonlySet<string>>): void {
		if (changed.size === 0) this.#byModule.delete(id);
		else this.#byModule.set(id, changed);
	}

	/** Whether one of them may change an object of `module`. */
	includes(module: string, name: string): boolean {
		for (const changed of this.#byModule.values()) {
			const names = changed.get(module);
			if (names?.has(name) || names?.has(EVERY_OBJECT)) return true;
		}
		return false;
	}
}
