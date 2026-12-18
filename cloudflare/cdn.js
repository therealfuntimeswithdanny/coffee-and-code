const VERSION = "5.6.0";
const ADMIN_DID = "did:plc:l37td5yhxl2irrzrgvei4qay";
const CONTACT_EMAIL = "atcdn@danielmorrisey.com";
const SERVICE_NAME = "atCDN for Bluesky & the AT Protocol by Coffee & Code";
// Mirrors answer everyday lookups. A mirror can lag, cache, or time out, so a
// DID none of them can answer for (a brand-new account, a slow mirror) falls
// through to plc.directory, which is authoritative and is also preferred when
// a blob miss forces a refresh (an old PDS a mirror still lists).
const PLC_DIRECTORIES = ["https://plc.coffeencode.cc"];
const AUTHORITATIVE_PLC = "https://plc.directory";
const DID_TTL_MS = 86_400_000; // 24 hours
const NEGATIVE_TTL_S = 60;     // remember missing blobs briefly
const IMG_CACHE_VERSION = "imgproxy-v5";
const PDS_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const PLC_TIMEOUT_MS = 5_000;
const MAX_DIM = 4000;
const PROXY_TTL_S = 86_400;
const IMGPROXY_EDGE_TTL_S = 604_800;
const MEMO_MAX = 5000;
// Keep the no-D1 path responsive to PDS migrations. D1 remains a longer-lived
// cache, but a blob miss triggers an explicit refresh regardless of this TTL.
const MEMO_TTL_MS = 5 * 60_000;

const DID_RE = /^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9._:%-]+)$/;
const CID_RE = /^[A-Za-z0-9]{10,128}$/;

// /img/{type}/plain/{did}/{cid}[@ext]
const IMG_PATH_RE = /^\/img\/([^/]+)\/plain\/((?:did:[^/]+|did%3[Aa][^/]+))\/([^@/]+)(?:@(\w+))?/;
// /blob/{did}/{cid}[@ext][/{preset or params}]
const BLOB_PATH_RE = /^\/blob\/((?:did:[^/]+|did%3[Aa][^/]+))\/([^@/]+)(?:@\w+)?(?:\/(.*))?$/;

// Preset definitions for /blob/{did}/{cid}/{preset} format
const PRESETS = {
  // Avatar presets
  avatar_thumb:  { width: 64,   height: 64,   fit: "cover"  },
  avatar_small:  { width: 128,  height: 128,  fit: "cover"  },
  avatar_medium: { width: 256,  height: 256,  fit: "cover"  },
  avatar_large:  { width: 512,  height: 512,  fit: "cover"  },
  avatar_full:   { width: 1000, height: 1000, fit: "inside" },

  // Banner presets
  banner_thumb:  { width: 300,  height: 100,  fit: "cover"  },
  banner_small:  { width: 600,  height: 200,  fit: "cover"  },
  banner_medium: { width: 900,  height: 300,  fit: "cover"  },
  banner_large:  { width: 1500, height: 500,  fit: "cover"  },
  banner_full:   { width: 3000, height: 1000, fit: "inside" },

  // Generic image presets
  thumb:    { width: 150,  height: 150,  fit: "cover"  },
  small:    { width: 320,  height: 320,  fit: "inside" },
  medium:   { width: 640,  height: 640,  fit: "inside" },
  large:    { width: 1024, height: 1024, fit: "inside" },
  full:     { width: 2000, height: 2000, fit: "inside" },

  // Feed/post image presets. These bound the box but never crop: apps can
  // opt into cropping with fit=cover in query params, but a preset alone
  // must not silently recompose someone's photo.
  feed_thumb:     { width: 200,  height: 200,  fit: "inside" },
  feed_card:      { width: 360,  height: 360,  fit: "inside" },
  feed_small:     { width: 400,  height: 400,  fit: "inside" },
  feed_medium:    { width: 800,  height: 800,  fit: "inside" },
  feed_large:     { width: 1200, height: 1200, fit: "inside" },
  feed_fullsize:  { width: 2000, height: 2000, fit: "inside" },

  // 16:9 widescreen
  wide_thumb:  { width: 320,  height: 180,  fit: "cover" },
  wide_small:  { width: 640,  height: 360,  fit: "cover" },
  wide_card:   { width: 800,  height: 450,  fit: "cover" },
  wide_medium: { width: 1280, height: 720,  fit: "cover" },
  wide_large:  { width: 1920, height: 1080, fit: "cover" },
};

// /img/{type} sizes (matches the landing page table).
// avatar, avatar_thumbnail, banner, feed_thumbnail and feed_fullsize are the
// names Bluesky's AppView puts in its cdn.bsky.app URLs, so clients that swap
// the host land here: they get the same bounds Bluesky serves (measured on
// cdn.bsky.app), re-encoded to WebP/JPEG instead of whatever was uploaded.
// "inside" never enlarges or crops. avatar_fullsize/banner_fullsize serve the
// original.
const IMG_TYPES = {
  avatar:           { width: 1000, height: 1000, fit: "cover"  },
  banner:           { width: 3000, height: 1000, fit: "cover"  },
  feed_thumbnail:   { width: 1000, height: 1000, fit: "inside" },
  feed_fullsize:    { width: 4000, height: 4000, fit: "inside" },
  avatar_thumbnail: { width: 128,  height: 128,  fit: "cover"  },
  avatar_thumb:     { width: 128,  height: 128,  fit: "cover"  },
  avatar_small:     { width: 240,  height: 240,  fit: "cover"  },
  avatar_medium:    { width: 400,  height: 400,  fit: "cover"  },
  avatar_large:     { width: 640,  height: 640,  fit: "cover"  },
  banner_thumb:     { width: 600,  height: 200,  fit: "cover"  },
  banner_small:     { width: 900,  height: 300,  fit: "cover"  },
  banner_medium:    { width: 1200, height: 400,  fit: "cover"  },
  banner_large:     { width: 1500, height: 500,  fit: "cover"  },
  feed_thumb:       { width: 400,  height: 400,  fit: "inside" },
  feed_small:       { width: 600,  height: 600,  fit: "inside" },
  feed_medium:      { width: 800,  height: 800,  fit: "inside" },
  feed_large:       { width: 1200, height: 1200, fit: "inside" },
};

// ── Option vocabulary (query params → imgproxy processing options) ────────────

const RESIZE_TYPES = {
  inside: "fit", fit: "fit",
  crop: "fill", cover: "fill", fill: "fill",
  "fill-down": "fill-down",
  force: "force", stretch: "force",
  auto: "auto",
};
const GRAVITIES = new Set(["no", "so", "ea", "we", "noea", "nowe", "soea", "sowe", "ce", "sm"]);
const WM_POSITIONS = new Set(["no", "so", "ea", "we", "noea", "nowe", "soea", "sowe", "ce", "re"]);
const FORMATS = { webp: "webp", jpeg: "jpeg", jpg: "jpeg", png: "png", avif: "avif", gif: "gif" };
// Any of these params makes a request "active" even without a size
const ACTIVE_PARAMS = [
  "format", "quality", "blur", "sharpen", "pixelate", "rotate", "trim", "pad", "crop",
  "bg", "wm", "wm_pos", "wm_scale", "gravity", "fp", "keep_meta", "copyright", "profile",
  "lqip", "dpr", "zoom", "maxbytes", "enlarge", "extend",
];

const OPTION_DOCS = {
  size: "w, h (0-4000), preset, fit=inside|crop|cover|fill|fill-down|force|auto, enlarge=1, extend=1, dpr=1-3, zoom=0.1-4",
  crop_and_gravity: "gravity=no|so|ea|we|noea|nowe|soea|sowe|ce|sm, fp=x,y (0-1), crop=w,h, trim=0-100",
  layout: "pad=n or top,right,bottom,left (0-200), rotate=90|180|270, bg=hex (for padding / transparent areas)",
  effects: "blur=0-50, sharpen=0-10, pixelate=1-100, lqip=1 (tiny blurred placeholder)",
  output: "format=webp|jpeg|png|avif|gif, quality=1-100, maxbytes=1000-5000000",
  metadata: "keep_meta=1 (keep EXIF), copyright=1 (keep copyright tags), profile=keep (keep colour profile)",
  watermark: "wm=0-1 (opacity), wm_pos=no|so|ea|we|noea|nowe|soea|sowe|ce|re, wm_scale=0-1 (needs watermark enabled)",
  download: "download=1, filename=name",
};

