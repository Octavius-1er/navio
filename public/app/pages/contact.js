// Fills the operator's contact and source address from /config.json. Anything empty or doubtful keeps its placeholder.

/** -> {text, href?} or null. Only https: and mailto: links are ever made; other short text stays plain text. */
export function contactLink(key, value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 300 || /[\p{Cc}\p{Cf}]/u.test(text)) return null;
  if (/^https:\/\//i.test(text)) {
    if (!URL.canParse(text)) return null;
    const url = new URL(text);
    return url.username || url.password ? null : { text, href: url.href };
  }
  if (key !== 'abuseContact') return null;
  const mail = text.replace(/^mailto:/i, '');
  if (/^[\w.+-]+@[a-z\d-]+(\.[a-z\d-]+)+$/i.test(mail)) return { text: mail, href: `mailto:${mail}` };
  return /^[a-z][a-z\d+.-]*:/i.test(text) ? null : { text };
}

async function fill() {
  const response = await fetch('/config.json', { credentials: 'omit' });
  if (!response.ok) return;
  const config = await response.json();
  for (const mark of document.querySelectorAll('mark[data-config]')) {
    const found = contactLink(mark.dataset.config, config?.[mark.dataset.config]);
    if (!found) continue;
    const el = document.createElement(found.href ? 'a' : 'span');
    if (found.href) el.href = found.href;
    el.textContent = found.text;
    mark.replaceWith(el);
  }
}

if (typeof document !== 'undefined') fill().catch(() => { /* the placeholders stay */ });
