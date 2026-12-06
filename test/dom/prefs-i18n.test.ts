/// <reference types="vite/client" />
import { beforeEach, describe, expect, it } from "vitest";
import { CATEGORIES } from "../../shared/moderation";
import { applyI18n, ensureLocale, t } from "../../src/i18n";
import { en, type Key, type Table } from "../../src/locales/en";
import de from "../../src/locales/de";
import es from "../../src/locales/es";
import fr from "../../src/locales/fr";
import itTable from "../../src/locales/it";
import pt from "../../src/locales/pt";
import {
  applyTheme,
  getIdentity,
  getLang,
  getRecent,
  getTheme,
  LANGS,
  PALETTE,
  resetLangCache,
  setLang,
  setTheme,
  touchRecent,
} from "../../src/prefs";

beforeEach(() => {
  localStorage.clear();
  resetLangCache();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("lang");
});

describe("prefs", () => {
  it("persists theme and updates html[data-theme]", () => {
    expect(getTheme()).toBe("system");
    setTheme("dark");
    expect(getTheme()).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    setTheme("system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    applyTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("ignores an unknown stored language and honors a valid one", () => {
    localStorage.setItem("padline:lang", "xx");
    expect(LANGS).toContain(getLang());
    resetLangCache();
    setLang("pt");
    expect(getLang()).toBe("pt");
    resetLangCache();
    expect(getLang()).toBe("pt");
  });

  it("generates a stable presence identity", () => {
    const first = getIdentity();
    expect(PALETTE).toContain(first.color);
    expect(first.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    expect(getIdentity()).toEqual(first);
  });

  it("deduplicates recent pads and caps the list at 8", () => {
    for (let i = 1; i <= 10; i++) touchRecent(`pad-${i}`);
    expect(getRecent()).toHaveLength(8);
    expect(getRecent()[0].slug).toBe("pad-10");
    touchRecent("pad-5");
    expect(getRecent()[0].slug).toBe("pad-5");
    expect(getRecent().filter((r) => r.slug === "pad-5")).toHaveLength(1);
  });
});

const LOCALES: Record<string, Table> = { pt, es, fr, de, it: itTable };
const placeholdersOf = (value: string): string[] =>
  [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

const srcModules = import.meta.glob("../../src/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

// Dynamic key families constructed via template literals in src/*.ts (checked by tsc).
const DYNAMIC_KEY_FAMILIES = [
  /^s\./,
  /^cat\./,
  /^a\.f\./,
  /^a\.act\./,
  /^a\.done\./,
  /^st\.(?:full|tooLarge)\.[tb]$/,
];

// Strings the approved design (docs/design/mockup.html) uses for screens not
// built yet: the phone Edit/Preview toggle and the generic error notice. They
// stay translated so building those screens does not reopen six locales.
const RESERVED_FROM_MOCKUP = ["e.edit", "st.error.t", "st.error.b"] as const;

describe("i18n", () => {
  it("keeps identical keys and {var} placeholders across all six locale tables", () => {
    const baseKeys = (Object.keys(en) as Key[]).sort();
    for (const [lang, table] of Object.entries(LOCALES)) {
      expect(Object.keys(table).sort(), `${lang} key list`).toEqual(baseKeys);
      for (const key of baseKeys) {
        expect(
          placeholdersOf(table[key]),
          `${lang}["${key}"] placeholders must match en["${key}"]`,
        ).toEqual(placeholdersOf(en[key]));
      }
    }
  });

  it("uses only valid en keys in data-i18n* attributes and leaves no dead locale keys", () => {
    const invalidAttrs: string[] = [];
    const referencedLiterals = new Set<string>();

    for (const [file, source] of Object.entries(srcModules)) {
      for (const match of source.matchAll(/data-i18n(?:-(?:ph|aria))?="([^"]+)"/g)) {
        const attr = match[1];
        if (attr === "cat.${c}") {
          for (const c of CATEGORIES) {
            expect(Object.hasOwn(en, `cat.${c}`), `missing en["cat.${c}"]`).toBe(true);
          }
          continue;
        }
        if (attr.includes("${")) {
          invalidAttrs.push(`${file}: unexpected dynamic data-i18n attribute "${attr}"`);
          continue;
        }
        if (!Object.hasOwn(en, attr)) {
          invalidAttrs.push(`${file}: unknown data-i18n key "${attr}" (add it to src/locales/*.ts or fix the typo)`);
        }
        referencedLiterals.add(attr);
      }
      for (const match of source.matchAll(/["']([a-z][a-zA-Z0-9._-]+)["']/g)) {
        if (Object.hasOwn(en, match[1])) referencedLiterals.add(match[1]);
      }
    }

    expect(invalidAttrs).toEqual([]);

    for (const key of RESERVED_FROM_MOCKUP) {
      expect(Object.hasOwn(en, key), `reserved key "${key}" is missing from en`).toBe(true);
    }

    const reserved: readonly string[] = RESERVED_FROM_MOCKUP;
    const unused = (Object.keys(en) as Key[]).filter(
      (key) =>
        !referencedLiterals.has(key) &&
        !reserved.includes(key) &&
        !DYNAMIC_KEY_FAMILIES.some((re) => re.test(key)),
    );
    expect(
      unused,
      "remove unused keys from all 6 src/locales/*.ts tables (or reference them in src/)",
    ).toEqual([]);
  });

  it("lazy-loads a non-English locale, interpolates variables and updates DOM attributes", async () => {
    setLang("pt");
    await ensureLocale("pt");
    expect(t("l.open")).toBe("Abrir");
    expect(t("a.shown", { n: "12" })).toBe("12 exibidos");

    const host = document.createElement("div");
    host.innerHTML =
      '<span data-i18n="l.open"></span><input data-i18n-ph="l.ph" data-i18n-aria="e.more">';
    applyI18n(host);

    expect(host.querySelector("span")?.textContent).toBe("Abrir");
    expect(host.querySelector("input")?.placeholder).toBe(pt["l.ph"]);
    expect(host.querySelector("input")?.getAttribute("aria-label")).toBe(pt["e.more"]);
    expect(document.documentElement.lang).toBe("pt-BR");
  });
});

// Compile-time checks verified by `tsc -p test/dom/tsconfig.json --noEmit`:
function _typeAssertions() {
  // @ts-expect-error unknown key must fail typecheck
  t("not.a.real.key");
  // @ts-expect-error missing required {n} placeholder must fail typecheck
  t("a.shown");
  // @ts-expect-error wrong placeholder name must fail typecheck
  t("a.shown", { count: "5" });
  // @ts-expect-error extra vars on placeholder-free key must fail typecheck
  t("l.open", { n: "1" });
}
void _typeAssertions;
