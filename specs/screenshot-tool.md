# Proposal: a `screenshot` tool for mod8 agent

**Status:** draft, awaiting user approval
**Date:** 2026-09
**Author:** mod8 (work mode, DeepSeek)
**Charter rule this satisfies:** mod8 "will never take an outward-facing action without an approval" — hence a spec + diff for review, not a silent source edit.

---

## The gap (observed, not theoretical)

While rebuilding `koorarentals.com`, the agent produced UI it **could not see**.
It could verify:

- `curl -s -o /dev/null -w '%{http_code}'` → 200
- `npm run build` → clean
- image optimizer → 200

It could **not** verify that a page *looks right*. Three real failures came from
this blind spot, all found only because the **user** looked at the screen:

1. Every villa card carousel rendered **empty** — Next's image optimizer was
   rejecting the origin's images at the requested widths. All URLs returned
   200 in isolation; the rendered page was blank.
2. A missing `ContactForm` import 500'd a route — invisible to the build,
   obvious on screen.
3. Real copy/photos were missing entirely; placeholder Unsplash URLs looked
   "fine" in data and broken in the browser.

The user's own product charters say it directly:

> "UI changes must be visually verified before being called done." — DailyProfit
> "New UI = shadcn islands, design-complete on the first pass." — Hotel-Agents

`mod8 drive` and the verify phase cannot satisfy that clause. **The loop cannot
close on any visual work until mod8 can take and read a screenshot.**

## What already exists (why this is cheap)

mod8 already has the entire image-to-model pipeline. `web_fetch` proves it:

- `src/util/imagePaste.ts` — `PastedImage { path, base64, mediaType, bytes, name }`
- `src/agent/inkTools.ts` — `web_fetch` returns `{ kind: 'image-inline', ... }`
  and `toModelOutput` maps it to an AI SDK `content` part of type `image-data`
- `src/commands/chat.tsx` — `pendingImageRef` + `enqueueImage` attach images
  as multimodal parts to the next API message

A screenshot tool reuses **all of it**. The only new machinery is "run a headless
browser and get PNG bytes back" — and the user already proved that works: a
local Playwright script screenshotted the Koora site successfully this session.

## Proposed tool surface

```
screenshot({
  url: string,            // http://localhost:3000/villas (or any http/https)
  width?: number,         // default 1280
  height?: number,        // default 800
  full_page?: boolean,    // default false — capture viewport, not full scroll
  wait_ms?: number,       // default 800 — settle animations/fonts before capture
  attach?: 'inline' | 'next-turn'   // same semantics as web_fetch
})
```

Returns the same discriminated shape as `web_fetch`, so `toModelOutput` and the
host/work wiring are unchanged. Vision-capable models then *see* the page.

**Availability:** work mode always; host mode too (it is a read-only GET-like
action — it renders a URL and returns pixels, it does not write into the user's
repo). This matches the precedent already set for `open_url` and `web_fetch`.

## Cost / risk

| Item | Assessment |
|---|---|
| New dependency | `playwright` (+ one Chromium download, ~150 MB) — devDependency |
| Failure mode | browser not installed → return a clear "run `npx playwright install chromium`" error, never a hang |
| Security | renders arbitrary http/https. Local-only by default; document it. No file:// access. |
| Timeout | hard 20s cap, SIGTERM the child |
| Fallback | if Playwright is absent, the tool errors cleanly; nothing else breaks |
| Opt-in | could be gated behind an env var (`MOD8_SCREENSHOT=1`) for a first release |

## Patch

### 1. `package.json` — add the dep

```diff
   "dependencies": {
     "@ai-sdk/anthropic": "^3.0.76",
     …
   },
+  "optionalDependencies": {
+    "playwright": "^1.48.0"
+  },
```

`optionalDependencies` so a `npm i -g mod8-cli` never hard-fails on a headless
box that can't fetch Chromium.

### 2. NEW FILE `src/util/screenshot.ts`

