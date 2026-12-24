import { readsGlobal, staticPropertyName, stripTypeSyntax } from "./syntax.ts";
import type { AnyNode, AstNode, Context, Rule } from "./types.ts";

// The names in `PRIMORDIAL_GLOBAL_BINDINGS` in `contracts/runtime/primordial-registry.ts`,
// copied so the plugin loads without the repository's contracts. The rule's tests derive
// their cases from that list.
const PRIMORDIAL_GLOBALS = new Set([
	"globalThis",
	"Object",
	"Function",
	"Array",
	"Error",
	"TypeError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"URIError",
	"EvalError",
	"AggregateError",
	"SuppressedError",
	"DisposableStack",
	"AsyncDisposableStack",
	"String",
	"Number",
	"Boolean",
	"Symbol",
	"BigInt",
	"Map",
	"Set",
	"WeakMap",
	"WeakSet",
	"WeakRef",
	"FinalizationRegistry",
	"ArrayBuffer",
	"SharedArrayBuffer",
	"Int8Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"Float16Array",
	"Float32Array",
	"Float64Array",
	"BigInt64Array",
	"BigUint64Array",
	"DataView",
	"parseInt",
	"parseFloat",
	"isNaN",
	"isFinite",
	"Math",
	"JSON",
	"Atomics",
	"Reflect",
	"Proxy",
	"Promise",
	"Date",
	"Iterator",
	"AsyncIterator",
	"decodeURI",
	"decodeURIComponent",
	"encodeURI",
	"encodeURIComponent",
	"escape",
	"unescape",
	"NaN",
	"Infinity",
	"undefined",
	"eval",
	"RegExp",
	"Temporal",
	"Intl",
	"ShadowRealm",
]);
const PRIMITIVE_GLOBALS = new Set(["NaN", "Infinity", "undefined"]);
// Node's stack trace hooks: the runtime gives them setters that accept assignment.
const ERROR_HOOKS = new Set(["Error.prepareStackTrace", "Error.stackTraceLimit"]);
// Names the runtime itself looks up on any object, which the lock keeps absent.
const PROTOCOL_NAMES = new Set(["then", "toJSON", "return", "throw"]);
const REFLECTED_MUTATORS = new Set([
	"Object.assign",
	"Object.defineProperty",
	"Object.defineProperties",
	"Object.setPrototypeOf",
	"Reflect.defineProperty",
	"Reflect.deleteProperty",
	"Reflect.set",
	"Reflect.setPrototypeOf",
]);
// The reflected mutators that name a global binding through their second argument.
const GLOBAL_KEY_MUTATORS = new Set([
	"Object.defineProperty",
	"Reflect.defineProperty",
	"Reflect.set",
	"Reflect.deleteProperty",
]);
const MUTATING_METHODS = new Set([
	"Array.prototype.copyWithin",
	"Array.prototype.fill",
	"Array.prototype.pop",
	"Array.prototype.push",
	"Array.prototype.reverse",
	"Array.prototype.shift",
	"Array.prototype.sort",
	"Array.prototype.splice",
	"Array.prototype.unshift",
	"Object.prototype.__defineGetter__",
	"Object.prototype.__defineSetter__",
]);

/**
 * A path from a primordial global, such as `Array.prototype`. An object holds locked
 * properties; a binding, such as `NaN` or `globalThis`, has none worth following.
 */
interface Primordial {
	display: string;
	kind: "binding" | "object";
	/** What the path holds in the process that lints, if it is a data property there. */
	value: unknown;
	/** The object that the last name of the path is a property of, unless a global. */
	owner?: Primordial;
	name: string;
}

