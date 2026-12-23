// Site icons, fetched through the relay and redrawn as small PNG data URLs: the app never contacts the site.
const SIZE = 32;
const MAX_BYTES = 300_000;
const cache = new Map();

/** Best icon address declared by the document, else the usual /favicon.ico. */
export function iconAddress(doc, real, pageUrl) {
  const score = (link) => {
    const size = Number.parseInt(link.getAttribute("sizes"), 10) || (/svg/i.test(link.type) ? SIZE : 16);
    return size >= SIZE ? 1000 - size : size;
  };
  const links = [...doc.querySelectorAll("link[rel~=icon i][href]")].sort((a, b) => score(b) - score(a));
  for (const link of links) {
    const url = real(link.href);
    if (url) return url;
  }
  return new URL("/favicon.ico", pageUrl).href;
}

async function download(transport, address) {
  if (address.startsWith("data:")) return (await fetch(address)).blob();
  let url = new URL(address);
  for (let hop = 0; hop < 4; hop++) {
    const response = await transport.request(url, "GET", null, [["Accept", "image/*"]], undefined);
    const header = (name) => response.headers.find(([key]) => key.toLowerCase() === name)?.[1];
    if (response.status >= 300 && response.status < 400 && header("location")) {
      url = new URL(header("location"), url);
      if (!/^https?:$/.test(url.protocol)) break;
      continue;
    }
    if (response.status !== 200 || Number(header("content-length")) > MAX_BYTES) break;
    const type = header("content-type")?.split(";")[0] ?? "";
    if (!/^(image\/|application\/octet-stream$|$)/i.test(type)) break;
    return new Blob([await new Response(response.body).arrayBuffer()], { type });
  }
  return null;
}

async function draw(blob) {
  if (!blob || blob.size === 0 || blob.size > MAX_BYTES) return null;
  const source = URL.createObjectURL(blob);
  try {
    const image = new Image(SIZE, SIZE); // an <img> never runs the scripts of an SVG
    image.src = source;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: SIZE, height: SIZE });
    canvas.getContext("2d").drawImage(image, 0, 0, SIZE, SIZE);
    return canvas.toDataURL("image/png");
  } finally { URL.revokeObjectURL(source); }
}

/** PNG data URL, or null. */
export function loadIcon(transport, address) {
  if (!cache.has(address)) {
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    cache.set(address, download(transport, address).then(draw).catch(() => null));
  }
  return cache.get(address);
}
