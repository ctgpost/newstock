import { describe, expect, it } from "vitest";
import { sanitizeSheetName, toCsv } from "./export";

describe("toCsv", () => {
  it("starts with a real BOM character, not a literal escape", () => {
    const csv = toCsv([["নাম", 1]]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).not.toContain("\\uFEFF");
  });

  it("escapes spreadsheet formula injection in text cells", () => {
    const csv = toCsv([["=2+2", "+8801700000000", "-cmd", "@SUM(A1)", "\t=2+2", "\r=2+2"]]);
    expect(csv).toContain("'=2+2");
    expect(csv).toContain("'+8801700000000");
    expect(csv).toContain("'-cmd");
    expect(csv).toContain("'@SUM(A1)");
    expect(csv).toContain("'\t=2+2");
  });

  it("keeps numeric cells numeric, including negatives", () => {
    expect(toCsv([[-5, 0, 12.5]])).toBe("\uFEFF-5,0,12.5");
  });

  it("still quotes commas, quotes and newlines", () => {
    expect(toCsv([['a,"b"\nc']])).toBe('\uFEFF"a,""b""\nc"');
  });
});

describe("sanitizeSheetName", () => {
  it("strips invalid Excel characters and caps at 31 chars", () => {
    expect(sanitizeSheetName("Sales [2026]: Jan/Feb*?\\")).toBe("Sales  2026   Jan Feb");
    expect(sanitizeSheetName("x".repeat(40))).toHaveLength(31);
  });

  it("never returns a blank name", () => {
    expect(sanitizeSheetName("[]:*?/\\")).toBe("Sheet");
    expect(sanitizeSheetName("")).toBe("Sheet");
  });
});
