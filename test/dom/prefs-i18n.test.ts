import { beforeEach, describe, expect, it } from "vitest";
import { applyI18n, ensureLocale, t } from "../../src/i18n";
import { en } from "../../src/locales/en";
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

describe("i18n", () => {
  it("keeps identical keys across all six locale tables", () => {
    const baseKeys = Object.keys(en).sort();
    for (const table of [pt, es, fr, de, itTable]) {
      expect(Object.keys(table).sort()).toEqual(baseKeys);
    }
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
