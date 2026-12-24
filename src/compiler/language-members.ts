import { forEachValueOperand, GlobalRead, Op } from "./ir.ts";
import type { FamilyIr, OperandSlot } from "./ir.ts";
import { literalLocales } from "./literal-locales.ts";
import {
	affectsInstallers,
	CONSOLE_JSON_FORMAT,
	GLOBAL_OBJECT,
	HTTP_SOCKETS,
	languageMemberInstallers,
	PERFORMANCE_ENTRIES,
	PROCESS_COMPUTED,
} from "./member-installers.ts";
import type { LanguageMember } from "./member-installers.ts";
import { HOST_IMPORTS, NODE_HOST_NAMESPACE } from "./node-host.ts";
import { RUNTIME } from "./runtime-operations.ts";

/** Preserve engine reachability after optimization, including members obtained as values. */
export function languageMembers(ir: FamilyIr): ReadonlyArray<LanguageMember> {
	const members = new Set<LanguageMember>();
	const conditional = new Map<number, string>();
	const intl = new Set<number>();
	const processes = new Set<number>();
	const consoles = new Set<number>();
	const performances = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		let name: LanguageMember | undefined;
		if (readsGlobal(ir, index, "Intl")) intl.add(index);
		if (isProcess(ir, index)) processes.add(index);
		if (readsGlobal(ir, index, "console")) consoles.add(index);
		if (readsGlobal(ir, index, "performance")) performances.add(index);
		if (op === Op.GetNamed || op === Op.SetNamed) name = ir.names[b]!;
		else if (op === Op.GetElement || op === Op.SetElement) name = keyName(ir, b);
		else if (op === Op.Global && ir.names[a] === "Reflect" && b !== GlobalRead.typeof)
			name = "Reflect";
		else if (op === Op.Runtime) {
			const helper = RUNTIME[a]?.name;
			if (helper === "superGet" || helper === "superSet" || helper === "deleteProperty")
				name = keyName(ir, ir.operands[b + 1]!);
		}
		if (name === undefined || !affectsInstallers(name)) continue;
		if (
			(op === Op.GetNamed || op === Op.GetElement) &&
			(name === "replace" || name === "replaceAll" || name === "split")
		)
			conditional.set(index, name);
		else members.add(name);
	}
	// The string fast path can do without RegExp only when all uses of the
	// method are direct calls with a primitive first argument.
	if (conditional.size > 0) {
		for (let index = 0; index < ir.length && conditional.size > 0; index++) {
			forEachValueOperand(ir, index, (value, slot) => {
				const name = conditional.get(value);
				if (name === undefined) return;
				if (slot === "a" && ir.op[index] === Op.CallMethod) {
					const first = ir.operands[ir.b[index]! + 1];
					if (ir.c[index] === 1 || (first !== undefined && primitive(ir.op[first]!)))
						return;
				}
				members.add(name);
				conditional.delete(value);
			});
		}
	}
	for (const name of namespaceReads(ir, intl))
		if (name === null) members.add("Intl.*");
		else if (languageMemberInstallers(`Intl.${name}`).length > 0)
			members.add(`Intl.${name}`);
	// Named reads of `process` were recorded above.
	if (namespaceReads(ir, processes, true).has(null)) members.add(PROCESS_COMPUTED);
	for (const name of namespaceReads(ir, performances, true))
		if (name === null || !PERFORMANCE_CLOCK.has(name)) members.add(PERFORMANCE_ENTRIES);
	if (consoles.size > 0 && mayFormatJson(ir, consoles)) members.add(CONSOLE_JSON_FORMAT);
	for (const locale of literalLocales(ir)) members.add(locale);
	if (mayUseHttpSockets(ir)) members.add(HTTP_SOCKETS);
	return [...members];
}

/** The events that hand an HTTP connection to their listener. */
const HTTP_SOCKET_EVENTS = new Set(["upgrade", "connect"]);

