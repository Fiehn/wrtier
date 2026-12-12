import { describe, expect, it } from "vitest";
import { languageChoices } from "./preambledialog";

const builtIn = [
  { code: "en-US", name: "English (United States)" },
  { code: "en-GB", name: "English (United Kingdom)" },
];

describe("the Preamble's Language list", () => {
  it("has not set, then the built-in languages, then the downloaded ones, each by name", () => {
    const groups = languageChoices("en-GB", {
      builtIn,
      inVault: [{ code: "de-CH", name: "German (Switzerland)" }, { code: "da", name: "Danish" }],
    });
    expect(groups.map((g) => [g.label, g.choices.map((c) => c.code)])).toEqual([
      [null, [""]],
      ["Built in", ["en-GB", "en-US"]],
      ["Downloaded", ["da", "de-CH"]],
    ]);
    expect(groups[1].choices[0].text).toBe("English (United Kingdom) (en-GB)");
  });

  it("lists a Vault copy of a built-in language once, under Built in", () => {
    const groups = languageChoices("", { builtIn, inVault: [{ code: "en-GB", name: "English (United Kingdom)" }] });
    expect(groups.map((g) => g.label)).toEqual([null, "Built in"]);
  });

  it("keeps the Work's language when there's no Dictionary for it", () => {
    const groups = languageChoices("fr", { builtIn, inVault: [] });
    expect(groups[groups.length - 1]).toEqual({ label: null, choices: [{ code: "fr", text: "fr (no Dictionary for it)" }] });
  });

  it("doesn't add the Work's language twice", () => {
    const codes = languageChoices("en-US", { builtIn, inVault: [] }).flatMap((g) => g.choices.map((c) => c.code));
    expect(codes).toEqual(["", "en-GB", "en-US"]);
  });
});
