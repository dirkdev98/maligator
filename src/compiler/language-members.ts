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
import { runtime } from "./runtime-operations.ts";
import type { DescribedFlow } from "./value-flow.ts";

/** A member and the operation that first uses it. */
export interface MemberUse {
	readonly name: LanguageMember;
	readonly index: number;
	readonly why?: string;
}

const HOST_READ = runtime("hostRead");
/** The runtime operations that take the key of a member as their second operand. */
const KEYED_OPERATIONS: ReadonlySet<number> = new Set([
	runtime("deleteProperty"),
	runtime("superGet"),
	runtime("superSet"),
]);

/** The operations that can use a member, which are few among those of a function. */
const MEMBER_OPERATIONS = new Uint8Array(256);
for (const op of [
	Op.Global,
	Op.GetNamed,
	Op.SetNamed,
	Op.GetElement,
	Op.SetElement,
	Op.CallValue,
	Op.CallMethod,
	Op.Runtime,
])
	MEMBER_OPERATIONS[op] = 1;

/**
 * Preserve engine reachability after optimization, including members obtained as values.
 * `intl` lists what the body reads of `Intl`, and `methods` the locale methods that it can
 * call by a computed name.
 */
export function languageMembers(
	ir: FamilyIr,
	{ intl, methods }: Pick<DescribedFlow, "intl" | "methods">,
): ReadonlyArray<MemberUse> {
	const members = new Map<LanguageMember, MemberUse>();
	const use = (name: LanguageMember, index: number, why?: string) => {
		if (!members.has(name))
			members.set(name, { name, index, ...(why === undefined ? {} : { why }) });
	};
	const conditional = new Map<number, string>();
	const processes = new Set<number>();
	const consoles = new Set<number>();
	const performances = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (MEMBER_OPERATIONS[op] === 0) continue;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		let name: LanguageMember | undefined;
		const global = globalRead(ir, index);
		if (global === "process" || loadsProcess(ir, index)) processes.add(index);
		else if (global === "console") consoles.add(index);
		else if (global === "performance") performances.add(index);
		if (op === Op.GetNamed || op === Op.SetNamed) name = ir.names[b]!;
		else if (op === Op.GetElement || op === Op.SetElement) name = keyName(ir, b);
		else if (op === Op.Global && ir.names[a] === "Reflect" && b !== GlobalRead.typeof)
			name = "Reflect";
		else if (op === Op.Runtime && KEYED_OPERATIONS.has(a))
			name = keyName(ir, ir.operands[b + 1]!);
		if (name === undefined || !affectsInstallers(name)) continue;
		if (
			(op === Op.GetNamed || op === Op.GetElement) &&
			(name === "replace" || name === "replaceAll" || name === "split")
		)
			conditional.set(index, name);
		else use(name, index);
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
				use(name, value);
				conditional.delete(value);
			});
		}
	}
	for (const { name, index, why } of methods) use(name, index, why);
	for (const { name, index, why } of intl)
		if (name === null) use("Intl.*", index, why);
		else if (languageMemberInstallers(`Intl.${name}`).length > 0)
			use(`Intl.${name}`, index);
	// Named reads of `process` were recorded above.
	const computed = namespaceReads(ir, processes).get(null);
	if (computed !== undefined) use(PROCESS_COMPUTED, computed);
	for (const [name, index] of namespaceReads(ir, performances))
		if (name === null || !PERFORMANCE_CLOCK.has(name)) use(PERFORMANCE_ENTRIES, index);
	const formats = consoles.size > 0 ? formattedCall(ir, consoles) : undefined;
	if (formats !== undefined) use(CONSOLE_JSON_FORMAT, formats);
	for (const { name, index } of literalLocales(ir)) use(name, index);
	const connection = httpSocketsUse(ir);
	if (connection !== undefined) use(HTTP_SOCKETS, connection);
	return [...members.values()];
}

/** The events that hand an HTTP connection to their listener. */
const HTTP_SOCKET_EVENTS = new Set(["upgrade", "connect"]);

/** Members of HTTP and its objects that only matter outside HTTP's own connections. */
const HTTP_SOCKET_MEMBERS = new Set([
	"addTrailers",
	"assignSocket",
	"detachSocket",
	"shouldUpgradeCallback",
	"websocketMask",
	"websocketUnmask",
]);

/** The classes a program can make a response of without a connection. */
const HTTP_MESSAGES = new Set(["OutgoingMessage", "ServerResponse"]);

/** What the names of a module's exports can select, as the keys of its namespace object. */
export function exportedMembers(
	exports: ReadonlyArray<{ readonly name: string }>,
): ReadonlyArray<LanguageMember> {
	return exports.some(({ name }) => HTTP_SOCKET_EVENTS.has(name)) ? [HTTP_SOCKETS] : [];
}

/**
 * The first use of something that may need a connection outside HTTP. A listener's event
 * counts wherever its name appears as a string or as the key of something stored, since a
 * map of listeners reaches `on` through a variable. Frameworks inherit from a message
 * class's prototype, which makes no message.
 */
