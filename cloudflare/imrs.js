const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function isBlockedHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host.includes(":") || !host.includes(".")) return true;
  // Reject dotted, shortened, and decimal numeric host forms. They can all
  // represent loopback or other private IPv4 destinations to a URL fetcher.
  if (/^[0-9.]+$/.test(host)) return true;
  return host === "localhost" || host.endsWith(".localhost")
    || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa");
}

function isPublicImageUrl(value) {
  try {
    const target = new URL(value);
    const hostname = target.hostname.toLowerCase();
    if ((target.protocol !== "https:" && target.protocol !== "http:") || target.username || target.password
      || (target.port && target.port !== (target.protocol === "https:" ? "443" : "80"))
      || isBlockedHost(hostname)) return null;
    return target.toString();
  } catch {
    return null;
  }
}

async function fetchPublicImage(url, options) {
  let current = url;
  for (let redirect = 0; redirect <= 3; redirect += 1) {
    const imageRequest = new Request(current, options);
    const response = await fetch(imageRequest, {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status < 300 || response.status >= 400) return response;

    const location = response.headers.get("Location");
    response.body?.cancel();
    if (!location || redirect === 3) throw new Error("Too many image redirects");
    current = isPublicImageUrl(new URL(location, current).toString());
    if (!current) throw new Error("Image redirect target is not public");
  }
  throw new Error("Too many image redirects");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    let originalUrl = url.searchParams.get("url");

    if (!originalUrl) {
      if (url.hostname.startsWith("imrs.") || url.hostname.startsWith("cdn.")) {
        originalUrl = url.pathname.slice(1); // Remove leading /
      } else {
        originalUrl = url.pathname.replace(/^\/imrs\/?/, "");
      }

      // Decode percent-encoded target URLs (e.g. http%3A%2F%2F...)
      try {
        originalUrl = decodeURIComponent(originalUrl);
      } catch (e) {
        // leave as-is if it's not validly encoded
      }
    }

    originalUrl = isPublicImageUrl(originalUrl);
    if (!originalUrl) {
      return new Response(
        JSON.stringify({ error: "Provide a public http(s) image URL via ?url= or /imrs/https://..." }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    const typeParam = url.searchParams.get("type")?.toLowerCase();
    const format = typeParam === "webp" ? "webp" : "avif";
    const contentType = format === "webp" ? "image/webp" : "image/avif";

    try {
      const imageResponse = await fetchPublicImage(originalUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0",
        },
        cf: {
          image: {
            format: format,
            quality: 95,
            fit: "scale-down",
          },
        },
      });

      if (!imageResponse.ok) {
        throw new Error(`Fetch failed: ${imageResponse.status}`);
      }
      const contentLength = Number(imageResponse.headers.get("Content-Length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
        imageResponse.body?.cancel();
        throw new Error("Image response is too large");
      }

      let bytes = 0;
      const body = imageResponse.body?.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > MAX_IMAGE_BYTES) {
            controller.error(new Error("Image response is too large"));
            return;
          }
          controller.enqueue(chunk);
        }
      }));
      const headers = new Headers(imageResponse.headers);
      // Never relay state-setting headers from an arbitrary image origin.
      headers.delete("Set-Cookie");
      headers.delete("Set-Cookie2");
      headers.delete("Content-Length");
      headers.delete("Content-Encoding");
      headers.set("Content-Type", contentType);
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
      headers.set("Access-Control-Allow-Origin", "*");

      return new Response(body, {
        status: imageResponse.status,
        headers: headers,
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  },
};