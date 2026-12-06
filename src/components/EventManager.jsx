// HALO — shared, auth-agnostic event-management UI.
//
// These components are the owner-scoped event tools: create an event, see its
// QR/guest link, review/approve photos, launch the slideshow, tag, crop,
// download, pin a "moment", edit settings, and delete. They are lifted from the
// super-admin page (src/pages/Admin.jsx) so the logic lives in ONE place.
//
// The one difference between the super-admin and a signed-in client is HOW a
// backend mutation is authorized: the admin sends the shared passcode, a client
// sends their Supabase JWT. So every mutation goes through an injected `api`
// object — `api.fn(name, body)` POSTs to /.netlify/functions/<name> with the
// right auth attached (see src/lib/authedFetch.js). The caller decides the
// strategy; these components never know about passcodes or tokens.
//
// Reads use the anon Supabase client directly (RLS scopes a signed-in client to
// their own rows; the super-admin service context sees all) — identical query
// code either way.
//
// INTEGRATION NOTE: Admin.jsx still carries its own inline copies of CreateEvent
// and EventDetail. On integration it can be refactored to import from here and
// pass a passcode-based api, deleting ~500 duplicated lines. It was left
// untouched here to avoid colliding with the auth/admin migration happening in
// parallel.
import React, { useEffect, useState, useRef, useMemo } from "react";
import QRCode from "qrcode";
import { supabase, publicUrl } from "../lib/supabase.js";
import { putToR2 } from "../lib/r2upload.js";
import { C } from "../lib/score.js";
import EventHomeTiles from "./EventHomeTiles.jsx";
import SmallThumb from "./SmallThumb.jsx";
import { Stat, Spinner, Empty } from "./UI.jsx";
import { downloadZip, downloadOne, saveBlob } from "../lib/zipDownload.js";
import { useI18n } from "../lib/i18n.jsx";
import { getLook } from "../lib/looks.js";
import { pickHighlights } from "../lib/highlight.js";
import CoverFramer, { coverStyle } from "./CoverFramer.jsx";
import LeaderboardSetting from "./LeaderboardSetting.jsx";
import AlbumHostCard from "./album/AlbumHostCard.jsx";
import FrameSettings from "./FrameSettings.jsx";
import EventExtras from "./EventExtras.jsx";
import LeadsSection from "./LeadsSection.jsx";
import VideoMessages from "./VideoMessages.jsx";
import { notMessage } from "../lib/videoMessage.js";
import { shareLink, copyText, galleryUrlFor, useAlbumLink } from "../lib/share.js";
import { useDialogs, friendlyError } from "./Dialogs.jsx";

import { challengesFor, challengeText, parseChallengeLines, DEFAULT_CHALLENGES } from "../lib/challenges.js";
import { TvIcon, PhoneIcon, AlertIcon, PlayIcon, ChevronIcon, ExpandIcon, CloseIcon, PrintIcon, VideoIcon } from "./Icons.jsx";
import { MediaThumb, LoopBadge } from "./BoomerangPlayer.jsx";
import EditEventDetails, { qrFileName } from "./EditEventDetails.jsx";
import RetentionBanner from "./RetentionBanner.jsx";
import Tour, { TourButton, HelpMenu, HoverHints, tourChapters } from "./Tour.jsx";
import MusicPicker, { trackLabel } from "./MusicPicker.jsx";
import HighlightList from "./HighlightList.jsx";
import { autoTrack } from "../lib/music.js";


const TAGS = ["worship", "baptism", "kids", "fellowship"];

// Small presentational helper used by both the create form and the settings panel.
export function Toggle({ on, onClick, title, help }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on}
      style={{ width: "100%", textAlign: "left", display: "flex", gap: 12, alignItems: "flex-start", background: on ? "rgba(255,184,107,.12)" : "rgba(255,255,255,.03)", border: `1px solid ${on ? C.gold : "rgba(255,255,255,.15)"}`, borderRadius: 12, padding: "11px 13px" }}>
      <span style={{ flexShrink: 0, width: 22, height: 22, borderRadius: 6, marginTop: 1, background: on ? C.gold : "transparent", border: `2px solid ${on ? C.gold : C.second}`, display: "grid", placeItems: "center", color: C.text, fontSize: 14, fontWeight: 700 }}>{on ? "✓" : ""}</span>
      <span>
        <span style={{ display: "block", fontSize: 13, fontWeight: 600, color: C.text }}>{title}</span>
        <span style={{ display: "block", fontSize: 12, color: C.second, marginTop: 2 }}>{help}</span>
      </span>
    </button>
  );
}

// Shown to co-hosts in place of owner-only actions (publish, permanent delete).
function OwnerOnlyNote({ style }) {
  const { t } = useI18n();
  return (
    <span data-testid="owner-only" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: C.second, lineHeight: 1.4, ...style }}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
      {t("cohost.ownerOnly")}
    </span>
  );
}

// ---- Create event -----------------------------------------------------------
// `api.fn("create-event", {...})` is expected to resolve { event } on success.
// `api.fn("translate", {...})` resolves { translations: { name, host, date } }.
export function CreateEvent({ api, onCreated, renderTrigger }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [date, setDate] = useState("");
  const [code, setCode] = useState("");
  const [threshold, setThreshold] = useState(45);
  const [category, setCategory] = useState("");
  const [nameEs, setNameEs] = useState("");
  const [hostEs, setHostEs] = useState("");
  const [dateEs, setDateEs] = useState("");
  const [requireReview, setRequireReview] = useState(false);
  const [protectMinors, setProtectMinors] = useState(true);
  const [translating, setTranslating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  function autoCode(n) {
    const base = n.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 12);
    const rand = Math.random().toString(36).slice(2, 5).toUpperCase();
    return base ? `${base}-${rand}` : `HALO-${rand}`;
  }

  async function autoTranslate() {
    if (!name.trim() && !host.trim() && !date.trim()) return;
    setTranslating(true); setErr("");
    try {
      const j = await api.fn("translate", { items: { name: name.trim(), host: host.trim(), date: date.trim() } });
      const tr = j.translations || {};
      if (tr.name) setNameEs(tr.name);
      if (tr.host) setHostEs(tr.host);
      if (tr.date) setDateEs(tr.date);
    } catch (e) { setErr(friendlyError(e, t)); } finally { setTranslating(false); }
  }

  async function create() {
    if (!name.trim()) { setErr(t("admin.nameRequired")); return; }
    setBusy(true); setErr("");
    const finalCode = (code.trim() || autoCode(name)).toUpperCase();
    try {
      const j = await api.fn("create-event", {
        name: name.trim(), host: host.trim(), event_date: date.trim(),
        name_es: nameEs.trim(), host_es: hostEs.trim(), event_date_es: dateEs.trim(),
        code: finalCode, keep_threshold: Number(threshold), category: category || null,
        moderation_mode: requireReview ? "review" : "off",
        protect_minors: protectMinors,
      });
      setName(""); setHost(""); setDate(""); setCode(""); setThreshold(45); setCategory("");
      setNameEs(""); setHostEs(""); setDateEs(""); setRequireReview(false); setProtectMinors(true); setOpen(false);
      onCreated(j.event);
    } catch (e) { setErr(friendlyError(e, t)); } finally { setBusy(false); }
  }

  if (!open) {
    if (renderTrigger) return renderTrigger(() => setOpen(true));
    return <button onClick={() => setOpen(true)} style={{ marginTop: 18, background: C.gold, color: C.ink, padding: "12px 20px", borderRadius: 10, fontSize: 14 }}>{t("admin.createEvent")}</button>;
  }

  const field = { width: "100%", padding: "11px 13px", borderRadius: 10, border: "1px solid rgba(255,255,255,.2)", marginTop: 4, background: "rgba(255,255,255,.05)", color: C.text };
  const lab = { fontSize: 12, fontWeight: 600, color: C.text };
  const hasEnglish = name.trim() || host.trim() || date.trim();

  return (
    <div style={{ marginTop: 18, background: C.card, border: "1px solid rgba(255,255,255,.1)", borderRadius: 16, padding: 22 }}>
      <Tour id="create" auto steps={[
        { target: '[data-tour="c-name"]', title: t("tour.c.name.t"), body: t("tour.c.name.b") },
        { target: '[data-tour="c-category"]', title: t("tour.c.cat.t"), body: t("tour.c.cat.b") },
        { target: '[data-tour="c-host"]', title: t("tour.c.host.t"), body: t("tour.c.host.b") },
        { target: '[data-tour="c-code"]', title: t("tour.c.code.t"), body: t("tour.c.code.b") },
        { target: '[data-tour="c-safety"]', title: t("tour.c.safety.t"), body: t("tour.c.safety.b") },
        { target: '[data-tour="c-spanish"]', title: t("tour.c.es.t"), body: t("tour.c.es.b") },
        { target: '[data-tour="c-create"]', title: t("tour.c.create.t"), body: t("tour.c.create.b"), doneLabel: t("tour.c.go") },
      ]} />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", margin: "0 0 12px" }}>
        <h3 className="serif" style={{ fontSize: 22, color: C.text, margin: 0 }}>{t("admin.newEvent")}</h3>
        <TourButton id="create" label={t("tour.showMe")} />
      </div>
      <div style={{ display: "grid", gap: 12, gridTemplateColumns: "1fr 1fr" }}>
        <div style={{ gridColumn: "1 / -1" }} data-tour="c-name">
          <label style={lab}>{t("admin.eventName")} *</label>
          <input style={field} value={name} onChange={(e) => setName(e.target.value)} placeholder="Resurrection Sunday Service" />
        </div>
        <div style={{ gridColumn: "1 / -1" }} data-tour="c-category">
          <label style={lab}>{t("admin.category")}</label>
          <select style={field} value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">—</option>
            {["wedding", "quinceanera", "church", "corporate", "gala", "other"].map((c) => <option key={c} value={c}>{t("cat." + c)}</option>)}
          </select>
        </div>
        <div data-tour="c-host"><label style={lab}>{t("admin.hostChurch")}</label><input style={field} value={host} onChange={(e) => setHost(e.target.value)} placeholder="Iglesia Cristiana Gracia y Gloria" /></div>
        <div><label style={lab}>{t("admin.dateDisplay")}</label><input style={field} value={date} onChange={(e) => setDate(e.target.value)} placeholder="March 31, 2026" /></div>
        <div data-tour="c-code"><label style={lab}>{t("admin.customCode")}</label><input style={field} value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("admin.autoFromName")} /></div>
        <div><label style={lab}>{t("admin.keepThreshold")} ({threshold})</label><input type="range" min="0" max="80" value={threshold} onChange={(e) => setThreshold(e.target.value)} style={{ width: "100%", marginTop: 10 }} /></div>
      </div>

      <div data-tour="c-safety" style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid rgba(255,255,255,.1)" }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 10 }}>{t("admin.safety")}</div>
        <div style={{ display: "grid", gap: 10 }}>
          <Toggle on={requireReview} onClick={() => setRequireReview((v) => !v)} title={t("admin.requireReview")} help={t("admin.requireReview.help")} />
          <Toggle on={protectMinors} onClick={() => setProtectMinors((v) => !v)} title={t("admin.protectMinors")} help={t("admin.protectMinors.help")} />
        </div>
      </div>

      <div data-tour="c-spanish" style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid rgba(255,255,255,.1)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t("admin.spanishVersion")}</div>
          <button onClick={autoTranslate} disabled={translating || !hasEnglish}
            style={{ background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "7px 12px", borderRadius: 999, fontSize: 12, opacity: translating || !hasEnglish ? 0.5 : 1 }}>
            {translating ? t("admin.translating") : t("admin.autoTranslate")}
          </button>
        </div>
        <p style={{ fontSize: 11, color: C.second, margin: "4px 0 10px" }}>{t("admin.reviewHint")}</p>
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "1fr 1fr" }}>
          <div style={{ gridColumn: "1 / -1" }}>
            <label style={lab}>{t("admin.eventNameEs")}</label>
            <input style={field} value={nameEs} onChange={(e) => setNameEs(e.target.value)} placeholder="Servicio del Domingo de Resurrección" />
          </div>
          <div><label style={lab}>{t("admin.hostEs")}</label><input style={field} value={hostEs} onChange={(e) => setHostEs(e.target.value)} placeholder="" /></div>
          <div><label style={lab}>{t("admin.dateEs")}</label><input style={field} value={dateEs} onChange={(e) => setDateEs(e.target.value)} placeholder="31 de marzo de 2026" /></div>
        </div>
      </div>

      {err && <div style={{ color: "#b3261e", fontSize: 13, marginTop: 10 }}>{err}</div>}
      <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
        <button data-tour="c-create" onClick={create} disabled={busy} style={{ background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "11px 18px", borderRadius: 10, fontSize: 14, opacity: busy ? 0.6 : 1 }}>{busy ? t("admin.creating") : t("admin.createGenerate")}</button>
        <button onClick={() => setOpen(false)} style={{ background: "transparent", color: C.second, border: `1px solid ${C.second}`, padding: "11px 18px", borderRadius: 10, fontSize: 14 }}>{t("admin.cancel")}</button>
      </div>
    </div>
  );
}

