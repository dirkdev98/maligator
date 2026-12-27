import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

export interface FormalParameters {
	readonly length: number;
	readonly positions: ReadonlyArray<number>;
}

/** Intake happens before any default value or binding initialization. */
export function formalParameters(reader: BodyReader): FormalParameters {
	const at = reader.pc;
	reader.seek(0);
	const length = reader.operand;
	const positions: Array<number> = [];
	while (reader.next() && reader.op === HirOp.ParameterInput) {
		positions.push(reader.position);
		reader.next();
		if ((reader.op as number) === HirOp.DefaultValue)
			reader.seek(reader.pc + reader.operand + 1);
	}
	reader.seek(at);
	return { length, positions };
}
