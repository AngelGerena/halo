// HALO — share a link the friendliest way the device allows.
// Phones open the native share sheet (Messages, WhatsApp, AirDrop...);
// desktops copy the link. Resolves "shared" | "copied" | "cancelled" | "failed".
import { useCallback, useEffect, useState } from "react";

export async function shareLink({ url, title, text }) {
  if (typeof navigator !== "undefined" && navigator.share) {
    try {
      await navigator.share({ url, title, text });
      return "shared";
    } catch (e) {
      if (e && e.name === "AbortError") return "cancelled";
      // Some browsers expose share() but refuse it (desktop, iframes): fall back to copy.
    }
  }
  return (await copyText(url)) ? "copied" : "failed";
}

export async function copyText(value) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return true; }
  } catch { /* fall through to the old way */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = value; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

export function galleryUrlFor(code) {
  return `${window.location.origin}/gallery/${encodeURIComponent(code)}`;
}

// The view-only gallery link for an event: /album/<key>. It opens just the
// photos (tap to enlarge, slideshow, save, share) with no upload screen, no
// event code in the address and no host tools, so it is the link to hand to
// anyone. Resolves { url, over } or throws. Cached per code for the visit.
const albumLinks = new Map();
export function albumLinkFor(code) {
  const k = String(code || "");
  if (!k) return Promise.reject(new Error("no code"));
  if (!albumLinks.has(k)) {
    const p = fetch(`/.netlify/functions/album?code=${encodeURIComponent(k)}`, { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (!j || !j.url) throw new Error("no link");
        // Always use this site's address, so a preview or local copy shares
        // its own origin the same way the other links do.
        let url = j.url;
        try { const u = new URL(j.url); url = `${window.location.origin}${u.pathname}`; } catch { /* keep as sent */ }
        return { url, over: !!j.over };
      });
    p.catch(() => albumLinks.delete(k)); // let a later tap try again
    albumLinks.set(k, p);
  }
  return albumLinks.get(k);
}

// React hook: the view-only link for an event code. { url, over, error, retry }
export function useAlbumLink(code) {
  const [state, setState] = useState({ url: "", over: false, error: false });
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    if (!code) return undefined;
    setState((s) => ({ ...s, error: false }));
    albumLinkFor(code)
      .then((r) => { if (alive) setState({ url: r.url, over: r.over, error: false }); })
      .catch(() => { if (alive) setState({ url: "", over: false, error: true }); });
    return () => { alive = false; };
  }, [code, n]);
  const retry = useCallback(() => setN((x) => x + 1), []);
  return { ...state, retry };
}