function isObject(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

/** The value of an own data property. A getter such as `Map.prototype.size` may throw. */
function ownValue(object: unknown, name: string): unknown {
	return isObject(object)
		? Reflect.getOwnPropertyDescriptor(object, name)?.value
		: undefined;
}

function globalValue(name: string): unknown {
	// oxlint-disable-next-line maligator/no-dynamic-global-access -- Oxlint runs this in Node.
	return ownValue(globalThis, name);
}

/**
 * Whether the lock refuses to write `name` on `owner`: a built-in prototype takes no
 * property at all, any other built-in takes the names it neither has nor inherits.
 */
function refusesWrite(owner: Primordial, name: string): boolean {
	if (!isObject(owner.value)) return false;
	return owner.name === "prototype" || PROTOCOL_NAMES.has(name) || name in owner.value;
}

function refusesDelete(owner: Primordial, name: string): boolean {
	return (
		ERROR_HOOKS.has(`${owner.display}.${name}`) ||
		(isObject(owner.value) && Object.hasOwn(owner.value, name))
	);
}

/**
 * The primordial global `node` reads. Like the compiler, only an undeclared name
 * counts: a top-level `var` is a module or CommonJS wrapper local in every file
 * the CLI compiles, even where Oxlint scopes the file as a classic script.
 */
function globalName(context: Context, node: AnyNode): string | undefined {
	return node.type === "Identifier" &&
		PRIMORDIAL_GLOBALS.has(node.name) &&
		readsGlobal(context, node)
		? node.name
		: undefined;
}

function primordial(context: Context, node: AnyNode): Primordial | undefined {
	const expression = stripTypeSyntax(node);
	const name = globalName(context, expression);
	if (name !== undefined) {
		return {
			display: name,
			kind: name === "globalThis" || PRIMITIVE_GLOBALS.has(name) ? "binding" : "object",
			value: globalValue(name),
			name,
		};
	}
	if (expression.type !== "MemberExpression") return undefined;
	const property = staticPropertyName(expression);
	const object =
		property === undefined ? undefined : primordial(context, expression.object);
	if (property === undefined || object === undefined) return undefined;
	if (object.display === "globalThis") {
		return PRIMORDIAL_GLOBALS.has(property)
			? {
					display: `globalThis.${property}`,
					kind: PRIMITIVE_GLOBALS.has(property) ? "binding" : "object",
					value: globalValue(property),
					name: property,
				}
			: undefined;
	}
	return object.kind === "object"
		? {
				display: `${object.display}.${property}`,
				kind: "object",
				value: ownValue(object.value, property),
				owner: object,
				name: property,
			}
		: undefined;
}

function literalString(node: AnyNode | undefined): string | undefined {
	if (node === undefined) return undefined;
	const key = stripTypeSyntax(node);
	return key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
}

/** The names a reflected mutator writes, as far as its arguments spell them out. */
function writtenNames(call: AstNode<"CallExpression">, path: string): Array<string> {
	if (path !== "Object.assign" && path !== "Object.defineProperties") {
		const name = literalString(call.arguments[1]);
		return name === undefined ? [] : [name];
	}
	return call.arguments.slice(1).flatMap((argument) => {
		const source = stripTypeSyntax(argument);
		if (source.type !== "ObjectExpression") return [];
		return source.properties.flatMap((property) => {
			if (property.type !== "Property" || property.computed) return [];
			const name =
				property.key.type === "Identifier"
					? property.key.name
					: literalString(property.key);
			return name === undefined ? [] : [name];
		});
	});
}

/** The locked target a reflected mutator's arguments name. */
function reflectedTarget(
	context: Context,
	call: AstNode<"CallExpression">,
	path: string,
): string | undefined {
	const [argument] = call.arguments;
	if (argument === undefined || argument.type === "SpreadElement") return undefined;
	const target = primordial(context, argument);
	if (target === undefined) return undefined;
	const names = writtenNames(call, path);
	if (target.display === "globalThis") {
		const name = GLOBAL_KEY_MUTATORS.has(path)
			? names.find((candidate) => PRIMORDIAL_GLOBALS.has(candidate))
			: undefined;
		return name === undefined ? undefined : `globalThis.${name}`;
	}
	if (target.kind === "binding" || !isObject(target.value)) return undefined;
	if (path.endsWith(".setPrototypeOf")) return target.display;
	const deletes = path === "Reflect.deleteProperty";
	if (!deletes && target.name === "prototype") return target.display;
	const refuses = deletes ? refusesDelete : refusesWrite;
	const name = names.find((candidate) => refuses(target, candidate));
	return name === undefined ? undefined : `${target.display}.${name}`;
}

/**
 * The default build locks built-ins (`engine.primordials: "locked"`), so changing what
 * a built-in holds, or adding to a built-in prototype, throws "Cannot assign locked
 * primordial property" at run time, and the build does not warn. Other additions, such
 * as `Math.clamp`, work as in Node and are not reported. Which names a built-in holds
 * comes from the process that lints. Oxlint's `no-extend-native` covers `X.prototype`
 * writes only.
 */
export const noPrimordialMutation: Rule = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow changing built-in objects, which the default build locks",
		},
		messages: {
			locked:
				"`{{target}}` is locked in the default build, so this {{operation}} throws a TypeError. Export your own value from a module or wrap the built-in in a function.",
		},
	},
	createOnce(context) {
		function report(node: AnyNode, target: string, operation: string): void {
			context.report({ node, messageId: "locked", data: { target, operation } });
		}
		function reportAssignment(node: AnyNode, left: AnyNode): void {
			const target = primordial(context, left);
			if (target === undefined || ERROR_HOOKS.has(target.display)) return;
			if (target.owner === undefined || refusesWrite(target.owner, target.name))
				report(node, target.display, "assignment");
		}
		return {
			AssignmentExpression(assignment) {
				reportAssignment(assignment, assignment.left);
			},
			UpdateExpression(update) {
				reportAssignment(update, update.argument);
			},
			UnaryExpression(unary) {
				if (unary.operator !== "delete") return;
				const target = primordial(context, unary.argument);
				if (target === undefined) return;
				if (target.owner === undefined || refusesDelete(target.owner, target.name))
					report(unary, target.display, "delete");
			},
			CallExpression(call) {
				const callee = stripTypeSyntax(call.callee);
				const path = primordial(context, callee)?.display;
				if (path === undefined) return;
				if (REFLECTED_MUTATORS.has(path)) {
					const target = reflectedTarget(context, call, path);
					if (target !== undefined) report(call, target, `\`${path}\` call`);
				} else if (MUTATING_METHODS.has(path) && callee.type === "MemberExpression") {
					const target = primordial(context, callee.object);
					if (target?.kind === "object") report(call, target.display, `\`${path}\` call`);
				}
			},
		};
	},
};
