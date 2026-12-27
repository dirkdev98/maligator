import { CompileError } from "../diagnostics.ts";
import { bindEmbedRequests } from "../embed-requests.ts";
import type {
	BoundEmbedRequest,
	EmbedCall,
	EmbedKind,
	EmbedLiteral,
	EmbedProperty,
} from "../embed-requests.ts";
import { locate } from "../lowered-declaration.ts";
import { EMBED_SOURCE_MODULE } from "../node-host.ts";
import { aliasedRequest } from "../request-names.ts";
import type { RequestAliases } from "../request-names.ts";
import { FieldKind } from "./expressions-object.ts";
import { BodyReader, HirOp, OPERATIONS, popsOf } from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import type { ProgramBody } from "./module-syntax.ts";
import type { NameTable } from "./names.ts";
import { seekConsumer } from "./outer-uses.ts";
import type { ParsedFunction } from "./parser.ts";
import { Rejection } from "./rejection.ts";

export interface EmbedRead {
	readonly end: number;
	readonly request: BoundEmbedRequest;
}

export interface ModuleEmbeds {
	readonly requests: ReadonlyArray<BoundEmbedRequest>;
	readonly reads: ReadonlyMap<SealedBody, ReadonlyMap<number, EmbedRead>>;
}

type Binding = EmbedKind | "namespace";

const NO_EMBEDS: ModuleEmbeds = { requests: [], reads: new Map() };

/** Selects asset requests by bound HIR references and keeps the original call placement. */
export function bindModuleEmbeds(
	id: string,
	source: () => string,
	program: ProgramBody,
	functions: ReadonlyArray<ParsedFunction>,
	names: NameTable,
	aliases: RequestAliases | undefined,
): ModuleEmbeds {
	const bindings = new Map<string, Binding>();
	for (const item of program.links) {
		if (
			item.request === undefined ||
			aliasedRequest(aliases, item.request.specifier, "import") !== EMBED_SOURCE_MODULE
		)
			continue;
		if (item.kind !== "import")
			fail(
				item.start,
				`re-exporting ${EMBED_SOURCE_MODULE} hides its declarations from the build; import it where you call it`,
			);
		for (const { local, imported } of item.bindings) {
			const name = imported === undefined ? "namespace" : names.text(imported);
			if (name === "namespace" || name === "embedFile" || name === "embedDirectory")
				bindings.set(names.text(local.name), name);
		}
	}
	for (const { specifier, start } of program.dynamicImports ?? [])
		if (specifier === EMBED_SOURCE_MODULE)
			fail(start, `import ${EMBED_SOURCE_MODULE} statically so the build sees its calls`);
	if (bindings.size === 0) return NO_EMBEDS;
	const spans = new Map(program.embedCalls);
	let invalid: { readonly start: number; readonly message: string } | undefined;
	for (const item of program.links) {
		if (item.kind !== "named" || item.request !== undefined) continue;
		for (const { local } of item.bindings) {
			const name = names.text(local.name);
			const kind = bindings.get(name);
			if (kind !== undefined)
				noteInvalid(local.start, kind === "namespace" ? name : kind);
		}
	}
	const found: Array<{
		readonly body: SealedBody;
		readonly from: number;
		readonly to: number;
		readonly call: EmbedCall;
	}> = [];
	const pending: Array<{
		readonly written: FunctionHir;
		readonly origin: number;
		readonly outer?: ReadonlyArray<Binding | undefined>;
	}> = [
		{ written: program, origin: 0 },
		...functions.map((written) => ({ written, origin: written.start })),
	];
	for (let index = 0; index < pending.length; index++) {
		const { written, origin, outer } = pending[index]!;
		const reader = new BodyReader(written.body, names);
		const links: Array<Binding | undefined> = [];
		const resolves = (slot: number) =>
			slot < 0 && outer !== undefined
				? outer[~slot]
				: slot < 0 || (written === program && reader.isOwnLocal(slot))
					? bindings.get(reader.bindingName(slot))
					: undefined;
		while (reader.next()) {
			const { op, operand, pc } = reader;
			if (op === HirOp.Link) {
				links.push(resolves(operand));
				continue;
			}
			if (op === HirOp.Function) {
				pending.push({
					written: written.functions[operand]!,
					origin: origin + reader.position,
					outer: links.splice(0),
				});
				continue;
			}
			if (
				op !== HirOp.ReadBinding &&
				op !== HirOp.CalleeBinding &&
				op !== HirOp.EscapedCalleeBinding &&
				op !== HirOp.ProbeBinding &&
				op !== HirOp.BindingTarget &&
				op !== HirOp.SetBinding &&
				op !== HirOp.WriteBinding &&
				op !== HirOp.UpdateBinding
			)
				continue;
			const binding = resolves(operand);
			if (binding === undefined) continue;
			const use = origin + reader.position;
			if (
				op === HirOp.ProbeBinding ||
				op === HirOp.BindingTarget ||
				op === HirOp.SetBinding ||
				op === HirOp.WriteBinding ||
				op === HirOp.UpdateBinding
			) {
				noteInvalid(use, binding === "namespace" ? reader.bindingName(operand) : binding);
				continue;
			}
			let kind = binding === "namespace" ? undefined : binding;
			if (binding === "namespace") {
				const count = seekConsumer(reader);
				const member = operation(reader);
				let key: string | undefined;
				if (member === HirOp.PeekNamed || member === HirOp.GetNamed)
					key = reader.name(reader.operand);
				else if (
					(member === HirOp.ElementMethod || member === HirOp.GetElement) &&
					count === 1
				) {
					const next = reader.pc;
					reader.seek(next - 1);
					if (operation(reader) === HirOp.String) key = reader.name(reader.operand);
					reader.seek(next);
				}
				if (key === "embedFile" || key === "embedDirectory") kind = key;
			}
			if (kind !== undefined) {
				let count = seekConsumer(reader);
				let optional = false;
				if (operation(reader) === HirOp.Chain || operation(reader) === HirOp.ChainLink) {
					optional = true;
					count = seekConsumer(reader);
				}
				const call = operation(reader);
				const method = call === HirOp.CallMethod || call === HirOp.SpreadMethod;
				if (
					(method && binding === "namespace") ||
					(binding !== "namespace" && (call === HirOp.Call || call === HirOp.SpreadCall))
				) {
					const callPC = reader.pc;
					const span = spans.get(origin + reader.position);
					if (!span)
						throw new Rejection(
							"unsupported",
							"An asset call before its static import",
							use,
							use,
						);
					const spread = call === HirOp.SpreadCall || call === HirOp.SpreadMethod;
					let last = callPC - (spread ? 2 : 1);
					const args: Array<EmbedLiteral> = [];
					for (let left = spread ? reader.operand : count; left > 0; left--) {
						const first = expressionStart(reader, last);
						args.push(literal(reader, first, last, origin));
						last = first - 1;
					}
					args.reverse();
					found.push({
						body: written.body,
						from: pc,
						to: callPC + 1,
						call: {
							kind,
							start: span.start,
							end: span.end,
							optional: optional || span.optional,
							arguments: args,
						},
					});
					reader.seek(callPC);
					continue;
				}
			}
			reader.seek(pc);
			noteInvalid(use, kind ?? reader.bindingName(operand));
		}
	}
	found.sort((left, right) => left.call.start - right.call.start);
	const firstInvalid = invalid;
	const requests = bindEmbedRequests(
		id,
		found.length === 0 ? "" : source(),
		found.flatMap(({ call }) =>
			firstInvalid === undefined || call.start < firstInvalid.start ? [call] : [],
		),
		program.lineStarts,
	);
	if (firstInvalid !== undefined) fail(firstInvalid.start, firstInvalid.message);
	const reads = new Map<SealedBody, Map<number, EmbedRead>>();
	for (const [index, { body, from, to }] of found.entries()) {
		let bodyReads = reads.get(body);
		if (!bodyReads) {
			bodyReads = new Map();
			reads.set(body, bodyReads);
		}
		bodyReads.set(from, { end: to, request: requests[index]! });
	}
	return { requests, reads };

	function noteInvalid(start: number, name: string): void {
		if (invalid === undefined || start < invalid.start)
			invalid = {
				start,
				message: `${name} from ${EMBED_SOURCE_MODULE} can only be called directly, with literal arguments`,
			};
	}

	function fail(at: number, message: string): never {
		const { line, column } = locate(program.lineStarts, at);
		throw new CompileError([{ file: id, line, column: column + 1, message }]);
	}
}

