import { describe, expect, test } from "bun:test";
import { INGRESO_CATEGORIAS } from "./index";

describe("INGRESO_CATEGORIAS", () => {
  test("usa Reintegro (no Reembolso) y deja Otro al final", () => {
    expect(INGRESO_CATEGORIAS).toContain("Reintegro");
    expect(INGRESO_CATEGORIAS).not.toContain("Reembolso");
    expect(INGRESO_CATEGORIAS[INGRESO_CATEGORIAS.length - 1]).toBe("Otro");
  });
});
