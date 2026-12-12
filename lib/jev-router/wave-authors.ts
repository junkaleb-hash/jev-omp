import { inferVendor } from "./catalog.ts";
import type { NormalizedSeat } from "./types.ts";

export function matchWaveAuthors(waveAuthors: readonly string[] | undefined, universe: readonly NormalizedSeat[]) {
  const authors = new Set(waveAuthors);
  const vendors = new Set([...authors].flatMap((key) => {
    const registered = universe.find((seat) => seat.key === key);
    if (registered) return [registered.vendor];
    const separator = key.indexOf(":");
    return separator > 0 && separator < key.length - 1
      ? [inferVendor({ agent: key.slice(0, separator), model: key.slice(separator + 1) })] : [];
  }));
  return (seat: NormalizedSeat): boolean => authors.has(seat.key) || vendors.has(seat.vendor);
}
