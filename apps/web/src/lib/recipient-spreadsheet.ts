import type { SheetData } from "write-excel-file/browser";

/**
 * Thin wrappers around the Excel libraries used by the bulk email import.
 *
 * Both libraries changed their APIs in major versions (read-excel-file v9 returns every
 * sheet as `{ sheet, data }`; write-excel-file v4 returns `{ toBlob, toFile }` instead of
 * taking a `fileName` option). Keeping the calls here, typed against the installed
 * versions and covered by a round-trip test, stops a silent API change from breaking the
 * import or the template download again (QA BULK-1 / BULK-2).
 */

type ExcelInput = Blob | ArrayBuffer;

/** Rows of the first sheet, header row included. */
export async function readFirstSheetRows(input: ExcelInput): Promise<unknown[][]> {
  const { default: readXlsxFile } = await import("read-excel-file/browser");
  const sheets = await readXlsxFile(input);

  return (sheets[0]?.data ?? []) as unknown[][];
}

export function buildTemplateSheet(
  headers: readonly string[],
  sampleRows: readonly string[][],
): SheetData {
  return [
    headers.map((label) => ({ value: label, fontWeight: "bold" as const })),
    ...sampleRows.map((row) => row.map((cell) => ({ value: cell }))),
  ];
}

export async function templateToBlob(sheet: SheetData): Promise<Blob> {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");

  return writeXlsxFile(sheet).toBlob();
}

/** Builds the workbook and triggers the browser download. */
export async function downloadTemplate(sheet: SheetData, fileName: string): Promise<void> {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");

  await writeXlsxFile(sheet).toFile(fileName);
}
