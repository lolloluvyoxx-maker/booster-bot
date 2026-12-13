const last = new Map();
let rendering = 0;
async function renderLimited(id, render) {
  const now = Date.now();
  let use = last.get(id);
  if (!use || now - use.at >= 5000) use = { at: now, n: 0 };
  if (rendering >= 3 || use.n >= 2) throw new Error("Use text rank");
  use.n++;
  last.delete(id);
  last.set(id, use);
  if (last.size > 10000) last.delete(last.keys().next().value);
  rendering++;
  try {
    return await render();
  } finally {
    rendering--;
  }
}
const pages = new Map();
async function cached(key, fn) {
  const old = pages.get(key);
  if (old && Date.now() - old.at < 3000) return old.value;
  const value = await fn();
  pages.set(key, { value, at: Date.now() });
  if (pages.size > 500) pages.delete(pages.keys().next().value);
  return value;
}
module.exports = { renderLimited, cached, clearCache: () => pages.clear() };
