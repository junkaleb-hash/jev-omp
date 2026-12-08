const effortOrder = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

const targets = { trivial: "low", scoped: "medium", substantial: "high", hard: "xhigh" };

export function pickTierEffort(efforts: readonly string[], difficulty: string, explicit?: string): string | null {
  if (explicit !== undefined) {
    if (!efforts.includes(explicit)) throw new Error("Requested effort is not allowed by the selected seat.");
    return explicit;
  }
  const canonical = effortOrder.filter((effort) => efforts.includes(effort));
  if (!canonical.length) return efforts[0] ?? null;
  const target = Object.hasOwn(targets, difficulty) ? targets[difficulty as keyof typeof targets] : targets.substantial;
  const cap = difficulty === "hard" ? "xhigh" : "high";
  const belowCap = canonical.filter((effort) => effortOrder.indexOf(effort) <= effortOrder.indexOf(cap));
  const distance = (effort: string) => Math.abs(effortOrder.indexOf(effort) - effortOrder.indexOf(target));
  return belowCap.sort((a, b) => distance(a) - distance(b))[0] ?? canonical[0];
}