const LANDING_PAGE = `<!DOCTYPE html>
<html>
<head>
    <title>atCDN</title>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <style>
        :root {
            color-scheme: light dark;
            --bg: #ffffff;
            --fg: #1b1b1b;
            --link: #0759b8;
            --surface: #f3f5f7;
            --border: #c8cdd2;
            --control-bg: #ffffff;
        }
        @media (prefers-color-scheme: dark) {
            :root {
                --bg: #17191c;
                --fg: #e8eaed;
                --link: #8ab4f8;
                --surface: #22262b;
                --border: #4b5158;
                --control-bg: #22262b;
            }
        }
        * { box-sizing: border-box; }
        body {
            max-width: 1100px;
            margin: 0 auto;
            padding: 1rem;
            background: var(--bg);
            color: var(--fg);
            font: 16px/1.55 system-ui, sans-serif;
        }
        a { color: var(--link); }
        code { background: var(--surface); border-radius: 3px; padding: 0.1em 0.25em; }
        hr { border: 0; border-top: 1px solid var(--border); }
        table { border-collapse: collapse; }
        th, td { border: 1px solid var(--border); }
        input, select, button {
            max-width: 100%;
            color: var(--fg);
            background: var(--control-bg);
            border: 1px solid var(--border);
            border-radius: 4px;
            padding: 0.35em 0.55em;
            font: inherit;
        }
        button { cursor: pointer; }
        img { max-width: 100%; }
    </style>
</head>
<body>
    <h1>atCDN</h1>
    <p id="service-name">Loading...</p>
    <p>
        Version: <code id="version">-</code> | 
        <a href="/xrpc/_health">Health JSON</a> | 
        <a href="/presets">Presets</a>
    </p>
    <hr>

    <h2>Health Status</h2>
    <div id="health">
        <p>Status: <b id="health-status">checking...</b></p>
        <p>PLC Directories:</p>
        <ul id="plc-health"><li>Loading...</li></ul>
        <p>D1 Cache: <span id="d1-status">-</span></p>
        <p>Image proxy: <span id="imgproxy-status">-</span></p>
        <p>AVIF output: <span id="avif-status">-</span> | Watermark: <span id="wm-status">-</span></p>
        <p id="db-stats"></p>
    </div>
    <hr>

    <h2>How It Works</h2>
    <ol>
        <li><b>Resolve the account.</b> The DID points to its Personal Data Server (PDS). The CDN looks up that address through the DID document and keeps a short-lived cache to speed up repeat requests.</li>
        <li><b>Fetch the image.</b> The CDN asks the PDS for the blob identified by the CID. If an account has moved and the old PDS cannot find it, the CDN refreshes the DID lookup and retries at the updated PDS.</li>
        <li><b>Resize when requested.</b> Image sizes and options are processed by imgproxy. If resizing is unavailable, the CDN serves the original blob.</li>
        <li><b>Cache at the edge.</b> The result is cached near visitors, so repeat requests can load without contacting the PDS again.</li>
    </ol>
    <hr>

    <h2>Image Proxy</h2>
    <p>
        Images are resized on the fly by <a href="https://imgproxy.net" target="_blank" rel="noopener">imgproxy</a>
        and cached at the edge. Original blobs are never modified.
    </p>
    <ul>
        <li><b>Output format:</b> WebP when your browser sends <code>Accept: image/webp</code>, otherwise JPEG (override with <code>format=</code>, or an <code>/img/</code> suffix like <code>@png</code>)</li>
        <li><b>Max size:</b> 4000px on either side (including dpr and zoom)</li>
        <li><b>Privacy:</b> EXIF and other metadata are stripped unless <code>keep_meta=1</code></li>
        <li><b>Fallback:</b> if the image proxy is down, Bluesky/AT Protocol URLs serve the original blob (header <code>X-Imgproxy-Fallback</code>)</li>
        <li><b>Generic proxy:</b> <code>/imgproxy/</code> resizes any public http(s) image; a size or at least one option is required</li>
        <li><b>Debug:</b> the <code>X-Imgproxy-Opts</code> response header shows exactly what was applied</li>
    </ul>

    <h3>Options (query params on /blob/ and /imgproxy/)</h3>
    <table border="1" cellpadding="4" cellspacing="0">
        <tr><th>Group</th><th>Params</th></tr>
        <tr><td>Size</td><td><code>w</code>, <code>h</code> (0-4000), <code>preset</code>, <code>fit</code>=inside|crop|cover|fill|fill-down|force|auto, <code>enlarge</code>=1, <code>extend</code>=1, <code>dpr</code>=1-3, <code>zoom</code>=0.1-4</td></tr>
        <tr><td>Crop</td><td><code>gravity</code>=no|so|ea|we|noea|nowe|soea|sowe|ce|sm, <code>fp</code>=x,y (0-1), <code>crop</code>=w,h, <code>trim</code>=0-100</td></tr>
        <tr><td>Layout</td><td><code>pad</code>=n or t,r,b,l (0-200), <code>rotate</code>=90|180|270, <code>bg</code>=hex</td></tr>
        <tr><td>Effects</td><td><code>blur</code>=0-50, <code>sharpen</code>=0-10, <code>pixelate</code>=1-100, <code>lqip</code>=1 (tiny blurred placeholder)</td></tr>
        <tr><td>Output</td><td><code>format</code>=webp|jpeg|png|avif|gif, <code>quality</code>=1-100, <code>maxbytes</code>=1000-5000000</td></tr>
        <tr><td>Metadata</td><td><code>keep_meta</code>=1, <code>copyright</code>=1, <code>profile</code>=keep</td></tr>
        <tr><td>Watermark</td><td><code>wm</code>=0-1 (opacity), <code>wm_pos</code>, <code>wm_scale</code>=0-1</td></tr>
        <tr><td>Download</td><td><code>download</code>=1, <code>filename</code>=name</td></tr>
    </table>
    <hr>

    <h2>Playground</h2>

    <h3>/img/ format (social-app compatible)</h3>
    <p>
        DID: <input type="text" id="img-did" size="50"><br>
        CID: <input type="text" id="img-cid" size="50"><br>
        Type:
        <select id="img-type">
            <option value="avatar">avatar (1000x1000)</option>
            <option value="avatar_thumbnail">avatar_thumbnail (128x128)</option>
            <option value="avatar_thumb">avatar_thumb (128x128)</option>
            <option value="avatar_small">avatar_small (240x240)</option>
            <option value="avatar_medium">avatar_medium (400x400)</option>
            <option value="avatar_large">avatar_large (640x640)</option>
            <option value="avatar_fullsize">avatar_fullsize (original size)</option>
            <option value="banner">banner (3000x1000)</option>
            <option value="banner_thumb">banner_thumb (600x200)</option>
            <option value="banner_small">banner_small (900x300)</option>
            <option value="banner_medium">banner_medium (1200x400)</option>
            <option value="banner_large">banner_large (1500x500)</option>
            <option value="banner_fullsize">banner_fullsize (original size)</option>
            <option value="feed_thumbnail">feed_thumbnail (up to 1000)</option>
            <option value="feed_thumb">feed_thumb (400x400)</option>
            <option value="feed_small">feed_small (600x600)</option>
            <option value="feed_medium">feed_medium (800x800)</option>
            <option value="feed_large">feed_large (1200x1200)</option>
            <option value="feed_fullsize" selected>feed_fullsize (up to 4000)</option>
        </select>
        Ext:
        <select id="img-ext">
            <option value="">none</option>
            <option value="@jpeg" selected>@jpeg</option>
            <option value="@png">@png</option>
        </select>
    </p>
    <p>
        <button onclick="genImg()">Generate URL</button>
        <button onclick="loadImg()">Load Image</button>
        <button onclick="openImg()">Open</button>
    </p>
    <p>URL: <code id="img-url"></code></p>
    <p><img id="img-preview" style="max-width:500px"></p>

    <hr>

    <h3>/blob/ format (Generic AT Protocol)</h3>
    <p>
        DID: <input type="text" id="blob-did" size="50"><br>
        CID: <input type="text" id="blob-cid" size="50"><br>
        Preset:
        <select id="blob-preset">
            <option value="">none (original)</option>
            <option value="avatar_thumb">avatar_thumb</option>
            <option value="avatar_medium">avatar_medium</option>
            <option value="avatar_large">avatar_large</option>
            <option value="banner_medium">banner_medium</option>
            <option value="feed_medium">feed_medium</option>
            <option value="feed_fullsize">feed_fullsize</option>
            <option value="thumb">thumb</option>
            <option value="small">small</option>
            <option value="medium">medium</option>
            <option value="large">large</option>
        </select>
        Or params: <input type="text" id="blob-params" placeholder="w=256&h=256&fit=crop" size="30"><br>
        Extra options: <input type="text" id="blob-extra" placeholder="format=avif&blur=5&rotate=90" size="40">
    </p>
    <p>
        <button onclick="genBlob()">Generate URL</button>
        <button onclick="loadBlob()">Load Image</button>
        <button onclick="openBlob()">Open</button>
    </p>
    <p>URL: <code id="blob-url"></code></p>
    <p><img id="blob-preview" style="max-width:500px"></p>

    <hr>

    <h3>/imgproxy/ format (any public image)</h3>
    <p>
        Image URL: <input type="text" id="proxy-src" size="60" value="https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png"><br>
        Width: <input type="number" id="proxy-w" value="300" min="1" max="4000" style="width:80px">
        Height: <input type="number" id="proxy-h" value="" min="1" max="4000" style="width:80px" placeholder="auto">
        Fit:
        <select id="proxy-fit">
            <option value="inside" selected>inside (keep whole image)</option>
            <option value="crop">crop (fill the box)</option>
            <option value="fill-down">fill-down</option>
            <option value="force">force (stretch)</option>
            <option value="auto">auto</option>
        </select><br>
        Extra options: <input type="text" id="proxy-extra" placeholder="format=webp&quality=80&bg=ffffff&pad=10" size="40">
    </p>
    <p>
        <button onclick="genProxy()">Generate URL</button>
        <button onclick="loadProxy()">Load Image</button>
        <button onclick="openProxy()">Open</button>
    </p>
    <p>URL: <code id="proxy-url"></code></p>
    <p><img id="proxy-preview" style="max-width:500px"></p>

    <hr>

    <h2>Endpoints</h2>
    <ul>
        <li><code>GET /img/{type}/plain/{did}/{cid}[@ext]</code> - Bluesky social-app format</li>
        <li><code>GET /blob/{did}/{cid}[@ext]/{preset}</code> - Generic AT Protocol format</li>
        <li><code>GET /blob/{did}/{cid}?w=256&h=256&fit=crop&format=avif</code> - Resize and convert via query params</li>
        <li><code>GET /imgproxy/?url=https://...&w=400&h=300&fit=crop</code> - Resize any public image</li>
        <li><code>GET /presets</code> - List all presets and options</li>
        <li><code>GET /xrpc/_health</code> - Health check</li>
    </ul>

    <h2>Examples</h2>
    <ul id="examples">
        <li>Loading examples...</li>
    </ul>

    <hr>
    <p>
        <span id="footer-service"></span><br>
        Contact: <a id="footer-email" href="#"></a><br>
        Admin DID: <code id="footer-did"></code>
    </p>

    <script>
        const base = window.location.origin;

        // Fetch health info on load
        async function loadHealth() {
            try {
                const res = await fetch("/xrpc/_health");
                const data = await res.json();

                // Header info
                document.getElementById("service-name").textContent = data.service_name;
                document.getElementById("version").textContent = data.version;

                // Footer info
                document.getElementById("footer-service").textContent = data.service_name;
                document.getElementById("footer-email").textContent = data.admin_contact_email;
                document.getElementById("footer-email").href = "mailto:" + data.admin_contact_email;
                document.getElementById("footer-did").textContent = data.admin_did;

                // Health status
                document.getElementById("health-status").textContent = data.status;
                document.getElementById("health-status").style.color = data.status === "ok" ? "green" : "red";

                // PLC health
                const plcList = document.getElementById("plc-health");
                plcList.innerHTML = "";
                data.plc_health.forEach(plc => {
                    const li = document.createElement("li");
                    li.textContent = plc.directory + " - " + (plc.ok ? "OK (" + plc.status + ")" : "DOWN (" + plc.status + ")");
                    li.style.color = plc.ok ? "green" : "red";
                    plcList.appendChild(li);
                });

                // D1 cache status
                document.getElementById("d1-status").textContent = data.d1_cache_enabled ? "Enabled" : "Disabled";

                // Image proxy status
                const ip = data.imgproxy;
                document.getElementById("imgproxy-status").textContent = !ip.configured
                    ? "Not configured (serving originals)"
                    : ip.ok ? "OK (" + ip.status + ")" : "DOWN (" + ip.status + ") - serving originals";
                document.getElementById("imgproxy-status").style.color = !ip.configured ? "" : ip.ok ? "green" : "red";
                document.getElementById("avif-status").textContent = data.features.avif_auto ? "auto (when browser accepts)" : "on request (format=avif)";
                document.getElementById("wm-status").textContent = data.features.watermark ? "Enabled" : "Disabled";

                // DB stats
                if (data.db && !data.db.disabled) {
                    document.getElementById("db-stats").textContent = 
                        "Cached DIDs: " + data.db.cached_dids + 
                        " | Stale: " + data.db.stale_dids +
                        " | Last clear: " + (data.db.last_cache_clear || "never");
                } else {
                    document.getElementById("db-stats").textContent = "D1 cache disabled";
                }

                // Set example DID/CID from admin
                const exampleDid = data.admin_did;
                document.getElementById("img-did").value = exampleDid;
                document.getElementById("blob-did").value = exampleDid;

                // Load examples with real DID
                loadExamples(exampleDid);

            } catch (err) {
                document.getElementById("health-status").textContent = "Error: " + err.message;
                document.getElementById("health-status").style.color = "red";
            }
        }

        function loadExamples(did) {
            const encodedDid = encodeURIComponent(did);
            const exampleCid = "bafkreia6woar4xdzztr7npinlwu7suybwzvq2g7zv4clmpzkqfhzewotg4";
            const proxyExample = encodeURIComponent("https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png");
            const examples = document.getElementById("examples");
            examples.innerHTML = \`
                <li><a href="/img/avatar/plain/did:plc:l37td5yhxl2irrzrgvei4qay/bafkreibayz5nsqibyixagmx4afqd45fg2ab6ehcav5m26u4eejom2kvydq@webp" target="_blank">Avatar (cdn.bsky.app format)</a></li>
                <li><a href="/blob/\${encodedDid}/\${exampleCid}@jpeg/avatar_medium" target="_blank">Blob with preset</a></li>
                <li><a href="/blob/\${encodedDid}/\${exampleCid}?w=256&h=256&fit=crop" target="_blank">Blob with query params</a></li>
                <li><a href="/blob/\${encodedDid}/\${exampleCid}?lqip=1" target="_blank">Blob blur placeholder (lqip)</a></li>
                <li><a href="/blob/\${encodedDid}/\${exampleCid}?w=400&format=png&bg=ffffff&pad=20" target="_blank">Blob padded PNG</a></li>
                <li><a href="/imgproxy/?url=\${proxyExample}&w=300" target="_blank">Image proxy (any public image)</a></li>
            \`;
            document.getElementById("img-cid").value = exampleCid;
            document.getElementById("blob-cid").value = exampleCid;
        }

        function genImg() {
            const did = encodeURIComponent(document.getElementById("img-did").value.trim());
            const cid = document.getElementById("img-cid").value.trim();
            const type = document.getElementById("img-type").value;
            const ext = document.getElementById("img-ext").value;
            const url = base + "/img/" + type + "/plain/" + did + "/" + cid + ext;
            document.getElementById("img-url").textContent = url;
            return url;
        }

        function loadImg() {
            document.getElementById("img-preview").src = genImg();
        }

        function openImg() {
            window.open(genImg(), "_blank");
        }

        function genBlob() {
            const did = encodeURIComponent(document.getElementById("blob-did").value.trim());
            const cid = document.getElementById("blob-cid").value.trim();
            const preset = document.getElementById("blob-preset").value;
            const params = document.getElementById("blob-params").value.trim();
            const extra = document.getElementById("blob-extra").value.trim().replace(/^[?&]/, "");
            let url = base + "/blob/" + did + "/" + cid;
            if (preset) url += "/" + preset;
            const query = [params, extra].filter(Boolean).join("&");
            if (query) url += "?" + query;
            document.getElementById("blob-url").textContent = url;
            return url;
        }

        function loadBlob() {
            document.getElementById("blob-preview").src = genBlob();
        }

        function openBlob() {
            window.open(genBlob(), "_blank");
        }

        function genProxy() {
            const src = document.getElementById("proxy-src").value.trim();
            const w = document.getElementById("proxy-w").value.trim();
            const h = document.getElementById("proxy-h").value.trim();
            const fit = document.getElementById("proxy-fit").value;
            const extra = document.getElementById("proxy-extra").value.trim().replace(/^[?&]/, "");
            let url = base + "/imgproxy/?url=" + encodeURIComponent(src);
            if (w) url += "&w=" + encodeURIComponent(w);
            if (h) url += "&h=" + encodeURIComponent(h);
            url += "&fit=" + fit;
            if (extra) url += "&" + extra;
            document.getElementById("proxy-url").textContent = url;
            return url;
        }

        function loadProxy() {
            document.getElementById("proxy-preview").src = genProxy();
        }

        function openProxy() {
            window.open(genProxy(), "_blank");
        }

        // Init
        loadHealth();
    </script>
</body>
</html>`;


