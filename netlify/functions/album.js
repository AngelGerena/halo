// HALO: the post-event Album (see _album.js).
//
//   GET  ?k=<album key>        -> public, no login. { event, photos, until }
//                                 every kept + approved photo, oldest first.
//   GET  ?code=<event code>    -> public. { url, over } the view-only link for
//                                 an event, so anyone who already has the event
//                                 code (guests, the /gallery page) can share the
//                                 gallery without the upload screen. The code
//                                 already opens every photo at /gallery/<code>,
//                                 so this reveals nothing new; the key still
//                                 can't be turned back into the event code.
//   POST { eventId } (signed in as owner, co-host or admin)
//                              -> { key, url } the private album link to share.
//   POST { eventIds: [...] }   -> { links: { [eventId]: url } } for the ones the
//                                 caller may manage (the dashboard cards).
import { createClient } from "@supabase/supabase-js";
import { authenticate, ownsEventOrAdmin } from "./_auth.js";
import { albumKey, albumUrl, readAlbumKey, isOver } from "./_album.js";
import { clientIp, overLimit, tooMany } from "./_ratelimit.js";
import { RETAIN_DAYS, DAY_MS } from "./_retention.js";
import { musicFor } from "../../src/lib/music.js";

const json = (statusCode, body, extra = {}) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  body: JSON.stringify(body),
});

// Only what the album page needs. No owner, code, sponsors or settings.
const EVENT_FIELDS = ["name", "name_es", "host", "host_es", "event_date", "event_date_es", "cover_path", "cover_focus_x", "cover_focus_y",
  "frame_style", "frame_title", "frame_logo", "frame_partner_path", "is_recurring"];
const PHOTO_FIELDS = ["id", "storage_path", "edited_path", "video_path", "kind", "loop_frames", "duration", "created_at"];
const pick = (row, fields) => Object.fromEntries(fields.filter((f) => f in row).map((f) => [f, row[f]]));

export async function handler(event) {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

  if (event.httpMethod === "POST") {
    let b = {};
    try { b = JSON.parse(event.body || "{}"); } catch {}
    const auth = await authenticate(event);
    if (!auth.ok) return json(401, { error: "Unauthorized" });
    if (Array.isArray(b.eventIds)) {
      const ids = [...new Set(b.eventIds.map(String))].slice(0, 200);
      const links = {};
      for (const id of ids) {
        try { if (await ownsEventOrAdmin(supabase, id, auth)) links[id] = albumUrl(id); } catch { /* skip that one */ }
      }
      return json(200, { links });
    }
    if (!b.eventId) return json(400, { error: "eventId required" });
    if (!(await ownsEventOrAdmin(supabase, b.eventId, auth))) return json(403, { error: "Forbidden" });
    try { return json(200, { key: albumKey(b.eventId), url: albumUrl(b.eventId) }); }
    catch { return json(400, { error: "Bad event id" }); }
  }

  if (event.httpMethod !== "GET") return json(405, { error: "Method not allowed" });

  const qs = event.queryStringParameters || {};
  if (qs.code != null && qs.k == null) {
    const code = String(qs.code || "").trim();
    if (!code || code.length > 64) return json(404, { error: "not_found" });
    if (overLimit("album-code", clientIp(event), 60, 60 * 1000)) return tooMany();
    const { data: ev, error } = await supabase.from("events").select("*").eq("code", code).maybeSingle();
    if (error) return json(500, { error: "load_failed" });
    if (!ev) return json(404, { error: "not_found" });
    if (ev.closed_at) return json(410, { error: "closed" });
    let last = null;
    try {
      const { data: p } = await supabase.from("photos").select("created_at").eq("event_id", ev.id)
        .order("created_at", { ascending: false }).limit(1);
      last = p && p[0] ? p[0].created_at : null;
    } catch { /* treat as no recent photos */ }
    let over = false;
    try { over = isOver(ev, last); } catch { over = false; }
    try { return json(200, { url: albumUrl(ev.id), over }); }
    catch { return json(500, { error: "link_failed" }); }
  }

  const eventId = readAlbumKey((event.queryStringParameters || {}).k);
  if (!eventId) return json(404, { error: "not_found" });

  const { data: ev, error } = await supabase.from("events").select("*").eq("id", eventId).maybeSingle();
  if (error) return json(500, { error: "load_failed" });
  if (!ev) return json(404, { error: "not_found" });
  if (ev.closed_at) return json(410, { error: "closed" });

  let q = supabase.from("photos").select(PHOTO_FIELDS.join(","))
    .eq("event_id", eventId).eq("kept", true).eq("status", "approved");
  if (ev.current_session) q = q.eq("session_label", ev.current_session);
  const { data: rows, error: e2 } = await q.order("created_at", { ascending: true }).limit(2000);
  if (e2) return json(500, { error: "load_failed" });

  // Video guestbook messages have their own place; the album is the photos.
  const photos = (rows || []).filter((p) => (p.kind || "photo") !== "message").map((p) => pick(p, PHOTO_FIELDS));

  let until = null;
  if (!ev.is_recurring) {
    if (ev.expires_at) until = ev.expires_at;
    else if (photos.length) until = new Date(new Date(photos[0].created_at).getTime() + RETAIN_DAYS * DAY_MS).toISOString();
  }
  // Slideshow music, same pick as the live screen.
  let music = null;
  try {
    const { data: tracks } = ev.music_url ? { data: [] } : await supabase.from("music_library").select("storage_path,mood,active").eq("active", true);
    music = musicFor(ev, tracks || []);
  } catch { music = null; }

  return json(200, { event: pick(ev, EVENT_FIELDS), photos, until, music });
}