// ---- Event detail / photo grid ----------------------------------------------
// Full management surface for one event. All reads use the anon client (RLS
// scopes a client to their own event); all mutations go through `api.fn(...)`.
export function EventDetail({ event: eventProp, api, back }) {
  const { t, ev, lang } = useI18n();
  // Local copy so edits (e.g. a renamed event) show up everywhere on this
  // screen right away: header, full-screen QR, table card, downloads.
  // Keeps client-only flags like _cohost from the prop.
  const [event, setEvent] = useState(eventProp);
  const dlg = useDialogs();
  // Co-hosts can run the event but can't publish (email every guest) or
  // permanently delete photos; the server enforces it, the UI hides it.
  const isCohost = !!event._cohost;
  const showErr = (e) => dlg.toast(friendlyError(e, t), "error");
  const [photos, setPhotos] = useState([]);
  const [contributors, setContributors] = useState([]);
  const [counts, setCounts] = useState({});
  const [loading, setLoading] = useState(true);
  const [qr, setQr] = useState("");
  const [filter, setFilter] = useState("all");
  const [version, setVersion] = useState("edited");
  const [sessionFilter, setSessionFilter] = useState(event.current_session || "all");
  const [publishing, setPublishing] = useState(false);
  const [publishMsg, setPublishMsg] = useState("");
  const [linkCopied, setLinkCopied] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const [moderating, setModerating] = useState(false);
  const [cropping, setCropping] = useState(() => new Set());
  const [tagFilter, setTagFilter] = useState("all");
  const [tagging, setTagging] = useState(false);
  const [featuredId, setFeaturedId] = useState(event.featured_photo_id || null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Phones: the event screen is a home of six tiles; each tile opens one group
  // of tools (page). Computers keep the full page. null = the tiles.
  const PHONE_MQ = "(max-width: 760px)";
  const [isPhone, setIsPhone] = useState(() => { try { return window.matchMedia(PHONE_MQ).matches; } catch { return false; } });
  useEffect(() => {
    let mq; try { mq = window.matchMedia(PHONE_MQ); } catch { return undefined; }
    const f = () => setIsPhone(mq.matches);
    mq.addEventListener ? mq.addEventListener("change", f) : mq.addListener(f);
    return () => { mq.removeEventListener ? mq.removeEventListener("change", f) : mq.removeListener(f); };
  }, []);
  const [page, setPage] = useState(null);
  const on = (p) => !isPhone || page === p;
  const atHome = !isPhone || page === null;
  function openPage(p) {
    setPage(p);
    if (p === "settings") setSettingsOpen(true);
    try { window.scrollTo({ top: 0, behavior: "auto" }); } catch { /* old browsers */ }
  }
  const tourOpenedSettings = useRef(false);
  const [isRecurring, setIsRecurring] = useState(!!event.is_recurring);
  // Moderation. These existed only on the create form before, so a host had
  // no way to see or change them after the fact: "protect children" silently
  // defaulted ON for every event. Surfaced here so what you see is what's set.
  const [chOn, setChOn] = useState(!(Array.isArray(event.challenges) && event.challenges.length === 0));
  const [chText, setChText] = useState(() => (challengesFor(event).length ? challengesFor(event) : DEFAULT_CHALLENGES).map((c) => challengeText(c, lang)).join("\n"));
  const [requireReview, setRequireReview] = useState(event.moderation_mode === "review");
  const [protectMinors, setProtectMinors] = useState(event.protect_minors !== false);
  const [currentSession, setCurrentSession] = useState(event.current_session || "");
  const [connectLabel, setConnectLabel] = useState(event.connect_label || "");
  const [connectLabelEs, setConnectLabelEs] = useState(event.connect_label_es || "");
  const [connectUrl, setConnectUrl] = useState(event.connect_url || "");
  const [category, setCategory] = useState(event.category || "");
  const [coverPath, setCoverPath] = useState(event.cover_path || "");
  const [coverBusy, setCoverBusy] = useState(false);
  // Smart framing focal point (0..1). Auto-detected at upload; host can nudge.
  const [coverFx, setCoverFx] = useState(Number.isFinite(event.cover_focus_x) ? event.cover_focus_x : 0.5);
  const [coverFy, setCoverFy] = useState(Number.isFinite(event.cover_focus_y) ? event.cover_focus_y : 0.5);
  const [coverZoom, setCoverZoom] = useState(Number.isFinite(Number(event.cover_zoom)) && event.cover_zoom ? Number(event.cover_zoom) : 1);
  const [focusBusy, setFocusBusy] = useState(false);
  // Smart framing, in the host's browser (MediaPipe, lazy-loaded):
  //   1) faces  2) people (heads at the top of the boxes)  3) upper third.
  // Stage 3 is a plain default, not a heuristic: an "attention" crop was tested
  // and chose candles over the couple. Upper-third keeps heads for most
  // photos of people and is harmless for venues and logos.
  async function autoFocus(path, file) {
    setFocusBusy(true);
    try {
      let fx = 0.5, fy = 0.33;
      if (file) {
        const { findFaceFocus } = await import("../lib/faceFocus.js");
        const f = await findFaceFocus(file);
        if (f) { fx = f.x; fy = f.y; }
      }
      clearTimeout(framingTimer.current); // auto framing wins over a pending drag save
      setCoverFx(fx); setCoverFy(fy); setCoverZoom(1);
      await updateEvent({ cover_focus_x: fx, cover_focus_y: fy });
    } catch (e) { console.warn("cover framing", e); }
    finally { setFocusBusy(false); }
  }
  const [coverFile, setCoverFile] = useState(null); // kept so "Auto" can re-run face detection
  // Dragging / zooming the cover saves itself ~700 ms after the host stops, so
  // the framing isn't lost if they never press Save. Same update path as autoFocus.
  const framingTimer = useRef(null);
  const [framingState, setFramingState] = useState(""); // "" | "saving" | "saved" | "error"
  function scheduleFramingSave(fx, fy, zoom) {
    clearTimeout(framingTimer.current);
    setFramingState("");
    framingTimer.current = setTimeout(async () => {
      setFramingState("saving");
      try {
        // Only send zoom once it's used (or already stored), so this still works
        // on a database that hasn't added the cover_zoom column yet.
        const patch = { cover_focus_x: fx, cover_focus_y: fy };
        if (zoom !== 1 || event.cover_zoom != null) patch.cover_zoom = zoom;
        await updateEvent(patch);
        setFramingState("saved");
      } catch (e) { console.warn("cover framing save", e); setFramingState("error"); }
    }, 700);
  }
  useEffect(() => () => clearTimeout(framingTimer.current), []);
  const [musicUrl, setMusicUrl] = useState(event.music_url || "");
  const [musicBusy, setMusicBusy] = useState(false);
  const [musicRightsOk, setMusicRightsOk] = useState(!!event.music_rights_ack);
  const [libTracks, setLibTracks] = useState([]);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState("");
  // "You're ready" checklist. Some items are detected (cover, first photo);
  // the rest are ticked when the host does the thing in this browser.
  const READY_KEY = `halo_ready_${event.id}`;
  const [readyDone, setReadyDone] = useState(() => { try { return JSON.parse(localStorage.getItem(READY_KEY) || "{}"); } catch { return {}; } });
  const [readyHidden, setReadyHidden] = useState(() => { try { return localStorage.getItem(READY_KEY + "_hide") === "1"; } catch { return false; } });
  function markReady(k) {
    setReadyDone((d) => { const n = { ...d, [k]: true }; try { localStorage.setItem(READY_KEY, JSON.stringify(n)); } catch {} return n; });
  }
  function hideReady() { setReadyHidden(true); try { localStorage.setItem(READY_KEY + "_hide", "1"); } catch {} }
  const [readyShowDone, setReadyShowDone] = useState(false);
  // "Do it" from the checklist: open settings, glide to the exact section and
  // make it glow so the host sees where to act. After saving, glide back.
  const readyReturn = useRef(false);
  function flashTo(id, block = "center") {
    let tries = 0;
    const go = () => {
      const el = document.getElementById(id);
      if (!el) { if (tries++ < 20) setTimeout(go, 50); return; }
      el.scrollIntoView({ behavior: "smooth", block });
      el.classList.remove("halo-flash"); void el.offsetWidth; el.classList.add("halo-flash");
      setTimeout(() => el.classList.remove("halo-flash"), 2400);
    };
    go();
  }
  function goToSetting(id) { readyReturn.current = true; if (isPhone) setPage("settings"); setSettingsOpen(true); flashTo(id); }
  const [deletingEvent, setDeletingEvent] = useState(false);

  const eventUrl = `${window.location.origin}/e/${event.code}`;
  const liveUrl = `${window.location.origin}/live/${event.code}`;
  const galleryUrl = galleryUrlFor(event.code);
  // The link to hand out is the view-only gallery (/album/<key>): photos,
  // tap to enlarge, slideshow, save and share, with no upload screen and no
  // event code in the address. /gallery/<code> stays for links already sent.
  const albumLink = useAlbumLink(event.code);
  const shareUrl = albumLink.url;
  const [galCopied, setGalCopied] = useState(false);
  async function shareGallery() {
    if (!shareUrl) return;
    const name = ev(event, "name");
    const r = await shareLink({ url: shareUrl, title: name, text: t("sg.shareText").replace("{name}", name) });
    if (r === "copied") { setGalCopied(true); setTimeout(() => setGalCopied(false), 1800); dlg.toast(t("sg.copied")); }
    else if (r === "failed") dlg.toast(t("sg.copyFailed"), "error");
  }
  const today = () => new Date().toISOString().slice(0, 10);

  async function publish() {
    if (isCohost) return;
    const okGo = await dlg.confirm({ title: t("dlg.publishTitle"), message: t("admin.publishConfirm2").replace("{n}", String(contributors.length)), confirmLabel: t("admin.publishNotify") });
    if (!okGo) return;
    setPublishing(true); setPublishMsg("");
    try {
      const j = await api.fn("publish-event", { eventId: event.id, origin: window.location.origin });
      setPublishMsg(`${t("admin.published")} · ${j.sent} ${j.sent === 1 ? t("admin.emailSent") : t("admin.emailsSent")}${j.failed ? `, ${j.failed} ${t("admin.failed")}` : ""}.${j.remaining > 0 ? " " + t("admin.publishMore").replace("{n}", String(j.remaining)) : ""}`);
    } catch (e) { setPublishMsg(friendlyError(e, t)); } finally { setPublishing(false); }
  }

  // Live-screen (TV) QR — lets the host open the slideshow on the TV device by
  // scanning instead of typing a URL. Plus a transient "copied" flag.
  const [tvQr, setTvQr] = useState("");
  const [tvCopied, setTvCopied] = useState(false);
  const [qrFull, setQrFull] = useState(false); // false | "join" | "tv": full-screen QR so guests (or a laptop camera) can scan easily
  const [qrBig, setQrBig] = useState("");        // hi-res copy of whichever QR is full screen
  useEffect(() => {
    if (!qrFull) { setQrBig(""); return; }
    const url = qrFull === "tv" ? liveUrl : eventUrl;
    QRCode.toDataURL(url, { width: 1200, margin: 2, errorCorrectionLevel: "M", color: { dark: "#0a0410", light: "#ffffff" } }).then(setQrBig).catch(() => setQrBig(""));
    // Keep the phone screen awake while guests scan it.
    let lock = null;
    try { navigator.wakeLock?.request("screen").then((l) => { lock = l; }).catch(() => {}); } catch {}
    return () => { try { lock?.release(); } catch {} };
  }, [qrFull]);
  useEffect(() => {
    if (!qrFull) return;
    const onKey = (e) => { if (e.key === "Escape") setQrFull(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [qrFull]);
  useEffect(() => {
    QRCode.toDataURL(liveUrl, { width: 320, margin: 1, color: { dark: "#16294C", light: "#ffffff" } }).then(setTvQr).catch(() => setTvQr(""));
  }, [liveUrl]);
  function copyTvLink() {
    navigator.clipboard?.writeText(liveUrl);
    setTvCopied(true); setTimeout(() => setTvCopied(false), 2000);
  }

  // Load everything, and reload when the event changes under us. The live
  // pulse below subscribes to realtime so the host sees uploads land without
  // refreshing; a slow poll is the safety net if the socket drops.
  const [lastChange, setLastChange] = useState(null); // Date of the latest upload/heart seen
  const [tick, setTick] = useState(0);                // re-render every 30 s so "2 min ago" stays honest
  // Reads past the API's 1,000-row cap in pages. Returns null on any error so
  // a network blip keeps what's on screen instead of blanking the grid.
  async function fetchAll(build) {
    const PAGE = 1000; let rows = [];
    for (let from = 0; from < 50000; from += PAGE) {
      const { data, error } = await build().range(from, from + PAGE - 1);
      if (error) return null;
      rows = rows.concat(data || []);
      if (!data || data.length < PAGE) break;
    }
    return rows;
  }
  async function loadAll() {
    const [ph, co, rx] = await Promise.all([
      fetchAll(() => supabase.from("photos").select("*").eq("event_id", event.id).order("created_at", { ascending: false }).order("id")),
      fetchAll(() => supabase.from("contributors").select("id,event_id,name,created_at").eq("event_id", event.id).order("created_at").order("id")),
      fetchAll(() => supabase.from("reactions").select("id,photo_id,created_at").eq("event_id", event.id).order("id")),
    ]);
    if (!ph || !co || !rx) { setLoading(false); return; } // keep the last good view
    const names = Object.fromEntries((co || []).map((c) => [c.id, c.name]));
    const cmap = {};
    (rx || []).forEach((r) => { cmap[r.photo_id] = (cmap[r.photo_id] || 0) + 1; });
    setCounts(cmap);
    setContributors(co || []);
    setPhotos((ph || []).filter(notMessage).map((p) => ({ ...p, url: publicUrl(p.storage_path), edited_url: p.edited_path ? publicUrl(p.edited_path) : null, video_url: p.video_path ? publicUrl(p.video_path) : null, ownerName: names[p.contributor_id] || t("admin.unknownGuest") })));
    const latest = [...(ph || []).map((p) => p.created_at), ...(rx || []).map((r) => r.created_at)].filter(Boolean).sort().pop();
    if (latest) setLastChange(new Date(latest));
    setLoading(false);
  }
  useEffect(() => {
    QRCode.toDataURL(eventUrl, { width: 320, margin: 1, color: { dark: "#16294C", light: "#ffffff" } }).then(setQr).catch(() => setQr(""));
    loadAll();
    const channel = supabase
      .channel(`host-${event.id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "photos", filter: `event_id=eq.${event.id}` }, () => { setLastChange(new Date()); loadAll(); })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "reactions", filter: `event_id=eq.${event.id}` }, (p) => { setLastChange(new Date()); const id = p.new?.photo_id; if (id) setCounts((c) => ({ ...c, [id]: (c[id] || 0) + 1 })); })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "contributors", filter: `event_id=eq.${event.id}` }, () => loadAll())
      .subscribe();
    const poll = setInterval(loadAll, 60000);
    const t = setInterval(() => setTick((n) => n + 1), 30000);
    return () => { supabase.removeChannel(channel); clearInterval(poll); clearInterval(t); };
  }, [event.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    (async () => {
      const { data: lib } = await supabase.from("music_library").select("*").eq("active", true).order("created_at", { ascending: false });
      setLibTracks(lib || []);
    })();
  }, []);

  const [leadMode, setLeadMode] = useState(event.lead_capture || "off"); // Leads section follows the Extras switch
  async function updateEvent(patch) {
    const j = await api.fn("update-event", { eventId: event.id, patch });
    if (patch && "lead_capture" in patch) setLeadMode(patch.lead_capture);
    return j.event;
  }

  // Music for the highlight video + live slideshow (MusicPicker).
  async function changeMusic(v, meta = {}) {
    const patch = { music_url: v || null };
    if (meta.rights) { patch.music_rights_ack = true; patch.music_rights_ack_at = new Date().toISOString(); }
    const u = await updateEvent(patch);
    setEvent((e) => ({ ...e, ...(u || patch) }));
    setMusicUrl(v || "");
    if (meta.rights) setMusicRightsOk(true);
  }

  async function pinMoment(id) { try { await updateEvent({ featured_photo_id: id }); setFeaturedId(id); } catch (e) { showErr(e); } }
  async function clearMoment() { try { await updateEvent({ featured_photo_id: null }); setFeaturedId(null); } catch (e) { showErr(e); } }
  async function pinTopMoment() {
    const pool = photos.filter((p) => p.kept && p.status === "approved");
    if (pool.length === 0) return;
    const top = pool.slice().sort((a, b) => (counts[b.id] || 0) - (counts[a.id] || 0))[0];
    pinMoment(top.id);
  }

  async function startNewSession() {
    if (!(await dlg.confirm({ title: t("dlg.newSessionTitle"), message: t("admin.newSessionConfirm"), confirmLabel: t("dlg.newSessionGo") }))) return;
    const d = today();
    try { await updateEvent({ is_recurring: true, current_session: d }); setIsRecurring(true); setCurrentSession(d); setSessionFilter(d); setSavedMsg(t("admin.saved")); dlg.toast(t("admin.saved"), "success"); }
    catch (e) { showErr(e); }
  }

  async function saveSettings() {
    setSaving(true); setSavedMsg("");
    try {
      const patch = {
        look: null, // every event follows the site palette set in Admin
        challenges: !chOn ? [] : (() => {
          const lines = chText.split("\n").map((x) => x.trim()).filter(Boolean);
          const isDefault = lines.length === DEFAULT_CHALLENGES.length && lines.every((l, i) => l === DEFAULT_CHALLENGES[i].en || l === DEFAULT_CHALLENGES[i].es);
          return isDefault ? null : parseChallengeLines(chText);
        })(),
        moderation_mode: requireReview ? "review" : "off",
        protect_minors: !!protectMinors,
        is_recurring: isRecurring,
        current_session: isRecurring ? (currentSession || today()) : null,
        connect_label: connectLabel.trim() || null,
        connect_label_es: connectLabelEs.trim() || null,
        connect_url: connectUrl.trim() || null,
        category: category || null,
        cover_path: coverPath || null,
        cover_focus_x: coverPath ? coverFx : null,
        cover_focus_y: coverPath ? coverFy : null,
        // Only send zoom once it's used (or already stored), so saving still
        // works on a database that hasn't added the cover_zoom column yet.
        ...((coverZoom !== 1 || event.cover_zoom != null) ? { cover_zoom: coverPath ? coverZoom : null } : {}),
        music_url: musicUrl || null,
        music_rights_ack: !!musicRightsOk,
        music_rights_ack_at: musicRightsOk ? new Date().toISOString() : null,
      };
      const updated = await updateEvent(patch);
      setCurrentSession(updated.current_session || "");
      clearTimeout(framingTimer.current); // Save already sent the framing
      setSavedMsg(t("admin.saved"));
      dlg.toast(t("admin.saved"), "success");
      markReady("settings");
      if (readyReturn.current) { readyReturn.current = false; if (isPhone) setPage(null); setTimeout(() => flashTo("halo-ready"), 600); }
    } catch (e) { setSavedMsg(friendlyError(e, t)); } finally { setSaving(false); }
  }

  async function uploadCover(file) {
    if (!file || !file.type.startsWith("image/")) return;
    setCoverBusy(true);
    try {
      const { uploadUrl, path, contentType } = await api.fn("sign-upload-admin", {
        kind: "cover", eventId: event.id, filename: file.name, contentType: file.type || "image/jpeg",
      });
      await putToR2(uploadUrl, file, contentType);
      setCoverPath(path);
      await updateEvent({ cover_path: path });
      setCoverFile(file);
      await autoFocus(path, file); // find the faces so the crop never beheads anyone
    } catch (e) { showErr(e); } finally { setCoverBusy(false); }
  }

  async function uploadMusic(file) {
    if (!file) return;
    setMusicBusy(true);
    try {
      const { uploadUrl, path, contentType } = await api.fn("sign-upload-admin", {
        kind: "music", eventId: event.id, filename: file.name, contentType: file.type || "audio/mpeg",
      });
      await putToR2(uploadUrl, file, contentType);
      setMusicUrl(path);
    } catch (e) { showErr(e); } finally { setMusicBusy(false); }
  }

  async function deleteEvent() {
    const typed = await dlg.prompt({ title: t("admin.deleteEvent"), message: `${t("admin.deleteEventConfirm")} ${event.code}`, placeholder: event.code, confirmLabel: t("admin.deleteEvent"), danger: true, autoCapitalize: "characters" });
    if (typed === null) return;
    if (typed.trim().toUpperCase() !== String(event.code).toUpperCase()) { await dlg.alert({ title: t("dlg.nothingDeleted"), message: t("admin.deleteEventMismatch") }); return; }
    setDeletingEvent(true);
    try {
      await api.fn("delete-event", { eventId: event.id });
      back();
    } catch (e) { showErr(e); setDeletingEvent(false); }
  }

  function fileNameFor(p) {
    const who = (p.ownerName || "Guest").replace(/[^\p{L}\p{N}]+/gu, "-");
    if (p.video_url) {
      const ext = (String(p.video_path).match(/\.([a-z0-9]+)$/i) || [, "mp4"])[1];
      return `HALO_${event.code}_${who}_video_${p.id.slice(0, 6)}.${ext}`;
    }
    const useEdited = version === "edited" && p.edited_url;
    const tag = useEdited ? "edited" : "orig";
    return `HALO_${event.code}_${who}_${tag}_${p.id.slice(0, 6)}.jpg`;
  }
  function hrefFor(p) { return p.video_url ? p.video_url : (version === "edited" && p.edited_url ? p.edited_url : p.url); }
  async function download(p) {
    try { await downloadOne(hrefFor(p), fileNameFor(p)); }
    catch { window.open(hrefFor(p), "_blank", "noopener"); } // fall back to opening it
  }
  // One ZIP with every photo currently shown (respects the kept/all and tag filters).
  const [zipping, setZipping] = useState(null); // null | { done, total }
  // Co-hosts: people the owner invited by email to help run this event.
  const [cohosts, setCohosts] = useState(null); // null = loading/not allowed
  const [cohostEmail, setCohostEmail] = useState("");
  const [cohostBusy, setCohostBusy] = useState(false);
  const [cohostErr, setCohostErr] = useState("");
  useEffect(() => {
    if (event._cohost) return;
    api.fn("manage-cohosts", { eventId: event.id }).then((r) => setCohosts(r.cohosts || [])).catch(() => setCohosts(null));
  }, [event.id]); // eslint-disable-line react-hooks/exhaustive-deps
  async function changeCohosts(body) {
    setCohostBusy(true); setCohostErr("");
    try {
      const r = await api.fn("manage-cohosts", { eventId: event.id, lang, ...body });
      setCohosts(r.cohosts || []);
      if (body.add) setCohostEmail("");
      return true;
    } catch (e) { setCohostErr(friendlyError(e, t)); return false; } finally { setCohostBusy(false); }
  }
  // Email one co-host a fresh one-tap link, and show that it went out.
  const [resendState, setResendState] = useState({}); // cohost id -> "busy" | "sent"
  async function resendCohost(id) {
    setResendState((m) => ({ ...m, [id]: "busy" }));
    const ok = await changeCohosts({ resend: id });
    setResendState((m) => ({ ...m, [id]: ok ? "sent" : undefined }));
    if (ok) setTimeout(() => setResendState((m) => ({ ...m, [id]: undefined })), 6000);
  }

  // Highlight video: a ~60 s film of the best-loved photos, made in the browser.
  const [hlVertical, setHlVertical] = useState(true);
  const [hl, setHl] = useState(null); // null | { busy, sec, total } | { url, type, seconds } | { error }
  const hlAbort = useRef(null);
  // Every photo that can go in the film, best-loved first, plus HALO's own
  // picks. The host can keep HALO's picks or choose photos themselves.
  const hlPool = useMemo(() => pickHighlights(photos, counts, 10000)
    .sort((a, b) => ((counts[b.id] || 0) - (counts[a.id] || 0)) || ((b.quality || 0) - (a.quality || 0))), [photos, counts]);
  const hlAuto = useMemo(() => pickHighlights(photos, counts, 20), [photos, counts]);
  const [hlPick, setHlPick] = useState(null);     // null = HALO's picks, else Set of photo ids
  const [hlChoosing, setHlChoosing] = useState(false);
  const hlSelected = hlPick ? hlPool.filter((p) => hlPick.has(p.id)).sort((a, b) => new Date(a.created_at) - new Date(b.created_at)) : hlAuto;
  function toggleHlPhoto(id) {
    setHlPick((cur) => {
      const next = new Set(cur || hlAuto.map((p) => p.id));
      if (next.has(id)) next.delete(id); else if (next.size < 40) next.add(id);
      return next;
    });
  }
  // The server puts the event's music into the saved highlight video, then
  // the preview switches to that copy. Polls the event for up to 3 minutes.
  async function addMusicOnServer(itemId) {
    setEvent((e) => ({ ...e, highlights: (e.highlights || []).map((x) => (x && x.id === itemId ? { ...x, audio: "pending" } : x)) }));
    try { await api.fn("highlight-music-background", { eventId: event.id, id: itemId }); }
    catch { setHl((h) => (h ? { ...h, addingMusic: false, musicMissing: true } : h)); return; }
    const until = Date.now() + 180000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 3000));
      let list = null;
      try {
        const j = await api.fn("manage-highlights", { action: "list", eventId: event.id });
        list = Array.isArray(j.highlights) ? j.highlights : null;
      } catch { /* try again */ }
      const it = list && list.find((x) => x && x.id === itemId);
      if (!list || !it) { if (list) { setHl((h) => (h ? { ...h, addingMusic: false } : h)); return; } continue; }
      if (it.audio === "pending") continue;
      setEvent((e) => ({ ...e, highlights: list }));
      if (it.audio === "done") {
        let url = publicUrl(it.path);
        try { const res = await fetch(url, { cache: "no-store" }); if (res.ok) url = URL.createObjectURL(await res.blob()); } catch { /* play from R2 */ }
        setHl((h) => {
          if (!h) return h;
          if (h.url && h.url.startsWith("blob:") && h.url !== url) { try { URL.revokeObjectURL(h.url); } catch {} }
          return { ...h, url, addingMusic: false, musicMissing: false };
        });
      } else {
        setHl((h) => (h ? { ...h, addingMusic: false, musicMissing: it.audio === "failed" } : h));
      }
      return;
    }
    setHl((h) => (h ? { ...h, addingMusic: false, musicMissing: true } : h));
  }

  async function makeHighlightVideo() {
    // Open the audio now, while the tap still counts. Phones block sound that
    // starts later, which left the music out of highlight videos.
    let audioCtx = null;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        audioCtx = new AC();
        try { audioCtx.resume(); } catch { /* resumed later */ }
        const b = audioCtx.createBuffer(1, 1, 22050);
        const s0 = audioCtx.createBufferSource(); s0.buffer = b; s0.connect(audioCtx.destination); s0.start(0);
      }
    } catch { audioCtx = null; }
    const { makeHighlight } = await import("../lib/highlight.js");
    const chosen = hlSelected;
    if (chosen.length < 3) { try { audioCtx && audioCtx.close(); } catch {} setHl({ error: t("hl.needMore") }); return; }
    let siteKey = "midnight"; try { siteKey = localStorage.getItem("halo_theme") || "midnight"; } catch { /* default */ }
    const look = getLook(siteKey); // highlight video uses the site palette guests see
    const auto = autoTrack(event, libTracks);
    const music = event.music_url === "none" ? null
      : event.music_url ? ((event.music_url.startsWith("/") || event.music_url.startsWith("http")) ? event.music_url : publicUrl(event.music_url))
      : (auto ? publicUrl(auto.storage_path) : null);
    const musicName = trackLabel(event.music_url || "", libTracks, event, t);
    const ctrl = new AbortController(); hlAbort.current = ctrl;
    setHl({ busy: true, sec: 0, total: 60 });
    try {
      const r = await makeHighlight({
        photos: chosen.map((p) => ({ url: p.edited_url || p.url })),
        eyebrow: t("hl.eyebrow"),
        title: ev(event, "name"),
        subtitle: [ev(event, "host"), ev(event, "event_date")].filter(Boolean).join(" · "),
        outroTitle: t("hl.outroTitle"),
        outroSub: t("hl.outroSub").replace("{n}", contributors.length).replace("{p}", photos.length),
        // No music here: the server adds it to the saved copy. Without music
        // every phone can use the frame-by-frame builder (smooth 30 fps); with
        // music, phones without an AAC encoder fell back to recording live,
        // which drops frames on iPhone (choppy playback).
        musicUrl: null, vertical: hlVertical, gold: look.gold, bg: look.light ? "#17150f" : look.ink,
        watermark: "HALO", signal: ctrl.signal, audioCtx,
        onProgress: (sec, total) => setHl({ busy: true, sec, total }),
      });
      // With music, the server adds the track to the saved copy (iPhones can't
      // put sound into a video a web page makes), so hold the note until then.
      setHl({ url: URL.createObjectURL(r.blob), type: r.type, seconds: r.seconds, saving: true, musicMissing: false });
      // Save it to the event so it can be found, shared or deleted later.
      try {
        const base = String(r.type || "").split(";")[0];
        const { uploadUrl, path, contentType } = await api.fn("sign-upload-admin", {
          kind: "highlight", eventId: event.id, filename: `highlight.${base === "video/webm" ? "webm" : "mp4"}`, contentType: base,
        });
        await putToR2(uploadUrl, r.blob, contentType);
        const j = await api.fn("manage-highlights", { action: "save", eventId: event.id, path, type: contentType, seconds: r.seconds, vertical: hlVertical, music: musicName, wantMusic: !!music });
        setEvent((e) => ({ ...e, highlights: j.highlights }));
        setHl((h) => (h ? { ...h, saving: false, saved: true, addingMusic: !!music } : h));
        if (music && j.item) await addMusicOnServer(j.item.id);
      } catch (e) {
        setHl((h) => (h ? { ...h, saving: false, saveError: friendlyError(e, t) } : h));
      }
    } catch (e) {
      try { audioCtx && audioCtx.state !== "closed" && audioCtx.close(); } catch { /* already closed */ }
      setHl(e.message === "cancelled" ? null : { error: e.message === "unsupported" ? t("hl.unsupported") : t("hl.failed") });
    }
  }

  // Guestbook messages (host sees all, including hidden ones).
  const [wishes, setWishes] = useState([]);
  const loadWishes = async () => {
    try { const r = await api.fn("manage-wishes", { eventId: event.id }); setWishes(r.wishes || []); } catch { /* table not created yet */ }
  };
  useEffect(() => { loadWishes(); const tmr = setInterval(loadWishes, 45000); return () => clearInterval(tmr); }, [event.id]); // eslint-disable-line react-hooks/exhaustive-deps
  async function setWishStatus(id, status) {
    setWishes((cur) => cur.map((w) => (w.id === id ? { ...w, status } : w)));
    try { await api.fn("manage-wishes", { eventId: event.id, wishIds: [id], status }); } catch (e) { showErr(e); loadWishes(); }
  }
  function wishesText() {
    const shown = wishes.filter((w) => w.status === "approved");
    return `${ev(event, "name")} — ${t("admin.wishes")}\n\n` + shown.slice().reverse().map((w) => `"${w.message}"\n  — ${w.name || (lang === "es" ? "Un invitado" : "A guest")}\n`).join("\n");
  }
  async function downloadAll() {
    if (zipping || !shown.length) return;
    setZipping({ done: 0, total: shown.length });
    try {
      const items = shown.map((p) => ({ url: hrefFor(p), name: fileNameFor(p) }));
      const slug = String(event.name || event.code).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
      const extras = wishes.some((w) => w.status === "approved") ? [{ name: "guestbook-messages.txt", text: wishesText() }] : [];
      const { missing } = await downloadZip(items, `HALO_${slug || event.code}_${items.length}-photos.zip`, (done, total) => setZipping({ done, total }), extras);
      if (missing.length) dlg.alert({ title: t("dlg.zipReady"), message: t("admin.zipMissing").replace("{n}", missing.length) });
    } catch (e) { dlg.toast(t("admin.zipFailed"), "error"); }
    finally { setZipping(null); }
  }

  function toggleSelect(id) {
    setSelected((prev) => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next; });
  }
  function exitSelect() { setSelectMode(false); setSelected(new Set()); }
  function selectAllShown() { setSelected(new Set(shown.map((p) => p.id))); }

  async function moderate(ids, status) {
    if (!ids || ids.length === 0) return;
    setModerating(true);
    try {
      await api.fn("moderate-photos", { photoIds: ids, status });
      const set = new Set(ids);
      setPhotos((prev) => prev.map((p) => (set.has(p.id) ? { ...p, status } : p)));
    } catch (e) { showErr(e); } finally { setModerating(false); }
  }

  async function makeCrops(p) {
    setCropping((prev) => new Set(prev).add(p.id));
    try {
      let crops = p.crops;
      if (!crops || Object.keys(crops).length < 4) {
        const j = await api.fn("crop-photo", { photoId: p.id });
        crops = j.crops;
        setPhotos((prev) => prev.map((x) => (x.id === p.id ? { ...x, crops } : x)));
      }
      for (const key of ["1x1", "4x5", "9x16", "16x9"]) {
        const path = crops[key];
        if (!path) continue;
        const a = document.createElement("a");
        a.href = publicUrl(path); a.download = `HALO_${event.code}_${p.ownerName.replace(/\s+/g, "-")}_${key}.jpg`;
        document.body.appendChild(a); a.click(); a.remove();
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch (e) { showErr(e); } finally {
      setCropping((prev) => { const n = new Set(prev); n.delete(p.id); return n; });
    }
  }

  async function tagPhotos(ids, tag, op) {
    if (!ids || ids.length === 0) return;
    setTagging(true);
    try {
      await api.fn("tag-photos", { photoIds: ids, tag, op });
      const set = new Set(ids);
      setPhotos((prev) => prev.map((p) => {
        if (!set.has(p.id)) return p;
        const cur = new Set(p.tags || []);
        op === "add" ? cur.add(tag) : cur.delete(tag);
        return { ...p, tags: Array.from(cur) };
      }));
    } catch (e) { showErr(e); } finally { setTagging(false); }
  }

  async function deleteIds(ids, label) {
    if (ids.length === 0 || isCohost) return;
    const what = `${ids.length} ${ids.length === 1 ? t("admin.photos").toLowerCase().replace(/s$/, "") : t("admin.photos").toLowerCase()}${label ? ` (${label})` : ""}`;
    const okDel = await dlg.confirm({ title: `${t("admin.deleteConfirm1")} ${what}?`, message: t("admin.deleteConfirm2"), confirmLabel: t("admin.delete"), danger: true });
    if (!okDel) return;
    setDeleting(true);
    try {
      await api.fn("delete-photos", { photoIds: ids });
      const removed = new Set(ids);
      setPhotos((prev) => prev.filter((p) => !removed.has(p.id)));
      setSelected((prev) => { const n = new Set(prev); ids.forEach((i) => n.delete(i)); return n; });
    } catch (e) { dlg.toast(t("admin.couldNotDelete") + " " + friendlyError(e, t), "error"); } finally { setDeleting(false); }
  }
  const deleteOne = (id) => deleteIds([id]);
  const deleteSelected = () => deleteIds([...selected], t("admin.selected"));
  const deleteAllRejected = () => deleteIds(photos.filter((p) => !p.kept).map((p) => p.id), t("admin.rejected"));

  const kept = photos.filter((p) => p.kept);
  const rejected = photos.filter((p) => !p.kept);
  // Plain-language read of the two sub-scores, instead of "focus 21 · exp 93".
  function qualityLine(p) {
    const f = Number(p.focus), e = Number(p.exposure);
    const sharp = !Number.isFinite(f) ? null : f >= 70 ? t("q.sharp") : f >= 40 ? t("q.soft") : t("q.blurry");
    const lit = !Number.isFinite(e) ? null : e >= 70 ? t("q.wellLit") : e >= 40 ? t("q.dim") : t("q.poorLight");
    return [sharp, lit].filter(Boolean).join(" · ") || "";
  }
  const pending = photos.filter((p) => p.status === "pending");
  const dupCount = photos.filter((p) => p.is_burst_dup).length;
  const editedCount = photos.filter((p) => p.edited_url).length;
  const sessions = Array.from(new Set(photos.map((p) => p.session_label).filter(Boolean)));
  const shown = photos.filter((p) => (filter === "all" || p.kept) && (sessionFilter === "all" || (p.session_label || "") === sessionFilter) && (tagFilter === "all" || (p.tags || []).includes(tagFilter)));
  const featured = photos.find((p) => p.id === featuredId);

  const sfield = { width: "100%", padding: "10px 12px", borderRadius: 10, border: "1px solid rgba(255,255,255,.2)", marginTop: 4, background: "rgba(255,255,255,.05)", color: C.text };
  const slab = { fontSize: 12, fontWeight: 600, color: C.text };

  // ---- FULL WALKTHROUGH ----
  // One card per section and button group on this screen, in screen order,
  // grouped into chapters (the Help menu can jump to any chapter). Settings
  // steps open the Settings panel; it closes again when the tour ends.
  const openSettings = () => setSettingsOpen((v) => { if (!v) tourOpenedSettings.current = true; return true; });
  const TOUR_PAGE = { start: null, qr: "share", share: "share", team: "guests", hl: "video", msg: "guests", tv: "tv", set: "settings", photos: "photos" };
  const S = (key, target, ch, extra = {}) => ({
    target, chapter: t("tw.ch." + ch), title: t(`tw.${key}.t`), body: t(`tw.${key}.b`), ...extra,
    before: () => { if (isPhone) setPage(key === "ret" ? "photos" : (TOUR_PAGE[ch] ?? null)); if (extra.before) extra.before(); },
  });
  const M = (key) => t(`tw.${key}.m`);
  const eventTourSteps = [
    { chapter: t("tw.ch.start"), title: t("tw.welcome.t"), body: t("tw.welcome.b") },
    S("back", '[data-tour="ev-back"]', "start"),
    S("help", '[data-tour="ev-help"]', "start"),
    S("add", '[data-tour="ev-addphotos"]', "start"),
    S("ready", "#halo-ready", "start", { missing: M("ready") }),
    S("pulse", '[data-tour="ev-pulse"]', "start"),
    S("ret", "#halo-retention", "start", { missing: M("ret") }),
    S("head", '[data-tour="ev-head"]', "qr"),
    S("edit", '[data-tour="ev-edit"]', "qr"),
    S("cover", '[data-tour="ev-cover"]', "qr", { missing: M("cover") }),
    S("qr", '[data-tour="ev-qrcode"]', "qr"),
    S("guest", '[data-tour="ev-guestview"]', "qr"),
    S("tools", '[data-tour="ev-qrtools"]', "qr"),
    S("stats", '[data-tour="ev-stats"]', "share"),
    S("launch", '[data-tour="ev-launch"]', "share"),
    S("share", '[data-tour="ev-share"]', "share"),
    S("pub", '[data-tour="ev-publish"]', "share"),
    S("team", '[data-tour="ev-cohosts"]', "team"),
    S("hl", '[data-tour="ev-highlight"]', "hl"),
    S("hlmake", '[data-tour="ev-hlmake"]', "hl", { missing: M("hlmake") }),
    S("hlsaved", '[data-tour="ev-hlsaved"]', "hl", { missing: M("hlsaved") }),
    S("wish", '[data-tour="ev-wishes"]', "msg"),
    S("vmsg", '[data-tour="ev-vmsg"]', "msg", { missing: M("vmsg") }),
    S("tv", '[data-tour="ev-tv"]', "tv"),
    S("tvqr", '[data-tour="ev-tvqr"]', "tv"),
    S("tvphone", '[data-tour="ev-tvphone"]', "tv"),
    S("set", '[data-tour="ev-settings"]', "set"),
    S("setcover", "#set-cover", "set", { before: openSettings }),
    S("board", "#set-leaderboard", "set", { before: openSettings }),
    S("frame", "#set-frame", "set", { before: openSettings }),
    S("extras", "#set-extras", "set", { before: openSettings }),
    S("leads", '[data-tour="ev-leads"]', "set", { before: openSettings }),
    S("sponsor", '[data-tour="ev-sponsor"]', "set", { before: openSettings, skip: true }),
    S("ch", '[data-tour="ev-challenges"]', "set", { before: openSettings }),
    S("priv", "#set-privacy", "set", { before: openSettings }),
    S("rec", '[data-tour="ev-recurring"]', "set", { before: openSettings }),
    S("conn", '[data-tour="ev-connect"]', "set", { before: openSettings }),
    S("music", '[data-tour="ev-music"]', "set", { before: openSettings }),
    S("save", '[data-tour="ev-save"]', "set", { before: openSettings }),
    S("danger", '[data-tour="ev-danger"]', "set", { before: openSettings, skip: true }),
    S("moment", '[data-tour="ev-moment"]', "photos", { missing: M("moment") }),
    S("review", '[data-tour="ev-review"]', "photos", { missing: M("review") }),
    S("coll", '[data-tour="ev-collection"]', "photos", { missing: M("coll") }),
    S("card", '[data-tour="ev-photocard"]', "photos", { missing: M("card") }),
    S("end", '[data-tour="ev-help"]', "photos", { doneLabel: t("tour.letsGo") }),
  ];
  const endTour = () => { if (isPhone) setPage(null); if (tourOpenedSettings.current) { tourOpenedSettings.current = false; setSettingsOpen(false); } };

  return (
    <div>
      <HoverHints />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <button data-tour="ev-back" data-hint={t("hint.back")} onClick={isPhone && page ? () => openPage(null) : back} style={{ background: "transparent", color: C.second, border: `1px solid ${C.second}`, padding: "7px 14px", borderRadius: 999, fontSize: 13 }}>{isPhone && page ? t("tiles.back") : t("admin.allEvents")}</button>
        <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap" }}>
        <span data-tour="ev-help"><HelpMenu id="event" chapters={tourChapters(eventTourSteps)} /></span>
        <button data-tour="ev-settings" data-hint={t("hint.settings")} onClick={() => { if (isPhone) { openPage(page === "settings" ? null : "settings"); return; } if (settingsOpen) { setSettingsOpen(false); } else { setSettingsOpen(true); flashTo("halo-settings", "start"); } }} aria-expanded={isPhone ? page === "settings" : settingsOpen} style={{ background: settingsOpen ? C.gold : "transparent", color: settingsOpen ? C.ink : C.text, border: `1px solid ${settingsOpen ? C.gold : C.line2}`, padding: "7px 14px", borderRadius: 999, fontSize: 13 }}>{t("admin.settings")}</button>
        </span>
      </div>
      <Tour id="event" auto={!loading} delay={1200} steps={eventTourSteps} onFinish={endTour} />
      {isPhone && page === null && (() => {
        const recent = photos.filter((p) => Date.now() - new Date(p.created_at).getTime() < 5 * 60 * 1000).length;
        const hlCount = Array.isArray(event.highlights) ? event.highlights.length : 0;
        const newWishes = wishes.filter((w) => w.status !== "approved" && w.status !== "hidden").length;
        return (
          <EventHomeTiles
            title={ev(event, "name")}
            sub={[`${photos.length} ${photos.length === 1 ? t("tiles.n1") : t("tiles.nN")}`, `${contributors.length} ${contributors.length === 1 ? t("pulse.guest") : t("pulse.guests")}`].join(" · ")}
            coverUrl={coverPath ? publicUrl(coverPath) : (photos[0] ? photos[0].edited_url || photos[0].url : null)}
            coverPos={`${Math.round((coverFx ?? 0.5) * 100)}% ${Math.round((coverFy ?? 0.5) * 100)}%`}
            live={recent > 0}
            badges={{ photos: pending.length, guests: newWishes }}
            hints={{
              share: t("tiles.share.h"),
              photos: pending.length ? t("tiles.photos.review").replace("{n}", pending.length) : `${photos.length} ${photos.length === 1 ? t("tiles.n1") : t("tiles.nN")}`,
              tv: t("tiles.tv.h"),
              video: hlCount ? t("tiles.video.saved").replace("{n}", hlCount) : t("tiles.video.h"),
              guests: t("tiles.guests.h"),
              settings: t("tiles.settings.h"),
            }}
            onOpen={openPage}
            onShareView={shareGallery}
            shareViewReady={!!shareUrl} />
        );
      })()}
      {isPhone && page && (
        <h2 className="serif" style={{ fontSize: 26, color: C.text, margin: "14px 0 0" }}>{t(`tiles.${page}`)}</h2>
      )}
      {/* Host shortcut: straight to the guest page to take or add photos, same tab. */}
      {(atHome || page === "photos") && <a data-tour="ev-addphotos" data-hint={t("hint.add")} href={`/e/${event.code}`} aria-label={t("admin.addPhotosHelp")}
        style={{ marginTop: 12, display: "flex", alignItems: "center", justifyContent: "center", gap: 10, minHeight: 52, padding: "12px 16px", borderRadius: 14, background: C.gold, color: C.ink, fontSize: 16, fontWeight: 800, textDecoration: "none", boxSizing: "border-box", width: "100%" }}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" /><circle cx="12" cy="13.5" r="3.5" /></svg>
        {t("admin.addPhotos")}
      </a>}

      {/* ---- YOU'RE READY CHECKLIST ----
          Hosts panic the morning of. Five things, each with a button that does
          it. Detected where we can; otherwise ticked when they do it here. */}
      {atHome && (() => {
        const items = [
          { k: "cover", done: !!coverPath, label: t("ready.cover"), action: () => goToSetting("set-cover") },
          { k: "settings", done: !!readyDone.settings, label: t("ready.settings"), action: () => goToSetting("set-privacy") },
          { k: "qr", done: !!readyDone.qr, label: t("ready.qr"), action: async () => { markReady("qr"); const { openTableCard } = await import("../lib/tableCard.js"); openTableCard({ eventName: ev(event, "name"), subline: [ev(event, "host"), ev(event, "event_date")].filter(Boolean).join(" · "), eventUrl, code: event.code }); } },
          { k: "photo", done: photos.length > 0, label: t("ready.photo"), action: () => window.open(eventUrl, "_blank", "noreferrer") },
          { k: "live", done: !!readyDone.live, label: t("ready.live"), action: () => { markReady("live"); window.open(liveUrl, "_blank", "noreferrer"); } },
        ];
        const doneCount = items.filter((i) => i.done).length;
        const all = doneCount === items.length;
        if (readyHidden && all) return null;
        const todo = items.filter((i) => !i.done), finished = items.filter((i) => i.done);
        const Box = ({ on }) => (
          <span aria-hidden="true" style={{ flexShrink: 0, width: 22, height: 22, borderRadius: 7, background: on ? C.gold : "transparent", border: `2px solid ${on ? C.gold : C.second}`, color: C.ink, display: "grid", placeItems: "center" }}>
            {on && <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>}
          </span>
        );
        if (all) return (
          <div id="halo-ready" style={{ marginTop: 16, display: "flex", alignItems: "center", gap: 10, background: "rgba(255,184,107,.08)", border: `1px solid ${C.gold}`, borderRadius: 14, padding: "10px 14px" }}>
            <Box on />
            <div style={{ flex: 1, minWidth: 0, fontSize: 13.5, color: C.text }}><b>{t("ready.allDone")}</b> <span style={{ color: C.second }}>{t("ready.allDone.sub")}</span></div>
            <button onClick={hideReady} style={{ background: "transparent", color: C.second, border: `1px solid ${C.line2}`, padding: "6px 12px", borderRadius: 999, fontSize: 12 }}>{t("ready.dismiss")}</button>
          </div>
        );
        return (
          <div id="halo-ready" style={{ marginTop: 16, background: C.card, border: "1px solid rgba(255,255,255,.12)", borderRadius: 16, padding: "14px 16px" }}>
            <style>{`@keyframes haloFlash{0%{box-shadow:0 0 0 0 var(--gold)}25%{box-shadow:0 0 0 4px var(--gold)}100%{box-shadow:0 0 0 0 transparent}}.halo-flash{animation:haloFlash 1.2s ease-out 2;border-radius:14px}@media(prefers-reduced-motion:reduce){.halo-flash{animation:none;outline:3px solid var(--gold)}}`}</style>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10 }}>
              <div style={{ fontSize: 15, fontWeight: 800, color: C.text }}>{t("ready.title")}</div>
              <div style={{ fontSize: 12, fontWeight: 700, color: C.gold, whiteSpace: "nowrap" }}>{t("ready.left").replace("{n}", todo.length)}</div>
            </div>
            <div style={{ height: 6, background: "rgba(255,255,255,.08)", borderRadius: 999, overflow: "hidden", margin: "10px 0 12px" }}>
              <div style={{ width: `${(doneCount / items.length) * 100}%`, height: "100%", background: C.gold, borderRadius: 999, transition: "width .4s ease" }} />
            </div>
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
              {todo.map((i) => (
                <li key={i.k}>
                  <button type="button" onClick={i.action}
                    style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, textAlign: "left", background: "rgba(255,255,255,.04)", border: `1px solid ${C.line2}`, borderRadius: 12, padding: "10px 12px", color: C.text, fontSize: 13.5, cursor: "pointer", minHeight: 48 }}>
                    <Box on={false} />
                    <span style={{ flex: 1, minWidth: 0, lineHeight: 1.35 }}>{i.label}</span>
                    <span style={{ flexShrink: 0, color: C.gold, fontSize: 12.5, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 4 }}>
                      {t("ready.go")}
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {finished.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <button type="button" onClick={() => setReadyShowDone((v) => !v)} aria-expanded={readyShowDone}
                  style={{ background: "none", border: "none", padding: "4px 0", color: C.second, fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}>
                  {(readyShowDone ? t("ready.hideDone") : t("ready.showDone")).replace("{n}", finished.length)}
                </button>
                {readyShowDone && (
                  <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0, display: "grid", gap: 6 }}>
                    {finished.map((i) => (
                      <li key={i.k} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13, color: C.second }}><Box on />{i.label}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* ---- LIVE PULSE ---- what's happening right now, no refresh needed */}
      {atHome && (() => {
        void tick;
        const now = Date.now();
        const recent = photos.filter((p) => now - new Date(p.created_at).getTime() < 5 * 60 * 1000).length;
        const heartsTotal = Object.values(counts).reduce((a, b) => a + b, 0);
        const ago = lastChange ? Math.max(0, Math.round((now - lastChange.getTime()) / 60000)) : null;
        const live = ago != null && ago < 5;
        return (
          <div data-tour="ev-pulse" style={{ marginTop: 16, display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", background: C.card, border: `1px solid ${live ? C.gold : "rgba(255,255,255,.12)"}`, borderRadius: 16, padding: "12px 16px" }}>
            <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: "50%", background: live ? "#4ade80" : C.second, boxShadow: live ? "0 0 0 4px rgba(74,222,128,.18)" : "none", animation: live ? "pulseDot 1.6s ease-in-out infinite" : "none", flexShrink: 0 }} />
            <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>
              {live ? t("pulse.live") : t("pulse.quiet")}
              <span style={{ fontWeight: 400, color: C.second }}>
                {" · "}{recent} {t("pulse.recent")}{" · "}{contributors.length} {contributors.length === 1 ? t("pulse.guest") : t("pulse.guests")}{" · "}{heartsTotal} {t("pulse.hearts")}{pending.length ? ` · ${pending.length} ${t("pulse.waiting")}` : ""}
              </span>
            </div>
            <div style={{ marginLeft: "auto", fontSize: 12, color: C.second }}>
              {ago == null ? t("pulse.nothingYet") : ago === 0 ? t("pulse.justNow") : ago < 60 ? `${t("pulse.last")} ${ago} ${ago === 1 ? t("pulse.minute") : t("pulse.minutes")}` : ago < 1440 ? `${t("pulse.last")} ${Math.round(ago / 60)} ${Math.round(ago / 60) === 1 ? t("pulse.hour") : t("pulse.hours")}` : `${t("pulse.last")} ${Math.round(ago / 1440)} ${Math.round(ago / 1440) === 1 ? t("pulse.day") : t("pulse.days")}`}
            </div>
            <style>{`@keyframes pulseDot { 0%,100% { transform: scale(1) } 50% { transform: scale(1.35) } }`}</style>
          </div>
        );
      })()}

      {on("photos") && <RetentionBanner event={event}
        firstPhotoAt={photos.reduce((m, p) => (!m || (p.created_at && p.created_at < m) ? p.created_at : m), null)}
        onDownload={photos.length ? downloadAll : null} />}

      {on("share") && <div id="halo-qr-box" className="hqb" style={{ background: C.card, border: "1px solid rgba(255,255,255,.1)", borderRadius: 16 }}>
        <style>{`
          .hqb { display: grid; grid-template-columns: 220px 1fr; grid-template-areas: "cover head" "cover rest" "qr rest"; grid-template-rows: auto auto 1fr; column-gap: 24px; row-gap: 14px; margin-top: 16px; padding: 22px; }
          .hqb-cover { grid-area: cover; width: 100%; aspect-ratio: 4 / 5; border-radius: 12px; overflow: hidden; background: #111; border: 1px solid rgba(255,255,255,.12); align-self: start; }
          .hqb-head { grid-area: head; min-width: 0; }
          .hqb-qr { grid-area: qr; align-self: start; text-align: center; }
          .hqb-rest { grid-area: rest; min-width: 0; }
          .hqb-qrimg { width: 100%; max-width: 220px; aspect-ratio: 1; border-radius: 10px; display: block; margin: 0 auto; }
          .hqb-tools { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin-top: 8px; }
          .hqb-tool { min-height: 40px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; padding: 6px 4px; border-radius: 10px; font-size: 12px; font-weight: 700; background: rgba(255,255,255,.06); color: ${C.onInk}; border: 1px solid ${C.line2}; cursor: pointer; text-decoration: none; white-space: normal; text-align: center; line-height: 1.15; }
          .hqb-stats { display: flex; gap: 10px; }
          .hqb-stats > div { min-width: 0; }
          .hqb-short { display: none; }
          @media (max-width: 640px) {
            .hqb { grid-template-columns: minmax(0, 1fr); grid-template-areas: "cover" "head" "qr" "rest"; grid-template-rows: none; padding: 16px; row-gap: 16px; }
            .hqb-cover { aspect-ratio: 1.95 / 1; }
            .hqb-head h2 { font-size: 28px !important; }
            .hqb-qrimg { max-width: 280px; }
            .hqb-qr { max-width: 340px; width: 100%; justify-self: center; }
            .hqb-stats { gap: 8px; }
            .hqb-stats > div { padding: 12px 10px !important; }
            .hqb-stats > div > div:last-child { font-size: 11px !important; letter-spacing: .5px !important; }
            .hqb-long { display: none; } .hqb-short { display: inline; }
          }
        `}</style>
        {coverPath && (
          <div className="hqb-cover" data-tour="ev-cover">
            <img src={publicUrl(coverPath)} alt="" style={coverStyle(coverFx, coverFy, coverZoom)} />
          </div>
        )}
        <div className="hqb-head" data-tour="ev-head">
          <div style={{ fontSize: 11, color: C.gold, fontWeight: 700, letterSpacing: 1.5, textTransform: "uppercase" }}>{event.code}{isRecurring ? ` · ${t("admin.session")} ${currentSession || today()}` : ""}</div>
          <h2 className="serif" style={{ fontSize: 30, color: C.text, margin: "4px 0 2px" }}>{ev(event, "name")}</h2>
          <p style={{ color: C.second, margin: 0 }}>{[ev(event, "host"), ev(event, "event_date")].filter(Boolean).join(" · ")}</p>
          {/* Up top so it's the first share button a host sees on a phone:
              the view-only gallery (photos + slideshow), never the upload page. */}
          <div id="quick-share-gallery" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginTop: 12 }}>
            <button type="button" onClick={shareGallery} disabled={!shareUrl}
              style={{ minHeight: 44, background: C.gold, color: C.ink, border: "none", padding: "9px 16px", borderRadius: 999, fontSize: 14, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 7, opacity: shareUrl ? 1 : 0.6, cursor: shareUrl ? "pointer" : "default" }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3v13" /><path d="M7 8l5-5 5 5" /><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></svg>
              {galCopied ? t("admin.copied") : t("sg.share")}
            </button>
            <span style={{ fontSize: 12, color: C.second, lineHeight: 1.35, minWidth: 0, flex: "1 1 160px" }}>{t("sg.quickHelp")}</span>
          </div>
          <EditEventDetails event={event} save={updateEvent}
            translate={async (items) => (await api.fn("translate", { items })).translations}
            onSaved={(u) => { setEvent((e) => ({ ...e, ...u })); dlg.toast(t("edit.done"), "success"); }} />
        </div>
        <div className="hqb-qr" data-tour="ev-qr">
          {qr && (
            <button type="button" data-tour="ev-qrcode" onClick={() => setQrFull("join")} aria-label={t("qr.showBig")} style={{ padding: 0, border: "none", background: "transparent", cursor: "zoom-in", display: "block", width: "100%" }}>
              <img src={qr} alt="Event QR code" className="hqb-qrimg" />
            </button>
          )}
          {qr && (
            <button type="button" data-hint={t("hint.qrFull")} onClick={() => setQrFull("join")} style={{ marginTop: 10, width: "100%", minHeight: 44, background: C.gold, color: C.ink, border: "none", padding: "9px 12px", borderRadius: 10, fontSize: 14, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
              <ExpandIcon /> {t("qr.showBig")}
            </button>
          )}
          <a data-tour="ev-guestview" data-hint={t("hint.guest")} href={`/e/${event.code}`} target="_blank" rel="noreferrer" className="btn-soft"
            style={{ marginTop: 8, width: "100%", minHeight: 44, padding: "9px 12px", fontSize: 14, textDecoration: "none", boxSizing: "border-box" }}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="var(--gold)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" /><circle cx="12" cy="13.5" r="3.5" /></svg>
            {t("qr.guestView")}
          </a>
          <div className="hqb-tools" data-tour="ev-qrtools">
            {qr && (
              <a data-hint={t("hint.saveQr")} href={qr} download={qrFileName(event)} onClick={() => markReady("qr")} className="hqb-tool">{t("admin.saveQR")}</a>
            )}
            <button className="hqb-tool" onClick={async () => { markReady("qr"); const { openTableCard } = await import("../lib/tableCard.js"); openTableCard({ eventName: ev(event, "name"), subline: [ev(event, "host"), ev(event, "event_date")].filter(Boolean).join(" · "), eventUrl, code: event.code }); }}
              data-hint={t("hint.card")}>{t("admin.tableCardShort")}</button>
            <button className="hqb-tool" data-hint={t("hint.copy")} onClick={() => { navigator.clipboard?.writeText(eventUrl); markReady("qr"); setLinkCopied(true); setTimeout(() => setLinkCopied(false), 1800); }}>{linkCopied ? t("admin.copied") : t("admin.copyUploadLink")}</button>
          </div>
        </div>
        <div className="hqb-rest">
          <div className="hqb-stats" data-tour="ev-stats">
            <Stat label={t("admin.photos")} value={photos.length} />
            <Stat label={t("admin.kept")} value={kept.length} gold />
            <Stat label={<><span className="hqb-long">{t("admin.contributors")}</span><span className="hqb-short">{t("admin.guestsShort")}</span></>} value={contributors.length} />
          </div>
          <div data-tour="ev-launch" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginTop: 14 }}>
            <a href={liveUrl} target="_blank" rel="noreferrer" onClick={() => markReady("live")} style={{ textDecoration: "none", display: "block" }}>
              <button data-hint={t("hint.slide")} style={{ width: "100%", minHeight: 44, background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "10px 14px", borderRadius: 10, fontSize: 13, fontWeight: 700 }}>{t("admin.launchSlideshow")}</button>
            </a>
            <a href={shareUrl || galleryUrl} target="_blank" rel="noreferrer" style={{ textDecoration: "none", display: "block" }}>
              <button data-hint={t("hint.gallery")} style={{ width: "100%", minHeight: 44, background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "10px 14px", borderRadius: 10, fontSize: 13, fontWeight: 700 }}>{t("admin.viewGallery")}</button>
            </a>
          </div>
          <p style={{ fontSize: 11.5, color: C.second, margin: "8px 0 0", lineHeight: 1.45 }}>{t("admin.actionsHelp2")}</p>
          <div data-testid="share-gallery" data-tour="ev-share" style={{ marginTop: 16, paddingTop: 14, borderTop: `1px solid ${C.line2}` }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: C.text }}>{t("sg.hostTitle")}</div>
            <p style={{ fontSize: 11.5, color: C.second, margin: "4px 0 10px", lineHeight: 1.45 }}>{t("sg.hostHelp")}</p>
            {albumLink.error ? (
              <div role="alert" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12.5, color: C.pink }}>
                <span style={{ flex: 1, minWidth: 0 }}>{t("sg.linkError")}</span>
                <button type="button" onClick={albumLink.retry} style={{ minHeight: 44, background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "9px 12px", borderRadius: 10, fontSize: 13, fontWeight: 700 }}>{t("sg.tryAgain")}</button>
              </div>
            ) : (
              <>
                <div id="share-gallery-url" style={{ display: "flex", alignItems: "center", gap: 8, background: "rgba(var(--tint, 255,255,255),.05)", border: `1px solid ${C.line2}`, borderRadius: 10, padding: "8px 10px", fontSize: 12.5, color: C.second, overflow: "hidden" }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{shareUrl ? shareUrl.replace(/^https?:\/\//, "") : t("sg.preparing")}</span>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(96px, 1fr))", gap: 8, marginTop: 8 }}>
                  <button id="share-gallery-share" data-hint={t("hint.share")} onClick={shareGallery} disabled={!shareUrl} style={{ minHeight: 44, background: C.gold, color: C.ink, border: "none", padding: "9px 12px", borderRadius: 10, fontSize: 13, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, opacity: shareUrl ? 1 : 0.6 }}>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3v13" /><path d="M7 8l5-5 5 5" /><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></svg>
                    {t("sg.share")}
                  </button>
                  <button id="share-gallery-copy" disabled={!shareUrl} onClick={async () => { if (!shareUrl) return; const ok = await copyText(shareUrl); setGalCopied(ok); if (ok) setTimeout(() => setGalCopied(false), 1800); else dlg.toast(t("sg.copyFailed"), "error"); }}
                    style={{ minHeight: 44, background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "9px 12px", borderRadius: 10, fontSize: 13, fontWeight: 700, opacity: shareUrl ? 1 : 0.6 }}>{galCopied ? t("admin.copied") : t("sg.copyLink")}</button>
                  <a id="share-gallery-open" href={shareUrl || undefined} target="_blank" rel="noreferrer" aria-disabled={!shareUrl}
                    style={{ minHeight: 44, boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", textDecoration: "none", background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "9px 12px", borderRadius: 10, fontSize: 13, fontWeight: 700, pointerEvents: shareUrl ? "auto" : "none", opacity: shareUrl ? 1 : 0.6 }}>{t("sg.open")}</a>
                </div>
              </>
            )}
          </div>
          <AlbumHostCard event={event} api={api} updateEvent={updateEvent} isCohost={isCohost} onError={showErr} hideLink />
          <div data-tour="ev-publish" style={{ marginTop: 16, paddingTop: 14, borderTop: `1px solid ${C.line2}` }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: C.text }}>{t("admin.afterEvent")}</div>
            <p style={{ fontSize: 11.5, color: C.second, margin: "4px 0 10px", lineHeight: 1.45 }}>{t("admin.afterEventHelp")}</p>
            {isCohost ? (
              <OwnerOnlyNote />
            ) : (
            <button data-hint={t("hint.publish")} onClick={publish} disabled={publishing} style={{ minHeight: 40, background: "transparent", color: C.second, border: `1px solid ${C.line2}`, padding: "8px 14px", borderRadius: 10, fontSize: 12.5, fontWeight: 700, opacity: publishing ? 0.6 : 1 }}>
              {publishing ? t("admin.publishing") : event.published_at ? t("admin.resendEmails") : t("admin.publishNotify")}
            </button>
            )}
            {publishMsg && <div style={{ fontSize: 12, color: C.second, marginTop: 8 }}>{publishMsg}</div>}
          </div>
        </div>
      </div>}

      {qrFull && (qrBig || (qrFull === "tv" ? tvQr : qr)) && (
        <div onClick={() => setQrFull(false)} role="dialog" aria-label={t("tv.qrFull")}
          style={{ position: "fixed", inset: 0, zIndex: 1000, background: "#ffffff", display: "grid", placeItems: "center", cursor: "zoom-out" }}>
          <button onClick={() => setQrFull(false)} aria-label={t("tv.qrClose")}
            style={{ position: "absolute", top: 16, right: 16, background: "#f1f1f4", color: "#16294C", border: "none", borderRadius: 999, width: 44, height: 44, display: "grid", placeItems: "center" }}><CloseIcon /></button>
          <div style={{ textAlign: "center" }}>
            {qrFull === "join" && (
              <div style={{ color: "#0a0410", fontSize: "clamp(20px, 4.4vmin, 44px)", fontWeight: 800, lineHeight: 1.15, padding: "0 16px 2.4vmin" }}>{t("qr.scanTitle")}</div>
            )}
            <img src={qrBig || (qrFull === "tv" ? tvQr : qr)} alt="QR code" style={{ width: "min(92vw, 78vh, 1000px)", height: "min(92vw, 78vh, 1000px)", display: "block", margin: "0 auto", imageRendering: "pixelated" }} />
            <div style={{ color: "#16294C", fontSize: "clamp(14px, 2.6vmin, 24px)", fontWeight: 700, marginTop: "2vmin", padding: "0 16px" }}>
              {qrFull === "join" ? ev(event, "name") : t("tv.qrFullHint")}
            </div>
            {qrFull === "join" && <div style={{ color: "#5b6070", fontSize: "clamp(12px, 2vmin, 18px)", marginTop: 6 }}>{t("qr.tapClose")}</div>}
          </div>
        </div>
      )}

      {/* ---- CO-HOSTS ---- */}
      {on("guests") && (event._cohost ? (
        <div data-tour="ev-cohosts" style={{ marginTop: 16, background: "rgba(255,184,107,.08)", border: "1px solid rgba(255,184,107,.3)", borderRadius: 14, padding: "10px 14px", fontSize: 13, color: C.text }}>{t("cohost.youAre")}</div>
      ) : cohosts && (
        <details data-tour="ev-cohosts" style={{ marginTop: 16, background: C.card, border: "1px solid rgba(255,255,255,.1)", borderRadius: 16, padding: "14px 18px" }}>
          <summary style={{ cursor: "pointer", fontWeight: 800, color: C.text, fontSize: 15 }}>{t("cohost.title")} ({cohosts.length})</summary>
          <p style={{ fontSize: 12, color: C.second, margin: "6px 0 12px" }}>{t("cohost.help")}</p>
          <form onSubmit={(e) => { e.preventDefault(); if (cohostEmail.trim()) changeCohosts({ add: cohostEmail.trim() }); }} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input type="email" value={cohostEmail} onChange={(e) => setCohostEmail(e.target.value)} placeholder={t("cohost.placeholder")} autoComplete="off"
              style={{ flex: "1 1 220px", minWidth: 0, background: "rgba(255,255,255,.04)", color: C.text, border: `1px solid ${C.line2}`, borderRadius: 10, padding: "10px 12px", fontSize: 14 }} />
            <button type="submit" disabled={cohostBusy || !cohostEmail.trim()} style={{ background: C.gold, color: C.ink, border: "none", padding: "10px 16px", borderRadius: 10, fontSize: 13, fontWeight: 700, opacity: cohostBusy || !cohostEmail.trim() ? 0.6 : 1 }}>{cohostBusy ? t("cohost.adding") : t("cohost.add")}</button>
          </form>
          {cohostErr && <div style={{ color: C.pink, fontSize: 12, marginTop: 6 }}>{cohostErr}</div>}
          {cohosts.length > 0 && (
            <div style={{ display: "grid", gap: 6, marginTop: 12 }}>
              {cohosts.map((c) => (
                <div key={c.id} style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, background: "rgba(255,255,255,.03)", border: `1px solid ${C.line2}`, borderRadius: 10, padding: "8px 12px" }}>
                  <span style={{ flex: "1 1 160px", minWidth: 0, fontSize: 14, color: C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.email}</span>
                  <button type="button" disabled={cohostBusy || !!resendState[c.id]} onClick={() => resendCohost(c.id)} aria-live="polite"
                    style={{ background: resendState[c.id] === "sent" ? "rgba(62,224,143,.12)" : "transparent", color: resendState[c.id] === "sent" ? "#3ee08f" : C.gold, border: `1px solid ${resendState[c.id] === "sent" ? "rgba(62,224,143,.45)" : C.gold}`, padding: "5px 10px", borderRadius: 999, fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>
                    {resendState[c.id] === "sent" ? t("cohost.resent") : resendState[c.id] === "busy" ? t("cohost.resending") : t("cohost.resend")}
                  </button>
                  <button type="button" disabled={cohostBusy} onClick={() => changeCohosts({ remove: c.id })} style={{ background: "transparent", color: C.second, border: `1px solid ${C.line2}`, padding: "5px 10px", borderRadius: 999, fontSize: 12 }}>{t("cohost.remove")}</button>
                </div>
              ))}
            </div>
          )}
        </details>
      ))}

      {/* ---- HIGHLIGHT VIDEO ---- */}
      {on("video") && <>
      <div data-tour="ev-highlight" style={{ marginTop: 16, background: C.card, border: "1px solid rgba(255,255,255,.1)", borderRadius: 16, padding: "16px 18px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ color: C.gold, display: "inline-flex" }}><VideoIcon size={20} /></span>
          <div style={{ fontWeight: 800, color: C.text, fontSize: 15 }}>{t("hl.title")}</div>
        </div>
        <p style={{ fontSize: 12, color: C.second, margin: "6px 0 12px", lineHeight: 1.5 }}>{t("hl.help")}</p>
        {hl && hl.url ? (
          <div>
            {hl.addingMusic && <p role="status" style={{ fontSize: 14, fontWeight: 700, color: C.text, margin: "0 0 10px", padding: "10px 12px", borderRadius: 10, background: "rgba(255,255,255,.06)", border: `1px solid ${C.gold}`, display: "flex", alignItems: "center", gap: 8 }}><span className="spin" style={{ width: 14, height: 14, borderRadius: "50%", border: "2px solid rgba(255,255,255,.2)", borderTopColor: C.gold, display: "inline-block" }} />{t("hl.addingMusic")}</p>}
            <video src={hl.url} controls playsInline style={{ width: "100%", maxWidth: hlVertical ? 260 : 520, maxHeight: 460, borderRadius: 12, background: "#000", display: "block" }} />
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
              <a href={hl.url} download={`HALO_${event.code}_highlight.${hl.type === "video/mp4" ? "mp4" : "webm"}`} style={{ textDecoration: "none" }}>
                <button type="button" style={{ background: C.gold, color: C.onInk, border: "none", padding: "10px 16px", borderRadius: 10, fontSize: 13, fontWeight: 700 }}>{t("hl.download")}</button>
              </a>
              <button type="button" onClick={() => { URL.revokeObjectURL(hl.url); setHl(null); }} style={{ background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "10px 16px", borderRadius: 10, fontSize: 13 }}>{t("hl.again")}</button>
            </div>
            {hl.type !== "video/mp4" && <p style={{ fontSize: 11.5, color: C.second, margin: "8px 0 0" }}>{t("hl.webmNote")}</p>}
            {hl.saving && <p style={{ fontSize: 12, color: C.second, margin: "8px 0 0" }}>{t("hls.saving")}</p>}
            {hl.musicMissing && <p role="status" style={{ fontSize: 12, color: "#ffcc80", margin: "8px 0 0" }}>{t("hl.noMusic")}</p>}
            {hl.saved && <p style={{ fontSize: 12, color: C.gold, fontWeight: 700, margin: "8px 0 0" }}>{t("hls.saved")}</p>}
            {hl.saveError && <p style={{ fontSize: 12, color: "#ff8a80", margin: "8px 0 0" }}>{t("hls.saveFailed")} {hl.saveError}</p>}
          </div>
        ) : hl && hl.busy ? (
          <div>
            <div style={{ fontSize: 13, color: C.text, marginBottom: 8 }}>{t("hl.making").replace("{s}", hl.sec).replace("{t}", hl.total)}</div>
            <div style={{ height: 8, background: "rgba(255,255,255,.08)", borderRadius: 999, overflow: "hidden" }}>
              <div style={{ width: `${Math.min(100, (hl.sec / Math.max(1, hl.total)) * 100)}%`, height: "100%", background: C.gold, transition: "width .9s linear" }} />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 8, gap: 10 }}>
              <span style={{ fontSize: 11.5, color: C.second }}>{t("hl.keepOpen")}</span>
              <button type="button" onClick={() => hlAbort.current && hlAbort.current.abort()} style={{ background: "transparent", color: C.second, border: `1px solid ${C.line2}`, padding: "6px 12px", borderRadius: 999, fontSize: 12 }}>{t("ch.cancel")}</button>
            </div>
          </div>
        ) : (
          hlPool.length < 3 ? (
            <div style={{ background: "rgba(255,255,255,.04)", border: `1px dashed ${C.line2}`, borderRadius: 12, padding: "12px 14px" }}>
              <div style={{ fontSize: 13, color: C.text, lineHeight: 1.5 }}>
                {hlPool.length === 1 ? t("hl.notEnough1") : t("hl.notEnough").replace("{n}", hlPool.length)}
              </div>
              <div style={{ fontSize: 12, color: C.second, lineHeight: 1.5, marginTop: 4 }}>{t("hl.autoExplain")}</div>
              <a href={`/e/${event.code}`} target="_blank" rel="noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 8, marginTop: 10, background: C.gold, color: C.onInk, padding: "10px 16px", borderRadius: 10, fontSize: 13, fontWeight: 700, textDecoration: "none" }}>
                {t("hl.addPhotos")}
              </a>
            </div>
          ) : (
          <div data-tour="ev-hlmake">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 10 }}>
              <span style={{ fontSize: 12.5, color: C.text }}>
                {hlPick ? t("hl.youChose").replace("{n}", hlSelected.length) : t("hl.haloPicks").replace("{n}", hlAuto.length)}
              </span>
              <span style={{ display: "flex", gap: 8 }}>
                {hlPick && <button type="button" onClick={() => { setHlPick(null); setHlChoosing(false); }} style={{ background: "transparent", color: C.second, border: `1px solid ${C.line2}`, padding: "6px 12px", borderRadius: 999, fontSize: 12 }}>{t("hl.useHalo")}</button>}
                <button type="button" data-hint={t("hint.hlChoose")} onClick={() => setHlChoosing((v) => !v)} aria-expanded={hlChoosing} style={{ background: "transparent", color: C.gold, border: `1px solid ${C.gold}`, padding: "6px 12px", borderRadius: 999, fontSize: 12, fontWeight: 700 }}>
                  {hlChoosing ? t("hl.doneChoosing") : t("hl.choose")}
                </button>
              </span>
            </div>
            {hlChoosing && (
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 11.5, color: C.second, marginBottom: 8 }}>{t("hl.chooseHelp")}</div>
                <div style={{ maxHeight: 340, overflowY: "auto", WebkitOverflowScrolling: "touch", paddingRight: 2 }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(78px, 1fr))", gap: 6 }}>
                  {hlPool.map((p) => {
                    const on = hlPick ? hlPick.has(p.id) : hlAuto.some((a) => a.id === p.id);
                    return (
                      <button type="button" key={p.id} onClick={() => toggleHlPhoto(p.id)} aria-pressed={on}
                        style={{ position: "relative", display: "block", width: "100%", height: 0, paddingBottom: "100%", border: "none", borderRadius: 10, overflow: "hidden", background: "#111", cursor: "pointer", boxSizing: "border-box" }}>
                        <SmallThumb src={p.edited_url || p.url} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", opacity: on ? 1 : 0.45 }} />
                        {on && <span aria-hidden="true" style={{ position: "absolute", inset: 0, borderRadius: 10, boxShadow: `inset 0 0 0 2px ${C.gold}` }} />}
                        {on && (
                          <span style={{ position: "absolute", top: 4, right: 4, width: 20, height: 20, borderRadius: "50%", background: C.gold, color: C.onInk, display: "grid", placeItems: "center" }}>
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10" /></svg>
                          </span>
                        )}
                        {(counts[p.id] || 0) > 0 && (
                          <span style={{ position: "absolute", left: 4, bottom: 4, fontSize: 10, fontWeight: 700, color: "#fff", background: "rgba(0,0,0,.6)", borderRadius: 999, padding: "1px 6px" }}>{counts[p.id]}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
                </div>
              </div>
            )}
            <MusicPicker event={event} tracks={libTracks} value={event.music_url || ""} api={api} onChange={changeMusic} />
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginTop: 12 }}>
              <div style={{ display: "inline-flex", borderRadius: 999, border: `1px solid ${C.line2}`, overflow: "hidden" }}>
                <button type="button" onClick={() => setHlVertical(true)} aria-pressed={hlVertical} style={{ background: hlVertical ? C.gold : "transparent", color: hlVertical ? C.onInk : C.text, border: "none", borderRadius: 0, padding: "8px 12px", fontSize: 12, fontWeight: 700 }}>{t("hl.vertical")}</button>
                <button type="button" onClick={() => setHlVertical(false)} aria-pressed={!hlVertical} style={{ background: !hlVertical ? C.gold : "transparent", color: !hlVertical ? C.onInk : C.text, border: "none", borderRadius: 0, padding: "8px 12px", fontSize: 12, fontWeight: 700 }}>{t("hl.wide")}</button>
              </div>
              <button type="button" data-hint={t("hint.hlMake")} onClick={makeHighlightVideo} disabled={hlSelected.length < 3} style={{ background: C.gold, color: C.onInk, border: "none", padding: "10px 16px", borderRadius: 10, fontSize: 13, fontWeight: 700, opacity: hlSelected.length < 3 ? 0.5 : 1 }}>{t("hl.make")}</button>
              {hlSelected.length < 3 && <span style={{ fontSize: 12, color: C.pink, flexBasis: "100%" }}>{t("hl.pickThree")}</span>}
              {hl && hl.error && <span style={{ fontSize: 12, color: C.pink, flexBasis: "100%" }}>{hl.error}</span>}
            </div>
          </div>
          )
        )}
      </div>

      {Array.isArray(event.highlights) && event.highlights.length > 0 && (
        <div data-tour="ev-hlsaved" style={{ marginTop: 16, background: C.card, border: "1px solid rgba(255,255,255,.1)", borderRadius: 16, padding: "4px 18px 18px" }}>
          <HighlightList event={event} highlights={event.highlights} onAddMusic={(id) => addMusicOnServer(id)}
            confirm={(message) => dlg.confirm({ title: t("hls.deleteTitle"), message, confirmLabel: t("hls.delete") })}
            onDelete={async (id) => {
              try {
                const j = await api.fn("manage-highlights", { action: "delete", eventId: event.id, id });
                setEvent((e) => ({ ...e, highlights: j.highlights }));
                dlg.toast(t("hls.deleted"), "success");
              } catch (e) { showErr(e); }
            }} />
        </div>
      )}

      </>}

      {on("guests") && <>
      <LeadsSection event={event} api={api} mode={leadMode} />

      {/* ---- GUESTBOOK MESSAGES ---- */}
      <details data-tour="ev-wishes" style={{ marginTop: 16, background: C.card, border: "1px solid rgba(255,255,255,.1)", borderRadius: 16, padding: "14px 18px" }}>
        <summary style={{ cursor: "pointer", fontWeight: 800, color: C.text, fontSize: 15 }}>{t("admin.wishes")} ({wishes.filter((w) => w.status === "approved").length})</summary>
        <p style={{ fontSize: 12, color: C.second, margin: "6px 0 12px" }}>{t("admin.wishes.help")}</p>
        {wishes.length === 0 ? (
          <div style={{ fontSize: 13, color: C.second }}>{t("admin.wishesNone")}</div>
        ) : (
          <>
            <div style={{ display: "grid", gap: 8, maxHeight: 360, overflowY: "auto" }}>
              {wishes.map((w) => (
                <div key={w.id} style={{ display: "flex", gap: 10, alignItems: "flex-start", background: "rgba(255,255,255,.03)", border: `1px solid ${C.line2}`, borderRadius: 10, padding: "10px 12px", opacity: w.status === "hidden" ? 0.5 : 1 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, color: C.text, overflowWrap: "anywhere" }}>{w.message}</div>
                    <div style={{ fontSize: 11, color: C.second, marginTop: 3 }}>{w.name || "—"}{w.status === "hidden" ? ` · ${t("admin.hidden")}` : w.status === "pending" ? ` · ${t("grid.pending")}` : ""}</div>
                  </div>
                  <button type="button" onClick={() => setWishStatus(w.id, w.status === "approved" ? "hidden" : "approved")}
                    style={{ flex: "0 0 auto", background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "6px 12px", borderRadius: 999, fontSize: 12 }}>
                    {w.status === "approved" ? t("admin.hideWish") : t("admin.show")}
                  </button>
                </div>
              ))}
            </div>
            <button type="button" onClick={() => saveBlob(new Blob([wishesText()], { type: "text/plain;charset=utf-8" }), `HALO_${event.code}_guestbook.txt`)}
              style={{ marginTop: 10, background: "transparent", color: C.gold, border: `1px solid ${C.gold}`, padding: "7px 14px", borderRadius: 999, fontSize: 12, fontWeight: 700 }}>{t("admin.wishesDownload")}</button>
          </>
        )}
      </details>

      {event.video_guestbook_enabled && <div data-tour="ev-vmsg"><VideoMessages event={event} api={api} contributors={contributors} canDelete={!isCohost} /></div>}
      </>}

      {/* ---- SHOW ON TV / PROJECTOR ----
          The live slideshow is the event-day "wow", but a host at a venue has
          to get a browser URL onto a TV. Make that a first-class, plain-language
          card: one big action, a QR so nobody types a URL, and three steps that
          cover the real ways people connect. */}
      {on("tv") && <div data-tour="ev-tv" style={{ marginTop: 16, background: C.card, border: `1px solid ${C.gold}`, borderRadius: 16, padding: 18 }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
          <div style={{ color: C.gold, marginTop: 2 }}><TvIcon size={30} /></div>
          <div style={{ flex: 1, minWidth: 220 }}>
            <div style={{ fontSize: 17, fontWeight: 800, color: C.text }}>{t("tv.title")}</div>
            <p style={{ fontSize: 13, color: C.second, margin: "4px 0 0", lineHeight: 1.5 }}>{t("tv.sub")}</p>
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, marginTop: 14, flexWrap: "wrap", alignItems: "center" }}>
          <a href={liveUrl} target="_blank" rel="noreferrer" onClick={() => markReady("live")} style={{ textDecoration: "none" }}>
            <button data-hint={t("hint.tvOpen")} style={{ background: C.gold, color: C.ink, padding: "12px 20px", borderRadius: 10, fontSize: 14, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 8 }}><PlayIcon /> {t("tv.open")}</button>
          </a>
          <button data-hint={t("hint.tvCopy")} onClick={copyTvLink} style={{ background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "12px 16px", borderRadius: 10, fontSize: 13 }}>
            {tvCopied ? t("tv.copied") : t("tv.copy")}
          </button>
        </div>

        <div data-tour="ev-tvqr" style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 18, marginTop: 18, alignItems: "start" }}>
          <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 12 }}>
            {[["tv.step1.t", "tv.step1.d"], ["tv.step2.t", "tv.step2.d"], ["tv.step3.t", "tv.step3.d"]].map(([tk, dk], i) => (
              <li key={tk} style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
                <span style={{ flexShrink: 0, width: 26, height: 26, borderRadius: "50%", background: C.gold, color: C.ink, display: "grid", placeItems: "center", fontSize: 13, fontWeight: 800 }}>{i + 1}</span>
                <span>
                  <span style={{ display: "block", fontSize: 14, fontWeight: 700, color: C.text }}>{t(tk)}</span>
                  <span style={{ display: "block", fontSize: 12.5, color: C.second, marginTop: 2, lineHeight: 1.5 }}>{t(dk)}</span>
                </span>
              </li>
            ))}
          </ol>
          {tvQr && (
            <div style={{ textAlign: "center" }}>
              <button type="button" onClick={() => setQrFull("tv")} aria-label={t("tv.qrFull")} style={{ padding: 0, border: "none", background: "transparent", cursor: "zoom-in", display: "block" }}>
                <img src={tvQr} alt="Live screen QR code" style={{ width: 132, height: 132, borderRadius: 10, display: "block" }} />
              </button>
              <div style={{ fontSize: 10.5, color: C.second, marginTop: 6, letterSpacing: .5, textTransform: "uppercase" }}>{t("tv.open")}</div>
              <button onClick={() => setQrFull("tv")} style={{ marginTop: 8, background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "7px 12px", borderRadius: 999, fontSize: 12, display: "inline-flex", alignItems: "center", gap: 6 }}>
                <ExpandIcon /> {t("tv.qrFull")}
              </button>
            </div>
          )}
        </div>

        <p style={{ fontSize: 12.5, color: C.gold, margin: "14px 0 0", lineHeight: 1.5 }}>{t("tv.tip")}</p>

        {/* No laptop? Phone paths. Collapsed by default so the card stays
            short for the common case; each <details> is its own step list. */}
        <div data-tour="ev-tvphone" style={{ marginTop: 16, paddingTop: 14, borderTop: `1px solid ${C.line2}` }}>
          <div style={{ fontSize: 14, fontWeight: 800, color: C.text }}>{t("tv.phone.t")}</div>
          <p style={{ fontSize: 12.5, color: C.second, margin: "4px 0 10px", lineHeight: 1.5 }}>{t("tv.phone.d")}</p>

          {[["tv.ios.t", ["tv.ios.1", "tv.ios.2", "tv.ios.3"]], ["tv.android.t", ["tv.android.1", "tv.android.2", "tv.android.3"]]].map(([tk, steps]) => (
            <details key={tk} style={{ marginTop: 8, background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 12, padding: "10px 14px" }}>
              <summary style={{ cursor: "pointer", fontSize: 13.5, fontWeight: 700, color: C.text, listStyle: "none", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><PhoneIcon /> {t(tk)}</span>
                <span style={{ color: C.second }}><ChevronIcon /></span>
              </summary>
              <ol style={{ margin: "10px 0 2px", padding: 0, listStyle: "none", display: "grid", gap: 8 }}>
                {steps.map((sk, i) => (
                  <li key={sk} style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
                    <span style={{ flexShrink: 0, width: 22, height: 22, borderRadius: "50%", border: `1.5px solid ${C.gold}`, color: C.gold, display: "grid", placeItems: "center", fontSize: 11.5, fontWeight: 800 }}>{i + 1}</span>
                    <span style={{ fontSize: 12.5, color: C.second, lineHeight: 1.5, paddingTop: 2 }}>{t(sk)}</span>
                  </li>
                ))}
              </ol>
            </details>
          ))}

          <div style={{ marginTop: 12, padding: "10px 14px", borderRadius: 12, background: "rgba(255,180,80,.08)", border: `1px solid ${C.gold}` }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.gold, display: "flex", alignItems: "center", gap: 7 }}><AlertIcon /> {t("tv.phone.warn.t")}</div>
            <p style={{ fontSize: 12.5, color: C.text, margin: "4px 0 0", lineHeight: 1.5 }}>{t("tv.phone.warn.d")}</p>
          </div>

          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t("tv.browser.t")}</div>
            <p style={{ fontSize: 12.5, color: C.second, margin: "4px 0 0", lineHeight: 1.5 }}>{t("tv.browser.d")}</p>
          </div>
        </div>
      </div>}

      {settingsOpen && on("settings") && (
        <div id="halo-settings" style={{ marginTop: 16, scrollMarginTop: 16, background: C.card, border: "1px solid rgba(255,255,255,.12)", borderRadius: 16, padding: 20 }}>
          <h3 className="serif" style={{ fontSize: 20, color: C.text, margin: "0 0 12px" }}>{t("admin.settings")}</h3>

          <div id="set-cover" style={{ marginBottom: 18, borderBottom: `1px solid ${C.line}`, padding: "8px 8px 16px", marginLeft: -8, marginRight: -8 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t("admin.cover")}</div>
            <p style={{ fontSize: 11, color: C.second, margin: "4px 0 10px" }}>{t("admin.cover.help")}</p>
            <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <div style={{ width: 300, maxWidth: "100%", flexShrink: 0 }}>
                {coverPath ? (
                  <>
                    <CoverFramer src={publicUrl(coverPath)} fx={coverFx} fy={coverFy} zoom={coverZoom} gold={C.gold}
                      labels={{ drag: t("admin.cover.drag"), dragShort: t("admin.cover.dragShort"), zoom: t("admin.cover.zoom") }}
                      onChange={({ fx, fy, zoom }) => { setCoverFx(fx); setCoverFy(fy); setCoverZoom(zoom); scheduleFramingSave(fx, fy, zoom); }} />
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginTop: 6 }}>
                      <span style={{ fontSize: 11, color: C.second, lineHeight: 1.4 }}>
                        {focusBusy ? t("admin.cover.framingBusy") : t("admin.cover.framingHow")}
                        {framingState && (
                          <span data-testid="framing-state" role="status" style={{ display: "inline-flex", alignItems: "center", gap: 4, marginLeft: 6, fontWeight: 700, color: framingState === "error" ? "#ff8a80" : C.gold, whiteSpace: "nowrap" }}>
                            {framingState === "saved" && <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>}
                            {framingState === "saving" ? t("admin.cover.framingSaving") : framingState === "saved" ? t("admin.cover.framingSaved") : t("admin.cover.framingError")}
                          </span>
                        )}
                      </span>
                      <button onClick={() => autoFocus(coverPath, coverFile)} disabled={focusBusy} style={{ flexShrink: 0, background: "transparent", color: C.gold, border: `1px solid ${C.gold}`, borderRadius: 999, padding: "4px 10px", fontSize: 11.5, fontWeight: 700, cursor: "pointer" }}>{t("admin.cover.framingAuto")}</button>
                    </div>
                  </>
                ) : (
                  <div style={{ width: "100%", aspectRatio: "1.95 / 1", borderRadius: 14, border: `1px solid ${C.line2}`, background: C.panel, display: "grid", placeItems: "center" }}>
                    <span style={{ color: C.second, fontSize: 11 }}>{t("admin.cover.none")}</span>
                  </div>
                )}
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <label style={{ background: C.gold, color: C.ink, padding: "9px 16px", borderRadius: 999, fontSize: 13, fontWeight: 600, cursor: coverBusy ? "default" : "pointer", opacity: coverBusy ? 0.6 : 1 }}>
                  {coverBusy ? t("admin.cover.uploading") : (coverPath ? t("admin.cover.change") : t("admin.cover.add"))}
                  <input type="file" accept="image/*" hidden disabled={coverBusy} onChange={(e) => { uploadCover(e.target.files[0]); e.target.value = ""; }} />
                </label>
                {coverPath && !coverBusy && (
                  <button onClick={async () => { try { await updateEvent({ cover_path: null }); setCoverPath(""); } catch (e) { showErr(e); } }}
                    style={{ background: "transparent", color: C.second, border: `1px solid ${C.line2}`, padding: "9px 14px", borderRadius: 999, fontSize: 12 }}>{t("admin.cover.remove")}</button>
                )}
              </div>
            </div>
          </div>

          <LeaderboardSetting event={event} updateEvent={updateEvent} onError={showErr} />
          <FrameSettings event={event} api={api} updateEvent={updateEvent} photos={photos} onError={showErr} />
          <EventExtras event={event} api={api} updateEvent={updateEvent} onError={showErr} />

          <div data-tour="ev-challenges" style={{ marginBottom: 14, paddingBottom: 14, borderBottom: `1px solid ${C.line2}` }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t("admin.challenges")}</div>
            <p style={{ fontSize: 11, color: C.second, margin: "4px 0 10px" }}>{t("admin.challenges.help")}</p>
            <Toggle on={chOn} onClick={() => setChOn((v) => !v)} title={t("admin.challengesOn")} />
            {chOn && (
              <>
                <textarea value={chText} onChange={(e) => setChText(e.target.value)} rows={8}
                  style={{ width: "100%", marginTop: 8, background: "rgba(255,255,255,.04)", color: C.text, border: `1px solid ${C.line2}`, borderRadius: 10, padding: "10px 12px", fontSize: 13, lineHeight: 1.5, fontFamily: "inherit", resize: "vertical", boxSizing: "border-box" }} />
                <button type="button" onClick={() => setChText(DEFAULT_CHALLENGES.map((c) => challengeText(c, lang)).join("\n"))}
                  style={{ marginTop: 6, background: "none", border: "none", color: C.gold, fontSize: 12, fontWeight: 700, cursor: "pointer", padding: 0 }}>{t("admin.challengesReset")}</button>
              </>
            )}
          </div>
          <div id="set-privacy" style={{ marginBottom: 14, borderBottom: `1px solid ${C.line2}`, padding: "8px 8px 14px", marginLeft: -8, marginRight: -8 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t("admin.modSection")}</div>
            {readyReturn.current && !readyDone.settings && <p style={{ fontSize: 12, color: C.gold, margin: "4px 0 0", fontWeight: 600 }}>{t("ready.thenSave")}</p>}
            <p style={{ fontSize: 11, color: C.second, margin: "4px 0 10px" }}>{t("admin.modSection.help")}</p>
            <Toggle on={requireReview} onClick={() => setRequireReview((v) => !v)} title={t("admin.requireReview")} help={t("admin.requireReview.help")} />
            <Toggle on={protectMinors} onClick={() => setProtectMinors((v) => !v)} title={t("admin.protectMinors")} help={t("admin.protectMinors.help")} />
          </div>
          <div data-tour="ev-recurring">
          <Toggle on={isRecurring} onClick={() => setIsRecurring((v) => !v)} title={t("admin.recurring")} help={t("admin.recurring.help")} />
          {isRecurring && (
            <div style={{ marginTop: 10, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: 13, color: C.second }}>{t("admin.session")}: <strong style={{ color: C.text }}>{currentSession || today()}</strong></span>
              <button onClick={startNewSession} style={{ background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "8px 14px", borderRadius: 999, fontSize: 12 }}>{t("admin.startSession")}</button>
            </div>
          )}
          </div>

          <div data-tour="ev-connect" style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid rgba(255,255,255,.1)" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t("admin.connectCta")}</div>
            <p style={{ fontSize: 11, color: C.second, margin: "4px 0 10px" }}>{t("admin.connectHelp")}</p>
            <div style={{ display: "grid", gap: 12, gridTemplateColumns: "1fr 1fr" }}>
              <div><label style={slab}>{t("admin.connectLabel")}</label><input style={sfield} value={connectLabel} onChange={(e) => setConnectLabel(e.target.value)} placeholder="New here? Get connected" /></div>
              <div><label style={slab}>{t("admin.connectLabelEs")}</label><input style={sfield} value={connectLabelEs} onChange={(e) => setConnectLabelEs(e.target.value)} placeholder="¿Primera vez? Conéctate" /></div>
              <div style={{ gridColumn: "1 / -1" }}><label style={slab}>{t("admin.connectUrl")}</label><input style={sfield} value={connectUrl} onChange={(e) => setConnectUrl(e.target.value)} placeholder="https://icgg.us/connect" /></div>
            </div>
          </div>

          <div data-tour="ev-music" style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid rgba(255,255,255,.1)" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t("admin.music")}</div>
            <p style={{ fontSize: 11, color: C.second, margin: "4px 0 10px" }}>{t("admin.musicHelp")}</p>
            <div style={{ display: "grid", gap: 12, gridTemplateColumns: "1fr 1fr" }}>
              <div>
                <label style={slab}>{t("admin.category")}</label>
                <select style={sfield} value={category} onChange={(e) => setCategory(e.target.value)}>
                  <option value="">—</option>
                  {["wedding", "quinceanera", "church", "corporate", "gala", "other"].map((c) => <option key={c} value={c}>{t("cat." + c)}</option>)}
                </select>
              </div>
              <div>
                <label style={slab}>{t("admin.music")}</label>
                <select style={sfield} value={musicUrl} onChange={(e) => setMusicUrl(e.target.value)}>
                  <option value="none">{t("admin.musicNone")}</option>
                  <option value="">{t("admin.musicAuto")}</option>
                  {libTracks.map((tr) => <option key={tr.id} value={tr.storage_path}>{t("music." + tr.mood)}: {tr.title || t("admin.musicFromLib")}</option>)}
                  {musicUrl && musicUrl !== "none" && !libTracks.some((tr) => tr.storage_path === musicUrl) && (
                    <option value={musicUrl}>{t("admin.musicCustom")}</option>
                  )}
                </select>
              </div>
            </div>
            <label style={{ display: "flex", gap: 10, alignItems: "flex-start", marginTop: 12, cursor: "pointer" }}>
              <input type="checkbox" checked={musicRightsOk} onChange={(e) => setMusicRightsOk(e.target.checked)} style={{ marginTop: 3 }} />
              <span style={{ fontSize: 12, color: C.second }}>{t("admin.musicRights")}</span>
            </label>
            <label style={{ display: "inline-block", marginTop: 10, background: "transparent", color: C.text, border: `1px solid ${musicRightsOk ? C.line2 : C.second}`, padding: "8px 14px", borderRadius: 999, fontSize: 12, cursor: musicRightsOk ? "pointer" : "not-allowed", opacity: musicBusy || !musicRightsOk ? 0.55 : 1 }} title={!musicRightsOk ? t("admin.musicRightsNeeded") : ""}>
              {musicBusy ? t("admin.musicUploading") : t("admin.musicUpload")}
              <input type="file" accept="audio/*" hidden disabled={musicBusy || !musicRightsOk} onChange={(e) => { uploadMusic(e.target.files[0]); e.target.value = ""; }} />
            </label>
            <p style={{ fontSize: 11, color: C.second, margin: "8px 0 0" }}>{t("admin.musicUploadTips")}</p>
          </div>

          <div data-tour="ev-save" style={{ display: "flex", gap: 10, marginTop: 16, alignItems: "center" }}>
            <button data-hint={t("hint.save")} onClick={saveSettings} disabled={saving} style={{ background: C.gold, color: C.ink, padding: "10px 18px", borderRadius: 10, fontSize: 14, opacity: saving ? 0.6 : 1 }}>{saving ? t("admin.saving") : t("admin.save")}</button>
            {savedMsg && <span style={{ fontSize: 12, color: C.second }}>{savedMsg}</span>}
          </div>

          {!event._cohost && <div data-tour="ev-danger" style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid rgba(179,38,30,.25)" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#b3261e" }}>{t("admin.dangerZone")}</div>
            <p style={{ fontSize: 12, color: C.second, margin: "4px 0 10px" }}>{t("admin.deleteEventHelp")}</p>
            <button data-hint={t("hint.delEvent")} onClick={deleteEvent} disabled={deletingEvent} style={{ background: "transparent", color: "#b3261e", border: "1px solid #b3261e", padding: "10px 16px", borderRadius: 10, fontSize: 14, opacity: deletingEvent ? 0.6 : 1 }}>{deletingEvent ? t("admin.deletingEvent") : t("admin.deleteEvent")}</button>
          </div>}
        </div>
      )}

      {on("photos") && <>
      {photos.length > 0 && (
        <div data-tour="ev-moment" style={{ marginTop: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", background: C.card, border: `1px solid ${featured ? C.gold : "rgba(255,255,255,.1)"}`, borderRadius: 12, padding: "10px 14px" }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t("admin.moment")}</span>
          {featured ? (
            <>
              <MediaThumb photo={featured} style={{ width: 38, height: 38, borderRadius: 8, objectFit: "cover" }} />
              <span style={{ fontSize: 12, color: C.second }}>{featured.ownerName} · {counts[featured.id] || 0} {"♥"}</span>
              <button onClick={clearMoment} style={{ background: "transparent", color: C.second, border: `1px solid ${C.second}`, padding: "6px 12px", borderRadius: 999, fontSize: 12 }}>{t("admin.clearMoment")}</button>
            </>
          ) : <span style={{ fontSize: 12, color: C.second }}>{t("admin.momentNone")}</span>}
          <button data-hint={t("hint.pinTop")} onClick={pinTopMoment} style={{ marginLeft: "auto", background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "7px 14px", borderRadius: 999, fontSize: 12 }}>{t("admin.pinTopMoment")}</button>
        </div>
      )}

      {pending.length > 0 && (
        <div data-tour="ev-review" style={{ marginTop: 18, background: C.card, border: `1px solid ${C.gold}`, borderRadius: 16, padding: 18 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10 }}>
            <div>
              <h3 className="serif" style={{ fontSize: 22, color: C.text, margin: 0 }}>
                {t("admin.reviewQueue")} <span style={{ fontSize: 12, fontWeight: 700, color: C.text, background: C.gold, padding: "2px 9px", borderRadius: 999, verticalAlign: "middle" }}>{pending.length} {t("admin.pendingCount")}</span>
              </h3>
              <p style={{ fontSize: 12, color: C.second, margin: "4px 0 0" }}>{t("admin.reviewHintQueue")}</p>
            </div>
            <button data-hint={t("hint.approveAll")} onClick={() => moderate(pending.map((p) => p.id), "approved")} disabled={moderating}
              style={{ background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "9px 16px", borderRadius: 999, fontSize: 13, opacity: moderating ? 0.6 : 1 }}>
              {moderating ? t("admin.moderating") : t("admin.approveAll")}
            </button>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(150px,1fr))", gap: 14, marginTop: 14 }}>
            {pending.map((p) => (
              <div key={p.id} style={{ background: C.bg, borderRadius: 12, overflow: "hidden", border: `1px solid ${C.gold}` }}>
                <div style={{ position: "relative" }}>
                  <a href={p.video_url || p.edited_url || p.url} target="_blank" rel="noreferrer" title={t("admin.viewFull")}>
                    <MediaThumb photo={p} loading="lazy" style={{ width: "100%", height: 150, objectFit: "cover", display: "block", cursor: "zoom-in" }} />
                  </a>
                  {p.video_url && (
                      <span style={{ position: "absolute", bottom: 8, left: 8, display: "inline-flex", alignItems: "center", gap: 4, background: "rgba(0,0,0,.7)", color: "#fff", fontSize: 10, fontWeight: 800, padding: "3px 8px", borderRadius: 999, letterSpacing: .5, pointerEvents: "none" }}>
                        <VideoIcon size={12} /> {t("grid.video")}{p.duration ? ` 0:${String(Math.round(p.duration)).padStart(2, "0")}` : ""}
                      </span>
                    )}
                  {p.has_minors && (
                    <span style={{ position: "absolute", top: 8, left: 8, background: C.ink, color: C.gold, fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 999 }}>{t("admin.kidsBadge")}</span>
                  )}
                  {p.auto_flagged && (
                    <span style={{ position: "absolute", top: 8, right: 8, background: "#b3261e", color: "#fff", fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 999 }}>{t("admin.autoFlagged")}</span>
                  )}
                </div>
                <div style={{ padding: "8px 10px" }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 8 }}>{p.ownerName}</div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button onClick={() => moderate([p.id], "approved")} disabled={moderating} style={{ flex: 1, background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "7px", borderRadius: 8, fontSize: 12, opacity: moderating ? 0.6 : 1 }}>{t("admin.approve")}</button>
                    <button onClick={() => moderate([p.id], "hidden")} disabled={moderating} style={{ background: "transparent", color: "#b3261e", border: "1px solid #b3261e", padding: "7px 10px", borderRadius: 8, fontSize: 12, opacity: moderating ? 0.6 : 1 }}>{t("admin.hide")}</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {loading ? <Spinner label={t("admin.loadingCollection")} /> : photos.length === 0 ? (
        <Empty title={t("admin.nothing.title")} sub={t("admin.nothing.sub")} />
      ) : (
        <>
          <div data-tour="ev-collection" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 24, flexWrap: "wrap", gap: 10 }}>
            <div>
              <h3 className="serif" style={{ fontSize: 24, color: C.text, margin: 0 }}>{t("admin.collection")}</h3>
              <div style={{ fontSize: 12, color: C.second, marginTop: 2 }}>{photos.length} {t("admin.photosWord")} · {editedCount} {t("admin.autoEdited")}{rejected.length ? ` · ${rejected.length} ${t("admin.rejected")}` : ""}{dupCount ? ` · ${dupCount} ${t("admin.duplicates")}` : ""}</div>
              <div style={{ fontSize: 11.5, color: C.second, marginTop: 4, maxWidth: 520, lineHeight: 1.45 }}>{t("admin.collection.help")}</div>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {sessions.length > 0 && (
                <select value={sessionFilter} onChange={(e) => setSessionFilter(e.target.value)} style={{ borderRadius: 999, border: `1px solid ${C.second}`, padding: "7px 12px", fontSize: 12, color: C.text, background: C.card }}>
                  <option value="all">{t("admin.allSessions")}</option>
                  {sessions.map((s) => <option key={s} value={s}>{t("admin.session")} {s}</option>)}
                </select>
              )}
              <select value={tagFilter} onChange={(e) => setTagFilter(e.target.value)} style={{ borderRadius: 999, border: `1px solid ${C.second}`, padding: "7px 12px", fontSize: 12, color: C.text, background: C.card }}>
                <option value="all">{t("admin.tagFilter")}</option>
                {TAGS.map((tg) => <option key={tg} value={tg}>{t("tag." + tg)}</option>)}
              </select>
              <div title={t("admin.versionHelp")} style={{ display: "inline-flex", borderRadius: 999, border: `1px solid ${C.second}`, overflow: "hidden" }}>
                <button onClick={() => setVersion("edited")} style={{ background: version === "edited" ? C.ink : "transparent", color: version === "edited" ? C.bg : C.second, padding: "7px 12px", fontSize: 12, border: "none", borderRadius: 0 }}>{t("admin.edited")}</button>
                <button onClick={() => setVersion("original")} style={{ background: version === "original" ? C.ink : "transparent", color: version === "original" ? C.bg : C.second, padding: "7px 12px", fontSize: 12, border: "none", borderRadius: 0 }}>{t("admin.original")}</button>
              </div>
              <button data-hint={t("hint.kept")} onClick={() => setFilter(filter === "all" ? "kept" : "all")} style={{ background: "transparent", color: C.second, border: `1px solid ${C.second}`, padding: "7px 12px", borderRadius: 999, fontSize: 12 }}>{filter === "all" ? t("admin.keptOnly") : `${t("admin.all")} (${photos.length})`}</button>
              <button data-hint={t("hint.zip")} onClick={downloadAll} disabled={!!zipping} style={{ background: C.gold, color: C.onInk, padding: "7px 14px", borderRadius: 999, fontSize: 12, opacity: zipping ? 0.8 : 1, minWidth: 150 }}>{zipping ? t("admin.zipping").replace("{done}", zipping.done).replace("{total}", zipping.total) : `${t("admin.downloadAllBtn")} (${shown.length})`}</button>
              {!selectMode ? (
                <button data-hint={t("hint.select")} onClick={() => setSelectMode(true)} style={{ background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "7px 12px", borderRadius: 999, fontSize: 12 }}>{t("admin.select")}</button>
              ) : (
                <button onClick={exitSelect} style={{ background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "7px 12px", borderRadius: 999, fontSize: 12 }}>{t("admin.done")}</button>
              )}
              {rejected.length > 0 && !isCohost && (
                <button data-hint={t("hint.rejected")} onClick={deleteAllRejected} disabled={deleting} style={{ background: "transparent", color: "#b3261e", border: "1px solid #b3261e", padding: "7px 12px", borderRadius: 999, fontSize: 12, opacity: deleting ? 0.6 : 1 }}>{t("admin.clearRejected")} {rejected.length} {t("admin.rejected")}</button>
              )}
            </div>
          </div>

          {selectMode && (
            <div style={{ marginTop: 12, padding: "10px 14px", background: C.card, border: `1px solid rgba(255,255,255,.12)`, borderRadius: 12 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                <span style={{ fontSize: 13, color: C.text, fontWeight: 600 }}>{selected.size} {t("admin.selected")}</span>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button onClick={selectAllShown} style={{ background: "transparent", color: C.second, border: `1px solid ${C.second}`, padding: "6px 12px", borderRadius: 999, fontSize: 12 }}>{t("admin.selectAllShown")}</button>
                  <button onClick={() => setSelected(new Set())} style={{ background: "transparent", color: C.second, border: `1px solid ${C.second}`, padding: "6px 12px", borderRadius: 999, fontSize: 12 }}>{t("admin.clear")}</button>
                  {isCohost && <OwnerOnlyNote />}
                  {!isCohost && <button onClick={deleteSelected} disabled={deleting || selected.size === 0} style={{ background: "#b3261e", color: "#fff", padding: "6px 14px", borderRadius: 999, fontSize: 12, opacity: deleting || selected.size === 0 ? 0.5 : 1 }}>{deleting ? t("admin.deleting") : `${t("admin.delete")} ${selected.size}`}</button>}
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10, alignItems: "center" }}>
                <span style={{ fontSize: 12, color: C.second }}>{t("admin.tagged")}:</span>
                {TAGS.map((tg) => (
                  <button key={tg} onClick={() => tagPhotos([...selected], tg, "add")} disabled={tagging || selected.size === 0} style={{ background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "5px 11px", borderRadius: 999, fontSize: 12, opacity: tagging || selected.size === 0 ? 0.5 : 1 }}>{t("tag." + tg)}</button>
                ))}
              </div>
            </div>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(150px,1fr))", gap: 14, marginTop: 16 }}>
            {shown.map((p, pi) => {
              const isSel = selected.has(p.id);
              const statusLabel = p.status === "pending" ? t("admin.pendingBadge") : p.status === "hidden" ? t("admin.hiddenBadge") : null;
              const isFeatured = p.id === featuredId;
              const n = counts[p.id] || 0;
              return (
                <div key={p.id} data-tour={pi === 0 ? "ev-photocard" : undefined} className="card" onClick={() => selectMode && toggleSelect(p.id)}
                  style={{ background: C.card, borderRadius: 12, overflow: "hidden", border: isSel ? `2px solid ${C.gold}` : isFeatured ? `2px solid ${C.gold}` : "1px solid rgba(255,255,255,.08)", opacity: p.kept ? 1 : 0.6, cursor: selectMode ? "pointer" : "default" }}>
                  <div style={{ position: "relative" }}>
                    <MediaThumb photo={p} src={version === "edited" && p.edited_url ? p.edited_url : p.url} loading="lazy" style={{ width: "100%", height: 150, objectFit: "cover", display: "block" }} />
                    {p.kind === "boomerang" && <LoopBadge label={t("boom.badge")} style={{ left: "auto", right: 8 }} />}
                    {p.video_url && (
                      <span style={{ position: "absolute", bottom: 8, left: 8, display: "inline-flex", alignItems: "center", gap: 4, background: "rgba(0,0,0,.7)", color: "#fff", fontSize: 10, fontWeight: 800, padding: "3px 8px", borderRadius: 999, letterSpacing: .5, pointerEvents: "none" }}>
                        <VideoIcon size={12} /> {t("grid.video")}{p.duration ? ` 0:${String(Math.round(p.duration)).padStart(2, "0")}` : ""}
                      </span>
                    )}
                    <span title={t("admin.qualityHelp")} style={{ position: "absolute", top: 8, right: 8, background: p.kept ? C.gold : "rgba(10,4,16,.75)", color: p.kept ? C.ink : C.onInk, fontSize: 10.5, fontWeight: 700, padding: "2px 8px", borderRadius: 999 }}>{p.kept ? t("admin.pickBadge") : t("admin.qualityWord")} {p.quality}</span>
                    {version === "edited" && p.edited_url && (
                      <span style={{ position: "absolute", top: 8, left: 8, background: C.ink, color: C.gold, fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 999 }}>{t("admin.enhancedBadge")}</span>
                    )}
                    {version === "edited" && !p.edited_url && p.kind !== "boomerang" && (
                      <span style={{ position: "absolute", top: 8, left: 8, background: "rgba(10,4,16,.7)", color: C.onInk, fontSize: 10, padding: "2px 7px", borderRadius: 999 }}>{t("admin.enhancing")}</span>
                    )}
                    {statusLabel ? (
                      <span style={{ position: "absolute", bottom: 8, left: 8, background: p.status === "hidden" ? "#b3261e" : C.ink, color: p.status === "hidden" ? "#fff" : C.gold, fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 999 }}>{statusLabel}{p.has_minors ? ` · ${t("admin.kidsBadge")}` : ""}</span>
                    ) : p.is_burst_dup ? (
                      <span style={{ position: "absolute", bottom: 8, left: 8, background: "rgba(10,4,16,.85)", color: C.onInk, fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 999 }}>{t("admin.duplicateBadge")}</span>
                    ) : !selectMode && (
                      <button onClick={(e) => { e.stopPropagation(); isFeatured ? clearMoment() : pinMoment(p.id); }} title={t("admin.pinMoment")}
                        style={{ position: "absolute", bottom: 8, left: 8, display: "flex", alignItems: "center", gap: 4, background: isFeatured ? C.gold : "rgba(10,4,16,.6)", color: isFeatured ? C.ink : C.bg, border: "none", borderRadius: 999, padding: "3px 8px", fontSize: 12, cursor: "pointer", backdropFilter: "blur(4px)" }}>
                        {isFeatured ? "★" : "☆"}{n > 0 ? ` ${n}` : ""}
                      </button>
                    )}
                    {selectMode && (
                      <span style={{ position: "absolute", bottom: 8, right: 8, width: 22, height: 22, borderRadius: "50%", background: isSel ? C.gold : "rgba(255,255,255,.85)", border: `2px solid ${isSel ? C.gold : C.second}`, display: "grid", placeItems: "center", color: C.text, fontSize: 13, fontWeight: 700 }}>{isSel ? "✓" : ""}</span>
                    )}
                  </div>
                  <div style={{ padding: "8px 10px" }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: C.text }}>{p.ownerName}</div>
                    <div style={{ fontSize: 11, color: C.second, marginBottom: 8 }}>{qualityLine(p)}</div>
                    {(p.tags || []).length > 0 && (
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 8 }}>
                        {p.tags.map((tg) => (
                          <span key={tg} style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "rgba(255,255,255,.08)", color: C.text, fontSize: 10, fontWeight: 600, padding: "2px 7px", borderRadius: 999 }}>
                            {t("tag." + tg)}<span onClick={(e) => { e.stopPropagation(); tagPhotos([p.id], tg, "remove"); }} aria-label={t("admin.removeTag")} style={{ cursor: "pointer", color: C.second }}>{"×"}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {!selectMode && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button onClick={() => download(p)} style={{ flex: 1, background: "rgba(255,255,255,.08)", color: C.onInk, border: `1px solid ${C.line2}`, padding: "7px", borderRadius: 8, fontSize: 12 }}>{t("admin.download")}</button>
                        {p.status === "approved" ? (
                          <button onClick={() => moderate([p.id], "hidden")} disabled={moderating} title={t("admin.hide")} style={{ background: "transparent", color: C.second, border: `1px solid ${C.second}`, padding: "7px 10px", borderRadius: 8, fontSize: 12, opacity: moderating ? 0.6 : 1 }}>{t("admin.hide")}</button>
                        ) : (
                          <button onClick={() => moderate([p.id], "approved")} disabled={moderating} title={t("admin.approve")} style={{ background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "7px 10px", borderRadius: 8, fontSize: 12, opacity: moderating ? 0.6 : 1 }}>{t("admin.approve")}</button>
                        )}
                        {p.kind !== "boomerang" && <button onClick={() => makeCrops(p)} disabled={cropping.has(p.id)} title={t("admin.socialCrops")} style={{ background: "transparent", color: C.text, border: `1px solid ${C.line2}`, padding: "7px 10px", borderRadius: 8, fontSize: 12, opacity: cropping.has(p.id) ? 0.6 : 1 }}>{cropping.has(p.id) ? t("admin.cropping") : t("admin.cropsBtn")}</button>}
                        {!isCohost && <button onClick={() => deleteOne(p.id)} disabled={deleting} title={t("admin.deleteHelp")} aria-label={t("admin.deleteHelp")} style={{ background: "transparent", color: "#b3261e", border: "1px solid #b3261e", padding: "7px 10px", borderRadius: 8, fontSize: 12, opacity: deleting ? 0.6 : 1 }}>{t("admin.delete")}</button>}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
      </>}
    </div>
  );
}
