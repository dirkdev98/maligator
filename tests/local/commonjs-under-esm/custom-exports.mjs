globalThis.mixedRequireEvents.push("custom-exports");
const exported = { label: "module.exports" };
export { exported as "module.exports" };
export const ignored = true;