function httpSocketsUse(ir: FamilyIr): number | undefined {
	const messages = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		if (op === Op.String && HTTP_SOCKET_EVENTS.has(ir.names[a]!)) return index;
		if (op === Op.GetNamed || op === Op.SetNamed || op === Op.SetNamedSloppy) {
			const name = ir.names[ir.b[index]!]!;
			if (HTTP_SOCKET_MEMBERS.has(name)) return index;
			if (op !== Op.GetNamed && HTTP_SOCKET_EVENTS.has(name)) return index;
			if (op === Op.GetNamed && HTTP_MESSAGES.has(name)) messages.add(index);
		}
		if (
			op === Op.Object &&
			ir.literals[a]!.some(
				({ name }) => HTTP_SOCKET_EVENTS.has(name) || HTTP_SOCKET_MEMBERS.has(name),
			)
		)
			return index;
		const imported = hostImport(ir, index);
		if (imported?.specifier === "node:http") {
			if (HTTP_SOCKET_MEMBERS.has(imported.imported)) return index;
			if (HTTP_MESSAGES.has(imported.imported)) messages.add(index);
		}
	}
	for (const [name, index] of namespaceReads(ir, messages))
		if (name !== "prototype") return index;
	return undefined;
}

function isGlobalObject(ir: FamilyIr, index: number): boolean {
	if (ir.op[index] !== Op.Global || ir.b[index] === GlobalRead.typeof) return false;
	const name = ir.names[ir.a[index]!];
	return name === GLOBAL_OBJECT || name === "global";
}

/** The global that an instruction reads, by itself or as a member of the global object. */
function globalRead(ir: FamilyIr, index: number): LanguageMember | undefined {
	const op = ir.op[index]!;
	const a = ir.a[index]!;
	const b = ir.b[index]!;
	if (op === Op.Global) return b === GlobalRead.typeof ? undefined : ir.names[a]!;
	if (op === Op.GetNamed) return isGlobalObject(ir, a) ? ir.names[b]! : undefined;
	return op === Op.GetElement && isGlobalObject(ir, a) ? keyName(ir, b) : undefined;
}

/**
 * Whether an instruction gets `process` from a module: an import of `node:process`, or a
 * loader's result, which is any call whose only argument is a literal with its name.
 */
function loadsProcess(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	const b = ir.b[index]!;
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
	if (ir.op[index] !== Op.Runtime || ir.a[index] !== HOST_READ) return undefined;
	return HOST_IMPORTS[ir.constants[ir.a[ir.operands[ir.b[index]!]!]!]!]!;
}

/**
 * The properties read or written on a namespace object, with the first operation that does.
 * Null stands for any key: a computed one, or whatever the code that receives the object as
 * a value asks for. The object's own methods ignore their receiver.
 */
function namespaceReads(
	ir: FamilyIr,
	namespaces: ReadonlySet<number>,
): ReadonlyMap<string | null, number> {
	const names = new Map<string | null, number>();
	if (namespaces.size === 0) return names;
	for (let index = 0; index < ir.length; index++) {
		const read = (name: string | null) => {
			if (!names.has(name)) names.set(name, index);
		};
		forEachValueOperand(ir, index, (value, slot) => {
			if (!namespaces.has(value)) return;
			const op = ir.op[index]!;
			if (
				slot === "a" &&
				(op === Op.GetNamed || op === Op.SetNamed || op === Op.SetNamedSloppy)
			)
				read(ir.names[ir.b[index]!]!);
			else if (
				slot === "a" &&
				(op === Op.GetElement || op === Op.SetElement || op === Op.SetElementSloppy)
			) {
				const name = keyName(ir, ir.b[index]!);
				if (name !== undefined) read(name);
			} else if (op !== Op.CallMethod || !isReceiver(ir, index, slot)) read(null);
		});
	}
	return names;
}

/**
 * The first use of `console` that can format an argument with `%j`. Only calls of its
 * methods are followed; a console or method that goes anywhere else counts as a use.
 */
function formattedCall(ir: FamilyIr, consoles: ReadonlySet<number>): number | undefined {
	const methods = new Set<number>();
	let formats: number | undefined;
	for (let index = 0; index < ir.length && formats === undefined; index++)
		forEachValueOperand(ir, index, (value, slot) => {
			if (!consoles.has(value)) return;
			if (slot === "a" && ir.op[index] === Op.GetNamed) methods.add(index);
			// The receiver of a method call, whose callee is checked below.
			else if (ir.op[index] !== Op.CallMethod || !isReceiver(ir, index, slot))
				formats = index;
		});
	for (let index = 0; index < ir.length && formats === undefined; index++)
		forEachValueOperand(ir, index, (value, slot) => {
			if (!methods.has(value)) return;
			if (
				slot !== "a" ||
				ir.op[index] !== Op.CallMethod ||
				callFormatsJson(ir, value, index)
			)
				formats = index;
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
