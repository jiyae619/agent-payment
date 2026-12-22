// Brands whose own store isn't at <brand>.com. The drafter sometimes guesses the obvious address
// (brooks.com is an automation company), which would block the store the shopper named and allow
// one they didn't. Add a brand here only after opening both addresses.
const BRAND_SITES: Record<string, string> = {
  "brooks.com": "brooksrunning.com",
  "altra.com": "altrarunning.com",
};

// The guess is corrected unless the shopper typed that address themselves: their words win.
export function brandSite(domain: string, sourceText: string): string {
  const d = domain.trim().toLowerCase();
  const guess = d.replace(/^www\./, "");
  if (!Object.hasOwn(BRAND_SITES, guess)) return d;
  const typed = sourceText.toLowerCase().split(/[^a-z0-9.-]+/).some((w) => w.replace(/^www\./, "").replace(/\.+$/, "") === guess);
  return typed ? d : BRAND_SITES[guess];
}
