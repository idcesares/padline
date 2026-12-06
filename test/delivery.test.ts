/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import headersRaw from "../public/_headers?raw";
import wranglerRaw from "../wrangler.jsonc?raw";
import { SECURITY_HEADERS } from "../worker/index";

type WranglerConfig = {
  workers_dev?: boolean;
  preview_urls?: boolean;
  assets?: {
    not_found_handling?: string;
    run_worker_first?: boolean | string[];
  };
};

function parseJsonc<T>(raw: string): T {
  const withoutComments = raw.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('"') ? match : ""),
  );
  return JSON.parse(withoutComments.replace(/,\s*([}\]])/g, "$1")) as T;
}

function parseHeadersFile(raw: string): Map<string, Map<string, string>> {
  const blocks = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^\s/.test(rawLine)) {
      current = blocks.get(trimmed) ?? new Map<string, string>();
      blocks.set(trimmed, current);
      continue;
    }
    const colon = trimmed.indexOf(":");
    if (current && colon > 0) {
      const name = trimmed.slice(0, colon).trim().toLowerCase();
      const value = trimmed.slice(colon + 1).trim();
      current.set(name, value);
    }
  }
  return blocks;
}

export function auditDeliveryConfig(input: {
  wranglerJsonc: string;
  headersFile: string;
  publicFiles: readonly string[];
}): string[] {
  const violations: string[] = [];
  const config = parseJsonc<WranglerConfig>(input.wranglerJsonc);
  const headers = parseHeadersFile(input.headersFile);

  if (config.workers_dev !== false) {
    violations.push(
      'wrangler.jsonc: set "workers_dev": false so *.workers.dev cannot bypass WAF/Access.',
    );
  }
  if (config.preview_urls !== false) {
    violations.push(
      'wrangler.jsonc: set "preview_urls": false so preview URLs cannot bypass WAF/Access.',
    );
  }
  if (config.assets?.not_found_handling !== "none") {
    violations.push(
      'wrangler.jsonc: set assets.not_found_handling to "none" so missing /assets/* 404 instead of caching index.html as JS (ADR-0004).',
    );
  }

  const rwf = config.assets?.run_worker_first;
  if (!Array.isArray(rwf) || rwf[0] !== "/*") {
    violations.push(
      'wrangler.jsonc: assets.run_worker_first must be an array starting with "/*" so /api, /parties, /admin and crawlers always hit the Worker.',
    );
  } else {
    const excluded = rwf.slice(1).filter((p) => p.startsWith("!")).map((p) => p.slice(1));
    const nonExcluded = rwf.slice(1).filter((p) => !p.startsWith("!"));
    if (nonExcluded.length > 0) {
      violations.push(
        `wrangler.jsonc: unexpected non-exclusion entries in run_worker_first (${nonExcluded.join(", ")}); use "/*" followed only by "!<static-path>" exclusions.`,
      );
    }

    const expectedExcluded = ["/assets/*", ...input.publicFiles.map((f) => `/${f}`)].sort();
    const actualExcluded = [...excluded].sort();
    for (const path of expectedExcluded) {
      if (!excluded.includes(path)) {
        violations.push(
          `wrangler.jsonc: add "!${path}" to assets.run_worker_first so static files stay edge-served.`,
        );
      }
    }
    for (const path of actualExcluded) {
      if (!expectedExcluded.includes(path)) {
        violations.push(
          `wrangler.jsonc: remove stale or unsafe exclusion "!${path}" from assets.run_worker_first (not in public/ and not /assets/*).`,
        );
      }
    }

    for (const path of excluded) {
      const block = headers.get(path);
      if (!block) {
        violations.push(
          `public/_headers: add a "${path}" block with security headers because run_worker_first skips the Worker for it.`,
        );
        continue;
      }
      for (const [name, expected] of Object.entries(SECURITY_HEADERS)) {
        if (block.get(name) !== expected) {
          violations.push(
            `public/_headers: "${path}" must set "${name}: ${expected}" to match worker/index.ts.`,
          );
        }
      }
      if (path === "/assets/*" && !block.get("cache-control")?.includes("immutable")) {
        violations.push(
          'public/_headers: "/assets/*" must include "immutable" in Cache-Control for hashed chunks.',
        );
      }
    }
  }

  return violations;
}

const publicEntries = Object.keys(import.meta.glob("../public/*", { query: "?url", import: "default" }))
  .map((p) => p.slice("../public/".length))
  .filter((name) => name !== "_headers")
  .sort();

describe("Cloudflare delivery and security header contract (ADR-0004)", () => {
  it("keeps wrangler.jsonc, public/_headers, public/ files, and worker/index.ts in sync", () => {
    expect(publicEntries.length).toBeGreaterThan(0);
    expect(
      auditDeliveryConfig({
        wranglerJsonc: wranglerRaw,
        headersFile: headersRaw,
        publicFiles: publicEntries,
      }),
    ).toEqual([]);
  });

  it("catches run_worker_first missing /* or /assets/* (regression in 29b3028 -> fc412b6)", () => {
    const broken = wranglerRaw.replace(
      /"run_worker_first":\s*\[[\s\S]*?\]/,
      '"run_worker_first": ["/", "/index.html"]',
    );
    const violations = auditDeliveryConfig({
      wranglerJsonc: broken,
      headersFile: headersRaw,
      publicFiles: publicEntries,
    });
    expect(violations).toEqual(
      expect.arrayContaining([expect.stringContaining('starting with "/*"')]),
    );
  });

  it("catches single-page-application not_found_handling (regression in fc412b6 -> 0c3ad41)", () => {
    const broken = wranglerRaw.replace(
      '"not_found_handling": "none"',
      '"not_found_handling": "single-page-application"',
    );
    const violations = auditDeliveryConfig({
      wranglerJsonc: broken,
      headersFile: headersRaw,
      publicFiles: publicEntries,
    });
    expect(violations).toEqual(
      expect.arrayContaining([expect.stringContaining('not_found_handling to "none"')]),
    );
  });

  it("catches missing HSTS in public/_headers (regression in 52fb509 -> e817587)", () => {
    const broken = headersRaw
      .split(/\r?\n/)
      .filter((line) => !line.toLowerCase().includes("strict-transport-security"))
      .join("\n");
    const violations = auditDeliveryConfig({
      wranglerJsonc: wranglerRaw,
      headersFile: broken,
      publicFiles: publicEntries,
    });
    expect(violations).toEqual(
      expect.arrayContaining([expect.stringContaining("strict-transport-security")]),
    );
  });

  it("catches an unconfigured new static file in public/", () => {
    const violations = auditDeliveryConfig({
      wranglerJsonc: wranglerRaw,
      headersFile: headersRaw,
      publicFiles: [...publicEntries, "security.txt"],
    });
    expect(violations).toEqual(
      expect.arrayContaining([expect.stringContaining("!/security.txt")]),
    );
  });
});
