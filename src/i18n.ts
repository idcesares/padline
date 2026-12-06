import { en, type Key, type Table } from "./locales/en";
import { getLang, type Lang } from "./prefs";

const loaded: Partial<Record<Lang, Table>> = { en };

const loaders: Record<Exclude<Lang, "en">, () => Promise<{ default: Table }>> = {
  pt: () => import("./locales/pt"),
  es: () => import("./locales/es"),
  fr: () => import("./locales/fr"),
  de: () => import("./locales/de"),
  it: () => import("./locales/it"),
};

/**
 * Loads the translation table for `lang` on demand (English is bundled inline
 * as the fallback). Safe to call repeatedly; failures fall back to English.
 */
export async function ensureLocale(lang: Lang = getLang()): Promise<void> {
  if (loaded[lang] || lang === "en") return;
  try {
    const mod = await loaders[lang]();
    loaded[lang] = mod.default;
  } catch {
    /* keep English fallback if the locale chunk cannot be fetched */
  }
}

/** BCP 47 tag per language, for <html lang> and Intl. Portuguese is the Brazilian one. */
const LOCALE: Record<Lang, string> = {
  en: "en",
  pt: "pt-BR",
  es: "es",
  fr: "fr",
  de: "de",
  it: "it",
};

/** Each language in its own name, for the picker. */
export const LANG_NAMES: Record<Lang, string> = {
  en: "English",
  pt: "Português",
  es: "Español",
  fr: "Français",
  de: "Deutsch",
  it: "Italiano",
};

type PlaceholderNames<S extends string> =
  S extends `${string}{${infer Name}}${infer Rest}` ? Name | PlaceholderNames<Rest> : never;

type VarsFor<K extends Key> = [PlaceholderNames<(typeof en)[K]>] extends [never]
  ? []
  : [vars: Record<PlaceholderNames<(typeof en)[K]>, string>];

const isKey = (key: string): key is Key => Object.hasOwn(en, key);

export function t<K extends Key>(key: K, ...args: VarsFor<K>): string {
  const table = loaded[getLang()] ?? en;
  let s: string = table[key] ?? en[key];
  const vars = args[0] as Record<string, string> | undefined;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, v);
  return s;
}

function lookup(key: string): string {
  const table = loaded[getLang()] ?? en;
  return isKey(key) ? (table[key] ?? en[key]) : key;
}

/** Fills every [data-i18n], [data-i18n-ph] and [data-i18n-aria] under `root`. */
export function applyI18n(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => {
    el.textContent = lookup(el.dataset.i18n!);
  });
  root.querySelectorAll<HTMLInputElement>("[data-i18n-ph]").forEach((el) => {
    el.placeholder = lookup(el.dataset.i18nPh!);
  });
  root.querySelectorAll<HTMLElement>("[data-i18n-aria]").forEach((el) => {
    el.setAttribute("aria-label", lookup(el.dataset.i18nAria!));
  });
  document.documentElement.lang = LOCALE[getLang()];
}

/** "2 min ago", "yesterday", "3 days ago", in the visitor's language. */
export function ago(at: number, now = Date.now()): string {
  const secs = Math.round((at - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat(LOCALE[getLang()], { numeric: "auto" });
  const abs = Math.abs(secs);
  if (abs < 60) return t("ago.now");
  if (abs < 3600) return rtf.format(Math.round(secs / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(secs / 3600), "hour");
  return rtf.format(Math.round(secs / 86400), "day");
}

export function formatDate(at: number): string {
  return new Intl.DateTimeFormat(LOCALE[getLang()], {
    dateStyle: "medium",
  }).format(at);
}

/** Date and time, for the operator's log where two entries can share a day. */
export function formatDateTime(at: number): string {
  return new Intl.DateTimeFormat(LOCALE[getLang()], {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(at);
}
