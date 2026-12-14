import { isValidEmail } from "@/lib/email-address";
import type { FieldErrors } from "@/lib/form-errors";
import { isValidPhoneInput } from "@/lib/lead-contact";

export const settingsFieldNames = [
  "brand",
  "legal_name",
  "email",
  "phone",
  "whatsapp",
  "instagram",
  "contact_person",
  "contact_role",
  "address",
  "seo_title",
  "seo_description",
] as const;

export type SettingsForm = Record<(typeof settingsFieldNames)[number], string> & {
  show_brand_text: boolean;
  logo_media_file_id?: number;
  logo_url?: string | null;
  footer_logo_media_file_id?: number;
  footer_logo_url?: string | null;
  og_media_file_id?: number;
  og_image_url?: string | null;
  contact_hero_media_file_id?: number;
  contact_hero_image_url?: string | null;
};

export type SettingsUpdatePayload = Record<(typeof settingsFieldNames)[number], string> & {
  show_brand_text: boolean;
  logo_media_file_id?: number;
  footer_logo_media_file_id?: number;
  og_media_file_id?: number;
  contact_hero_media_file_id?: number;
};

export function emptySettingsForm(): SettingsForm {
  return {
    brand: "",
    legal_name: "",
    email: "",
    phone: "",
    whatsapp: "",
    instagram: "",
    contact_person: "",
    contact_role: "",
    address: "",
    seo_title: "",
    seo_description: "",
    show_brand_text: false,
  };
}

export function toSettingsUpdatePayload(form: SettingsForm): SettingsUpdatePayload {
  const payload = Object.fromEntries(
    settingsFieldNames.map((name) => [name, form[name]]),
  ) as SettingsUpdatePayload;

  payload.show_brand_text = form.show_brand_text;

  if (typeof form.logo_media_file_id === "number") {
    payload.logo_media_file_id = form.logo_media_file_id;
  }
  if (typeof form.footer_logo_media_file_id === "number") {
    payload.footer_logo_media_file_id = form.footer_logo_media_file_id;
  }
  if (typeof form.og_media_file_id === "number") {
    payload.og_media_file_id = form.og_media_file_id;
  }
  if (typeof form.contact_hero_media_file_id === "number") {
    payload.contact_hero_media_file_id = form.contact_hero_media_file_id;
  }

  return payload;
}

export function validateSettingsForm(form: SettingsForm): FieldErrors {
  const next: FieldErrors = {};
  if (!form.brand.trim()) {
    next.brand = "Nama merek wajib diisi.";
  }
  // Email and Instagram are always shown on the public site (footer, Kontak) and stored as
  // NOT NULL, so they are required here instead of failing with a server error (QA D5).
  const email = form.email.trim();
  if (!email) {
    next.email = "Email resmi wajib diisi.";
  } else if (!isValidEmail(email)) {
    next.email = "Format email belum valid.";
  }
  if (!form.whatsapp.trim()) {
    next.whatsapp = "Nomor WhatsApp wajib diisi.";
  } else if (!isValidPhoneInput(form.whatsapp)) {
    next.whatsapp =
      "Nomor WhatsApp belum valid. Gunakan format seperti 0852xxxxxxxx atau 62852xxxxxxxx.";
  }
  const instagram = form.instagram.trim().replace(/^@+/, "");
  if (!instagram) {
    next.instagram = "Instagram wajib diisi.";
  } else if (!/^[A-Za-z0-9._]{1,30}$/.test(instagram) && !/instagram\.com\//i.test(instagram)) {
    next.instagram = "Username Instagram hanya boleh berisi huruf, angka, titik, dan garis bawah.";
  }
  return next;
}