export default {
  async fetch(request, env, ctx) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    const url = new URL(request.url);
    const d1 = env.D1_CACHE_ENABLED !== "false" && !!env.DB;

    switch (url.pathname) {
      case "/":
      case "/index.html":
        return new Response(LANDING_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      case "/xrpc/_health":
        return health(env, d1);
      case "/presets":
        return json({
          service: SERVICE_NAME,
          usage: "/blob/{did}/{cid}/{preset}",
          query_params: "Or use /blob/{did}/{cid}?w=256&h=256&fit=crop",
          generic_proxy: "/imgproxy/?url=https://example.com/a.jpg&w=400&h=300&fit=crop",
          note: "Resized by imgproxy. WebP when the client sends Accept: image/webp, otherwise JPEG. Unknown presets serve the original.",
          options: OPTION_DOCS,
          presets: PRESETS,
        });
      case "/clear": {
        // Never expose an unauthenticated administrative cache-clear operation
        // when the deployment forgot to configure its secret.
        if (!env.CLEAR_TOKEN) return json({ error: "not configured" }, 404);
        // Keep the bearer secret out of URLs, access logs, browser history, and
        // referrer headers. Administrative callers must use Authorization.
        const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
        if (!supplied || supplied !== env.CLEAR_TOKEN) return json({ error: "unauthorized" }, 401);
        memo.clear();
        if (!d1) return json({ cleared: 0, message: "D1 cache is disabled" });
        const { meta } = await env.DB.prepare("DELETE FROM did_cache").run();
        return json({ cleared: meta.changes });
      }
      case "/imgproxy":
      case "/imgproxy/":
        return handleProxy(request, env, ctx, url);
    }

    const route = parseRoute(url);
    if (!route) return new Response("Not Found", { status: 404 });
    if (!DID_RE.test(route.did)) return new Response("Invalid DID", { status: 400 });
    if (!CID_RE.test(route.cid)) return new Response("Invalid CID", { status: 400 });
    route.origin = url.origin;

    // Work out which imgproxy options (if any) apply to this request
    route.opt = null;
    route.download = route.format === "blob" ? downloadName(url.searchParams) : null;
    if (imgproxyReady(env)) {
      const base = route.format === "img"
        ? IMG_TYPES[route.type] ?? null
        : route.preset && PRESETS[route.preset] ? PRESETS[route.preset] : null;
      const o = buildOptions(env, request, url.searchParams, base, route.format === "img", route.ext);
      if (o.active) route.opt = o;
    }

    const cache = caches.default;
    const cacheKey = makeCacheKey(url, route.opt, route.download
      ? { download: "1", filename: route.download }
      : {});
    const cached = await cache.match(cacheKey);
    if (cached) {
      const age = Date.now() - Date.parse(cached.headers.get("X-Cached-At") || 0);
      if (cached.status === 200 && !(age < DID_TTL_MS)) {
        scheduleRefresh(env, ctx, route, cache, cacheKey, d1);
      }
      return cached;
    }

    try {
      const res = await fetchBlob(env, ctx, route, d1);

      if (res === null) return new Response("PDS Not Found", { status: 404 });

      // Preserve redirects created by the image fallback instead of trying to
      // treat them as failed asset fetches.
      if (res.status >= 300 && res.status < 400 && res.headers.has("Location")) {
        return new Response(null, {
          status: res.status,
          headers: {
            Location: res.headers.get("Location"),
            "Cache-Control": "no-store",
          },
        });
      }

      if (!res.ok) {
        res.body?.cancel();
        // Only a definite "not here" is negative-cached. A rate limit or an
        // auth/WAF refusal says nothing about the blob, and caching it as a
        // 404 made the image disappear for every visitor of that colo.
        if (res.status === 429) {
          return new Response("Upstream Rate Limited", {
            status: 503,
            headers: { "Retry-After": "30", "Cache-Control": "no-store" },
          });
        }
        if (!isMissingStatus(res.status)) {
          return new Response("Bad Gateway", { status: 502, headers: { "Cache-Control": "no-store" } });
        }
        const notFound = new Response("Asset Not Found", {
          status: 404,
          headers: { "Cache-Control": `public, max-age=${NEGATIVE_TTL_S}` },
        });
        ctx.waitUntil(cache.put(cacheKey, notFound.clone()).catch(() => {}));
        return notFound;
      }

      const out = buildResponse(res, route);
      // A degraded (unresized) response carries max-age=60, so the edge keeps
      // it only that long. Not caching it at all sent every view straight to
      // the PDS, full size, for as long as imgproxy was down.
      ctx.waitUntil(cache.put(cacheKey, out.clone()).catch(() => {}));
      return out;
    } catch (err) {
      const timeout = err?.name === "TimeoutError";
      return new Response(timeout ? "Gateway Timeout" : "Bad Gateway", { status: timeout ? 504 : 502 });
    }
  },

  // Cron: prune expired DID cache entries
  async scheduled(event, env) {
    if (env.D1_CACHE_ENABLED === "false" || !env.DB) return;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM did_cache WHERE cached_at < ?").bind(Date.now() - DID_TTL_MS),
      env.DB.prepare(
        `INSERT INTO meta (key, value) VALUES ('last_cache_clear', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).bind(new Date().toISOString()),
    ]);
  },
};

// ── imgproxy options ──────────────────────────────────────────────────────────

function imgproxyReady(env) {
  return !!env.IMGPROXY_URL;
}

function num(v, min, max, int = false) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const c = Math.min(max, Math.max(min, n));
  return int ? Math.round(c) : Math.round(c * 100) / 100;
}

function downloadName(q) {
  if (q.get("download") !== "1") return null;
  const n = (q.get("filename") || "image").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return n || "image";
}

// Builds a validated imgproxy option list.
// base = { width, height, fit } from a preset/type, or null. lock = ignore query params (the /img/ routes).
// ext = the /img/ URL's @suffix. As on cdn.bsky.app it picks the output format
// (@png keeps transparency, @avif asks for AVIF); an unsupported suffix such
// as @heic or @jxl falls back to the Accept-based default instead of failing.
function buildOptions(env, request, q, base, lock, ext = null) {
  const accept = request.headers.get("Accept") || "";
  const get = (k) => (lock ? null : q.get(k));

  // Output format: explicit, else AVIF (only if enabled), else WebP, else JPEG
  const extFmt = lock && ext ? FORMATS[ext] ?? null : null;
  let fmt = FORMATS[(get("format") || "").toLowerCase()] || extFmt;
  if (!fmt) {
    fmt = env.IMGPROXY_AVIF === "true" && accept.includes("image/avif") ? "avif"
        : accept.includes("image/webp") ? "webp"
        : "jpeg";
  }

  // Tiny blurred placeholder
  if (get("lqip") === "1") {
    const opts = ["rt:fit", "s:24:0", "bl:4", "q:40", "sm:1", `f:${fmt === "avif" ? "webp" : fmt}`];
    return { opts, key: opts.join("/"), hasSize: true, active: true };
  }

  // Size
  let width = base?.width ?? 0;
  let height = base?.height ?? 0;
  let rt = base?.fit === "cover" ? "fill" : "fit";
  const w = num(get("w"), 0, MAX_DIM, true);
  const h = num(get("h"), 0, MAX_DIM, true);
  if (w !== null) width = w;
  if (h !== null) height = h;
  const fitParam = (get("fit") || "").toLowerCase();
  if (RESIZE_TYPES[fitParam]) rt = RESIZE_TYPES[fitParam];

  const dpr = num(get("dpr"), 1, 3);
  const zoom = num(get("zoom"), 0.1, 4);
  const mult = Math.max((dpr ?? 1) * (zoom ?? 1), 1);
  const maxSide = Math.max(1, Math.floor(MAX_DIM / mult));
  width = Math.min(width, maxSide);
  height = Math.min(height, maxSide);
  const hasSize = width > 0 || height > 0;

  const opts = [];
  if (hasSize) {
    opts.push(`rt:${rt}`, `s:${width}:${height}`);
    if (get("enlarge") === "1") opts.push("el:1");
    if (get("extend") === "1") opts.push("ex:1:ce");
  }
  if (dpr !== null) opts.push(`dpr:${dpr}`);
  if (zoom !== null) opts.push(`z:${zoom}`);

  // Gravity (center crop is the default for fill modes; sm/others via ?gravity=)
  const gParam = (get("gravity") || "").toLowerCase();
  const fp = (get("fp") || "").split(",").map(Number);
  let gravity = null;
  if (fp.length === 2 && fp.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) gravity = `fp:${fp[0]}:${fp[1]}`;
  else if (GRAVITIES.has(gParam)) gravity = gParam;
  // Smart crop is the default for fill modes: center-cropping other people's
  // photos decapitates them too often. imgproxy falls back to center when
  // built without smartcrop support, so this is safe either way.
  else if (hasSize && (rt === "fill" || rt === "fill-down")) gravity = "sm";
  if (gravity) opts.push(`g:${gravity}`);

  // Pre-crop, trim, padding, rotation, background
  const crop = (get("crop") || "").split(",").map(Number);
  if (crop.length === 2 && crop.every((n) => Number.isFinite(n) && n >= 1 && n <= MAX_DIM)) {
    opts.push(`c:${Math.round(crop[0])}:${Math.round(crop[1])}`);
  }
  const trim = num(get("trim"), 0, 100);
  if (trim !== null) opts.push(`t:${trim}`);

  const pad = (get("pad") || "").split(",").map((v) => num(v, 0, 200, true));
  if (pad.length === 1 && pad[0] !== null) opts.push(`pd:${pad[0]}`);
  else if (pad.length === 4 && pad.every((v) => v !== null)) opts.push(`pd:${pad.join(":")}`);

  const rot = num(get("rotate"), 0, 270, true);
  if (rot === 90 || rot === 180 || rot === 270) opts.push(`rot:${rot}`);

  const bg = (get("bg") || "").replace(/^#/, "");
  if (/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(bg)) opts.push(`bg:${bg.toLowerCase()}`);

  // Effects
  const blur = num(get("blur"), 0, 50);
  if (blur) opts.push(`bl:${blur}`);
  const sharpen = num(get("sharpen"), 0, 10);
  if (sharpen) opts.push(`sh:${sharpen}`);
  const pix = num(get("pixelate"), 1, 100, true);
  if (pix !== null) opts.push(`pix:${pix}`);

  // Watermark (needs IMGPROXY_WATERMARK_PATH on imgproxy and WATERMARK_ENABLED=true here)
  if (env.WATERMARK_ENABLED === "true") {
    const opacity = num(get("wm"), 0, 1);
    if (opacity) {
      const pos = (get("wm_pos") || "soea").toLowerCase();
      const scale = num(get("wm_scale"), 0, 1);
      opts.push(`wm:${opacity}:${WM_POSITIONS.has(pos) ? pos : "soea"}:10:10${scale ? ":" + scale : ""}`);
    }
  }

  // Output + metadata
  const quality = num(get("quality"), 1, 100, true);
  if (quality !== null) opts.push(`q:${quality}`);
  const maxBytes = num(get("maxbytes"), 1000, 5_000_000, true);
  if (maxBytes !== null) opts.push(`mb:${maxBytes}`);

  opts.push(get("keep_meta") === "1" ? "sm:0" : "sm:1");
  if (get("copyright") === "1") opts.push("kcr:1");
  if (get("profile") === "keep") opts.push("scp:0");
  opts.push(`f:${fmt}`);

  // An explicit /img/ format converts even without a size (avatar_fullsize@png).
  const active = hasSize || !!extFmt || (!lock && ACTIVE_PARAMS.some((k) => q.has(k)));
  return { opts, key: opts.join("/"), hasSize, active };
}

function imgproxyUrl(env, sourceUrl, opts) {
  const path = `/${opts.join("/")}/plain/${encodeURIComponent(sourceUrl)}`;
  return `${env.IMGPROXY_URL.replace(/\/$/, "")}${path}`;
}

async function imgproxyFetch(env, target, opts) {
  return fetch(imgproxyUrl(env, target, opts), {
    // Do not let imgproxy redirect a request carrying its optional bearer token.
    redirect: "manual",
    headers: env.IMGPROXY_SECRET ? { Authorization: `Bearer ${env.IMGPROXY_SECRET}` } : {},
    // cacheTtl alone also pins 404s for the full TTL, so one transient miss
    // (PDS down, account mid-migration) would stick for a week. Only cache
    // successes.
    cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": IMGPROXY_EDGE_TTL_S, "300-599": -1 } },
    signal: AbortSignal.timeout(PDS_TIMEOUT_MS + 5_000),
  });
}

// Cache key from the final options, so extra/random query params can't fragment the cache
function makeCacheKey(url, opt, extra = {}) {
  const k = new URL(url.origin + url.pathname);
  k.searchParams.set("__cache", IMG_CACHE_VERSION);
  k.searchParams.set("__o", opt ? opt.key : "orig");
  for (const [a, b] of Object.entries(extra)) k.searchParams.set(a, b);
  return new Request(k, { method: "GET" });
}

// Fetch the blob via imgproxy when options apply; fall back to the original if imgproxy fails.
// Some PDSes are unreachable from the imgproxy host even though the worker can reach
// them. When a proxied source 404s but the PDS blob exists, retry through this
// worker's unresized /blob/ URL so the CDN acts as a network bridge for imgproxy.
async function fetchSource(env, blobUrl, route, bridgeUrl) {
  // Each attempt (first PDS, refreshed PDS, current avatar CID) starts clean,
  // so an earlier attempt's fallback cannot mark a later resized hit degraded.
  route.fellBack = false;
  if (!route.opt) return pdsFetch(blobUrl);

  let proxied = null;
  try {
    proxied = await imgproxyFetch(env, blobUrl, route.opt.opts);
    if (proxied.ok) return proxied;
    proxied.body?.cancel();
  } catch {}

  // Errors from the PDS itself propagate (fetchBlob may retry elsewhere);
  // they used to be swallowed here and the same fetch repeated once more.
  const direct = await pdsFetch(blobUrl);
  if (!direct.ok) return direct; // really missing or blocked by the PDS edge

  if (bridgeUrl && (proxied?.status === 404 || proxied?.status === 403)) {
    try {
      const bridged = await imgproxyFetch(env, bridgeUrl, route.opt.opts);
      if (bridged.ok) {
        direct.body?.cancel();
        return bridged;
      }
      bridged.body?.cancel();
    } catch {}
  }

  route.fellBack = true; // serve the original, don't cache it, and say so in a header
  return direct;
}

// 400 is what the reference PDS answers for "Blob not found" and for a
// deactivated or unknown repo.
function isMissingStatus(status) {
  return status === 400 || status === 404 || status === 410;
}

function cdnBlobUrl(route, cid) {
  if (!route.origin) return null;
  return `${route.origin}/blob/${encodeURIComponent(route.did)}/${cid}`;
}

// ── Generic image proxy: /imgproxy/?url=...&w=...&h=...&fit=crop ──────────────

function hostAllowed(env, hostname) {
  const list = (env.PROXY_ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length) return true; // no allowlist set: any public host
  return list.some((p) => (p.startsWith("*.") ? hostname.endsWith(p.slice(1)) : hostname === p));
}

function isPrivateIp(ip) {
  // IPv4-mapped IPv6 forms (e.g. ::ffff:127.0.0.1) resolve to the IPv4 host.
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return isPrivateIp(mapped[1]);
  if (ip.includes(".")) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || b === 51))
      || (a === 203 && b === 0) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd")
    || v6.startsWith("fe80") || v6.startsWith("fe90") || v6.startsWith("fea0") || v6.startsWith("feb0");
}

// hostname-only validation is not enough: a public hostname can resolve to a
// private/loopback address (DNS rebinding SSRF). Resolve via DNS-over-HTTPS
// and reject targets with any private address. Results cache briefly in
// module scope so every image doesn't cost a DoH round trip. A lookup that
// errors fails closed: skipping validation when it cannot complete is what a
// rebind attacker is counting on.
const dohCache = new Map();
async function resolvesToPrivateIp(hostname) {
  const cached = dohCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) return cached.private;
  let privateResult = true; // fail closed until a lookup proves otherwise
  let answered = false;
  try {
    const lookup = async (type) => {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return { answers: [], ok: false };
      const data = await res.json();
      return { answers: (data.Answer || []).filter((a) => a.type === (type === "A" ? 1 : 28)).map((a) => a.data), ok: true };
    };
    const [a, aaaa] = await Promise.all([lookup("A"), lookup("AAAA")]);
    if (a.ok || aaaa.ok) {
      answered = true;
      const ips = [...a.answers, ...aaaa.answers];
      // No addresses at all means the host cannot resolve — block it rather
      // than guessing.
      privateResult = ips.length === 0 || ips.some(isPrivateIp);
    }
  } catch {
    // DoH unreachable: fail closed, documented above.
  }
  // A failed lookup still fails closed, but only for a few seconds: caching a
  // DoH hiccup for five minutes blocked every image on that PDS for as long.
  const ttl = answered ? 5 * 60 * 1000 : 15 * 1000;
  if (dohCache.size >= 5000) dohCache.clear();
  dohCache.set(hostname, { private: privateResult, expiresAt: Date.now() + ttl });
  return privateResult;
}

function isBlockedHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!h || h.includes(":") || !h.includes(".")) return true;
  // Reject dotted, shortened, and decimal numeric host forms. They can all
  // represent loopback or other private IPv4 destinations to a URL fetcher.
  if (/^[0-9.]+$/.test(h)) return true;
  return h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")
    || h.endsWith(".internal") || h.endsWith(".home.arpa");
}

function safePdsEndpoint(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password
      || (url.port && url.port !== "443") || isBlockedHost(url.hostname)
      || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

async function handleProxy(request, env, ctx, url) {
  if (!imgproxyReady(env)) return new Response("Image proxy not configured", { status: 503 });

  const target = url.searchParams.get("url");
  if (!target) return new Response("Missing url parameter", { status: 400 });

  let src;
  try { src = new URL(target); } catch { return new Response("Invalid url", { status: 400 }); }
  if (src.protocol !== "https:" && src.protocol !== "http:") return new Response("Invalid url scheme", { status: 400 });
  if (src.username || src.password
    || (src.port && src.port !== (src.protocol === "https:" ? "443" : "80"))) return new Response("Invalid url", { status: 400 });
  if (isBlockedHost(src.hostname)) return new Response("Host not allowed", { status: 403 });
  if (!hostAllowed(env, src.hostname.replace(/\.$/, "").toLowerCase())) return new Response("Host not allowed", { status: 403 });
  if (!/^[0-9.]+$|^\[/.test(src.hostname) && await resolvesToPrivateIp(src.hostname.replace(/\.$/, "").toLowerCase())) {
    return new Response("Host not allowed", { status: 403 });
  }

  const presetName = url.searchParams.get("preset");
  const base = presetName && PRESETS[presetName] ? PRESETS[presetName] : null;
  const opt = buildOptions(env, request, url.searchParams, base, false);
  if (!opt.active) return new Response("Specify a size (w/h/preset) or at least one option", { status: 400 });

  const cache = caches.default;
  const download = downloadName(url.searchParams);
  const cacheKey = makeCacheKey(url, opt, {
    url: src.toString(),
    ...(download ? { download: "1", filename: download } : {})
  });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  try {
    const res = await imgproxyFetch(env, src.toString(), opt.opts);

    if (!res.ok) {
      res.body?.cancel();
      const code = res.status >= 500 ? 502 : 404;
      const err = new Response(code === 404 ? "Image Not Found" : "Bad Gateway", {
        status: code,
        headers: { "Cache-Control": `public, max-age=${NEGATIVE_TTL_S}` },
      });
      if (code === 404) ctx.waitUntil(cache.put(cacheKey, err.clone()).catch(() => {}));
      return err;
    }

    const headers = new Headers({
      "Content-Type": res.headers.get("content-type") || "application/octet-stream",
      "Cache-Control": `public, max-age=${PROXY_TTL_S}`,
      "Content-Disposition": "inline",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "X-Cached-At": new Date().toUTCString(),
      "X-Format": "proxy",
      "X-Imgproxy-Opts": opt.key,
      "Vary": "Accept",
    });
    if (download) headers.set("Content-Disposition", `attachment; filename="${download}"`);

    const out = new Response(res.body, { status: 200, headers });
    ctx.waitUntil(cache.put(cacheKey, out.clone()).catch(() => {}));
    return out;
  } catch (err) {
    const timeout = err?.name === "TimeoutError";
    return new Response(timeout ? "Gateway Timeout" : "Bad Gateway", { status: timeout ? 504 : 502 });
  }
}

// ── Origin fetch ──────────────────────────────────────────────────────────────

// Returns a Response from imgproxy/the PDS, or null if the DID can't be resolved.
async function fetchBlob(env, ctx, route, d1) {
  const { did, cid, format, type, preset } = route;
  route.substituted = false;
  let pds = await resolvePds(env, ctx, did, d1);
  if (!pds) return null;

  const blobUrlFor = (endpoint, blobCid) =>
    `${endpoint}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${blobCid}`;
  // Returns null when the PDS is unreachable. A private-resolving host still
  // throws, because it must never be exposed as a client redirect.
  const attempt = async (endpoint, blobCid) => {
    try {
      return await fetchSource(env, blobUrlFor(endpoint, blobCid), route, cdnBlobUrl(route, blobCid));
    } catch (err) {
      if (err?.message?.startsWith("Private-resolving PDS host:")) throw err;
      return null;
    }
  };

  let res = await attempt(pds, cid);

  // A migrated account can still be mapped to its former PDS by D1 or an edge
  // cache. A missing blob, or a former PDS that no longer answers at all, is a
  // signal to bypass those caches and ask PLC (or did:web) again before
  // treating the asset as missing or the origin as down.
  if (!res || isMissingStatus(res.status)) {
    res?.body?.cancel();
    const refreshedPds = await resolvePds(env, ctx, did, d1, { refresh: true }).catch(() => null);
    if (refreshedPds && refreshedPds !== pds) {
      pds = refreshedPds;
      res = await attempt(pds, cid);
    }
  }
  // Avatar/banner CIDs go stale when a profile changes, and the PDS may have
  // deleted the old blob: retry with the current one. This covers /img/ types
  // and /blob/ avatar_* / banner_* presets, which is how the app links them.
  const kind = format === "img" ? type : preset;
  const field = kind?.startsWith("avatar") ? "avatar" : kind?.startsWith("banner") ? "banner" : null;
  if (res && isMissingStatus(res.status) && field) {
    res.body?.cancel();
    const current = await currentProfileCid(pds, did, field);
    if (current && current !== cid && CID_RE.test(current)) {
      res = await attempt(pds, current);
      // The URL names the old CID, so this is not immutable content.
      if (res?.ok) route.substituted = true;
    }
  }

  // If the PDS blocks this server-side request (e.g. a WAF or bot rule in
  // front of a self-hosted PDS), let the visitor's browser fetch the public
  // blob directly from that same PDS rather than showing a broken image.
  if (res?.status === 403) {
    res.body?.cancel();
    return Response.redirect(blobUrlFor(pds, cid), 302);
  }

  // Still no answer: the PDS is too slow, unreachable, or failing on the
  // Worker's side. Let the visitor's browser try the same public blob URL.
  if (!res || res.status >= 500) {
    res?.body?.cancel();
    return Response.redirect(blobUrlFor(pds, cid), 302);
  }

  return res;
}

async function refresh(env, ctx, route, cache, cacheKey, d1) {
  try {
    route.fellBack = false;
    const res = await fetchBlob(env, ctx, route, d1);
    if (res?.ok && !route.fellBack) await cache.put(cacheKey, buildResponse(res, route));
    else res?.body?.cancel(); // keep the existing copy
  } catch {}
}

const refreshing = new Set();
function scheduleRefresh(env, ctx, route, cache, cacheKey, d1) {
  const key = cacheKey.url;
  if (refreshing.has(key)) return;
  refreshing.add(key);
  ctx.waitUntil(refresh(env, ctx, route, cache, cacheKey, d1).finally(() => refreshing.delete(key)));
}

// Validates a redirect target the same way as a PDS endpoint, but allows a
// query string (object storage hands out signed URLs).
function safeRedirectTarget(location, base) {
  try {
    const url = new URL(location, base);
    if (url.protocol !== "https:" || url.username || url.password
      || (url.port && url.port !== "443") || isBlockedHost(url.hostname)) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

// fetch() that checks every hop's DNS answers and, when asked, follows a few
// redirects itself. Some PDS implementations answer getBlob with a redirect
// to object storage, and some did:web hosts redirect did.json; following
// those through the same checks lets them load (and be cached) instead of
// failing or bouncing the browser elsewhere.
async function safeFetch(url, init, { followRedirects = false } = {}) {
  let current = url;
  for (let hop = 0; ; hop++) {
    const hostname = new URL(current).hostname.replace(/\.$/, "").toLowerCase();
    // Syntax checks cannot see DNS answers; an attacker-controlled DID
    // document or redirect can name a hostname resolving to a private address.
    if (await resolvesToPrivateIp(hostname)) throw new Error(`Private-resolving host: ${hostname}`);
    const res = await fetch(current, { ...init, redirect: "manual" });
    const location = res.headers.get("Location");
    if (!followRedirects || res.status < 300 || res.status >= 400 || !location) return res;
    res.body?.cancel();
    const next = safeRedirectTarget(location, current);
    if (!next || hop >= MAX_REDIRECTS) throw new Error(`Refused redirect from ${hostname}`);
    current = next;
  }
}

async function pdsFetch(url) {
  return safeFetch(url, {
    headers: { "User-Agent": `atCDN/${VERSION} (+https://cdn.coffeencode.cc)` },
    signal: AbortSignal.timeout(PDS_TIMEOUT_MS),
  }, { followRedirects: true });
}

async function currentProfileCid(pds, did, field) {
  try {
    const res = await pdsFetch(
      `${pds}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(did)}&collection=app.bsky.actor.profile&rkey=self`
    );
    if (!res.ok) { res.body?.cancel(); return null; }
    return (await res.json()).value?.[field]?.ref?.$link ?? null;
  } catch {
    return null;
  }
}

function buildResponse(source, route) {
  let cacheControl = route.format === "img"
    ? "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400"
    : "public, max-age=31536000, immutable";
  // A substituted avatar/banner answers for an old CID, so it can change again.
  if (route.substituted) cacheControl = "public, max-age=3600, stale-while-revalidate=86400";
  if (route.fellBack) cacheControl = "public, max-age=60"; // degraded response, keep it only briefly
  const headers = new Headers({
    "Content-Type": source.headers.get("content-type") || "application/octet-stream",
    "Cache-Control": cacheControl,
    "Content-Disposition": "inline",
    "Content-Security-Policy": "default-src 'none'; sandbox", // blobs are user-controlled
    "X-Content-Type-Options": "nosniff",
    "X-Cached-At": new Date().toUTCString(),
    "X-Format": route.format,
  });
  if (route.opt) {
    headers.set("Vary", "Accept");
    headers.set("X-Imgproxy-Opts", route.opt.key);
  }
  if (route.fellBack) headers.set("X-Imgproxy-Fallback", "1");
  if (route.download) headers.set("Content-Disposition", `attachment; filename="${route.download}"`);
  for (const h of ["etag", "last-modified"]) {
    const v = source.headers.get(h);
    if (v) headers.set(h, v);
  }
  return new Response(source.body, { status: 200, headers });
}

// ── DID → PDS (memory → D1 → PLC in parallel) ─────────────────────────────────

const memo = new Map();
const pdsLookups = new Map();

async function fetchPdsFrom(src, refresh = false, { followRedirects = false } = {}) {
  // A did:web document host is attacker-controlled; safeFetch checks its DNS
  // answers (and any redirect's). PLC directory hosts go through the same
  // check (cached) rather than being exempted. PLC lookups never follow
  // redirects; did:web lookups follow a few validated ones.
  const res = await safeFetch(src, {
    cf: refresh ? { cacheTtl: 0, cacheEverything: false } : { cacheTtl: 60, cacheEverything: true },
    signal: AbortSignal.timeout(PLC_TIMEOUT_MS),
  }, { followRedirects });
  if (!res.ok) { res.body?.cancel(); throw new Error("not ok"); }
  const pds = extractPds(await res.json());
  if (!pds) throw new Error("no pds");
  return pds;
}

async function resolvePds(env, ctx, did, d1, { refresh = false } = {}) {
  const hit = refresh ? null : memo.get(did);
  if (refresh) memo.delete(did);
  const hitPds = hit ? safePdsEndpoint(hit.pds) : null;
  if (hitPds && Date.now() - hit.t < MEMO_TTL_MS) return hitPds;
  if (hit && !hitPds) memo.delete(did);

  // Coalesce cold-cache lookups. A popular DID should not create one D1 read
  // or pair of PLC requests per simultaneous miss in each Worker isolate.
  const lookupKey = refresh ? `refresh:${did}` : did;
  const existing = pdsLookups.get(lookupKey);
  if (existing) return existing;

  const lookup = lookupPds(env, ctx, did, d1, refresh);
  // Bound bookkeeping during bursts of requests for many distinct DIDs. Calls
  // beyond this cap still resolve normally; they simply do not get coalesced.
  if (pdsLookups.size >= MEMO_MAX) return lookup;
  pdsLookups.set(lookupKey, lookup);
  try {
    return await lookup;
  } finally {
    if (pdsLookups.get(lookupKey) === lookup) pdsLookups.delete(lookupKey);
  }
}

async function lookupPds(env, ctx, did, d1, refresh) {
  const remember = (pds) => {
    if (memo.size >= MEMO_MAX) {
      // Evict expired entries first, then only the oldest live entry. Clearing
      // the whole map at capacity turns one hot isolate into a burst of
      // duplicate D1/PLC lookups for every popular DID at once.
      const now = Date.now();
      for (const [cachedDid, entry] of memo) {
        if (now - entry.t >= MEMO_TTL_MS) memo.delete(cachedDid);
      }
      if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value);
    }
    memo.delete(did); // reinsert so Map order also reflects recent use
    memo.set(did, { pds, t: Date.now() });
    return pds;
  };

  if (d1 && !refresh) {
    try {
      const row = await env.DB.prepare("SELECT pds_url, cached_at FROM did_cache WHERE did = ?").bind(did).first();
      const cachedPds = row ? safePdsEndpoint(row.pds_url) : null;
      if (cachedPds && Date.now() - row.cached_at < DID_TTL_MS) return remember(cachedPds);
    } catch {
      // The persistent cache is an optimization. PLC/did:web resolution keeps
      // the CDN available if D1 is unavailable or its schema is misconfigured.
    }
  }

  let pds;
  if (did.startsWith("did:web:")) {
    const source = didWebUrl(did);
    pds = source ? await fetchPdsFrom(source, refresh, { followRedirects: true }).catch(() => null) : null;
  } else {
    pds = await resolvePlc(did, refresh);
  }
  if (!pds) return null;

  if (d1) {
    ctx.waitUntil(
      env.DB.prepare(
        `INSERT INTO did_cache (did, pds_url, cached_at) VALUES (?, ?, ?)
         ON CONFLICT(did) DO UPDATE SET pds_url = excluded.pds_url, cached_at = excluded.cached_at`
      ).bind(did, pds, Date.now()).run().catch(() => {})
    );
  }
  return remember(pds);
}

