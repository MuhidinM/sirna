import { afterEach, describe, expect, it } from "vitest";

import { formatAmount, formatNumber, formatWhole, setMoneyHidden } from "./money";

afterEach(() => setMoneyHidden(false));

describe("hide money (#238)", () => {
  it("masks shown amounts in every currency", () => {
    setMoneyHidden(true);
    expect(formatAmount(1_200_000)).toBe("•••• ETB");
    expect(formatAmount(-50_00, "USD")).toBe("$••••");
    expect(formatWhole(596_250)).toBe("•••• ETB");
  });

  it("keeps the real number in a field you edit", () => {
    setMoneyHidden(true);
    expect(formatNumber(1_200_050)).toBe("12,000.50");
  });

  it("shows amounts again when turned off", () => {
    setMoneyHidden(true);
    setMoneyHidden(false);
    expect(formatAmount(1_200_000)).toBe("12,000 ETB");
  });
});
