import { CotizacionError } from "../utils/cotizacion";
import { ValidationError } from "../utils/errors";
import type { TransactionResult } from "../types";

export type SaveFailureCode =
  | "sheet_missing"
  | "column_missing"
  | "no_rate"
  | "validation"
  | "other";

/** A movement that could not be written, with a user-readable reason. */
export interface SaveFailure {
  gasto: TransactionResult;
  code: SaveFailureCode;
  reason: string;
}

/** Maps a write error to a short code (for logs) and a reason the user can act on. */
export function describeSaveError(error: unknown): { code: SaveFailureCode; reason: string } {
  if (error instanceof CotizacionError) {
    return { code: error.code, reason: error.message };
  }
  if (error instanceof ValidationError) {
    return { code: "validation", reason: error.message };
  }
  return { code: "other", reason: "error al escribir en la planilla" };
}
