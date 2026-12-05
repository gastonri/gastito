import { google, sheets_v4 } from "googleapis";
import { config } from "../config";
import { Logger } from "../utils/logger";
import { SheetsAPIError } from "../utils/errors";
import { parseDate } from "../services/validator";
import { extractTextWithoutEmoji, getErrorMessage, cellToString } from "../utils/text";
import {
  COTIZACIONES_SHEET,
  CotizacionError,
  extractCotizacionColumn,
  parseCotizacionRows,
  pickCotizacion,
} from "../utils/cotizacion";
import { MONTH_NAMES_ES } from "../utils/months";
import { getArgentinaToday } from "../utils/format";

/**
 * Formats a Date object as DD/MM/YYYY string for Google Sheets
 */
function formatDateForSheets(date: Date): string {
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();
  return `${day}/${month}/${year}`;
}
import {
  CategoryMap,
  ConfigData,
  TransactionData,
  GoogleSheetsSpreadsheet,
  WrittenRow,
} from "../types";

/** Amounts are written as plain numbers (the sheets use "." as decimal), rounded to cents. */
function roundMoney(value: unknown): number {
  const n = Number(value);
  return isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

/** Days since 1899-12-30, the serial number Sheets uses for dates (local calendar day). */
function toSheetsSerial(date: Date): number {
  return Math.round(
    (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(1899, 11, 30)) /
      86400000
  );
}

const GASTOS_CACHE_TTL_MS = 60 * 1000;

export class SheetsClient {
  private auth: InstanceType<typeof google.auth.GoogleAuth> | null = null;
  private sheets: sheets_v4.Sheets | null = null;
  private spreadsheetId: string;
  private gastosCache: { rows: unknown[][]; at: number } | null = null;
  private sheetIds: Map<string, number> | null = null;

  constructor() {
    this.spreadsheetId = config.sheets.spreadsheetId;
    void this.initializeAuth();
  }

  private initializeAuth(): void {
    try {
      // Try to use service account credentials
      if (config.sheets.credentialsPath) {
        this.auth = new google.auth.GoogleAuth({
          keyFile: config.sheets.credentialsPath,
          scopes: ["https://www.googleapis.com/auth/spreadsheets"],
        });
      } else {
        // Fallback to environment variable credentials (JSON string)
        const credentialsJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
        if (credentialsJson) {
          const credentials = JSON.parse(credentialsJson) as Record<string, unknown>;
          this.auth = new google.auth.GoogleAuth({
            credentials,
            scopes: ["https://www.googleapis.com/auth/spreadsheets"],
          });
        } else {
          throw new Error(
            "Google Sheets credentials not configured. Set GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_SERVICE_ACCOUNT_JSON"
          );
        }
      }

      if (!this.auth) {
        throw new Error("Auth not initialized");
      }
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any
      this.sheets = google.sheets({ version: "v4", auth: this.auth as any });
      Logger.log("Google Sheets client initialized");
    } catch (error) {
      Logger.error("Error initializing Google Sheets client", error);
      throw new SheetsAPIError(`Failed to initialize Sheets client: ${getErrorMessage(error)}`);
    }
  }

  async getConfig(): Promise<ConfigData> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const sheetName = "CONFIG";
      const lastRow = await this.getLastRow(sheetName);

      // Read macro categories (column A)
      const macroRange = `${sheetName}!A2:A${lastRow}`;
      const macroResponse = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: macroRange,
      });
      const macroCategorias = ((macroResponse.data.values as unknown[][]) || [])
        .flat()
        .filter((v): v is string => typeof v === "string" && v !== "");

      // Read subcategories (column B)
      const subRange = `${sheetName}!B2:B${lastRow}`;
      const subResponse = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: subRange,
      });
      const subcategorias = ((subResponse.data.values as unknown[][]) || [])
        .flat()
        .filter((v): v is string => typeof v === "string" && v !== "");

      const categoriasMap = await this.createCategoryMap(sheetName, lastRow);

      return {
        macroCategorias,
        subcategorias,
        categoriasMap,
      };
    } catch (error) {
      Logger.error("Error reading config from Sheets", error);
      throw new SheetsAPIError(`Failed to read config: ${getErrorMessage(error)}`);
    }
  }

  async createCategoryMap(sheetName: string, lastRow: number): Promise<CategoryMap> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const range = `${sheetName}!A2:B${lastRow}`;
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range,
      });

      const mapa: CategoryMap = {};
      const rows = (response.data.values as unknown[][]) || [];

      for (const row of rows) {
        const macro = row[0] as string;
        const sub = row[1] as string;
        if (macro && sub) {
          if (!mapa[macro]) {
            mapa[macro] = [];
          }
          mapa[macro].push(sub);
        }
      }

      return mapa;
    } catch (error) {
      Logger.error("Error creating category map", error);
      throw new SheetsAPIError(`Failed to create category map: ${getErrorMessage(error)}`);
    }
  }

  async findSubcategoryWithEmoji(subcategoriaSinEmoji: string, sheetName: string): Promise<string> {
    if (!subcategoriaSinEmoji || !this.sheets) return "";

    try {
      const lastRow = await this.getLastRow(sheetName);
      const range = `${sheetName}!B2:B${lastRow}`;
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range,
      });

      const subcategorias = ((response.data.values as unknown[][]) || []).flat() as string[];

      // Exact match first
      for (const subcatConEmoji of subcategorias) {
        if (!subcatConEmoji || typeof subcatConEmoji !== "string") continue;
        const textoLimpio = extractTextWithoutEmoji(subcatConEmoji);
        if (textoLimpio.toLowerCase() === subcategoriaSinEmoji.toLowerCase()) {
          return subcatConEmoji;
        }
      }

      // Partial match
      for (const subcatConEmoji of subcategorias) {
        if (!subcatConEmoji || typeof subcatConEmoji !== "string") continue;
        const textoLimpio = extractTextWithoutEmoji(subcatConEmoji);
        if (
          textoLimpio.toLowerCase().includes(subcategoriaSinEmoji.toLowerCase()) ||
          subcategoriaSinEmoji.toLowerCase().includes(textoLimpio.toLowerCase())
        ) {
          return subcatConEmoji;
        }
      }

      return subcategoriaSinEmoji;
    } catch (error) {
      Logger.error("Error finding subcategory with emoji", error);
      return subcategoriaSinEmoji;
    }
  }

  async findLastRowWithData(sheetName: string): Promise<number> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      // Get all values in column A
      const range = `${sheetName}!A:A`;
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range,
      });

      const values = (response.data.values as unknown[][]) || [];

      // Find last non-empty row
      for (let i = values.length - 1; i >= 0; i--) {
        const row = values[i];
        if (row && row[0]) {
          const cellValue = row[0];
          if (typeof cellValue === "string" && cellValue.trim() !== "") {
            return i + 1; // +1 because Sheets is 1-indexed
          }
          if (typeof cellValue === "number" || typeof cellValue === "boolean") {
            return i + 1; // +1 because Sheets is 1-indexed
          }
        }
      }

      return 1; // Header row
    } catch (error) {
      Logger.error("Error finding last row with data", error);
      return 1;
    }
  }

  /**
   * Resolves (and caches) the numeric id of a sheet by its title, as needed by batchUpdate.
   */
  private async getSheetId(title: string): Promise<number> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    const cached = this.sheetIds?.get(title);
    if (cached !== undefined) return cached;

    const meta = await this.sheets.spreadsheets.get({
      spreadsheetId: this.spreadsheetId,
      fields: "sheets.properties(sheetId,title)",
    });
    this.sheetIds = new Map(
      (meta.data.sheets ?? []).flatMap((sheet) =>
        sheet.properties?.title != null && sheet.properties.sheetId != null
          ? [[sheet.properties.title, sheet.properties.sheetId] as [string, number]]
          : []
      )
    );
    const id = this.sheetIds.get(title);
    if (id === undefined) {
      throw new Error(`No existe la hoja "${title}"`);
    }
    return id;
  }

  /**
   * Writes one expense as a SINGLE batchUpdate (atomic), so a script that re-sorts the sheet
   * after any change can never move the row between two writes.
   *
   * The app only writes input data. Derived columns (imp_mensual, año, mes, día) are copied as
   * formulas from row 2 of the PLANTILLA_GASTOS sheet, so how they are calculated is defined in
   * the spreadsheet, not in this code.
   */
  async writeGasto(data: TransactionData): Promise<WrittenRow> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const sheetName = "GASTOS";
      const lastRow = await this.findLastRowWithData(sheetName);
      const newRow = lastRow + 1;

      const subcategoriaConEmoji = await this.findSubcategoryWithEmoji(
        data.subcategoria || "",
        "CONFIG"
      );

      let fecha: Date;
      if (typeof data.fecha === "string") {
        const parsedDate = parseDate(data.fecha);
        fecha = parsedDate || getArgentinaToday().date;
      } else {
        fecha = getArgentinaToday().date;
      }

      const cuotas = parseInt(String(data.cuotas || 1), 10);
      const nCuota = parseInt(String(data.n_cuota || 1), 10);
      const miParte = data.mi_parte !== undefined ? data.mi_parte : 100;

      // tipo_cambio (col Q) is the ARS-per-USD rate used; imp_mensual is derived from it by
      // the sheet. Taken from COTIZACIONES: "tarjeta" by default, or "blue".
      const moneda = data.moneda || "ARS";
      const tipoDolar = data.cotizacion === "BLUE" ? "BLUE" : "TARJETA";
      let tipoCambio: number | null = null;
      let notas = (data.notas || "").trim();
      if (moneda === "USD") {
        const cotizacion = await this.getCotizacionDolar(tipoDolar, fecha);
        if (cotizacion === null) {
          throw new CotizacionError(
            "no_rate",
            `No hay cotización de dólar ${tipoDolar === "BLUE" ? "blue" : "tarjeta"} en la hoja ${COTIZACIONES_SHEET}`
          );
        }
        tipoCambio = cotizacion;
        const nota = `USD a dólar ${tipoDolar === "BLUE" ? "blue" : "tarjeta"} $${cotizacion}`;
        notas = notas ? `${notas} · ${nota}` : nota;
      }

      const [gastosId, plantillaId] = await Promise.all([
        this.getSheetId(sheetName),
        this.getSheetId("PLANTILLA_GASTOS"),
      ]);

      const row = newRow - 1; // zero-based
      const text = (v: string) => ({ userEnteredValue: { stringValue: v } });
      const num = (v: number) => ({ userEnteredValue: { numberValue: v } });
      const copyFormula = (startColumn: number, endColumn: number) => ({
        copyPaste: {
          source: {
            sheetId: plantillaId,
            startRowIndex: 1,
            endRowIndex: 2,
            startColumnIndex: startColumn,
            endColumnIndex: endColumn,
          },
          destination: {
            sheetId: gastosId,
            startRowIndex: row,
            endRowIndex: row + 1,
            startColumnIndex: startColumn,
            endColumnIndex: endColumn,
          },
          pasteType: "PASTE_FORMULA",
        },
      });

      await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId: this.spreadsheetId,
        requestBody: {
          requests: [
            // Derived columns: J (imp_mensual) and N:P (año, mes, dia) come from the template.
            copyFormula(9, 10),
            copyFormula(13, 16),
            // A: fecha as a real date (serial number) with the sheet's date format.
            {
              updateCells: {
                start: { sheetId: gastosId, rowIndex: row, columnIndex: 0 },
                rows: [
                  {
                    values: [
                      {
                        ...num(toSheetsSerial(fecha)),
                        userEnteredFormat: { numberFormat: { type: "DATE", pattern: "d/M/yyyy" } },
                      },
                    ],
                  },
                ],
                fields: "userEnteredValue,userEnteredFormat.numberFormat",
              },
            },
            // B:I
            {
              updateCells: {
                start: { sheetId: gastosId, rowIndex: row, columnIndex: 1 },
                rows: [
                  {
                    values: [
                      text((data.persona || "").trim()),
                      text((data.descripcion || "").trim()),
                      text((data.macro_categoria || "").trim()),
                      text(subcategoriaConEmoji),
                      num(roundMoney(data.monto)),
                      text(moneda),
                      num(cuotas),
                      num(nCuota),
                    ],
                  },
                ],
                fields: "userEnteredValue",
              },
            },
            // K:M
            {
              updateCells: {
                start: { sheetId: gastosId, rowIndex: row, columnIndex: 10 },
                rows: [{ values: [num(miParte), text((data.link || "").trim()), text(notas)] }],
                fields: "userEnteredValue",
              },
            },
            // Q: tipo_cambio (empty for ARS)
            {
              updateCells: {
                start: { sheetId: gastosId, rowIndex: row, columnIndex: 16 },
                rows: [{ values: [tipoCambio === null ? {} : num(tipoCambio)] }],
                fields: "userEnteredValue",
              },
            },
          ],
        },
      });

      this.gastosCache = null;
      Logger.log(`✅ GASTO written successfully in row ${newRow}`);
      return {
        sheet: "GASTOS",
        row: newRow,
        descripcion: (data.descripcion || "").trim(),
        monto: roundMoney(data.monto),
        fecha: formatDateForSheets(fecha),
      };
    } catch (error) {
      Logger.error("Error writing GASTO to Sheets", error);
      if (error instanceof CotizacionError) throw error;
      throw new SheetsAPIError(`Failed to write GASTO: ${getErrorMessage(error)}`);
    }
  }

  async writeIngreso(data: TransactionData): Promise<WrittenRow> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const sheetName = "INGRESOS";
      const lastRow = await this.findLastRowWithData(sheetName);
      const newRow = lastRow + 1;

      let fecha: Date;
      if (typeof data.fecha === "string") {
        const parsedDate = parseDate(data.fecha);
        fecha = parsedDate || getArgentinaToday().date;
      } else {
        fecha = getArgentinaToday().date;
      }

      await this.sheets.spreadsheets.values.update({
        spreadsheetId: this.spreadsheetId,
        range: `${sheetName}!A${newRow}:K${newRow}`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [
            [
              formatDateForSheets(fecha),
              (data.persona || "").trim(),
              (data.descripcion || "").trim(),
              (data.categoria || "").trim(),
              roundMoney(data.monto),
              data.moneda || "ARS",
              (data.link || "").trim(),
              (data.notas || "").trim(),
              fecha.getFullYear(),
              MONTH_NAMES_ES[fecha.getMonth()],
              fecha.getDate(),
            ],
          ],
        },
      });

      Logger.log(`✅ INGRESO written successfully in row ${newRow}`);
      return {
        sheet: "INGRESOS",
        row: newRow,
        descripcion: (data.descripcion || "").trim(),
        monto: roundMoney(data.monto),
        fecha: formatDateForSheets(fecha),
      };
    } catch (error) {
      Logger.error("Error writing INGRESO to Sheets", error);
      throw new SheetsAPIError(`Failed to write INGRESO: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Raw GASTOS rows, cached briefly so consecutive commands don't re-read the whole sheet.
   * Invalidated whenever the bot writes or deletes a row.
   */
  private async getGastosRows(): Promise<unknown[][]> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    const now = Date.now();
    if (this.gastosCache && now - this.gastosCache.at < GASTOS_CACHE_TTL_MS) {
      return this.gastosCache.rows;
    }
    const response = await this.sheets.spreadsheets.values.get({
      spreadsheetId: this.spreadsheetId,
      range: "GASTOS!A:P",
    });
    const rows = (response.data.values as unknown[][]) || [];
    this.gastosCache = { rows, at: now };
    return rows;
  }

  /**
   * Rate in force on `fecha` (latest entry on or before that day) from the COTIZACIONES sheet:
   * the "tarjeta" or "blue" column. Returns null if the column has no usable entries. Throws a
   * CotizacionError if the sheet or the column is missing, so callers can tell it apart.
   */
  async getCotizacionDolar(tipo: "TARJETA" | "BLUE", fecha: Date): Promise<number | null> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    let values: unknown[][];
    try {
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: `'${COTIZACIONES_SHEET}'!A:Z`,
      });
      values = (response.data.values as unknown[][]) || [];
    } catch (error) {
      Logger.error(`Error reading ${COTIZACIONES_SHEET} from Sheets`, error);
      if (/Unable to parse range/i.test(getErrorMessage(error))) {
        throw new CotizacionError("sheet_missing", `No encuentro la hoja ${COTIZACIONES_SHEET}`);
      }
      throw error;
    }
    const pairs = extractCotizacionColumn(values, tipo === "BLUE" ? "blue" : "tarjeta");
    return pickCotizacion(parseCotizacionRows(pairs), fecha);
  }

  /** True if GASTOS already has an entry with the same day, amount and description. */
  async findDuplicateGasto(data: TransactionData): Promise<boolean> {
    const rows = await this.getGastosRows();
    const target = (data.fecha && parseDate(data.fecha)) || getArgentinaToday().date;
    const desc = (data.descripcion || "").trim().toLowerCase();
    const monto = Number(data.monto || 0);

    return rows.some((row) => {
      const rowDate = parseDate(cellToString(row[0]));
      if (!rowDate) return false;
      return (
        rowDate.getFullYear() === target.getFullYear() &&
        rowDate.getMonth() === target.getMonth() &&
        rowDate.getDate() === target.getDate() &&
        cellToString(row[2]).trim().toLowerCase() === desc &&
        Math.abs(parseFloat(cellToString(row[5]).replace(/,/g, "")) - monto) < 0.005
      );
    });
  }

  /**
   * Removes a row previously written by the bot. The sheet can be re-sorted by a script, so the
   * stored row number may be stale: the row is located by its content (description, amount and
   * date) and the stored number is only used as a first guess.
   */
  async deleteWrittenRow(written: WrittenRow): Promise<"deleted" | "mismatch"> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const montoCol = written.sheet === "GASTOS" ? 5 : 4;
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: `${written.sheet}!A:F`,
      });
      const rows = (response.data.values as unknown[][]) || [];

      const wantDesc = written.descripcion.trim().toLowerCase();
      const wantDate = written.fecha ? parseDate(written.fecha) : null;
      const matches = (index: number): boolean => {
        const row = rows[index];
        if (!row) return false;
        if (cellToString(row[2]).trim().toLowerCase() !== wantDesc) return false;
        if (
          Math.abs(parseFloat(cellToString(row[montoCol]).replace(/,/g, "")) - written.monto) >=
          0.005
        )
          return false;
        if (wantDate) {
          const rowDate = parseDate(cellToString(row[0]));
          if (
            !rowDate ||
            rowDate.getFullYear() !== wantDate.getFullYear() ||
            rowDate.getMonth() !== wantDate.getMonth() ||
            rowDate.getDate() !== wantDate.getDate()
          )
            return false;
        }
        return true;
      };

      let index = written.row - 1;
      if (!matches(index)) {
        index = -1;
        for (let i = rows.length - 1; i >= 1; i--) {
          if (matches(i)) {
            index = i;
            break;
          }
        }
      }
      if (index < 1) return "mismatch";

      const sheetId = await this.getSheetId(written.sheet);
      await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId: this.spreadsheetId,
        requestBody: {
          requests: [
            {
              deleteDimension: {
                range: { sheetId, dimension: "ROWS", startIndex: index, endIndex: index + 1 },
              },
            },
          ],
        },
      });
      this.gastosCache = null;
      return "deleted";
    } catch (error) {
      Logger.error("Error deleting row from Sheets", error);
      throw new SheetsAPIError(`Failed to delete row: ${getErrorMessage(error)}`);
    }
  }

  async getGastosPorDiaDelMes(
    year: number,
    month: number
  ): Promise<{ dia: number; monto: number }[]> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const rows = await this.getGastosRows();
      const byDay = new Map<number, number>();

      for (const row of rows) {
        let rowYear = Number(row[13]);
        let rowMonth = Number(row[14]);
        let rowDay = Number(row[15]);

        if (!rowYear || !rowMonth) {
          const parts = (cellToString(row[0]) || "").split("/");
          if (parts.length === 3) {
            rowDay = Number(parts[0]);
            rowMonth = Number(parts[1]);
            rowYear = Number(parts[2]);
          }
        }

        if (rowYear !== year || rowMonth !== month) continue;
        const monto = parseFloat(cellToString(row[9]) || "0");
        if (isNaN(monto) || monto <= 0) continue;

        byDay.set(rowDay, (byDay.get(rowDay) ?? 0) + monto);
      }

      return [...byDay.entries()]
        .map(([dia, monto]) => ({ dia, monto }))
        .sort((a, b) => a.dia - b.dia);
    } catch (error) {
      Logger.error("Error reading GASTOS por dia from Sheets", error);
      throw new SheetsAPIError(`Failed to read GASTOS por dia: ${getErrorMessage(error)}`);
    }
  }

  async getGastosDelMes(
    year: number,
    month: number
  ): Promise<{ macro_categoria: string; monto: number; moneda: string }[]> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const rows = await this.getGastosRows();
      Logger.log(`getGastosDelMes: ${rows.length} rows returned, filtering for ${year}/${month}`);
      const result: { macro_categoria: string; monto: number; moneda: string }[] = [];
      for (const row of rows) {
        let rowYear = Number(row[13]);
        let rowMonth = Number(row[14]);
        if (!rowYear || !rowMonth) {
          const parts = (cellToString(row[0]) || "").split("/");
          if (parts.length === 3) {
            rowYear = Number(parts[2]);
            rowMonth = Number(parts[1]);
          }
        }
        if (rowYear !== year || rowMonth !== month) continue;
        const monto = parseFloat(cellToString(row[9]) || "0");
        if (isNaN(monto) || monto <= 0) continue;
        result.push({
          macro_categoria: (cellToString(row[3]) || "Sin categoría").trim(),
          monto,
          moneda: (cellToString(row[6]) || "ARS").trim(),
        });
      }
      return result;
    } catch (error) {
      Logger.error("Error reading GASTOS from Sheets", error);
      throw new SheetsAPIError(`Failed to read GASTOS: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Reads monthly budgets per category from the PRESUPUESTOS sheet (columns: categoria, monto).
   * Returns an empty array if the sheet doesn't exist yet.
   */
  async getPresupuestos(): Promise<{ macro_categoria: string; monto: number }[]> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const exists = await this.sheetExists("PRESUPUESTOS");
      if (!exists) {
        return [];
      }

      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: "PRESUPUESTOS!A:B",
      });
      const rows = (response.data.values as unknown[][]) || [];
      const result: { macro_categoria: string; monto: number }[] = [];

      for (let i = rows.length > 0 && rows[0]?.[0] === "categoria" ? 1 : 0; i < rows.length; i++) {
        const row = rows[i];
        const cell0 = row?.[0];
        const cell1 = row?.[1];
        const categoria = typeof cell0 === "string" ? cell0.trim() : "";
        const monto =
          typeof cell1 === "number" ? cell1 : parseFloat(typeof cell1 === "string" ? cell1 : "0");
        if (!categoria || isNaN(monto) || monto <= 0) continue;
        result.push({ macro_categoria: categoria, monto });
      }

      return result;
    } catch (error) {
      Logger.error("Error reading PRESUPUESTOS from Sheets", error);
      throw new SheetsAPIError(`Failed to read PRESUPUESTOS: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Reads the net and accumulated balance for a given month from the CUADERNO_CONTABLE
   * sheet (columns: año, mes, numero_mes, ingresos, gastos, neto_mes, acumulado). That
   * sheet computes these values via formulas over GASTOS/INGRESOS, so this just reads
   * the already-computed row. Returns null if the sheet doesn't exist or has no row
   * for that month yet.
   */
  async getCuadernoContableDelMes(
    year: number,
    month: number
  ): Promise<{ neto_mes: number; acumulado: number } | null> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const exists = await this.sheetExists("CUADERNO_CONTABLE");
      if (!exists) {
        return null;
      }

      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: "CUADERNO_CONTABLE!A:G",
      });
      const rows = (response.data.values as unknown[][]) || [];

      for (const row of rows) {
        const rowYear = Number(row[0]);
        const rowNumeroMes = Number(row[2]);
        if (rowYear !== year || rowNumeroMes !== month) continue;

        const netoRaw = (cellToString(row[5]) || "").replace(/[$,\s]/g, "");
        const acumuladoRaw = (cellToString(row[6]) || "").replace(/[$,\s]/g, "");
        const neto_mes = parseFloat(netoRaw);
        const acumulado = parseFloat(acumuladoRaw);
        if (isNaN(neto_mes) || isNaN(acumulado)) return null;

        return { neto_mes, acumulado };
      }

      return null;
    } catch (error) {
      Logger.error("Error reading CUADERNO_CONTABLE from Sheets", error);
      throw new SheetsAPIError(`Failed to read CUADERNO_CONTABLE: ${getErrorMessage(error)}`);
    }
  }

  private async getLastRow(sheetName: string): Promise<number> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    try {
      const range = `${sheetName}!A:A`;
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range,
      });
      const values = (response.data.values as unknown[][]) || [];
      return values.length > 0 ? values.length + 1 : 2;
    } catch (error) {
      Logger.error(`Error getting last row for ${sheetName}`, error);
      return 2;
    }
  }

  async sheetExists(sheetName: string): Promise<boolean> {
    if (!this.sheets) {
      return false;
    }
    try {
      const response = await this.sheets.spreadsheets.get({
        spreadsheetId: this.spreadsheetId,
      });
      const sheets = (response.data.sheets as GoogleSheetsSpreadsheet["sheets"]) || [];
      return sheets.some((sheet) => sheet?.properties?.title === sheetName);
    } catch (error) {
      Logger.error("Error checking if sheet exists", error);
      return false;
    }
  }

  /**
   * Get the AI provider preference for a user from USER_PREFERENCES sheet
   */
  async getUserAIProvider(chatId: number): Promise<string | null> {
    if (!this.sheets) {
      return null;
    }
    const sheetName = "USER_PREFERENCES";
    try {
      const exists = await this.sheetExists(sheetName);
      if (!exists) {
        return null;
      }

      const range = `${sheetName}!A:B`;
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range,
      });

      const values = (response.data.values as unknown[][]) || [];

      // Skip header row (if exists)
      for (
        let i = values.length > 0 && values[0]?.[0] === "chatId" ? 1 : 0;
        i < values.length;
        i++
      ) {
        const row = values[i];
        const cell0 = row?.[0];
        if (
          row &&
          (typeof cell0 === "string" || typeof cell0 === "number") &&
          String(cell0) === String(chatId)
        ) {
          const cell1 = row?.[1];
          return (typeof cell1 === "string" || typeof cell1 === "number" ? String(cell1) : "")
            .toLowerCase()
            .trim();
        }
      }

      return null;
    } catch (error) {
      Logger.error("Error reading AI provider from Sheets", error);
      return null;
    }
  }

  /**
   * Set the AI provider preference for a user in USER_PREFERENCES sheet
   */
  async setUserAIProvider(chatId: number, provider: string): Promise<void> {
    if (!this.sheets) {
      throw new SheetsAPIError("Sheets client not initialized");
    }
    const sheetName = "USER_PREFERENCES";
    try {
      const exists = await this.sheetExists(sheetName);
      if (!exists) {
        // Create the sheet with headers
        await this.sheets.spreadsheets.batchUpdate({
          spreadsheetId: this.spreadsheetId,
          requestBody: {
            requests: [
              {
                addSheet: {
                  properties: {
                    title: sheetName,
                  },
                },
              },
            ],
          },
        });

        // Add headers
        await this.sheets.spreadsheets.values.update({
          spreadsheetId: this.spreadsheetId,
          range: `${sheetName}!A1:B1`,
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [["chatId", "ai_provider"]],
          },
        });
      }

      // Check if user preference already exists
      const range = `${sheetName}!A:B`;
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range,
      });

      const values = (response.data.values as unknown[][]) || [];
      let userRowIndex = -1;

      // Skip header row
      for (
        let i = values.length > 0 && values[0]?.[0] === "chatId" ? 1 : 0;
        i < values.length;
        i++
      ) {
        const row = values[i];
        const cell0 = row?.[0];
        if (
          row &&
          (typeof cell0 === "string" || typeof cell0 === "number") &&
          String(cell0) === String(chatId)
        ) {
          userRowIndex = i + 1; // +1 because Sheets is 1-indexed
          break;
        }
      }

      if (userRowIndex > 0) {
        // Update existing row
        await this.sheets.spreadsheets.values.update({
          spreadsheetId: this.spreadsheetId,
          range: `${sheetName}!B${userRowIndex}`,
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [[provider]],
          },
        });
      } else {
        // Add new row
        const lastRow = values.length + 1;
        await this.sheets.spreadsheets.values.update({
          spreadsheetId: this.spreadsheetId,
          range: `${sheetName}!A${lastRow}:B${lastRow}`,
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [[String(chatId), provider]],
          },
        });
      }
    } catch (error) {
      Logger.error("Error writing AI provider to Sheets", error);
      throw new SheetsAPIError(`Failed to write AI provider: ${getErrorMessage(error)}`);
    }
  }
}
