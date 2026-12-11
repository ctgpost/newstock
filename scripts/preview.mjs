// Local production preview: `vite preview` looks for dist/server/server.js,
// but Nitro's Cloudflare preset emits .output/server/index.mjs (a fetch
// handler) + .output/public statics. This wrapper serves both with Node.
// Deploy paths (Vercel/Lovable) are untouched; run `bun run build` first.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../.output/public/", import.meta.url));
const port = Number(process.env.PORT || 4173);
const mime = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain", ".woff2": "font/woff2", ".map": "application/json" };

async function staticResponse(pathname) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  const file = join(root, rel);
  if (!file.startsWith(root)) return null;
  try {
    if (!(await stat(file)).isFile()) return null;
    return new Response(await readFile(file), { headers: { "content-type": mime[extname(file)] || "application/octet-stream" } });
  } catch { return null; }
}

let handler;
try {
  handler = (await import("../.output/server/index.mjs")).default;
} catch {
  console.error("No production build found. Run `bun run build` first.");
  process.exit(1);
}
const env = { ...process.env, ASSETS: { fetch: async (req) => (await staticResponse(new URL(req.url).pathname)) || new Response("Not found", { status: 404 }) } };
const ctx = { waitUntil() {}, passThroughOnException() {} };

createServer(async (req, res) => {
  try {
    const url = `http://${req.headers.host || `127.0.0.1:${port}`}${req.url}`;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body });
    const response = (await staticResponse(new URL(url).pathname)) || (await handler.fetch(request, env, ctx));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(req.method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res.writeHead(500, { "content-type": "text/plain" }).end("Preview server error");
  }
}).listen(port, "127.0.0.1", () => console.log(`Preview: http://127.0.0.1:${port}/`));