function operation(reader: BodyReader): number {
	return reader.op;
}

function expressionStart(reader: BodyReader, end: number): number {
	reader.seek(end);
	let pc = end;
	let missing = popsOf(OPERATIONS[reader.op]!, reader.operand);
	while (missing > 0) {
		reader.seek(--pc);
		const effect = OPERATIONS[reader.op]!;
		missing = Math.max(0, missing - effect.pushes) + popsOf(effect, reader.operand);
	}
	return pc;
}

function literal(
	reader: BodyReader,
	first: number,
	last: number,
	origin: number,
	depth = 0,
): EmbedLiteral {
	reader.seek(first);
	const start = origin + reader.position;
	const op = reader.op;
	if (first === last) {
		if (op === HirOp.String || op === HirOp.TemplateString)
			return { kind: "string", start, value: reader.name(reader.operand) };
		if (op === HirOp.Boolean)
			return { kind: "boolean", start, value: reader.operand !== 0 };
	}
	if (op === HirOp.Array) {
		const values: Array<string> = [];
		for (let pc = first + 1; pc < last;) {
			reader.seek(pc);
			if (operation(reader) !== HirOp.ArrayValue || reader.operand !== 2)
				return { kind: "other", start };
			reader.seek(pc + 1);
			if (
				operation(reader) !== HirOp.String &&
				operation(reader) !== HirOp.TemplateString
			)
				return { kind: "other", start };
			values.push(reader.name(reader.operand));
			pc += 3;
		}
		return { kind: "strings", start, values };
	}
	if (op === HirOp.Object && depth < 2) {
		const properties: Array<EmbedProperty> = [];
		for (let pc = first + 1; pc < last;) {
			reader.seek(pc);
			const start = origin + reader.position;
			const end = pc + reader.operand;
			reader.seek(end);
			const data =
				reader.operand === FieldKind.data || reader.operand === FieldKind.prototype;
			reader.seek(pc + 1);
			if (data && operation(reader) === HirOp.ObjectName) {
				const name = reader.name(reader.operand);
				const key = reader.position;
				reader.seek(pc + 2);
				if (
					pc + 2 === end - 1 &&
					reader.position === key &&
					operation(reader) === HirOp.ReadBinding
				)
					properties.push({ start, name: undefined });
				else
					properties.push({
						start,
						name,
						value: literal(reader, pc + 2, end - 1, origin, depth + 1),
					});
			} else properties.push({ start, name: undefined });
			pc = end + 1;
		}
		return { kind: "object", start, properties };
	}
	return { kind: "other", start };
}
