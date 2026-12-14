import { describe, expect, it } from "vitest";
import {
  emptySettingsForm,
  settingsFieldNames,
  toSettingsUpdatePayload,
  validateSettingsForm,
  type SettingsForm,
} from "./-admin.settings.helpers";

describe("admin settings helpers", () => {
  it("builds an empty form with every editable setting field", () => {
    expect(emptySettingsForm()).toEqual({
      ...Object.fromEntries(settingsFieldNames.map((name) => [name, ""])),
      show_brand_text: false,
    });
  });

  it("sends only editable settings fields and numeric media ids", () => {
    const form: SettingsForm = {
      ...emptySettingsForm(),
      brand: "Indobraga QA",
      email: "qa@example.com",
      show_brand_text: false,
      logo_media_file_id: 12,
      logo_url: "https://cdn.example.test/logo.webp",
      contact_hero_media_file_id: 24,
      contact_hero_image_url: "https://cdn.example.test/contact.webp",
      og_media_file_id: 42,
      og_image_url: "https://cdn.example.test/og.webp",
    };

    expect(toSettingsUpdatePayload(form)).toEqual({
      ...Object.fromEntries(settingsFieldNames.map((name) => [name, form[name]])),
      show_brand_text: false,
      logo_media_file_id: 12,
      contact_hero_media_file_id: 24,
      og_media_file_id: 42,
    });
    expect(toSettingsUpdatePayload(form)).not.toHaveProperty("logo_url");
    expect(toSettingsUpdatePayload(form)).not.toHaveProperty("contact_hero_image_url");
    expect(toSettingsUpdatePayload(form)).not.toHaveProperty("og_image_url");
  });

  it("omits media ids when the form only has preview URLs", () => {
    const form: SettingsForm = {
      ...emptySettingsForm(),
      logo_url: "https://cdn.example.test/current-logo.webp",
      contact_hero_image_url: "https://cdn.example.test/current-contact.webp",
      og_image_url: "https://cdn.example.test/current-og.webp",
    };

    expect(toSettingsUpdatePayload(form)).not.toHaveProperty("logo_media_file_id");
    expect(toSettingsUpdatePayload(form)).not.toHaveProperty("contact_hero_media_file_id");
    expect(toSettingsUpdatePayload(form)).not.toHaveProperty("og_media_file_id");
  });

  describe("validateSettingsForm", () => {
    const valid: SettingsForm = {
      ...emptySettingsForm(),
      brand: "Indobraga",
      email: "indobraga@gmail.com",
      whatsapp: "0852-2300-0039",
      instagram: "@indobraga",
    };

    it("accepts a complete form, including an Instagram profile URL", () => {
      expect(validateSettingsForm(valid)).toEqual({});
      expect(
        validateSettingsForm({ ...valid, instagram: "https://www.instagram.com/indobraga/" }),
      ).toEqual({});
    });

    it("requires brand, email, WhatsApp and Instagram (QA D5)", () => {
      expect(
        validateSettingsForm({ ...valid, brand: " ", email: "", whatsapp: "", instagram: "@" }),
      ).toEqual({
        brand: "Nama merek wajib diisi.",
        email: "Email resmi wajib diisi.",
        whatsapp: "Nomor WhatsApp wajib diisi.",
        instagram: "Instagram wajib diisi.",
      });
    });

    it("rejects formats the API would refuse", () => {
      expect(
        validateSettingsForm({
          ...valid,
          email: "indobraga@gmail.c",
          whatsapp: "bukan-nomor",
          instagram: "indo braga!",
        }),
      ).toEqual({
        email: "Format email belum valid.",
        whatsapp:
          "Nomor WhatsApp belum valid. Gunakan format seperti 0852xxxxxxxx atau 62852xxxxxxxx.",
        instagram: "Username Instagram hanya boleh berisi huruf, angka, titik, dan garis bawah.",
      });
    });
  });
});