/** Members of a response or a server that only matter outside HTTP's own connections. */
const HTTP_SOCKET_MEMBERS = new Set([
	"addTrailers",
	"assignSocket",
	"detachSocket",
	"shouldUpgradeCallback",
]);

/** The classes a program can make a response of without a connection. */
const HTTP_MESSAGES = new Set(["OutgoingMessage", "ServerResponse"]);

/**
 * Whether a body names something that may need a connection outside HTTP. A listener's event
 * counts wherever its name appears as a string or a key, since a map of listeners reaches
 * `on` through a variable. Frameworks inherit from a message class's prototype, which makes
 * no message.
 */
function mayUseHttpSockets(ir: FamilyIr): boolean {
	const messages = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		if (op === Op.String && HTTP_SOCKET_EVENTS.has(ir.names[a]!)) return true;
		if (op === Op.GetNamed || op === Op.SetNamed || op === Op.SetNamedSloppy) {
			const name = ir.names[ir.b[index]!]!;
			if (HTTP_SOCKET_MEMBERS.has(name)) return true;
			if (op === Op.GetNamed && HTTP_MESSAGES.has(name)) messages.add(index);
		}
		if (
			op === Op.Object &&
			ir.literals[a]!.some(
				({ name }) => HTTP_SOCKET_EVENTS.has(name) || HTTP_SOCKET_MEMBERS.has(name),
			)
		)
			return true;
		const imported = hostImport(ir, index);
		if (imported?.specifier === "node:http" && HTTP_MESSAGES.has(imported.imported))
			messages.add(index);
	}
	if (messages.size === 0) return false;
	const reads = namespaceReads(ir, messages);
	return reads.size > 1 || (reads.size === 1 && !reads.has("prototype"));
}

/**
 * The globals a body reads or writes as members of the global object. Null stands for all
 * of them, as in `namespaceReads`.
 */
export function globalObjectMembers(ir: FamilyIr): ReadonlySet<string | null> {
	const objects = new Set<number>();
	for (let index = 0; index < ir.length; index++)
		if (isGlobalObject(ir, index)) objects.add(index);
	const names = namespaceReads(ir, objects);
	// `globalThis.global` is the same object again, which nothing follows further.
	return names.has("global") || names.has(GLOBAL_OBJECT) ? new Set([null]) : names;
}

function isGlobalObject(ir: FamilyIr, index: number): boolean {
	if (ir.op[index] !== Op.Global || ir.b[index] === GlobalRead.typeof) return false;
	const name = ir.names[ir.a[index]!];
	return name === GLOBAL_OBJECT || name === "global";
}

/** Whether an instruction reads the global `name`, by itself or as a member of the global object. */
function readsGlobal(ir: FamilyIr, index: number, name: string): boolean {
	const op = ir.op[index]!;
	const a = ir.a[index]!;
	const b = ir.b[index]!;
	if (op === Op.Global) return ir.names[a] === name && b !== GlobalRead.typeof;
	if (op === Op.GetNamed) return ir.names[b] === name && isGlobalObject(ir, a);
	return op === Op.GetElement && isGlobalObject(ir, a) && keyName(ir, b) === name;
}

/**
 * Whether an instruction produces `process`: the global, an import of `node:process`, or
 * a loader's result, which is any call whose only argument is a literal with its name.
 */
function isProcess(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	const b = ir.b[index]!;
	if (readsGlobal(ir, index, "process")) return true;
	if (op === Op.CallValue || op === Op.CallMethod) {
		const receivers = op === Op.CallMethod ? 1 : 0;
		if (ir.c[index] !== receivers + 1) return false;
		const name = keyName(ir, ir.operands[b + receivers]!);
		return name === "process" || name === "node:process";
	}
	const read = hostImport(ir, index);
	return (
		read?.specifier === "node:process" &&
		(read.imported === "default" || read.imported === NODE_HOST_NAMESPACE)
	);
}