```ts
/**
 * Headless-browser screenshot for the `screenshot` agent tool.
 *
 * Returns PNG bytes for a URL so a vision-capable model can actually SEE a
 * rendered page.  This is the missing half of the loop for any UI work —
 * `curl` proves a route is 200, only pixels prove it looks right.
 *
 * Playwright is an OPTIONAL dependency: when it (or its browser) is missing
 * we return a clear, actionable error instead of throwing.
 */
import { formatImageBytes } from './imagePaste.js';

export interface ScreenshotRequest {
  url: string;
  width?: number;
  height?: number;
  fullPage?: boolean;
  waitMs?: number;
}

export type ScreenshotResult =
  | { kind: 'ok'; base64: string; mediaType: 'image/png'; bytes: number; url: string }
  | { kind: 'error'; message: string };

const MAX_BYTES = 5 * 1024 * 1024;

export async function captureScreenshot(req: ScreenshotRequest): Promise<ScreenshotResult> {
  if (!/^https?:\/\//i.test(req.url)) {
    return { kind: 'error', message: `screenshot only supports http/https (got ${req.url}).` };
  }

  let chromium: typeof import('playwright').chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    return {
      kind: 'error',
      message:
        'screenshot: playwright is not installed. Run:\n' +
        '  npm i playwright && npx playwright install chromium',
    };
  }

  const width = clamp(req.width ?? 1280, 200, 4000);
  const height = clamp(req.height ?? 800, 200, 4000);
  const waitMs = clamp(req.waitMs ?? 800, 0, 10_000);

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height } });
    const resp = await page.goto(req.url, { waitUntil: 'networkidle', timeout: 20_000 });
    if (resp && !resp.ok()) {
      return { kind: 'error', message: `screenshot: HTTP ${resp.status()} from ${req.url}` };
    }
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    const buf = await page.screenshot({ fullPage: req.fullPage ?? false });
    if (buf.length > MAX_BYTES) {
      return {
        kind: 'error',
        message: `screenshot: PNG is ${formatImageBytes(buf.length)}, over the 5 MB cap. Try full_page=false or a smaller viewport.`,
      };
    }
    return {
      kind: 'ok',
      base64: buf.toString('base64'),
      mediaType: 'image/png',
      bytes: buf.length,
      url: req.url,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Playwright's "browser not installed" message is long; make it actionable.
    if (/Executable doesn't exist|Please run the following command/i.test(msg)) {
      return {
        kind: 'error',
        message: `screenshot: Chromium isn't installed for Playwright. Run:\n  npx playwright install chromium`,
      };
    }
    return { kind: 'error', message: `screenshot failed for ${req.url} — ${msg}` };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.round(n)));
}
```

### 3. `src/agent/inkTools.ts` — register the tool

**3a.** Add to imports (after `htmlToMarkdown`):

```diff
 import { htmlToMarkdown } from '../util/htmlToMarkdown.js';
+import { captureScreenshot } from '../util/screenshot.js';
```

**3b.** Reuse the existing discriminated-output type — rename it to be honest
about covering both fetch tools:

```diff
-type WebFetchOutput =
+type FetchLikeOutput =
```

(and update the two `): WebFetchOutput =>` / return-type references in
`web_fetch` accordingly — a pure rename, no behaviour change.)

**3c.** Expose it in host mode (read-only, like `open_url` / `web_fetch`):

```diff
     // web_fetch is read-only (just makes an HTTP GET).  Safe for host.
     web_fetch: work.web_fetch,
+    // screenshot renders a URL to pixels — read-only, no repo writes.
+    screenshot: work.screenshot,
   };
 }
