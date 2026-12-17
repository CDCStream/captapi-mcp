#!/usr/bin/env node
/**
 * Captapi MCP server.
 *
 * Exposes every Captapi REST endpoint as an MCP tool so AI agents
 * (Claude, Cursor, VS Code, and any MCP-compatible client) can pull
 * structured social-media data with a single tool call.
 *
 * Auth: set CAPTAPI_API_KEY to your `capt_live_...` / `capt_test_...` key.
 * Base URL override (optional): CAPTAPI_BASE_URL (default https://api.captapi.com).
 * Tool filter (optional): CAPTAPI_PLATFORMS=instagram,tiktok registers only
 * those platforms' tools plus account and utilities (see ./platforms.ts).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ENDPOINTS, describe, type Endpoint, type ToolParam } from "./catalog.js";
import { resolvePlatforms } from "./platforms.js";

const API_KEY = process.env.CAPTAPI_API_KEY?.trim();
const BASE_URL = (
  process.env.CAPTAPI_BASE_URL?.trim() || "https://api.captapi.com"
).replace(/\/$/, "");

const VERSION = "0.7.2";

type ToolArgs = Record<string, string | number | boolean | undefined>;

/** Build a single Zod field for one declared parameter. */
function fieldFor(p: ToolParam): z.ZodTypeAny {
  let base: z.ZodTypeAny;
  if (p.type === "number") {
    base = z.number().int().positive();
  } else if (p.type === "boolean") {
    base = z.boolean();
  } else {
    // Plain string, including `url`: many endpoints accept an @handle,
    // username or id there, so no .url() (it emits format: "uri" and
    // rejects handles at runtime).
    base = z.string();
  }
  base = base.describe(p.description);
  return p.required ? base : base.optional();
}

/** Build the Zod raw-shape input schema from an endpoint's declared params. */
function inputSchema(e: Endpoint): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const p of e.params) {
    shape[p.name] = fieldFor(p);
  }
  return shape;
}

const FALLBACK_UPGRADE_URL =
  "https://captapi.com/pricing?utm_source=mcp&utm_medium=insufficient_credits&utm_campaign=credits_exhausted";

/**
 * 402 for an agent: one sentence it can pass to the user verbatim, then the
 * link from the API's own 402 body (free → pricing, paid → billing).
 */
export function outOfCreditsText(body: unknown): string {
  let url = FALLBACK_UPGRADE_URL;
  let remaining: unknown;
  const err =
    body && typeof body === "object" && "error" in body
      ? (body as { error: unknown }).error
      : undefined;
  if (err && typeof err === "object") {
    const raw = (err as { upgradeUrl?: unknown }).upgradeUrl;
    if (typeof raw === "string" && raw.startsWith("https://")) {
      url = raw.replace("utm_source=api", "utm_source=mcp");
    }
    remaining = (err as { creditsRemaining?: unknown }).creditsRemaining;
  }
  const sentence =
    typeof remaining === "number" && remaining > 0
      ? `Your Captapi account has ${remaining} ${remaining === 1 ? "credit" : "credits"} left, which is not enough for this request; add credits or upgrade to continue.`
      : "Your Captapi account is out of credits; add credits or upgrade to continue.";
  return (
    `${sentence} ${url}\n\n` +
    "(HTTP 402 insufficient_credits. No credits were charged. Retrying will " +
    "return the same error until the balance is topped up.)"
  );
}

async function callEndpoint(e: Endpoint, args: ToolArgs) {
  if (!API_KEY) {
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text:
            "CAPTAPI_API_KEY is not set. Add your Captapi key (capt_live_...) " +
            "to the MCP server env. Get one at https://captapi.com/dashboard/api-keys.",
        },
      ],
    };
  }

  const qs = new URLSearchParams();
  for (const p of e.params) {
    const v = args[p.name];
    if (v !== undefined && v !== null && v !== "") {
      qs.set(p.name, String(v));
    }
  }

  const requestUrl = `${BASE_URL}${e.path}?${qs.toString()}`;

  let res: Response;
  try {
    res = await fetch(requestUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        Accept: "application/json",
        "User-Agent": `captapi-mcp/${VERSION}`,
      },
    });
  } catch (err) {
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: `Network error calling Captapi: ${String(err)}`,
        },
      ],
    };
  }

  const raw = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }

  if (res.status === 402) {
    return {
      isError: true as const,
      content: [{ type: "text" as const, text: outOfCreditsText(body) }],
    };
  }

  if (!res.ok) {
    const detail =
      body && typeof body === "object" && "detail" in body
        ? (body as { detail: unknown }).detail
        : body;
    let hint = "";
    if (res.status === 401)
      hint = " Check that CAPTAPI_API_KEY is a valid, non-revoked key.";
    else if (res.status === 429)
      hint = " Rate limit reached — slow down or upgrade your plan.";
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: `Captapi request failed (HTTP ${res.status}): ${JSON.stringify(
            detail,
          )}.${hint}`,
        },
      ],
    };
  }

  return {
    content: [
      {
        type: "text" as const,
        text: typeof body === "string" ? body : JSON.stringify(body, null, 2),
      },
    ],
  };
}

async function main() {
  const server = new McpServer({
    name: "captapi",
    version: VERSION,
  });

  const selection = resolvePlatforms(process.env.CAPTAPI_PLATFORMS, ENDPOINTS);
  if (selection.unknown.length > 0) {
    console.error(
      `[captapi-mcp] CAPTAPI_PLATFORMS has unknown platform(s): ${selection.unknown.join(", ")}. ` +
        `Valid ids: ${selection.valid.join(", ")}.`,
    );
    process.exit(1);
  }
  const tools = selection.platforms
    ? ENDPOINTS.filter((e) => selection.platforms!.has(e.platform))
    : ENDPOINTS;

  for (const e of tools) {
    server.registerTool(
      e.tool,
      {
        title: e.name,
        description: describe(e),
        inputSchema: inputSchema(e),
      },
      async (args: ToolArgs) => callEndpoint(e, args),
    );
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[captapi-mcp] ready on stdio — ${tools.length} tools, base ${BASE_URL}` +
      (API_KEY ? "" : " (warning: CAPTAPI_API_KEY not set)"),
  );
}

main().catch((err) => {
  console.error("[captapi-mcp] fatal:", err);
  process.exit(1);
});
