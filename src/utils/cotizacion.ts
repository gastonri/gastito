/** Name of the sheet that holds the daily rates (one column per rate type). */
export const COTIZACIONES_SHEET = "COTIZACIONES";

export type CotizacionErrorCode = "sheet_missing" | "column_missing" | "no_rate";

/** The rate for a USD expense could not be found. `code` says why, so the user can fix it. */
export class CotizacionError extends Error {
  constructor(
    public code: CotizacionErrorCode,
    message: string
  ) {
    super(message);
    this.name = "CotizacionError";
  }
}

export interface CotizacionRow {
  date: Date;
  precio: number;
}

/**
 * Parses a number as shown by our sheets, which use "." as the decimal separator
 * ("1898", "1891.5"). Commas, if any, are thousands separators ("1,891.5").
 */
function parsePrecio(raw: string): number {
  return parseFloat(raw.replace(/[$\s,]/g, ""));
}

/** Parses "4/6/2026 12:17:13" or "4/6/2026" (D/M/YYYY) to a local date at midnight. */
function parseSheetDate(raw: string): Date | null {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return null;
  return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
}

const cellText = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");

/**
 * Takes the raw values of the COTIZACIONES sheet (header row: fecha, oficial, ..., blue, ...,
 * tarjeta, ...) and returns [fecha, precio] pairs for the column named `column`. The column is
 * found by its header, so the sheet can reorder or add columns. Throws column_missing if absent.
 */
export function extractCotizacionColumn(values: unknown[][], column: string): unknown[][] {
  const headerIdx = values.findIndex((row) => cellText(row[0]) === "fecha");
  const colIdx = headerIdx === -1 ? -1 : values[headerIdx].findIndex((h) => cellText(h) === column);
  if (colIdx === -1) {
    throw new CotizacionError(
      "column_missing",
      `No encuentro la columna "${column}" en la hoja ${COTIZACIONES_SHEET}`
    );
  }
  return values.slice(headerIdx + 1).map((row) => [row[0], row[colIdx]]);
}

/** Converts [fecha, precio] rows (see extractCotizacionColumn) into entries sorted by date. */
export function parseCotizacionRows(rows: unknown[][]): CotizacionRow[] {
  const result: CotizacionRow[] = [];
  for (const row of rows) {
    if (typeof row[0] !== "string" || row[1] === undefined || row[1] === null) continue;
    const date = parseSheetDate(row[0]);
    const precio = parsePrecio(typeof row[1] === "string" ? row[1] : String(row[1] as number));
    if (!date || isNaN(precio) || precio <= 0) continue;
    result.push({ date, precio });
  }
  return result.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/**
 * Picks the rate in force on `fecha`: the latest entry on or before that day.
 * If the date is older than the first entry, falls back to the earliest one.
 * Returns null only when there are no entries at all.
 */
export function pickCotizacion(rows: CotizacionRow[], fecha: Date): number | null {
  if (rows.length === 0) return null;
  const target = new Date(fecha.getFullYear(), fecha.getMonth(), fecha.getDate()).getTime();
  let chosen: CotizacionRow | null = null;
  for (const row of rows) {
    if (row.date.getTime() <= target) chosen = row;
    else break;
  }
  return (chosen ?? rows[0]).precio;
}