```

**3d.** Define the tool inside `buildInkTools`, immediately after `web_fetch`:

```ts
    screenshot: tool({
      description:
        "Render a URL in a headless browser and return a PNG so YOU (the model) can SEE the page. Use this to visually verify UI you just built — a 200 from curl does NOT mean the page looks right. For HTML pages use web_fetch; use screenshot when layout, styling, or rendering must be checked. http/https only; local dev servers (http://localhost:PORT) work.",
      inputSchema: z.object({
        url: z.string().url().describe('Absolute URL (http:// or https://). localhost is fine.'),
        width: z.number().int().min(200).max(4000).default(1280).describe('Viewport width in px.'),
        height: z.number().int().min(200).max(4000).default(800).describe('Viewport height in px.'),
        full_page: z.boolean().default(false).describe('Capture the full scrollable page instead of just the viewport.'),
        wait_ms: z.number().int().min(0).max(10000).default(800).describe('Ms to wait after load for animations/fonts to settle.'),
        attach: z.enum(['inline', 'next-turn']).default('inline')
          .describe("'inline' (default): the PNG rides in this result so you see it now. 'next-turn': queue it for the user's next message — fallback for models that drop image bytes from tool results."),
      }),
      execute: async ({ url, width, height, full_page, wait_ms, attach }): Promise<FetchLikeOutput> => {
        const r = await captureScreenshot({ url, width, height, fullPage: full_page, waitMs: wait_ms });
        if (r.kind === 'error') return { kind: 'error', message: `Error: ${r.message}` };
        if (attach === 'next-turn') {
          if (!ctx.enqueueImage) {
            return { kind: 'error', message: `Error: attach='next-turn' isn't supported in this session — fall back to attach='inline'.` };
          }
          ctx.enqueueImage({ path: r.url, base64: r.base64, mediaType: r.mediaType, bytes: r.bytes, name: 'screenshot.png' });
          return { kind: 'image-queued', url: r.url, mediaType: r.mediaType, bytes: r.bytes };
        }
        return { kind: 'image-inline', url: r.url, mediaType: r.mediaType, bytes: r.bytes, base64: r.base64 };
      },
      toModelOutput: ({ output }) => {
        // Identical mapping to web_fetch — reuse the same branches.
        return webFetchToModelOutput(output);
      },
    }),
```

**3e.** Factor the existing `web_fetch.toModelOutput` body into a named
`webFetchToModelOutput(output)` (same file) and have BOTH tools call it. Zero
behaviour change for `web_fetch`.

### 4. `src/providers/workSystem.ts` — tell the agent it exists

Add one bullet next to the `web_fetch` line:

```
- **"does the page look right?" / vercel-verify / visual check** → call `screenshot` on the
  running URL (e.g. http://localhost:3000) and LOOK at the PNG. A 200 status does not mean
  the layout is correct. Never claim UI is done without a screenshot when one is available.
```

### 5. `src/commands/chat.tsx` — display niceties (optional, small)

In `TOOL_VERBS`:

```diff
   bash:       { present: 'Running',   past: 'Bash' },
+  screenshot: { present: 'Capturing', past: 'Captured' },
+  open_url:   { present: 'Opening',   past: 'Opened' },
+  web_fetch:  { present: 'Fetching',  past: 'Fetched' },
```

In `summarizeToolResult`, add:

```diff
+    case 'screenshot': {
+      if (raw.startsWith('Error:')) return previewToolOutput(raw);
+      return 'png';   // bytes are already in the model result
+    }
```

## Acceptance test

1. `npm run build` — clean.
2. `mod8` work mode, with a dev server on :3000:
   `"screenshot http://localhost:3000 and tell me what's wrong with the layout"`
   → tool fires, PNG returns inline, model describes the actual page.
3. With Playwright uninstalled: tool returns the install hint, no hang, no crash.
4. With a URL that 404s: tool returns `HTTP 404` cleanly.
5. `mod8 drive` on a UI card can now include a screenshot step as evidence.

## Rollout

- Ship behind `MOD8_SCREENSHOT=1` for one release if you want a soft launch
  (tool absent from the registry unless set), then flip default-on once the
  Playwright optional-dep story is proven on a clean machine.
- Add to `CHANGELOG.md` and the tool list in `workSystem.ts` / `hostSystem.ts`.

## The one-line case

**A coding agent that cannot see its own output will ship broken UI and call it
done. mod8 already has the eyes (`web_fetch` image pipeline); it only lacks the
camera.**
