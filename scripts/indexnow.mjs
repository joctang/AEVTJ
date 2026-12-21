// IndexNow (Bing, Yandex, Seznam, Naver; Google no lo usa). Sin dependencias.
//
//   node scripts/indexnow.mjs manifest <carpeta>   antes de publicar: guarda el manifiesto
//                                                  publicado y escribe el nuevo en <carpeta>
//   node scripts/indexnow.mjs submit <carpeta>     después de publicar: espera a que esté
//                                                  en línea y avisa solo de las URL cambiadas
//   node scripts/indexnow.mjs all <https://web>    envía todas las URL del sitemap publicado
//
// La clave es <carpeta>/<32 hex>.txt con su propio nombre como contenido (se copia de public/).
// Con --dry no envía nada. Nunca debe tumbar un despliegue: en el workflow va con continue-on-error.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const MANIFEST = "indexnow-manifest.json";
const UA = { "User-Agent": "indexnow-deploy/1.0", "Cache-Control": "no-cache" };
const args = process.argv.slice(2).filter((a) => a !== "--dry");
const dry = process.argv.includes("--dry");
const [mode, target] = args;

const get = (url) =>
  fetch(`${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`, { headers: UA, signal: AbortSignal.timeout(30000) })
    .then((r) => (r.ok ? r.text() : null))
    .catch(() => null);
const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map((m) => m[1].replaceAll("&amp;", "&"));

function keyIn(dir) {
  const file = readdirSync(dir).find(
    (f) => /^[a-f0-9]{32}\.txt$/.test(f) && readFileSync(path.join(dir, f), "utf8").trim() === f.slice(0, -4),
  );
  if (!file) throw new Error(`No hay clave IndexNow en ${dir}`);
  return file.slice(0, -4);
}

// URL del sitemap (o del índice de sitemaps) de la carpeta compilada.
function localUrls(dir) {
  const entry = ["sitemap-index.xml", "sitemap.xml"].find((f) => existsSync(path.join(dir, f)));
  if (!entry) throw new Error(`No hay sitemap en ${dir}`);
  const xml = readFileSync(path.join(dir, entry), "utf8");
  if (!xml.includes("<sitemapindex")) return locs(xml);
  return locs(xml).flatMap((u) => locs(readFileSync(path.join(dir, path.basename(new URL(u).pathname)), "utf8")));
}

async function liveUrls(origin) {
  const robots = (await get(`${origin}/robots.txt`)) ?? "";
  const queue = [...robots.matchAll(/^sitemap:\s*(\S+)/gim)].map((m) => m[1]);
  const urls = new Set();
  while (queue.length) {
    const xml = await get(queue.shift());
    if (!xml) throw new Error("No se pudo leer un sitemap publicado");
    if (xml.includes("<sitemapindex")) queue.push(...locs(xml));
    else locs(xml).forEach((u) => urls.add(u));
  }
  return [...urls];
}

// Huella del HTML, sin los nombres con hash de los recursos.
function fingerprint(dir, url) {
  const p = decodeURIComponent(new URL(url).pathname);
  const file = path.join(dir, p.endsWith(".html") ? p : path.join(p, "index.html"));
  if (!existsSync(file)) return null;
  const html = readFileSync(file, "utf8").replace(/\/_astro\/[^"'\s)]+/g, "/_astro/x");
  return createHash("sha1").update(html).digest("hex").slice(0, 16);
}

async function send(origin, key, urls) {
  const host = new URL(origin).host;
  const list = urls.filter((u) => new URL(u).host === host);
  console.log(`IndexNow ${host}: ${list.length} URL`);
  if (dry || !list.length) return;
  if ((await get(`${origin}/${key}.txt`))?.trim() !== key) throw new Error(`La clave no está accesible en ${origin}`);
  for (let i = 0; i < list.length; i += 10000) {
    const res = await fetch("https://api.indexnow.org/indexnow", {
      method: "POST",
      headers: { ...UA, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host, key, keyLocation: `${origin}/${key}.txt`, urlList: list.slice(i, i + 10000) }),
    });
    console.log(`HTTP ${res.status} ${res.statusText}`); // 200 o 202 = aceptado
    if (!res.ok) throw new Error(await res.text());
  }
}

const prevFile = (origin) => path.join(os.tmpdir(), `indexnow-prev-${new URL(origin).host}.json`);

if (mode === "manifest") {
  const urls = localUrls(target);
  const origin = new URL(urls[0]).origin;
  const pages = Object.fromEntries(urls.map((u) => [u, fingerprint(target, u)]).filter(([, h]) => h));
  writeFileSync(prevFile(origin), (await get(`${origin}/${MANIFEST}`)) ?? "");
  writeFileSync(path.join(target, MANIFEST), JSON.stringify(pages));
  console.log(`Manifiesto IndexNow: ${Object.keys(pages).length} páginas`);
} else if (mode === "submit") {
  const text = readFileSync(path.join(target, MANIFEST), "utf8");
  const now = JSON.parse(text);
  const origin = new URL(Object.keys(now)[0]).origin;
  let before = null;
  try {
    before = JSON.parse(readFileSync(prevFile(origin), "utf8"));
  } catch {
    console.log("Sin manifiesto anterior: no se envía nada (usa el modo «all» una vez).");
  }
  if (before) {
    const changed = [...new Set([...Object.keys(now), ...Object.keys(before)])].filter((u) => now[u] !== before[u]);
    if (changed.length && !dry) {
      let live = false;
      for (let i = 0; i < 30 && !live; i++) {
        live = (await get(`${origin}/${MANIFEST}`)) === text;
        if (!live) await new Promise((r) => setTimeout(r, 10000));
      }
      if (!live) throw new Error("La versión nueva no llegó a producción en 5 minutos; no se envía.");
    }
    await send(origin, keyIn(target), changed);
  }
} else if (mode === "all") {
  const origin = new URL(target).origin;
  const key = process.env.INDEXNOW_KEY || keyIn("public");
  await send(origin, key, await liveUrls(origin));
} else {
  console.error("Uso: indexnow.mjs manifest|submit <carpeta> | all <https://web>");
  process.exit(1);
}
