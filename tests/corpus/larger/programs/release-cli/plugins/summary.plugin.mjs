export const name = "summary";

export function register(root, services) {
  root.command("summary").description("Count release notes by group")
    .option("--minimum <count>", "Minimum group size", (value) => {
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        root.error(`error: option '--minimum <count>' argument '${value}' is invalid. minimum must be a positive whole number`);
      }
      return Number(value);
    }, 1)
    .action(async ({ minimum }) => {
      const counts = new Map();
      for (const { group } of await services.readNotes()) {
        counts.set(group, (counts.get(group) ?? 0) + 1);
      }
      for (const [group, count] of [...counts].sort()) {
        if (count >= minimum) services.output(group + ":", count);
      }
    });
}
