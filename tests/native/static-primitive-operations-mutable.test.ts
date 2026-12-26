import { describe } from "vitest";
import { describePrimitiveOperations } from "../helpers/primitive-operation-cases.ts";

describe("primitive operation differential", () => {
	describePrimitiveOperations("mutable");
});
