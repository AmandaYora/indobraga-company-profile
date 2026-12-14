import { describe, expect, it } from "vitest";
import {
  RECIPIENT_TEMPLATE_HEADERS,
  RECIPIENT_TEMPLATE_SAMPLE,
  buildRecipientImport,
} from "@/routes/-admin.email-blast.helpers";
import { buildTemplateSheet, readFirstSheetRows, templateToBlob } from "./recipient-spreadsheet";

// Uses the real read-excel-file / write-excel-file packages (no mocks): the bulk import
// shipped broken because only pre-parsed arrays were ever tested (QA BULK-1 / BULK-2).
describe("recipient spreadsheet round trip", () => {
  it("reads back the downloadable template as rows the import accepts", async () => {
    const blob = await templateToBlob(
      buildTemplateSheet(RECIPIENT_TEMPLATE_HEADERS, RECIPIENT_TEMPLATE_SAMPLE),
    );
    const rows = await readFirstSheetRows(blob);

    expect(rows[0]).toEqual(RECIPIENT_TEMPLATE_HEADERS);
    expect(rows).toHaveLength(RECIPIENT_TEMPLATE_SAMPLE.length + 1);

    const result = buildRecipientImport(rows, "template.xlsx");
    expect(result.error).toBeUndefined();
    expect(result.validRecipients).toHaveLength(RECIPIENT_TEMPLATE_SAMPLE.length);
    expect(result.invalidRows).toEqual([]);
  });

  it("reads only the first sheet of a multi-row file", async () => {
    const sheet = buildTemplateSheet(
      ["nama", "email", "perusahaan"],
      Array.from({ length: 200 }, (_, index) => [
        `Pelanggan ${index}`,
        `p${index}@contoh.co.id`,
        `PT ${index}`,
      ]),
    );
    const rows = await readFirstSheetRows(await templateToBlob(sheet));
    const result = buildRecipientImport(rows, "penerima-200.xlsx");

    expect(result.error).toBeUndefined();
    expect(result.validRecipients).toHaveLength(200);
    expect(result.variableKeys).toEqual(["nama", "email", "perusahaan"]);
  });
});
