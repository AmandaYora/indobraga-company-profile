import type { AdminContentItem, AdminMedia } from "@/lib/api-models";

export type FieldValue = unknown;

export type ResourceField = {
  name: string;
  label: string;
  type?:
    | "text"
    | "textarea"
    | "number"
    | "select"
    | "checkbox"
    | "media"
    | "media-multi"
    | "paragraphs"
    | "hidden";
  required?: boolean;
  /** Only mandatory while the content status is "published" (e.g. a logo for a client logo). */
  requiredWhenPublished?: boolean;
  placeholder?: string;
  hint?: string;
  options?: { value: string; label: string }[];
  valueType?: "string" | "number";
  usage?: "hero" | "partner" | "portfolio" | "machine" | "gallery" | "news" | "og" | "other";
  max?: number;
};

export function mediaForItem<TItem extends AdminContentItem>(
  item: TItem,
  fieldName: string,
  mediaById: Map<number, AdminMedia>,
) {
  const embeddedMedia = item[mediaPreviewFieldName(fieldName)];

  if (isAdminMediaPreview(embeddedMedia)) {
    return embeddedMedia;
  }

  return mediaForValue(item[fieldName], mediaById);
}

export function mediaForValue(value: unknown, mediaById: Map<number, AdminMedia>) {
  return typeof value === "number" ? mediaById.get(value) : undefined;
}

export function mediaPreviewFieldName(fieldName: string) {
  if (
    fieldName === "media_file_id" ||
    fieldName === "media_id" ||
    fieldName.endsWith("_media_file_id") ||
    fieldName.endsWith("_media_id")
  ) {
    return fieldName.slice(0, -3);
  }

  return `${fieldName}_preview`;
}

/**
 * Companion key that holds the AdminMedia preview objects for a multi-image
 * field, parallel to the id array. e.g. `media_file_ids` -> `media_files`.
 * It is never sent to the API (normalizePayload drops unknown keys).
 */
export function mediaGalleryPreviewFieldName(fieldName: string) {
  if (fieldName.endsWith("_ids")) {
    return `${fieldName.slice(0, -4)}s`;
  }

  return `${fieldName}_previews`;
}

export function asMediaArray(value: unknown): AdminMedia[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter(
    (item): item is AdminMedia =>
      typeof item === "object" && item !== null && "id" in item && typeof item.id === "number",
  );
}

export function asNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((item): item is number => typeof item === "number");
}

function isAdminMediaPreview(value: unknown): value is AdminMedia {
  return (
    typeof value === "object" && value !== null && "id" in value && typeof value.id === "number"
  );
}

export type NormalizePayloadOptions = {
  /**
   * Editing an existing item: send `null` for optional text fields the admin emptied, so the
   * backend clears them. Omitting them would mean "unchanged" and the old text would stay
   * live while the admin is told the save succeeded (QA D2).
   */
  clearEmptyOptionalText?: boolean;
};

function isClearableTextField(field: ResourceField | undefined): field is ResourceField {
  return (
    field !== undefined &&
    (field.type === undefined || field.type === "text" || field.type === "textarea") &&
    !field.required &&
    !field.requiredWhenPublished &&
    // An empty slug is regenerated from the title by the backend, never cleared.
    field.name !== "slug"
  );
}

/**
 * The API returns paragraph content as a string array. An untouched textarea keeps that
 * array, and `String(["p1", "p2"])` would merge every paragraph into one "p1,p2" (QA D1).
 */
function toParagraphs(value: FieldValue): string[] {
  const parts = Array.isArray(value)
    ? value.map((item) => String(item))
    : String(value).split(/\n+/);

  return parts.map((item) => item.trim()).filter(Boolean);
}

const OMIT = Symbol("omit");

function normalizeFieldValue(
  field: ResourceField | undefined,
  value: FieldValue,
  options: NormalizePayloadOptions,
): unknown {
  if (value === "" || value === undefined || value === null) {
    return options.clearEmptyOptionalText && isClearableTextField(field) ? null : OMIT;
  }
  if (field?.type === "paragraphs") {
    return toParagraphs(value);
  }
  if (field?.type === "select" && field.valueType === "number") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : OMIT;
  }

  return value;
}

export function normalizePayload(
  values: Record<string, FieldValue>,
  fields: ResourceField[],
  options: NormalizePayloadOptions = {},
) {
  const fieldMap = new Map(fields.map((field) => [field.name, field]));
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    const field = fieldMap.get(key);
    if (!field && key !== "status") {
      continue;
    }
    const normalized = normalizeFieldValue(field, value, options);
    if (normalized !== OMIT) {
      payload[key] = normalized;
    }
  }

  return payload;
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }

  if (typeof value === "string") {
    return value.trim() === "";
  }

  if (Array.isArray(value)) {
    return value.length === 0;
  }

  return false;
}

/**
 * Client-side mirror of the API's required-field rules, so empty required inputs
 * are flagged next to the field immediately (QA IB-10) instead of via a vague toast.
 */
export function validateRequiredFields(
  values: Record<string, FieldValue>,
  fields: ResourceField[],
): Record<string, string> {
  const errors: Record<string, string> = {};
  const publishing = values.status === "published";

  for (const field of fields) {
    if (field.type === "hidden") {
      continue;
    }

    const mustHaveValue = field.required || (publishing && field.requiredWhenPublished);
    if (!mustHaveValue || !isEmptyValue(values[field.name])) {
      continue;
    }

    const isMedia = field.type === "media" || field.type === "media-multi";
    errors[field.name] = isMedia
      ? `${field.label} wajib diunggah${field.requiredWhenPublished && !field.required ? " sebelum ditayangkan" : ""}.`
      : `${field.label} wajib diisi${field.requiredWhenPublished && !field.required ? " sebelum ditayangkan" : ""}.`;
  }

  return errors;
}