// Everyday lookups ask the mirrors in parallel, in priority order, and only go
// to plc.directory when neither knows the DID. A refresh (the cached PDS just
// failed to serve a blob) asks plc.directory too and believes it first, so a
// mirror that has not caught up with a migration cannot pin a DID to its old PDS.
async function resolvePlc(did, refresh) {
  const ask = (dirs) => Promise.allSettled(dirs.map((dir) => fetchPdsFrom(`${dir}/${did}`, refresh)))
    .then((results) => results.map((r) => (r.status === "fulfilled" ? r.value : null)));

  if (refresh) {
    const [authoritative, ...mirrors] = await ask([AUTHORITATIVE_PLC, ...PLC_DIRECTORIES]);
    return authoritative || mirrors.find(Boolean) || null;
  }
  const mirrored = (await ask(PLC_DIRECTORIES)).find(Boolean);
  if (mirrored) return mirrored;
  return fetchPdsFrom(`${AUTHORITATIVE_PLC}/${did}`, refresh).catch(() => null);
}

function didWebUrl(did) {
  let segments;
  try {
    segments = did.slice(8).split(":").map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
  const rawHost = segments.shift() || "";
  const host = rawHost.toLowerCase();
  const labels = host.split(".");
  if (!host || host.length > 253 || isBlockedHost(host)
    || labels.some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return null;
  if (segments.some((segment) => !segment || segment === "." || segment === ".."
    || /[\\/\u0000-\u001f\u007f]/.test(segment))) return null;
  const path = segments.length
    ? `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}/did.json`
    : "/.well-known/did.json";
  return `https://${host}${path}`;
}

function extractPds(doc) {
  const services = Array.isArray(doc?.service) ? doc.service : [];
  // The id may be relative ("#atproto_pds", as PLC writes it) or qualified
  // with the DID ("did:web:example.com#atproto_pds", common in did:web docs).
  const isPdsId = (x) => typeof x?.id === "string" && (x.id === "#atproto_pds" || x.id.endsWith("#atproto_pds"));
  const s = services.find((x) => isPdsId(x) && x.type === "AtprotoPersonalDataServer")
    || services.find(isPdsId)
    || services.find((x) => x?.type === "AtprotoPersonalDataServer");
  return typeof s?.serviceEndpoint === "string" ? safePdsEndpoint(s.serviceEndpoint) : null;
}

// ── Routing ───────────────────────────────────────────────────────────────────

function parseRoute(url) {
  const img = url.pathname.match(IMG_PATH_RE);
  if (img) {
    return { format: "img", type: img[1], did: decodeDid(img[2]), cid: img[3], ext: img[4]?.toLowerCase() || null };
  }

  const blob = url.pathname.match(BLOB_PATH_RE);
  if (blob) {
    return { format: "blob", type: null, did: decodeDid(blob[1]), cid: blob[2], preset: blob[3] || null };
  }
  return null;
}

function decodeDid(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// ── Health ────────────────────────────────────────────────────────────────────

async function health(env, d1) {
  const [plc, db, imgproxy] = await Promise.all([
    Promise.all([...PLC_DIRECTORIES, AUTHORITATIVE_PLC].map(async (directory) => {
      try {
        const res = await fetch(`${directory}/${ADMIN_DID}`, { method: "HEAD", signal: AbortSignal.timeout(PLC_TIMEOUT_MS) });
        return { directory, ok: res.ok, status: res.status };
      } catch {
        return { directory, ok: false, status: 0 };
      }
    })),
    d1
      ? Promise.all([
          env.DB.prepare(
            "SELECT COUNT(*) AS total, SUM(cached_at < ?) AS stale, MIN(cached_at) AS oldest, MAX(cached_at) AS newest FROM did_cache"
          ).bind(Date.now() - DID_TTL_MS).first(),
          env.DB.prepare("SELECT value FROM meta WHERE key = 'last_cache_clear'").first(),
        ]).then(([s, c]) => ({
          cached_dids: s?.total ?? 0,
          stale_dids: s?.stale ?? 0,
          oldest_entry: s?.oldest ? new Date(s.oldest).toISOString() : null,
          newest_entry: s?.newest ? new Date(s.newest).toISOString() : null,
          last_cache_clear: c?.value ?? null,
        })).catch(() => ({ error: true }))
      : { disabled: true },
    (async () => {
      if (!imgproxyReady(env)) return { configured: false, ok: false, status: 0 };
      try {
        const res = await fetch(`${env.IMGPROXY_URL.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(PLC_TIMEOUT_MS) });
        res.body?.cancel();
        return { configured: true, ok: res.ok, status: res.status };
      } catch {
        return { configured: true, ok: false, status: 0 };
      }
    })(),
  ]);

  return json({
    status: plc.some((p) => p.ok) && !db.error ? "ok" : "degraded",
    version: VERSION,
    admin_did: ADMIN_DID,
    admin_contact_email: CONTACT_EMAIL,
    service_name: SERVICE_NAME,
    primary_plc_directory: PLC_DIRECTORIES[0],
    authoritative_plc_directory: AUTHORITATIVE_PLC,
    d1_cache_enabled: d1,
    imgproxy,
    features: {
      img_format: "/img/{type}/plain/{did}/{cid}[@ext]",
      blob_format: "/blob/{did}/{cid}[@ext]/{params}",
      generic_proxy: "/imgproxy/?url=...&w=...&h=...",
      presets_endpoint: "/presets",
      clear_endpoint: "/clear",
      avif_auto: env.IMGPROXY_AVIF === "true",
      watermark: env.WATERMARK_ENABLED === "true",
      options: OPTION_DOCS,
    },
    plc_health: plc,
    db,
  });
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
