import { BodyFlag, BodyReader, Header, OperandKind, OPERATIONS } from "./hir.ts";
import type { SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";

/** A sealed body as text, an operation a line, for tests and debugging. */
export function printHir(body: SealedBody, names: NameTable): string {
	const reader = new BodyReader(body, names);
	const parameters = Array.from({ length: reader.header(Header.parameters) }, (_, slot) =>
		reader.bindingName(slot),
	).join(", ");
	const flags = reader.header(Header.flags);
	const strict = flags & BodyFlag.strict ? "strict " : "";
	const kind = [
		flags & BodyFlag.async ? "async " : "",
		flags & BodyFlag.arrow ? "arrow" : flags & BodyFlag.method ? "method" : "function",
		flags & BodyFlag.generator ? "*" : "",
	].join("");

	const lines = [
		`${strict}${kind} ${reader.name(reader.header(Header.name))}(${parameters})`,
	];
	const operandText = (kind: number | undefined, operand: number, pc: number): string => {
		switch (kind) {
			case OperandKind.none:
				return "";
			case OperandKind.local:
			case OperandKind.binding:
				return ` ${operand}=${reader.bindingName(operand)}`;
			case OperandKind.constant:
				return ` ${reader.constant(operand)}`;
			case OperandKind.name:
				return ` ${JSON.stringify(reader.name(operand))}`;
			case OperandKind.span:
				return ` to ${pc + operand}`;
			default:
				return ` ${operand}`;
		}
	};
	while (reader.next()) {
		const { pc, op, operand, position } = reader;
		const operation = OPERATIONS[op];
		lines.push(
			`${pc} ${operation?.name ?? `?${op}`}${operandText(operation?.operand, operand, pc)} @${position}`,
		);
	}
	return lines.join("\n");
}
