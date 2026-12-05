import { describe, expect, test } from "bun:test";
import {
  CotizacionError,
  extractCotizacionColumn,
  parseCotizacionRows,
  pickCotizacion,
} from "./cotizacion";

const rows = parseCotizacionRows([
  ["fecha", "precio"],
  ["5/6/2026 9:16:21", "1891.5"],
  ["4/6/2026 12:17:13", "1898"],
  ["6/6/2026 8:58:15", "1,885.5"],
  ["basura", "x"],
]);

describe("cotizacion", () => {
  test("parses, skips header/garbage and sorts", () => {
    expect(rows.map((r) => r.precio)).toEqual([1898, 1891.5, 1885.5]);
  });

  test("uses the rate of the same day", () => {
    expect(pickCotizacion(rows, new Date(2026, 5, 5))).toBe(1891.5);
  });

  test("uses the latest previous rate when there is no entry that day", () => {
    expect(pickCotizacion(rows, new Date(2026, 5, 20))).toBe(1885.5);
  });

  test("falls back to the earliest rate for older dates", () => {
    expect(pickCotizacion(rows, new Date(2026, 0, 1))).toBe(1898);
  });

  test("returns null with no data", () => {
    expect(pickCotizacion([], new Date())).toBeNull();
  });
});

describe("hoja COTIZACIONES", () => {
  const values = [
    ["fecha", "oficial", "mayorista", "blue", "mep", "ccl", "cripto", "tarjeta"],
    [
      "03/12/2026",
      "1,640.00",
      "1,615.00",
      "1,670.00",
      "1,659.50",
      "1,750.70",
      "1,744.02",
      "2,132.00",
    ],
    [
      "04/12/2026",
      "1,645.00",
      "1,618.00",
      "1,665.00",
      "1,662.30",
      "1,750.60",
      "1,742.95",
      "2,138.50",
    ],
  ];

  test("toma la columna tarjeta o blue por su encabezado", () => {
    const tarjeta = parseCotizacionRows(extractCotizacionColumn(values, "tarjeta"));
    const blue = parseCotizacionRows(extractCotizacionColumn(values, "blue"));
    expect(pickCotizacion(tarjeta, new Date(2026, 11, 4))).toBe(2138.5);
    expect(pickCotizacion(tarjeta, new Date(2026, 11, 3))).toBe(2132);
    expect(pickCotizacion(blue, new Date(2026, 11, 4))).toBe(1665);
  });

  test("sin cotización de ese día usa la última anterior", () => {
    const tarjeta = parseCotizacionRows(extractCotizacionColumn(values, "tarjeta"));
    expect(pickCotizacion(tarjeta, new Date(2026, 11, 5))).toBe(2138.5);
  });

  test("falta la columna: error explícito", () => {
    expect(() => extractCotizacionColumn(values, "euro")).toThrow(CotizacionError);
    expect(() => extractCotizacionColumn([["a", "b"]], "tarjeta")).toThrow(/euro|tarjeta/);
  });
});
