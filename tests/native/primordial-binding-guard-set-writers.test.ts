import {
	setWriterCases,
	describeCompiledGuardWriters,
} from "../helpers/primordial-binding-guards.ts";

describeCompiledGuardWriters(false, setWriterCases);
