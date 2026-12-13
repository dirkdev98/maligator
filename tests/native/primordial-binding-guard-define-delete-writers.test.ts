import {
	defineDeleteWriterCases,
	describeCompiledGuardWriters,
} from "../helpers/primordial-binding-guards.ts";

describeCompiledGuardWriters(false, defineDeleteWriterCases);
