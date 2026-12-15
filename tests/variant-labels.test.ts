import { describe, expect, it } from "vitest";
import { matchingLabels } from "../src/variant-labels.js";

describe("variant label matching", () => {
  it("prefers a more specific name over a shorter match in the same span", () => {
    const labels = ["macOS", "macOS ARM64", "Linux"];
    expect(matchingLabels(labels, "install (MACOS\t arm64)")).toEqual(new Set(["macOS ARM64"]));
    expect(matchingLabels([...labels].reverse(), "install (MACOS arm64)")).toEqual(
      new Set(["macOS ARM64"])
    );
    expect(matchingLabels(labels, "install macOS")).toEqual(new Set(["macOS"]));
  });

  it("keeps separate mentions of overlapping names ambiguous", () => {
    expect(matchingLabels(["macOS", "macOS ARM64"], "install macOS or macOS ARM64")).toEqual(
      new Set(["macOS", "macOS ARM64"])
    );
  });

  it("keeps equal spans for distinct choices with equivalent labels", () => {
    expect(matchingLabels(["Café", "CAFÉ"], "caf\u0065\u0301")).toEqual(new Set(["Café", "CAFÉ"]));
  });

  it("distinguishes punctuation in language names", () => {
    const labels = ["C", "C++", "C#"];
    expect(matchingLabels(labels, "compile in C++")).toEqual(new Set(["C++"]));
    expect(matchingLabels(labels, "compile in C#")).toEqual(new Set(["C#"]));
    expect(matchingLabels(labels, "compile in C# or C++")).toEqual(new Set(["C#", "C++"]));
    expect(matchingLabels(["C"], "compile in C++")).toEqual(new Set());
  });

  it("matches whole names in the query", () => {
    const labels = ["npm", "pnpm"];
    expect(matchingLabels(labels, "install with pnpm")).toEqual(new Set(["pnpm"]));
    expect(matchingLabels(labels, "install with npm")).toEqual(new Set(["npm"]));
    expect(matchingLabels(labels, "install with xpnpm or npm2")).toEqual(new Set());
  });
});
