import { Hono } from 'hono';
import puppeteer from '@cloudflare/puppeteer';
import { Env } from '../types';
import { isRenderablePath, isValidVersion, verifyBrowserRun } from '../lib/browserRun';

// GET /api/browser-run?path=/author/x/y&v=<version>&sig=<hmac>
//
// Renders a page of this site in Cloudflare Browser Rendering and returns a
// 1200×630 PNG for link cards. Only signed URLs are served (see
// lib/browserRun.ts). Finished renders are stored in R2 under og/browser-run/
// and in this colo's edge cache, so each path/version renders once. An R2
// lifecycle rule (npm run r2:lifecycle) deletes stored renders 30 days after
// upload; a page still in use just renders again on its next request.

const VIEWPORT = { width: 1200, height: 630 };
const R2_PREFIX = 'og/browser-run/';
// The version param is part of the URL, so a given URL's image never changes.
const IMAGE_CACHE_CONTROL = 'public, max-age=86400, s-maxage=604800';
const NAVIGATION_TIMEOUT_MS = 20_000;

const browserRun = new Hono<{ Bindings: Env }>();

async function objectKey(path: string, version: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${path}\n${version}`));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${R2_PREFIX}${hex}.png`;
}

function imageResponse(body: BodyInit, source: string) {
  return new Response(body, {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': IMAGE_CACHE_CONTROL,
      'X-Content-Type-Options': 'nosniff',
      'X-Browser-Run': source,
    },
  });
}

function renderTarget(origin: string, path: string) {
  const target = new URL(path, origin);
  // Only ever load this site, whatever the path contains.
  if (target.origin !== origin) return null;
  target.searchParams.set('browserRun', 'true');
  return target.toString();
}

async function renderScreenshot(env: Env, url: string) {
  const browser = await puppeteer.launch(env.BROWSER!);
  try {
    const page = await browser.newPage();
    await page.setViewport({ ...VIEWPORT, deviceScaleFactor: 1 });
    try {
      await page.goto(url, { waitUntil: 'networkidle0', timeout: NAVIGATION_TIMEOUT_MS });
    } catch (error) {
      // A slow third-party request shouldn't sink the card; shoot what loaded,
      // unless the page itself never arrived.
      if (!page.url().startsWith(url.split('?')[0])) throw error;
    }
    const png = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, ...VIEWPORT } });
    return png as Uint8Array;
  } finally {
    await browser.close();
  }
}

browserRun.get('/', async (c) => {
  const noStore = { 'Cache-Control': 'no-store' };
  const secret = c.env.BROWSER_RUN_SIGNING_KEY;
  if (!secret || !c.env.BROWSER) {
    return c.text('Page screenshots are not configured.', 503, noStore);
  }

  const path = c.req.query('path') || '';
  const version = c.req.query('v') || '';
  const signature = c.req.query('sig') || '';
  if (!isRenderablePath(path) || !isValidVersion(version) || !signature) {
    return c.text('Invalid screenshot request.', 400, noStore);
  }
  if (!await verifyBrowserRun(secret, path, version, signature)) {
    return c.text('Invalid screenshot signature.', 403, noStore);
  }

  // Edge cache, keyed on the full signed URL.
  const cacheKey = new Request(c.req.url, { method: 'GET' });
  const edge = typeof caches !== 'undefined' ? caches.default : undefined;
  try {
    const hit = await edge?.match(cacheKey);
    if (hit) return hit;
  } catch { /* Cache API unavailable locally; carry on. */ }

  const putEdge = (response: Response) => {
    if (!edge) return;
    try {
      c.executionCtx.waitUntil(edge.put(cacheKey, response.clone()));
    } catch { /* Caching is an optimisation only. */ }
  };

  const key = await objectKey(path, version);
  if (c.env.STORAGE) {
    try {
      const stored = await c.env.STORAGE.get(key);
      if (stored) {
        const response = imageResponse(stored.body, 'r2');
        putEdge(response);
        return response;
      }
    } catch (error) {
      console.error('Could not read a stored page screenshot:', error);
    }
  }

  const origin = new URL(c.env.SITE_ORIGIN || c.req.url).origin;
  const target = renderTarget(origin, path);
  if (!target) return c.text('Invalid screenshot request.', 400, noStore);

  let png: Uint8Array;
  try {
    png = await renderScreenshot(c.env, target);
  } catch (error) {
    console.error(`Browser run failed for ${path}:`, error);
    // Fall back to the static site card for this request without caching it,
    // so the next request tries the render again.
    c.header('Cache-Control', 'no-store');
    return c.redirect(`${origin}/og.png`, 302);
  }

  if (c.env.STORAGE) {
    try {
      c.executionCtx.waitUntil(c.env.STORAGE.put(key, png, {
        httpMetadata: { contentType: 'image/png', cacheControl: IMAGE_CACHE_CONTROL },
        customMetadata: { path, version },
      }));
    } catch (error) {
      console.error('Could not store a page screenshot:', error);
    }
  }
  const response = imageResponse(png, 'render');
  putEdge(response);
  return response;
});

export default browserRun;
