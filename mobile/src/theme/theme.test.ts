/**
 * Spec: M-9.10. The theme rule guards itself.
 *
 * M-3.3 asks for a lint rule that fails the build on a hard-coded colour. A
 * rule nothing checks is a rule that gets switched off in a hurry one evening
 * and is never switched back on, so this asserts both halves: a hex outside
 * the theme is an error, and the theme file itself is still allowed to hold
 * the four values it exists to hold.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ESLint } from "eslint";

const eslint = new ESLint({ cwd: new URL("../..", import.meta.url).pathname });

const errorsIn = async (code: string, filePath: string): Promise<string[]> => {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? [])
    .filter((message) => message.severity === 2)
    .map((message) => message.message);
};

describe("the hard-coded colour rule (M-3.3)", () => {
  it("fails a screen that names a colour", async () => {
    const errors = await errorsIn(
      'export const style = { backgroundColor: "#FF0000" };\n',
      "src/components/probe.ts",
    );
    assert.ok(
      errors.some((message) => message.includes("M-3.3")),
      `expected the colour rule to fire, got: ${JSON.stringify(errors)}`,
    );
  });

  it("fails an rgba() string too", async () => {
    const errors = await errorsIn(
      'export const style = { color: "rgba(0, 0, 0, 0.5)" };\n',
      "src/components/probe.ts",
    );
    assert.ok(errors.some((message) => message.includes("M-3.3")));
  });

  it("allows the theme file to hold the palette", async () => {
    const errors = await errorsIn(
      'export const color = { text: "#000000" };\n',
      "src/theme/probe.ts",
    );
    assert.deepEqual(errors, []);
  });
});
