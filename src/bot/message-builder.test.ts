import { describe, expect, test } from "bun:test";
import { MessageBuilder } from "./message-builder";
import type { TransactionResult } from "../types";
import { describeSaveError } from "./save-failures";
import { CotizacionError } from "../utils/cotizacion";

function gasto(
  descripcion: string,
  monto: number,
  cuotas?: number,
  n_cuota?: number
): TransactionResult {
  return { tipo: "GASTO", datos: { descripcion, monto, moneda: "ARS", cuotas, n_cuota } };
}

describe("footer con cuotas", () => {
  test("suma monto / cuotas y rotula como total del mes", () => {
    const msg = MessageBuilder.buildSuccessMessage(
      [gasto("Mesa de jardín", 468870, 6, 1), gasto("Super", 1000)],
      0
    );
    expect(msg).toContain("Total del mes: $79.145 ARS");
    expect(msg).toContain("$78.145 ARS (cuota 1/6, total $468.870 ARS)");
  });

  test("sin cuotas mantiene Total y suma el monto completo", () => {
    const msg = MessageBuilder.buildSuccessMessage([gasto("A", 100), gasto("B", 50, 1)], []);
    expect(msg).toContain("Total: $150 ARS");
    expect(msg).not.toContain("del mes");
  });

  test("los ingresos siguen sumando el monto completo", () => {
    const ingreso: TransactionResult = {
      tipo: "INGRESO",
      datos: { descripcion: "Sueldo", monto: 1000, moneda: "ARS" },
    };
    const msg = MessageBuilder.buildSuccessMessage([ingreso, gasto("Mesa", 600, 6, 1)], []);
    expect(msg).toContain("Ingresos: $1.000 ARS");
    expect(msg).toContain("Gastos: $100 ARS");
    expect(msg).toContain("Neto: $900 ARS");
  });
});

describe("movimientos que no se guardaron", () => {
  const google: TransactionResult = {
    tipo: "GASTO",
    datos: { descripcion: "Google", monto: 4.88, moneda: "USD", cuotas: 1 },
  };

  test("lista cada uno con su motivo", () => {
    const failure = {
      gasto: google,
      ...describeSaveError(
        new CotizacionError("sheet_missing", "No encuentro la hoja COTIZACIONES")
      ),
    };
    const msg = MessageBuilder.buildSuccessMessage(
      [gasto("Mesa", 600, 6, 1), gasto("Otro", 10)],
      [failure]
    );
    expect(msg).toContain("1 movimiento NO se guardó");
    expect(msg).toContain("Google · $4,88 USD: No encuentro la hoja COTIZACIONES");
  });

  test("clasifica errores", () => {
    expect(describeSaveError(new CotizacionError("no_rate", "x")).code).toBe("no_rate");
    expect(describeSaveError(new Error("boom")).code).toBe("other");
  });

  test("la confirmación avisa si un gasto en USD no tiene cotización", () => {
    expect(MessageBuilder.buildConfirmationMessage(google)).toContain("No encuentro la cotización");
    expect(MessageBuilder.buildMultiConfirmationMessage([google, gasto("A", 1)])).toContain(
      "sin cotización"
    );
    const conTasa = { ...google, tipo_cambio: 2138.5 };
    expect(MessageBuilder.buildConfirmationMessage(conTasa)).not.toContain("No encuentro");
  });
});