/** The host export an instruction reads. */
function hostImport(ir: FamilyIr, index: number) {
	if (ir.op[index] !== Op.Runtime || RUNTIME[ir.a[index]!]?.name !== "hostRead")
		return undefined;
	return HOST_IMPORTS[ir.constants[ir.a[ir.operands[ir.b[index]!]!]!]!]!;
}

/**
 * The properties read or written on a namespace object. Null stands for any key: a
 * computed one, or whatever the code that receives the object as a value asks for.
 */
function namespaceReads(
	ir: FamilyIr,
	namespaces: ReadonlySet<number>,
	methodsIgnoreReceiver = false,
): ReadonlySet<string | null> {
	const names = new Set<string | null>();
	if (namespaces.size === 0) return names;
	for (let index = 0; index < ir.length; index++)
		forEachValueOperand(ir, index, (value, slot) => {
			if (!namespaces.has(value)) return;
			const op = ir.op[index]!;
			if (
				slot === "a" &&
				(op === Op.GetNamed || op === Op.SetNamed || op === Op.SetNamedSloppy)
			)
				names.add(ir.names[ir.b[index]!]!);
			else if (
				slot === "a" &&
				(op === Op.GetElement || op === Op.SetElement || op === Op.SetElementSloppy)
			) {
				const name = keyName(ir, ir.b[index]!);
				if (name !== undefined) names.add(name);
			} else if (
				!methodsIgnoreReceiver ||
				op !== Op.CallMethod ||
				!isReceiver(ir, index, slot)
			)
				names.add(null);
		});
	return names;
}

/**
 * Whether a use of `console` can format an argument with `%j`. Only calls of its
 * methods are followed; a console or method that goes anywhere else counts as a use.
 */
function mayFormatJson(ir: FamilyIr, consoles: ReadonlySet<number>): boolean {
	const methods = new Set<number>();
	let formats = false;
	for (let index = 0; index < ir.length && !formats; index++)
		forEachValueOperand(ir, index, (value, slot) => {
			if (!consoles.has(value)) return;
			if (slot === "a" && ir.op[index] === Op.GetNamed) methods.add(index);
			// The receiver of a method call, whose callee is checked below.
			else if (ir.op[index] !== Op.CallMethod || !isReceiver(ir, index, slot))
				formats = true;
		});
	for (let index = 0; index < ir.length && !formats; index++)
		forEachValueOperand(ir, index, (value, slot) => {
			if (!methods.has(value)) return;
			formats =
				slot !== "a" ||
				ir.op[index] !== Op.CallMethod ||
				callFormatsJson(ir, value, index);
		});
	return formats;
}

function isReceiver(ir: FamilyIr, call: number, slot: OperandSlot): boolean {
	return typeof slot === "object" && slot.list === ir.b[call]!;
}

function callFormatsJson(ir: FamilyIr, method: number, call: number): boolean {
	// The operand list starts with the receiver. A lone argument prints as it is.
	if (ir.c[call]! <= 2) return false;
	if (!FORMAT_FIRST.has(ir.names[ir.b[method]!]!)) return true;
	const format = ir.operands[ir.b[call]! + 1]!;
	return ir.op[format] === Op.String
		? ir.names[ir.a[format]!]!.includes("%j")
		: !primitive(ir.op[format]!);
}

/** What `performance` has without the 0.4 MB of node:perf_hooks. */
const PERFORMANCE_CLOCK: ReadonlySet<string> = new Set(["now", "timeOrigin"]);

/** Console methods that take the format string as their first argument. */
const FORMAT_FIRST = new Set(["debug", "error", "info", "log", "warn"]);

function primitive(op: number): boolean {
	return (
		op === Op.String ||
		op === Op.Number ||
		op === Op.Boolean ||
		op === Op.Undefined ||
		op === Op.Null
	);
}

function keyName(ir: FamilyIr, key: number): LanguageMember | undefined {
	const op = ir.op[key]!;
	if (op === Op.String) return ir.names[ir.a[key]!]!;
	return primitive(op) ? undefined : null;
}
