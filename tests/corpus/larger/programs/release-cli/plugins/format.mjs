export function markdown(notes) {
  const lines = notes.map(({ group, text }) => `- [${group}] ${text}`);
  return ["# Release notes", "", ...lines, ""].join("\n");
}
