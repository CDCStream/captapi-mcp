/**
 * Platform filter for CAPTAPI_PLATFORMS (same rules as the hosted
 * `https://api.captapi.com/mcp?platforms=...`).
 *
 * Input is a comma list, normalised (trim, lowercase, `-` and spaces -> `_`),
 * so `TikTok-Shop` == `tiktok_shop`. Any endpoint `platform` value is accepted
 * as-is; the aliases below expand to several platforms (an alias wins over a
 * same-named platform id). Account and utility tools are always included.
 *
 * Hand-written (not generated). The two tables below are duplicated in
 * backend/app/services/mcp_catalog.py; backend test_mcp_platform_filter.py
 * reads the JSON between the markers and checks both copies match, so keep
 * them strict JSON.
 */

import type { Endpoint } from "./catalog.js";

// prettier-ignore
export const ALWAYS_INCLUDED_PLATFORMS: readonly string[] = /* always:begin */ ["account", "utilities"] /* always:end */;

// prettier-ignore
export const PLATFORM_ALIASES: Readonly<Record<string, readonly string[]>> = /* aliases:begin */ {
  "facebook": ["facebook", "facebook_events", "facebook_marketplace", "facebook_ad_library"],
  "x": ["twitter"],
  "ads": ["facebook_ad_library", "tiktok_ad_library", "google_ad_library", "linkedin_ad_library"]
} /* aliases:end */;

export function normalizePlatform(value: string): string {
  return value.trim().toLowerCase().replace(/[-\s]+/g, "_");
}

export interface PlatformSelection {
  /** null = no filter (every tool). Includes account + utilities otherwise. */
  platforms: Set<string> | null;
  unknown: string[];
  /** Ids a caller may pass, for error messages. */
  valid: string[];
}

export function resolvePlatforms(
  raw: string | undefined,
  endpoints: readonly Endpoint[],
): PlatformSelection {
  const ids = new Set<string>(endpoints.map((e) => e.platform));
  const valid = [
    ...new Set([
      ...[...ids].filter((p) => !ALWAYS_INCLUDED_PLATFORMS.includes(p)),
      ...Object.keys(PLATFORM_ALIASES),
    ]),
  ].sort();
  if (raw === undefined) return { platforms: null, unknown: [], valid };

  const selected = new Set<string>();
  const unknown: string[] = [];
  for (const part of raw.split(",")) {
    const key = normalizePlatform(part);
    if (!key) continue;
    const alias = Object.prototype.hasOwnProperty.call(PLATFORM_ALIASES, key)
      ? PLATFORM_ALIASES[key]
      : undefined;
    if (alias) alias.forEach((p) => selected.add(p));
    else if (ids.has(key)) selected.add(key);
    else unknown.push(part.trim());
  }
  if (selected.size === 0 && unknown.length === 0) {
    return { platforms: null, unknown: [], valid };
  }
  ALWAYS_INCLUDED_PLATFORMS.forEach((p) => selected.add(p));
  return { platforms: selected, unknown, valid };
}
