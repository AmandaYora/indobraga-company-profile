import { LEAD_SOURCE_MAX_LENGTH, leadSourceFromReferer } from "@/leads/lead-source";

describe("leadSourceFromReferer", () => {
  it("falls back to website when there is no referer", () => {
    expect(leadSourceFromReferer(undefined)).toBe("website");
    expect(leadSourceFromReferer("   ")).toBe("website");
  });

  it("drops the query string and hash of ad links", () => {
    expect(
      leadSourceFromReferer(
        "https://indobraga.com/kontak?utm_source=instagram&utm_medium=paid_social&fbclid=IwAR0abc#form",
      ),
    ).toBe("https://indobraga.com/kontak");
  });

  it("caps long paths at the column length", () => {
    const source = leadSourceFromReferer(`https://indobraga.com/berita/${"a".repeat(300)}`);
    expect(source).toHaveLength(LEAD_SOURCE_MAX_LENGTH);
    expect(source.startsWith("https://indobraga.com/berita/")).toBe(true);
  });

  it("caps non-URL values too", () => {
    expect(leadSourceFromReferer("x".repeat(500))).toHaveLength(LEAD_SOURCE_MAX_LENGTH);
  });
});
