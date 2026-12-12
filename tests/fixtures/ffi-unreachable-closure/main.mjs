/* oxlint-disable no-console -- The fixture reports through stdout. */
import { checked } from "./readings.mjs";

console.log(checked(process.argv.length - 2));
