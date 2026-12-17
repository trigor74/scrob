// Scrob sync — playback progress: push (session start/heartbeat/complete)
// AND pull (server → Lampa.Timeline). See SYNC-ARCHITECTURE-PLAN.md §5.1/§5.2.
//
// ─── Push ───────────────────────────────────────────────────
// Ports the proven session model from the old standalone scrob.js plugin,
// against the same backend session endpoints this plugin's api.js now wraps
// (POST /history/session/start, PATCH /history/session/{key},
// POST .../complete, DELETE .../{key}).
//
// Design points carried over deliberately (see the old scrob.js, function
// onPlayerStart() onward, for the original reasoning and live-tested fixes):
// - "Watched" is decided ONLY on player destroy (real exit), never mid-
//   playback — otherwise a title reads as watched on the server while the
//   user is still actually watching (e.g. sitting through end credits).
// - A generation counter (session.gen) guards against a slow /session/start
//   response landing AFTER a newer video has already started — the stale
//   response just deletes its own orphaned server-side session instead of
//   overwriting the new one's key.
// - heartbeatInFlight coalesces rapid pause/resume into the LATEST position
//   only (network delivery order between two independent PATCH requests is
//   not guaranteed) instead of firing one PATCH per event.
// - completeSession() defers behind an in-flight heartbeat rather than racing
//   it — an out-of-order "playing" heartbeat arriving after /complete would
//   silently reopen the session on the server.
//
// ─── Pull ───────────────────────────────────────────────────
// On-demand (this file): a movie/show's own full card opening triggers
// GET /history/watch-status, written into Timeline via pullWriteTimeline().
// Bulk (continue-watching, at login/profile-switch/start) is a separate,
// later addition reusing the same pullWriteTimeline()/buildHash()/
// resolveDuration() helpers. Prefetch (§5.2.7, further below) is a third,
// wider bulk pull over the user's own configurable Favorite lists (not just
// continue-watching) - fills in Timeline for ongoing-show detection
// (continue_watch's own filter) before the user opens any card by hand.
// - LWW against the local Timeline entry's own `updated` timestamp — never
//   blindly overwrites a possibly-newer local value (§5.2.3).
// - pullWriteTimeline() writes DIRECTLY to Lampa.Storage's 'file_view' key
//   instead of calling the real Lampa.Timeline.update() (live fix
//   2026-09-19) - verified against app.min.js's own update$7(): it ALWAYS
//   fires Timeline.listener.send('update', ...) regardless of the
//   `received` flag (that flag only skips restamping `updated` and Lampa's
//   own premium-account cloud push). Third-party plugins bound to that
//   listener (lampac's own Sync/TimeCode/plugin.js, `Lampa.Timeline.listener
//   .follow('update', ...)` → POST /timecode/add) treated every one of our
//   PULLED writes as a fresh native event and echoed it straight back to
//   their own server - a prefetch batch of hundreds of items became
//   hundreds of simultaneous outbound requests, exhausting the browser's
//   connection pool (ERR_INSUFFICIENT_RESOURCES) and stalling page load.
//   Lampa.Timeline.read(true) (the "silent"/nolisten cache refresh, same
//   pattern as Lampa.Favorite.read(true) elsewhere in this file) keeps
//   Lampa's own in-memory cache current for the next real render
//   (Timeline.view(hash) reads from it directly - a freshly opened card
//   shows the right progress immediately, no extra delay) without ever
//   firing that listener. pullWriteTimeline() still refuses to touch the
//   hash of whatever is actively playing right now (§5.2.3) - the active
//   session's own local `road.updated` only refreshes every ~2min (Lampa's
//   natural cycle), not every heartbeat, so LWW alone doesn't protect it.
// - "Watched" with no real progress writes percent:100 (matching how Lampa's
//   own "Просмотрено" menu action marks a file watched, not a Favorite('viewed')
//   toggle — that's a different, whole-card status, see §5.2.4/§5.3).
//
// Deliberately NOT in this module (handled elsewhere):
// - Favorite('viewed') — the whole-card "переглянуто" status (mutually
//   exclusive with look/scheduled/continued/thrown, §5.3/Гілка 8) is a
//   completely separate mechanism, synced generically through
//   mapping.js/engine.js's own list-sync, never touching Lampa.Timeline/
//   WatchEvent at all. NOT to be confused with the manual per-episode
//   Timeline marks (season-episode__viewed clicks outside the player)
//   THIS module does handle, further below (§5.2.6, Гілка 6).
// - Grace-period undo window and a persisted offline queue — failed
//   heartbeat/complete calls are retried via this plugin's own list-sync
//   retry queue (engine.js's enqueueRetry) instead of a second, separate
//   Lampa.Storage-backed queue.

import * as api from '../api'
import { enqueueRetry } from './engine'
import { bindPlaybackUpdate } from './handler'
import { KEYS, hasSession } from '../storage'
import { detectMediaType, hasTmdbId } from './mapping'

var WATCHED_THRESHOLD_PERCENT = 90
var HEARTBEAT_THROTTLE_MS = 15000   // periodic heartbeat driven by Timeline updates
var SAME_STATE_GUARD_MS = 3000      // native pause/playing: ignore immediate repeats
var SEEK_GUARD_MS = 1500            // native seeked: ignore right after another heartbeat
// External player (SYNC-ARCHITECTURE-PLAN.md §5.1.1): Android's own result-handling
// loop fires all of a playlist's Timeline.update() calls back-to-back, same JS tick
// range - not gated by our own network calls (those go out separately, asynchronously,
// and don't feed back into this timer). This only needs to bridge the gap between
// Android-side calls themselves, which is normally single-digit milliseconds. Used
// to re-arm the timer on EACH incoming Timeline.update while a burst is landing -
// never at launch, see EXTERNAL_CONTEXT_SAFETY_MS below for why.
var EXTERNAL_CONTEXT_RESET_MS = 1000
// The ONLY timer armed at 'external' launch time (onExternalPlayerStart) - has to
// outlive the entire external viewing session (could be hours), not just a burst of
// updates. Android deliberately keeps this WebView's JS timers running while the
// external player has focus (MainActivity.kt: "suppress WebView pauseTimers while
// our external player is open"), so a short debounce here would fire mid-playback
// and silently drop every subsequent Timeline.update for that whole session - a
// confirmed bug, not hypothetical (EXTERNAL_CONTEXT_RESET_MS was wrongly reused here
// originally). Pure safety net for "the external player never returns any result at
// all" - normal exits are covered by the short reset above once updates start
// arriving, well before this ever fires.
var EXTERNAL_CONTEXT_SAFETY_MS = 6 * 60 * 60 * 1000
// Ручна позначка в Lampa (season-episode__viewed, «Просмотрено») викликає
// Timeline.update синхронно в обробнику натискання (hover:enter). Звіт
// зовнішнього плеєра приходить з Android (evaluateJavascript) без жодного
// введення в саму Lampa. Тому update, що настав у цьому вікні після
// натискання/кліку/дотику, вважається ручним, а решта - ні.
var USER_INPUT_WINDOW_MS = 1500

var running = false
var listenersBound = false
var profileListener = null // Profile change listener reference (engine.js has the same field, same reason)

// Single persistent session slot — mutated in place, never reassigned, so a
// stray closure holding a reference to `session` always sees the latest
// state (matches the original plugin's module-level `session` object).
// `session.card` falsy means "no active player session" everywhere below.
var session = {
    card: null,
    isSeries: false,
    season: null,
    episode: null,
    expectedHash: null,
    duration: 0,
    lastPercent: 0,
    lastTimeSeconds: 0,
    expectedStartPercent: 0,
    lastUpdateTime: 0,
    completed: false,
    lastReportedState: null,
    playbackErrored: false,
    heartbeatInFlight: false,
    pendingHeartbeat: null,
    key: null,
    started: false,
    destroyedBeforeStart: false,
    gen: 0
}

// Set only while completeSession() is deferred behind an in-flight
// heartbeat — module-level (not session.*) because it must still resolve
// correctly even if resetSessionState() runs before that heartbeat returns.
var pendingCompleteAfterHeartbeat = null

// External player context (§5.1.1) — deliberately separate from `session`
// above, not reused: `session.expectedHash`/`session.key`/`started` etc are
// all internal-player-specific (one fixed title, one long-lived server
// session). An external playback burst can touch MANY different episodes'
// hashes in one go (playlist auto-next, already resolved on the Android
// side - see module header) and never has a session to keep open; each
// Timeline.update is buffered as its own self-contained snapshot instead
// (pendingItems - processed as one batch once the whole burst settles,
// §5.1.1 backdating design, not fired individually as they arrive).
//
// Повторні звіти (lampa-app a8e7d70, 2026-10-05): Just+ Player тепер шле
// звіт кожні 2 хв і при кожному виході з плеєра, а не один результат при
// закритті. Кожен звіт - повний знімок сесії, тобто Timeline.update для
// КОЖНОЇ відкритої серії плейлиста. Без утримання сокета WebView спить, і
// накопичені звіти виконуються одним сплеском у хронологічному порядку.
// Тому контекст живе від 'external' до наступного 'external'/'start'/stop()
// (а не закривається після першого сплеску), у сплеску виграє ОСТАННЄ
// значення серії, а `sent` пам'ятає, що вже пішло на сервер за цей запуск -
// інакше кожен звіт давав дубль у історії (dedup сервера лише 5 хв) або
// сесію на паузі з ранньою позицією.
var externalContext = {
    active: false,
    isSeries: false,
    originalName: null,
    card: null,
    startedAt: null,     // Date.now() at 'external' launch — hard lower bound for backdated watched_at (see flushExternalBatch())
    lastFlushAt: null,   // кінець попереднього сплеску - нижня межа backdating для наступного
    lastUpdateAt: 0,     // останній update цього контексту - ознака, що сплеск ще триває
    sent: {},            // hash → {watched: true} | {time: секунди останнього надісланого прогресу}
    pendingIndex: {},    // hash → індекс у pendingItems (останнє значення серії замінює попереднє)
    pendingItems: []      // buffered {identity, percent, time, runtimeMinutes} - processed as one batch at burst-end, not fired per-event
}
var externalResetTimer = null
var lastUserInputAt = 0

function onUserInput() {
    lastUserInputAt = Date.now()
}

function recentUserInput() {
    return Date.now() - lastUserInputAt < USER_INPUT_WINDOW_MS
}

function resetExternalContext() {
    if (externalResetTimer) clearTimeout(externalResetTimer)
    externalResetTimer = null
    externalContext.active = false
    externalContext.isSeries = false
    externalContext.originalName = null
    externalContext.card = null
    externalContext.startedAt = null
    externalContext.lastFlushAt = null
    externalContext.lastUpdateAt = 0
    externalContext.sent = {}
    externalContext.pendingIndex = {}
    externalContext.pendingItems = []
}

// Сплеск звітів ще триває (останній update щойно, debounce не спрацював).
function externalBurstInProgress() {
    return externalContext.active && Date.now() - externalContext.lastUpdateAt < EXTERNAL_CONTEXT_RESET_MS
}

// Кінець одного сплеску звітів: надіслати його, але контекст лишити
// активним для наступних звітів того ж запуску плеєра. Страховочний
// таймер переозброюється - контекст сам закриється через 6 год тиші.
function flushExternalBurst() {
    flushExternalBatch()
    if (externalResetTimer) clearTimeout(externalResetTimer)
    externalResetTimer = externalContext.active ? setTimeout(flushAndResetExternalContext, EXTERNAL_CONTEXT_SAFETY_MS) : null
}

// Flush-then-reset - the only ways a burst legitimately ends: the debounce
// timer settling (no more updates arrived), the 6h safety timeout, or a real
// internal player start winning over a stale external context (§5.1.1 point
// 6). All three used to just discard via resetExternalContext() directly -
// discarding here would silently drop real, already-confirmed watched
// episodes sitting in pendingItems. NOT used by stop() (profile switch/
// logout/sync-disable) - that stays a bare discard, since firing async
// requests while credentials may be mid-swap risks sending under the wrong
// profile.
// Debounce-таймер тепер викликає flushExternalBurst() (контекст лишається
// для повторних звітів), тож тут лишились: 6-годинна тиша, новий запуск
// зовнішнього ('external') і старт вбудованого плеєра.
function flushAndResetExternalContext() {
    flushExternalBatch()
    resetExternalContext()
}

// Processes the whole buffered burst at once (§5.1.1, backdating design):
// items arrive in true chronological viewing order, so pendingItems[0] is
// the earliest. A lone watched episode (k<=1) is sent as-is (no explicit
// watched_at - a real exit is "now" regardless of the last mile of network
// latency). k>1 is a real playlist batch - split it evenly across
// [externalContext.startedAt, now] rather than guessing from each episode's
// own duration (rejected: playback speed/seeking make duration an unreliable
// clock - see live discussion 2026-09-14), which has a hard floor at the
// real player-launch time so it can never backdate into the past before
// viewing even started.
function flushExternalBatch() {
    // Reached via externalResetTimer's plain setTimeout (debounce or the 6h
    // safety net), not a Lampa listener re-evaluated against the CURRENT
    // `running` on every call - stop()'s own resetExternalContext() clears
    // that timer, but only if stop() runs to completion before it fires.
    // Checked directly here too (found live 2026-09-18: external-player
    // progress/watched marks kept reaching the server for a short window
    // after toggling sync off, mid-playlist).
    if (!running) { externalContext.pendingItems = []; externalContext.pendingIndex = {}; return }
    var items = externalContext.pendingItems
    externalContext.pendingItems = []
    externalContext.pendingIndex = {}
    if (!items || !items.length) return

    // Нижня межа backdating цього сплеску: кінець попереднього (повторні
    // звіти того ж запуску), а для першого - момент запуску плеєра.
    var lowerBound = externalContext.lastFlushAt || externalContext.startedAt
    externalContext.lastFlushAt = Date.now()

    var sent = externalContext.sent
    var watched = []
    for (var i = 0; i < items.length; i++) {
        var item = items[i]
        var prev = sent[item.hash]
        // Уже позначена переглянутою за цей запуск - повторний звіт нічого не додає.
        if (prev && prev.watched) continue
        if (item.percent >= WATCHED_THRESHOLD_PERCENT) {
            sent[item.hash] = { watched: true }
            watched.push(item)
        } else if (!prev || prev.time !== Math.round(item.time)) {
            // Прогрес лише якщо позиція змінилась. /session/start з тим самим
            // епізодом відновлює ту саму сесію (ключ детермінований), а не
            // створює нову.
            sent[item.hash] = { time: Math.round(item.time) }
            pushExternalProgressSnapshot(item.identity, item.runtimeMinutes, item.time)
        }
    }

    var k = watched.length
    if (k === 0) return

    // Captured NOW, synchronously, BEFORE the async now-playing lookup below -
    // flushAndResetExternalContext() runs resetExternalContext() (which nulls
    // externalContext.startedAt) immediately after this function returns, not
    // after getNowPlaying()'s response. Reading externalContext.startedAt
    // later, inside the async callback, would race that reset and fall back
    // to Date.now() evaluated AT RESPONSE TIME - making elapsed (below) ~0 and
    // every episode in the batch land on the same timestamp (live-tested
    // regression 2026-09-16, introduced together with the getNowPlaying
    // consolidation this same lookup is part of).
    // Для повторного звіту межа - кінець попереднього сплеску (lowerBound
    // вище), щоб нові серії не розмазувались назад по вже звітованому часу.
    var startedAt = lowerBound || Date.now()
    var now = Date.now()

    // One shared now-playing snapshot for the whole batch (live discussion
    // 2026-09-15) instead of a separate GET /history/now-playing per watched
    // episode - pushExternalWatchedMark() below matches each item against
    // this same snapshot locally (findActiveSessionKey()) rather than
    // re-resolving it itself. A lookup failure degrades to "no sessions"
    // (matches resolveActiveSession()'s own error handling elsewhere) rather
    // than dropping the whole batch.
    api.getNowPlaying(true, function (sessions) {
        sendWatchedBatch(watched, sessions, startedAt, now)
    }, function (err) {
        console.warn('ScrobTimeline', 'now-playing lookup failed for batch reconciliation, proceeding without it', err)
        sendWatchedBatch(watched, [], startedAt, now)
    })
}

function sendWatchedBatch(watched, sessions, startedAt, now) {
    var k = watched.length
    if (k === 1) {
        pushExternalWatchedMark(watched[0].identity, undefined, findActiveSessionKey(sessions, watched[0].identity))
        return
    }

    var elapsed = Math.max(0, now - startedAt)
    for (var w = 0; w < k; w++) {
        var watchedAt = startedAt + (w + 1) / k * elapsed
        pushExternalWatchedMark(watched[w].identity, watchedAt, findActiveSessionKey(sessions, watched[w].identity))
    }
}

function resetSessionState() {
    session.key = null
    session.card = null
    session.season = null
    session.episode = null
    session.expectedHash = null
    session.duration = 0
    session.lastPercent = 0
    session.lastTimeSeconds = 0
    session.expectedStartPercent = 0
    session.completed = false
    session.lastReportedState = null
    session.playbackErrored = false
    session.heartbeatInFlight = false
    session.pendingHeartbeat = null
    session.started = false
    session.destroyedBeforeStart = false
}

// ─── Identification ────────────────────────────────────────

// Direct season/episode fields on the Player 'start' event data, when the
// source already provides them (the common case).
function extractSeasonEpisode(obj) {
    if (!obj) return {}
    var season = obj.season_number || obj.season || obj.seasonNumber || obj.s
    var episode = obj.episode_number || obj.episode || obj.episodeNumber || obj.e
    return { season: season, episode: episode }
}

// Fallback when the source gives no direct season/episode fields: brute-
// force the same hash formula Lampa's own Lampa.Timeline uses internally
// (Utils.hash on [season, separator, episode, originalName]) against the
// hash Lampa already computed for this file — this only has to search,
// never guess the formula itself. Same technique the old scrob.js and the
// third-party TraktTV plugin both independently arrived at (see
// LAMPA-TRACKING-REFERENCE.md §4.1.3/§4.2.3).
// `maxSeason` (optional) narrows the season range when the caller knows the
// show's real season count - fewer tries, fewer chance collisions of Lampa's
// 32-bit hash (lampac-export.js); live tracking keeps the full range.
export function resolveSeasonEpisode(hash, originalName, maxSeason) {
    if (!hash || !originalName) return {}
    var lastSeason = maxSeason > 0 ? Math.min(maxSeason, 40) : 40
    for (var s = 1; s <= lastSeason; s++) {
        var sep = s > 10 ? ':' : ''
        for (var e = 1; e <= 1500; e++) {
            if (String(Lampa.Utils.hash([s, sep, e, originalName].join(''))) === String(hash)) {
                return { season: s, episode: e }
            }
        }
    }
    return {}
}

// Best-effort runtime guess for the /session/start payload — corrected
// later from the real file duration via heartbeat's `runtime` field
// (backend/routers/history.py update_manual_session()) once the native
// 'durationchange' event or a Timeline tick reveals it. null (not a guessed
// constant) when genuinely nothing is known yet — the server keeps its own
// runtime as null in that case too, until a real value arrives.
function resolveRuntimeMinutes(card, timeline, isSeries) {
    if (timeline && timeline.duration > 0) return Math.round(timeline.duration / 60)
    if (timeline && timeline.time > 0 && timeline.percent > 0) {
        return Math.max(1, Math.round((timeline.time / (timeline.percent / 100)) / 60))
    }
    if (card && card.runtime) return card.runtime
    if (card && card.episode_run_time && card.episode_run_time.length) return card.episode_run_time[0]
    return null
}

// ─── Pull: server → Lampa.Timeline (SYNC-ARCHITECTURE-PLAN.md §5.2) ────────

// Forward direction of resolveSeasonEpisode() above — same hash formula,
// building it from known identity instead of searching for one.
function buildHash(isSeries, originalName, season, episode) {
    if (!originalName) return null
    if (!isSeries) return Lampa.Utils.hash(originalName)
    var sep = season > 10 ? ':' : ''
    return Lampa.Utils.hash([season, sep, episode, originalName].join(''))
}

// Прив'язка запису до картки ({card: 'tv_1851', season, episode} або
// {card: 'movie_674'}) - та сама, що Lampa ставить сама через Timeline.link().
// З нею Timeline.view(hash, meta) знаходить прогрес, навіть якщо хеш не збігся
// (назва в Scrob відрізняється від original_name картки або TMDB її змінив),
// а TimeCode-плагін lampac впізнає запис без закладок. Ключ будує сама Lampa,
// щоб формат лишався однаковим; стара Lampa без Timeline.link - null, запис
// лишається лише за хешем, як раніше. tmdbId - id фільму або серіалу (не серії).
// При синхронізації з акаунтом CUB прив'язку не пишемо: тоді прогрес лежить у
// file_view_<профіль CUB>, який не входить в ISOLATED_KEYS і спільний для всіх
// профілів Scrob, - з прив'язкою lampac вивантажив би його в область того
// профілю Scrob, що активний зараз. Без неї для CUB усе як до прив'язки.
function buildLink(item) {
    if (!item.tmdbId || typeof Lampa.Timeline.link !== 'function') return null
    if (timelineStorageKey() !== 'file_view') return null
    var card = { id: item.tmdbId, source: 'tmdb' }
    if (item.isSeries) card.original_name = item.originalName
    try {
        return Lampa.Timeline.link(card, item.season, item.episode) || null
    } catch (e) {
        return null
    }
}

// Duration fallback chain for a pulled item — a manual "watched" mark can
// leave both the real playback duration AND the TMDB runtime unknown
// (§5.2.4). 0 (not a guessed constant) in that case — the real value, once
// the native player reports it, is what corrects this going forward.
function resolveDuration(item) {
    if (item.duration) return item.duration
    if (item.runtime_minutes) return item.runtime_minutes * 60
    return 0
}

// Single write path for both pull triggers (on-demand and bulk) — LWW
// against the local Timeline entry, guarded against corrupting whatever
// title is actively playing right now (§5.2.3). `item` is the normalized
// shape both callers build from their own source's response fields:
// { isSeries, originalName, season, episode, watched, percent, time,
//   duration, runtimeMinutes, updatedAt }
//
// updatedAt may come from a naive-UTC server timestamp with no offset (some
// backend serializations still omit it, e.g. /history/continue-watching's
// watched_at) - a JS Date parses an offset-less string as LOCAL time (ECMA-262
// Date Time String Format), which would skew this exact LWW comparison by the
// client's own UTC offset. Same fix the Astro dashboard already applies
// (frontend/src/pages/history.astro etc: `new Date(watched_at + 'Z')`), just
// done defensively so a string that already carries an offset isn't doubled.
function parseServerTime(str) {
    if (!str) return 0
    var s = String(str)
    var hasOffset = /Z$|[+-]\d\d:?\d\d$/.test(s)
    return new Date(hasOffset ? s : s + 'Z').getTime() || 0
}

// Storage key Lampa.Timeline itself keeps its progress data under (verified
// against app.min.js's own Timeline filename()) - only differs per-profile
// while CUB *account* sync (not lampac, a different thing entirely - see
// lists.md) is active, same distinction already established for
// Lampa.Favorite reads elsewhere in this file.
function timelineStorageKey() {
    var acc = Lampa.Account
    var usesAccountProfile = acc && acc.Permit && acc.Permit.sync && acc.Permit.account && acc.Permit.account.profile
    return 'file_view' + (usesAccountProfile ? '_' + acc.Permit.account.profile.id : '')
}

// Merges a batch of {hash, percent, time, duration, updated} writes directly
// into Lampa.Storage's timeline key, then refreshes Lampa's own in-memory
// cache silently (Lampa.Timeline.read(true) - see the module header for why
// this replaces calling the real Lampa.Timeline.update() for pulled data).
// One Storage.get/set pair for the whole batch, not one per item - matters
// for a large prefetch run (hundreds of entries) on a weak device.
// Знімок активного профілю на момент запиту: повертає перевірку, яку
// викликають у колбеку відповіді. Профіль могли перемкнути, поки запит ішов, і
// тоді прогрес попереднього профілю записався б у file_view нового (а через
// прив'язку card TimeCode-плагін lampac вивантажив би його в область нового
// профілю). Той самий захист, що prefetchGeneration для prefetch нижче.
// Ключ Timeline теж порівнюємо: при синхронізації з CUB профіль CUB могли
// перемкнути в самій Lampa без зміни профілю Scrob, і тоді відповідь
// записалася б у file_view_<новий профіль CUB>.
function profileSnapshot() {
    var profileId = Lampa.Storage.get(KEYS.ACTIVE_PROFILE_ID)
    var storageKey = timelineStorageKey()
    return function () {
        return running && String(Lampa.Storage.get(KEYS.ACTIVE_PROFILE_ID)) === String(profileId) &&
            timelineStorageKey() === storageKey
    }
}

function writeTimelineSilent(writes) {
    if (!writes || !writes.length) return
    var key = timelineStorageKey()
    var viewed = Lampa.Storage.get(key, {})
    for (var i = 0; i < writes.length; i++) {
        var w = writes[i]
        var road = viewed[w.hash]
        if (!road || typeof road !== 'object') road = { duration: 0, time: 0, percent: 0, profile: 0, updated: 0 }
        road.percent = w.percent
        road.time = Math.round(w.time)
        road.duration = Math.round(w.duration)
        road.updated = w.updated
        // Прив'язка до картки - як у Lampa.Timeline.update(): лише коли вона є,
        // наявну (поставлену самою Lampa) не прибираємо.
        if (w.link) {
            road.card = w.link.card + ''
            if (typeof w.link.season !== 'undefined') road.season = w.link.season
            if (typeof w.link.episode !== 'undefined') road.episode = w.link.episode
        }
        viewed[w.hash] = road
    }
    Lampa.Storage.set(key, viewed)
    Lampa.Timeline.read(true)
}

// `force` (§5.2.6, "Закрити") bypasses the LWW guard entirely — needed
// because Lampa's own manual uncheck already stamped `updated: Date.now()`
// locally, synchronously, before this ever runs, which would otherwise
// always look "newer" than the server and silently block the restore. When
// forced, the write itself is stamped `Date.now()` too (not `serverTime`)
// so it correctly stays "newest" for any later LWW comparison.
//
// `collector`, when given (an array), gets the computed write pushed onto it
// INSTEAD of writing to Storage immediately - lets a bulk caller (prefetch,
// continue-watching) batch its whole run into one writeTimelineSilent() call
// at the end rather than one Storage.get/set per item. Single on-demand
// callers omit it and get an immediate one-item write.
function pullWriteTimeline(item, force, collector) {
    var hash = buildHash(item.isSeries, item.originalName, item.season, item.episode)
    if (!hash) return
    if (session.card && String(hash) === String(session.expectedHash)) return // never clobber the active session

    var local = Lampa.Timeline.view(hash)
    var localTime = (local && local.updated) || 0
    var serverTime = parseServerTime(item.updatedAt)
    if (!force && localTime && serverTime <= localTime) return // local is not older — nothing to do

    var duration = resolveDuration({
        duration: item.duration,
        runtime_minutes: item.runtimeMinutes,
        media_type: item.isSeries ? 'episode' : 'movie'
    })
    var percent = item.watched ? 100 : (item.percent || 0)
    var time = item.watched ? duration : (item.time || 0)

    console.log('ScrobTimeline', 'pull write', { hash: hash, percent: percent, watched: item.watched, force: !!force })

    var write = {
        hash: hash,
        percent: percent,
        time: time,
        duration: duration,
        updated: force ? Date.now() : (serverTime || Date.now()),
        link: buildLink(item)
    }
    if (collector) collector.push(write)
    else writeTimelineSilent([write])
}

// ─── Player lifecycle ──────────────────────────────────────

function onPlayerStart(data) {
    if (!running) return

    // Guard against a stale external-player context outliving a real internal
    // session that starts AND finishes inside the debounce window (§5.1.1,
    // point 6) - unconditional, every internal start wins over any pending
    // external context regardless of its own state. Flush first (not a bare
    // reset) - any already-confirmed watched episodes buffered in
    // pendingItems are real and must not be silently dropped just because
    // the internal player happened to start before the debounce window closed.
    flushAndResetExternalContext()

    var card = (data && data.card) ||
        (Lampa.Activity.active() && (Lampa.Activity.active().card_data || Lampa.Activity.active().card || Lampa.Activity.active().movie))
    if (!card) {
        console.warn('ScrobTimeline', 'player start: no card found, skipping', data)
        return
    }

    var se = extractSeasonEpisode(data)
    var timeline = data && data.timeline
    var hash = timeline && timeline.hash

    if (hash && (!se.season || !se.episode)) {
        var origName = card.original_name || card.original_title || card.title || card.name
        if (origName) se = resolveSeasonEpisode(hash, origName)
    }

    var isSeries = !!(card.number_of_seasons || card.first_air_date || card.type === 'tv' || (se && se.season > 0))

    var gen = (session.gen || 0) + 1
    resetSessionState()
    session.gen = gen
    session.card = card
    session.isSeries = isSeries
    session.season = isSeries ? (se.season || 1) : null
    session.episode = isSeries ? (se.episode || 1) : null
    session.expectedHash = hash || null
    session.duration = (timeline && timeline.duration) || 0
    session.lastPercent = (timeline && timeline.percent) || 0
    session.expectedStartPercent = (timeline && timeline.percent) || 0
    session.lastUpdateTime = Date.now()

    console.log('ScrobTimeline', 'player start', {
        id: card.id, isSeries: isSeries, season: session.season, episode: session.episode,
        title: card.title || card.name, hash: session.expectedHash, gen: session.gen
    })

    startScrobSession()
}

// External player (§5.1.1) — Lampa fires 'external', not 'start', when the
// video is handed off to an outside app (Just+/MX Player and similar on
// Android; confirmed cross-platform - same event on iOS/macOS/webOS too,
// see app.min.js's Player module). No session.card gets set here on
// purpose: there is no long-lived internal session to track, just identity
// context for whatever Timeline.update() calls come back later (real
// device/duration verified only for Android - see §5.1.1 for the source
// references this was confirmed against).
function onExternalPlayerStart(data) {
    if (!running) return

    // Flush first (not a bare reset) - mirrors the same guard onPlayerStart()
    // already has above. If 'external' fires again before the previous
    // context's debounce/safety timer settled (re-entering the external
    // player, picking a different title while one was still pending, etc.),
    // overwriting externalContext's fields directly would silently drop any
    // already-confirmed watched episodes still sitting in pendingItems.
    flushAndResetExternalContext()

    var card = (data && data.card) ||
        (Lampa.Activity.active() && (Lampa.Activity.active().card_data || Lampa.Activity.active().card || Lampa.Activity.active().movie))
    if (!card) {
        console.warn('ScrobTimeline', 'external player start: no card found, skipping', data)
        return
    }

    var se = extractSeasonEpisode(data)
    var isSeries = !!(card.number_of_seasons || card.first_air_date || card.type === 'tv' || (se && se.season > 0))
    var originalName = card.original_name || card.original_title || card.title || card.name

    externalContext.active = true
    externalContext.isSeries = isSeries
    externalContext.originalName = originalName || null
    externalContext.card = card
    externalContext.startedAt = Date.now()
    externalContext.lastFlushAt = null
    externalContext.sent = {}
    externalContext.pendingIndex = {}
    externalContext.pendingItems = []
    if (externalResetTimer) clearTimeout(externalResetTimer)
    externalResetTimer = setTimeout(flushAndResetExternalContext, EXTERNAL_CONTEXT_SAFETY_MS)

    console.log('ScrobTimeline', 'external player start', {
        id: card.id, isSeries: isSeries, title: originalName
    })
}

function onTimelineUpdate(e) {
    if (!running) return
    if (!e || !e.data) return
    if (!session.card) {
        // No internal player session — either an external-player result
        // (§5.1.1, handled below) or a manual click elsewhere with no
        // active player of any kind (§5.2.6: season-episode__viewed checkbox
        // or "Просмотрено" outside the player).
        // Ручна позначка - лише та, що настала одразу після введення в Lampa
        // (див. USER_INPUT_WINDOW_MS): так клік не сприймається як звіт плеєра,
        // поки контекст зовнішнього плеєра ще активний, а звіт плеєра (і
        // будь-який інший update без введення) - як ручний клік.
        // Посеред сплеску звітів натискання не рахується: накопичені звіти
        // виконуються одразу після повернення в Lampa, коли користувач уже
        // може тиснути кнопки.
        if (externalBurstInProgress()) handleExternalTimelineUpdate(e)
        else if (recentUserInput()) handleManualTimelineUpdate(e)
        else if (externalContext.active) handleExternalTimelineUpdate(e)
        else console.log('ScrobTimeline', 'timeline update without player or user input, ignored', e.data.hash)
        return
    }

    var origName = session.card.original_name || session.card.original_title || session.card.title || session.card.name
    var isSeries = !!(session.card.original_name || session.season || session.episode)

    if (isSeries) {
        if (session.expectedHash) {
            if (e.data.hash !== session.expectedHash) return
        } else {
            var se = resolveSeasonEpisode(e.data.hash, origName)
            if (!se.season || !se.episode || se.season !== session.season || se.episode !== session.episode) return
        }
    } else {
        var expectedHash = Lampa.Utils.hash(session.card.original_title || session.card.title)
        if (String(expectedHash) !== String(e.data.hash)) return
    }

    var road = e.data.road || {}
    var percent = parseFloat(road.percent || 0)
    var time = parseFloat(road.time || 0)
    if (road.duration && !session.duration) session.duration = road.duration

    session.lastPercent = percent
    session.lastTimeSeconds = time

    if (!session.started || !session.key || session.completed) return

    // Threshold is deliberately NOT checked here — see module header.
    if (Date.now() - session.lastUpdateTime > HEARTBEAT_THROTTLE_MS && !session.playbackErrored) {
        sendSessionHeartbeat(time, 'playing')
    }
}

// Resolves a Timeline.update() hash against the identity captured at
// 'external' launch (§5.1.1, points 1-2) — season/episode search for a
// show (the hash can belong to ANY episode of it, not just the one that
// started the playlist), or a direct hash check for a movie. null when the
// hash doesn't belong to this context's title at all.
function resolveExternalIdentity(hash) {
    var card = externalContext.card
    if (!hasTmdbId(card)) return null
    if (externalContext.isSeries) {
        var se = resolveSeasonEpisode(hash, externalContext.originalName)
        if (!se.season || !se.episode) return null
        return { isSeries: true, seriesTmdbId: card.id, season: se.season, episode: se.episode }
    }
    var expectedHash = Lampa.Utils.hash(card.original_title || card.title)
    if (String(expectedHash) !== String(hash)) return null
    return { isSeries: false, tmdbId: card.id }
}

// External player (§5.1.1) — no session.card, so onTimelineUpdate() routes
// here instead of the internal-player branch above. Each call is a
// self-contained snapshot (no start→heartbeat→destroy lifecycle - there is
// no 'destroy'-equivalent for an external player at all).
// Buffers into externalContext.pendingItems instead of firing immediately -
// how many items belong to this burst (and thus whether any backdating is
// even needed) is only knowable once it settles (§5.1.1, live discussion
// 2026-09-14). Actual network calls happen in flushExternalBatch(), once,
// when the debounce window below finally closes.
// Серія може трапитись у сплеску кілька разів (накопичені звіти Just+) -
// виграє ОСТАННЄ значення, на місці першої появи (порядок перегляду для
// backdating). Раніше вигравало перше: рання часткова позиція.
function handleExternalTimelineUpdate(e) {
    var hash = e.data.hash
    if (!hash) return

    var identity = resolveExternalIdentity(hash)
    if (!identity) return // some other title's Timeline tick, not this context's

    externalContext.lastUpdateAt = Date.now()
    // Still mid-burst (or a fresh one) — extend the debounce window (point 4).
    // Кінець сплеску лише надсилає його - контекст лишається для наступних звітів.
    if (externalResetTimer) clearTimeout(externalResetTimer)
    externalResetTimer = setTimeout(flushExternalBurst, EXTERNAL_CONTEXT_RESET_MS)

    var road = e.data.road || {}
    var percent = parseFloat(road.percent || 0)
    var time = parseFloat(road.time || 0)
    var duration = parseFloat(road.duration || 0)

    console.log('ScrobTimeline', 'external timeline update', { hash: hash, percent: percent, time: time, duration: duration, identity: identity })

    if (percent < 1.5) return // nothing meaningful watched, same threshold as onPlayerDestroy()

    var item = {
        hash: hash,
        identity: identity,
        percent: percent,
        time: time,
        runtimeMinutes: duration > 0 ? Math.round(duration / 60) : null
    }
    var index = externalContext.pendingIndex[hash]
    if (index !== undefined) {
        externalContext.pendingItems[index] = item
    } else {
        externalContext.pendingIndex[hash] = externalContext.pendingItems.length
        externalContext.pendingItems.push(item)
    }
}

// Fully watched (§5.1.1, point 5) — one lightweight POST /history instead of
// a full start→update→complete cycle. Deliberately doesn't carry runtime
// (WatchEventCreate has no such field) - accepted tradeoff for the common
// "batch of finished playlist episodes" case, see §5.1.1 point 5.
//
// Bug found live 2026-09-13 (same class as §5.2.6's manual-mark session-
// reconcile fix): a title partially watched externally earlier (exited at
// e.g. 30%, §5.1.1 point 3's full start→update cycle - a real, still-open
// PlaybackSession left paused server-side) and then finished in a LATER
// external-player viewing landed here with a bare POST /history - creating
// a completed WatchEvent while leaving that first session dangling in
// "paused" forever (in_progress AND watched at once). A found session's
// PlaybackSession+PlaybackProgress must be cleared, exactly like a real exit
// would - only fall back to the plain POST when no session is open for this
// title at all.
// `watchedAt` optional (Date/timestamp) - set by flushExternalBatch() when
// this episode was part of a real multi-episode batch (backdated, evenly
// spread from player-launch time); omitted for a lone watched episode
// (server stamps "now", same as before this batch-backdating design).
//
// Live discussion 2026-09-15: this used to call completeSession() on a found
// session, but that endpoint always stamps its own "now" server-side with no
// override accepted - exactly the case that made the reconciled episode of a
// batch land with the WRONG (latest, not backdated) watched_at and sort out
// of order (live-tested bug, episode 401 of show 122612). Fixed client-side,
// no backend change: deleteSession() ALREADY clears both PlaybackSession and
// PlaybackProgress for this title (backend/routers/history.py
// stop_manual_session() - verified against source), and addHistoryEvent()
// (POST /history) ALREADY does everything completeSession() did (WatchEvent
// creation, rewatch bookkeeping, external-tracker push) plus honors
// `watchedAt` and additionally emits watch_event.created (completeSession()
// doesn't). So: delete the stale session/progress first, THEN send the plain
// mark with the correct watchedAt - same net server state, two existing,
// unmodified endpoints, strictly sequential (delete before post, not
// parallel) so the stale progress is never left behind. A delete failure
// (including 404 - already gone) is NOT fatal to this: the history write is
// what actually matters, so it proceeds regardless of how the delete went.
// `sessionKey` is pre-resolved by the caller (sendWatchedBatch(), against
// the one shared getNowPlaying() snapshot taken for the whole batch - see
// flushExternalBatch()) rather than looked up here per-call.
function pushExternalWatchedMark(identity, watchedAt, sessionKey) {
    var tmdbId = identity.isSeries ? identity.seriesTmdbId : identity.tmdbId
    var mediaType = identity.isSeries ? 'episode' : 'movie'
    var episode = identity.isSeries
        ? { seriesTmdbId: identity.seriesTmdbId, season: identity.season, episode: identity.episode }
        : null

    if (!sessionKey) { sendPlainExternalWatchedMark(tmdbId, mediaType, episode, identity, watchedAt); return }
    api.deleteSession(sessionKey, function () {
        console.log('ScrobTimeline', 'external watched mark: discarded stale active session', sessionKey)
        sendPlainExternalWatchedMark(tmdbId, mediaType, episode, identity, watchedAt)
    }, function (err, status) {
        if (status === 404) {
            console.log('ScrobTimeline', 'external watched mark: session already gone (404)', sessionKey)
        } else {
            console.warn('ScrobTimeline', 'external watched mark: failed to discard stale session, queued for retry', err)
            enqueueRetry({
                type: 'custom',
                run: function (done, fail) {
                    api.deleteSession(sessionKey, done, function (e2, s2) {
                        if (s2 === 404) { done(); return }
                        fail()
                    })
                }
            })
        }
        // The stale session/progress cleanup is best-effort - the history
        // write below is what actually matters and must go out either way.
        sendPlainExternalWatchedMark(tmdbId, mediaType, episode, identity, watchedAt)
    })
}

function sendPlainExternalWatchedMark(tmdbId, mediaType, episode, identity, watchedAt) {
    api.addHistoryEvent(tmdbId, mediaType, true, episode, watchedAt, function () {
        console.log('ScrobTimeline', 'external watched mark sent', identity, watchedAt ? ('watchedAt=' + new Date(watchedAt).toISOString()) : '')
    }, function (err, status) {
        // 409 (upstream dedup, #390) means a WatchEvent already exists for
        // this title within the server's dedup window - the mark IS recorded,
        // not lost. Treat like success, not a failure to retry (retrying would
        // just keep getting the same 409 and end in a false "sync lost" noty).
        if (status === 409) {
            console.log('ScrobTimeline', 'external watched mark already recorded (409 dedup)', identity)
            return
        }
        console.warn('ScrobTimeline', 'failed to send external watched mark, queued for retry', err)
        enqueueRetry({
            type: 'custom',
            run: function (done, fail) {
                api.addHistoryEvent(tmdbId, mediaType, true, episode, watchedAt, done, function (e2, s2) {
                    if (s2 === 409) { done(); return }
                    fail()
                })
            }
        })
    })
}

// Exited mid-episode via the external player (1.5%-90%, §5.1.1 point 3) —
// full start→(pause heartbeat, or delete if it somehow lands under 1.5%
// after all) cycle, same thresholds as onPlayerDestroy(), so a resumable
// PlaybackProgress bookmark is preserved exactly like a real internal exit.
function pushExternalProgressSnapshot(identity, runtimeMinutes, timeSeconds) {
    var payload = {
        tmdb_id: identity.isSeries ? null : identity.tmdbId,
        media_type: identity.isSeries ? 'episode' : 'movie',
        title: externalContext.card && (externalContext.card.title || externalContext.card.name) || 'Unknown',
        runtime: runtimeMinutes,
        reset: false
    }
    if (identity.isSeries) {
        payload.show_tmdb_id = identity.seriesTmdbId
        payload.season_number = identity.season
        payload.episode_number = identity.episode
    }

    api.startSession(payload, function (res) {
        if (!res || !res.session_key) {
            console.warn('ScrobTimeline', 'external session/start response had no session_key', res)
            return
        }
        var key = res.session_key
        api.updateSession(key, { progress_seconds: Math.round(timeSeconds), state: 'paused' }, function () {
            console.log('ScrobTimeline', 'external progress snapshot sent', key)
        }, function (err) {
            console.warn('ScrobTimeline', 'failed to send external progress, queued for retry', err)
            enqueueRetry({
                type: 'custom',
                run: function (done, fail) {
                    api.updateSession(key, { progress_seconds: Math.round(timeSeconds), state: 'paused' }, done, fail)
                }
            })
        })
    }, function (err) {
        console.warn('ScrobTimeline', 'external session/start request failed', err)
    })
}

// ─── Manual marks outside the player (§5.2.6) ──────────────
// Episodes only — a movie has no comparable per-item checkbox UI (its only
// manual action is "Скинути прогрес перегляду", a different, unanalyzed
// action outside this scope). Fires when Lampa.Timeline.listener('update')
// lands with no internal session (session.card) AND no external-player
// context active — the only remaining source is a real local click on
// season-episode__viewed (or "Просмотрено" on a file).

// Resolves the clicked hash against whatever full-card screen is currently
// open — same resolveSeasonEpisode() search onPlayerStart()/onExternalPlayerStart()
// already use, just without a session/externalContext to anchor identity to.
function resolveManualIdentity(hash) {
    var active = Lampa.Activity.active()
    if (!active) return null
    var card = active.card_data || active.card || active.movie
    if (!hasTmdbId(card)) return null
    var isSeries = !!(card.number_of_seasons || card.first_air_date || card.type === 'tv')
    if (!isSeries) return null // movies out of scope, see module header above

    var originalName = card.original_name || card.original_title || card.title || card.name
    var se = resolveSeasonEpisode(hash, originalName)
    if (!se.season || !se.episode) return null
    return { seriesTmdbId: card.id, season: se.season, episode: se.episode }
}

function handleManualTimelineUpdate(e) {
    var hash = e.data.hash
    if (!hash) return
    var identity = resolveManualIdentity(hash)
    if (!identity) return // not this screen's episode, or a movie — nothing to do

    var road = e.data.road || {}
    var percent = parseFloat(road.percent || 0)

    if (percent >= WATCHED_THRESHOLD_PERCENT) pushManualWatchedMark(identity)
    else handleManualUnmark(identity)
}

// `identity` is either the episode shape ({seriesTmdbId, season, episode},
// §5.2.6 manual marks — `isSeries` absent there entirely, movies are out of
// scope for that flow) or the external-player shape ({isSeries, tmdbId} for
// a movie / {isSeries, seriesTmdbId, season, episode} for an episode, §5.1.1)
// — `isSeries === false` is checked explicitly (not falsy) so the absent-
// field manual-mark identity still always falls into the episode branch.
function sessionMatchesIdentity(sessionEntry, identity) {
    var media = sessionEntry.media || {}
    return identity.isSeries === false
        ? media.type === 'movie' && String(media.tmdb_id) === String(identity.tmdbId)
        : media.type === 'episode' && String(media.show_tmdb_id) === String(identity.seriesTmdbId) &&
            String(media.season_number) === String(identity.season) && String(media.episode_number) === String(identity.episode)
}

// Finds a still-active PlaybackSession for this exact title, if any
// (GET /history/now-playing, include_hidden — a reconciliation lookup for
// one specific title, not the homepage's own dropped-aware display list).
// Bug found by live test 2026-09-13: a session left paused server-side
// (e.g. the player was never properly exited) is invisible to §5.2.6's
// WatchEvent-only item-events check — POST /history alone (mark) leaves it
// dangling ("watched" in history AND still "in progress" in now-playing),
// and unchecking has nothing to reconcile against at all if no WatchEvent
// ever existed. Callback receives the session_key, or null when none found.
function resolveActiveSession(identity, callback) {
    api.getNowPlaying(true, function (sessions) {
        callback(findActiveSessionKey(sessions, identity))
    }, function (err) {
        console.warn('ScrobTimeline', 'now-playing lookup failed', err)
        callback(null)
    })
}

// Same matching, against an already-fetched snapshot — used by
// sendWatchedBatch() so a whole external-player batch shares ONE
// getNowPlaying() call instead of one per item (see flushExternalBatch()).
function findActiveSessionKey(sessions, identity) {
    for (var i = 0; i < sessions.length; i++) {
        if (sessionMatchesIdentity(sessions[i], identity)) return sessions[i].session_key
    }
    return null
}

// "Positive" direction. When a PlaybackSession is still active for this
// episode, complete THAT (POST /history/session/{key}/complete) instead —
// it creates the same completed WatchEvent AND atomically clears both
// PlaybackSession and PlaybackProgress in one server-side transaction,
// exactly like a real player exit would (§5.1). Only when no session is
// active does this fall back to the simple, session-less POST /history.
function pushManualWatchedMark(identity) {
    resolveActiveSession(identity, function (sessionKey) {
        if (!sessionKey) { sendPlainManualWatchedMark(identity); return }
        api.completeSession(sessionKey, function () {
            console.log('ScrobTimeline', 'manual watched mark: completed active session', sessionKey)
        }, function (err, status) {
            if (status === 404) {
                // Session was already gone server-side (closed elsewhere) by the
                // time this landed - the user still explicitly asked to mark it
                // watched, so that intent has to go through some other way now.
                console.log('ScrobTimeline', 'manual watched mark: session already gone (404), falling back to plain mark', sessionKey)
                sendPlainManualWatchedMark(identity)
                return
            }
            console.warn('ScrobTimeline', 'manual watched mark: completeSession failed, queued for retry', err)
            enqueueRetry({
                type: 'custom',
                run: function (done, fail) {
                    api.completeSession(sessionKey, done, function (e2, s2) {
                        if (s2 === 404) { done(); sendPlainManualWatchedMark(identity); return }
                        fail()
                    })
                }
            })
        })
    })
}

function sendPlainManualWatchedMark(identity) {
    var episode = { seriesTmdbId: identity.seriesTmdbId, season: identity.season, episode: identity.episode }
    api.addHistoryEvent(identity.seriesTmdbId, 'episode', true, episode, null, function () {
        console.log('ScrobTimeline', 'manual watched mark sent', identity)
    }, function (err, status) {
        // 409 dedup (upstream #390) - already recorded, not a real failure.
        if (status === 409) {
            console.log('ScrobTimeline', 'manual watched mark already recorded (409 dedup)', identity)
            return
        }
        console.warn('ScrobTimeline', 'failed to send manual watched mark, queued for retry', err)
        enqueueRetry({
            type: 'custom',
            run: function (done, fail) {
                api.addHistoryEvent(identity.seriesTmdbId, 'episode', true, episode, null, done, function (e2, s2) {
                    if (s2 === 409) { done(); return }
                    fail()
                })
            }
        })
    })
}

// Full (not relative) date for the "Видалити перегляд" menu label.
function formatManualDate(isoString) {
    var time = parseServerTime(isoString)
    if (!time) return ''
    var d = new Date(time)
    function pad(n) { return n < 10 ? '0' + n : '' + n }
    return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + '.' + d.getFullYear()
}

// "Unmark" direction — never deletes anything silently (see §5.2.6 module
// notes). Lampa already unchecked the box locally by the time this runs, so
// the first step is always a real lookup of what the server actually knows
// about this episode.
//
// Independent of the WatchEvent menu below: an active PlaybackSession
// (a title left paused/playing server-side, e.g. never properly exited) has
// no WatchEvent at all, so it would never surface through item-events - but
// "unwatched" still has to mean "not in progress either" (bug found by live
// test 2026-09-13). discardActiveSession() reconciles that unconditionally,
// in parallel with the WatchEvent lookup, not gated by its result.
function discardActiveSession(identity) {
    resolveActiveSession(identity, function (sessionKey) {
        if (!sessionKey) return
        api.deleteSession(sessionKey, function () {
            console.log('ScrobTimeline', 'manual unmark: discarded active session', sessionKey)
        }, function (err) {
            console.warn('ScrobTimeline', 'manual unmark: failed to discard session, queued for retry', err)
            enqueueRetry({
                type: 'custom',
                run: function (done, fail) {
                    api.deleteSession(sessionKey, done, fail)
                }
            })
        })
    })
}

function handleManualUnmark(identity) {
    discardActiveSession(identity)

    Lampa.Loading.start(function () {
        Lampa.Loading.stop()
    })
    api.getItemEvents({
        mediaType: 'episode',
        seriesTmdbId: identity.seriesTmdbId,
        season: identity.season,
        episode: identity.episode
    }, function (res) {
        Lampa.Loading.stop()
        var events = (res && res.events) || []
        // Server has nothing for this episode at all — nothing to reconcile,
        // the local uncheck already matches the server's (empty) state.
        if (!events.length) return
        showUnmarkMenu(identity, events, res.media_id)
    }, function (err) {
        Lampa.Loading.stop()
        console.warn('ScrobTimeline', 'item-events request failed', err)
    })
}

// Re-runs the on-demand pull (§5.2.5) for exactly this episode's hash, with
// `force: true` — restores whatever the server actually has (100%, 31%, or
// nothing) instead of guessing, and bypasses the LWW guard that Lampa's own
// synchronous local uncheck would otherwise trip (see pullWriteTimeline()).
function restoreTimelineFromServer(identity) {
    var sameProfile = profileSnapshot()
    api.getWatchStatus(identity.seriesTmdbId, 'tv', function (items) {
        if (!sameProfile()) return
        for (var i = 0; i < items.length; i++) {
            var item = items[i]
            if (item.media_type === 'episode' && item.season_number === identity.season && item.episode_number === identity.episode) {
                applyWatchStatusItem(item, true)
                return
            }
        }
        // Nothing server-side for this episode — Lampa's own local uncheck
        // (0%/unwatched) already matches that; nothing to force.
    }, function (err) {
        console.warn('ScrobTimeline', 'restore after "close" failed', err)
    })
}

// Four-item menu, exact order per §5.2.6. `resolved` guards onBack against
// re-running "Закрити"'s restore after items 2-4 already took a real,
// server-affecting action — Lampa.Select.show's onBack firing behavior
// after a plain onSelect isn't confirmed one way or the other, so this
// guard is needed regardless. "Закрити" itself is NOT guarded by it (its
// own restore is idempotent — a redundant second run is harmless).
//
// `enabled` + Controller.toggle(enabled) in every branch (found missing by
// live test 2026-09-13 — real app.min.js's own Select.show() call sites,
// e.g. player quality/flow menus, always do this): selecting an item only
// hides the select box (bind$7()'s goclose(), app.min.js:12848) - it does
// NOT detach Controller's 'select' group (toggle$c(), app.min.js:12917),
// which stays bound (back/left → close$a) until something explicitly
// switches the Controller elsewhere. Without this, the box is invisible but
// still "focused" - the user sees a dead/phantom screen, and every further
// back-press still reaches close$a() → onBack() → another restore call.
function showUnmarkMenu(identity, events, mediaId) {
    var resolved = false
    var enabled = Lampa.Controller.enabled().name
    var removeDate = formatManualDate(events[0].watched_at)
    var items = [
        { title: Lampa.Lang.translate('scrob_unmark_close'), action: 'close' },
        { title: Lampa.Lang.translate('scrob_unmark_remove_event') + (removeDate ? ' (' + removeDate + ')' : ''), action: 'remove_event' },
        { title: Lampa.Lang.translate('scrob_unmark_rewatch'), action: 'rewatch' }
    ]
    if (events.length > 1) {
        items.push({ title: Lampa.Lang.translate('scrob_unmark_delete_all') + ' (' + events.length + ')', action: 'delete_all' })
    }

    Lampa.Select.show({
        title: Lampa.Lang.translate('scrob_unmark_menu_title'),
        items: items,
        onSelect: function (item) {
            if (item.action === 'close') {
                restoreTimelineFromServer(identity)
                Lampa.Controller.toggle(enabled)
                return
            }
            resolved = true
            if (item.action === 'remove_event') {
                api.removeHistoryEvent(events[0].id, function () {
                    console.log('ScrobTimeline', 'manual unmark: removed event', events[0].id)
                }, function (err) {
                    console.warn('ScrobTimeline', 'manual unmark: remove event failed', err)
                })
            } else if (item.action === 'rewatch') {
                api.startRewatch(identity.seriesTmdbId, identity.season, identity.episode, function () {
                    console.log('ScrobTimeline', 'manual unmark: rewatch started', identity)
                }, function (err) {
                    console.warn('ScrobTimeline', 'manual unmark: rewatch start failed', err)
                })
            } else if (item.action === 'delete_all') {
                api.deleteHistoryItem(mediaId, 'episode', function () {
                    console.log('ScrobTimeline', 'manual unmark: deleted all history', mediaId)
                }, function (err) {
                    console.warn('ScrobTimeline', 'manual unmark: delete all failed', err)
                })
            }
            Lampa.Controller.toggle(enabled)
        },
        onBack: function () {
            if (!resolved) restoreTimelineFromServer(identity)
            Lampa.Controller.toggle(enabled)
        }
    })
}

function onPlayerDestroy() {
    if (!running) return
    if (!session.card) return
    if (!hasSession()) { resetSessionState(); return }

    if (!session.key) {
        // /session/start hasn't resolved yet — startScrobSession()'s own
        // response handler will discard the session once it arrives.
        session.destroyedBeforeStart = true
        return
    }
    if (session.completed) {
        resetSessionState()
        return
    }

    console.log('ScrobTimeline', 'player destroy, final percent: ' + session.lastPercent + '%')

    if (session.lastPercent >= WATCHED_THRESHOLD_PERCENT) {
        completeScrobSession()
        resetSessionState()
    } else if (session.lastPercent < 1.5) {
        console.log('ScrobTimeline', 'exited early (<1.5%), deleting session', session.key)
        api.deleteSession(session.key, function () {}, function (err) {
            console.warn('ScrobTimeline', 'failed to delete session', err)
        })
        resetSessionState()
    } else {
        sendSessionHeartbeat(session.lastTimeSeconds, 'paused', function () {
            resetSessionState()
        })
    }
}

// ─── Native <video> events — immediate reaction, not waiting for the next
// rare Timeline update (same technique used by the old scrob.js and the
// third-party TraktTV plugin, LAMPA-TRACKING-REFERENCE.md §4.1.1/§4.2.1).

function onNativeVideoStateChange(e, state) {
    if (!running) return
    if (!session.card || !session.key || session.completed) return
    var target = e && e.target
    if (!target || target.tagName !== 'VIDEO') return

    var sameStateRecently = session.lastReportedState === state && (Date.now() - session.lastUpdateTime < SAME_STATE_GUARD_MS)
    if (sameStateRecently) return

    var currentTime = typeof target.currentTime === 'number' ? target.currentTime : session.lastTimeSeconds
    // A resumed position hasn't caught up to Lampa's own expected resume point
    // yet — a bare 0 here would otherwise erase the already-saved progress.
    if (currentTime === 0 && session.expectedStartPercent > 1.5) return

    session.lastTimeSeconds = currentTime
    session.lastReportedState = state
    trackNativePositionAndHeartbeat(currentTime, state)
}

function trackNativePositionAndHeartbeat(currentTime, state) {
    if (session.duration > 0) session.lastPercent = currentTime / session.duration * 100
    sendSessionHeartbeat(currentTime, state)
}

function onNativeVideoPause(e) { onNativeVideoStateChange(e, 'paused') }
function onNativeVideoPlaying(e) { session.playbackErrored = false; onNativeVideoStateChange(e, 'playing') }

function onNativeVideoSeeked(e) {
    if (!running) return
    if (!session.card || !session.key || session.completed) return
    if (Date.now() - session.lastUpdateTime < SEEK_GUARD_MS) return
    var target = e && e.target
    if (!target || target.tagName !== 'VIDEO' || typeof target.currentTime !== 'number') return
    var currentTime = target.currentTime
    if (currentTime === 0 && session.expectedStartPercent > 1.5) return
    var state = target.paused ? 'paused' : 'playing'
    session.lastTimeSeconds = currentTime
    session.lastReportedState = state
    trackNativePositionAndHeartbeat(currentTime, state)
}

function onNativeVideoError(e) {
    if (!running) return
    var target = e && e.target
    if (!target || target.tagName !== 'VIDEO') return
    if (!session.card || !session.key || session.completed) return
    session.playbackErrored = true
    onNativeVideoStateChange(e, 'paused')
}

function onNativeVideoDurationChange(e) {
    if (!running) return
    var target = e && e.target
    if (!target || target.tagName !== 'VIDEO') return
    if (!session.card || !session.key || session.completed) return
    if (session.duration > 0) return
    var duration = target.duration
    if (!duration || !isFinite(duration) || duration <= 0) return
    session.duration = duration
    var currentTime = typeof target.currentTime === 'number' ? target.currentTime : session.lastTimeSeconds
    trackNativePositionAndHeartbeat(currentTime, target.paused ? 'paused' : 'playing')
}

// ─── Server calls ──────────────────────────────────────────

function startScrobSession() {
    if (!hasTmdbId(session.card)) {
        console.log('ScrobTimeline', 'card has no TMDB id, session not started', session.card.id)
        resetSessionState() // як і після відмови сервера
        return
    }
    var startGen = session.gen
    var isSeries = session.isSeries
    var runtimeMinutes = resolveRuntimeMinutes(
        session.card,
        { duration: session.duration, time: session.lastTimeSeconds, percent: session.lastPercent },
        isSeries
    )

    var payload = {
        tmdb_id: isSeries ? null : session.card.id,
        media_type: isSeries ? 'episode' : 'movie',
        title: session.card.title || session.card.name || 'Unknown',
        runtime: runtimeMinutes,
        reset: false
    }
    if (isSeries) {
        payload.show_tmdb_id = session.card.id
        payload.season_number = session.season
        payload.episode_number = session.episode
    }

    console.log('ScrobTimeline', 'sending session start', payload)

    api.startSession(payload, function (res) {
        if (session.gen !== startGen) {
            // A newer video already started while this was in flight — this
            // response belongs to nobody now, just clean up its orphan.
            console.log('ScrobTimeline', 'stale session/start response (gen mismatch), discarding', res)
            if (res && res.session_key) api.deleteSession(res.session_key, function () {}, function () {})
            return
        }
        if (!res || !res.session_key) {
            console.warn('ScrobTimeline', 'session/start response had no session_key', res)
            return
        }
        if (session.destroyedBeforeStart) {
            console.log('ScrobTimeline', 'player destroyed before session_key arrived, discarding', res.session_key)
            api.deleteSession(res.session_key, function () {}, function () {})
            resetSessionState()
            return
        }
        session.key = res.session_key
        session.started = true
        console.log('ScrobTimeline', 'session started, key: ' + session.key)
    }, function (err) {
        console.warn('ScrobTimeline', 'session/start request failed', err)
        if (session.gen === startGen) resetSessionState()
    })
}

// Called ONLY from onPlayerDestroy (a real exit) — see module header.
function completeScrobSession() {
    if (!session.key || session.completed) return
    session.completed = true
    var key = session.key

    if (session.heartbeatInFlight) {
        pendingCompleteAfterHeartbeat = key
        return
    }
    fireCompleteRequest(key)
}

function fireCompleteRequest(key) {
    console.log('ScrobTimeline', 'completing session', key)
    api.completeSession(key, function () {
        console.log('ScrobTimeline', 'session completed successfully', key)
    }, function (err, status) {
        // The server's own background auto-completer (90%+, independent of
        // this client) may have already completed & removed the session.
        if (status === 404) {
            console.log('ScrobTimeline', 'session already completed server-side (404)', key)
            return
        }
        console.warn('ScrobTimeline', 'failed to complete session, queued for retry', err)
        enqueueRetry({
            type: 'custom',
            run: function (done, fail) {
                api.completeSession(key, done, function (e2, s2) {
                    if (s2 === 404) { done(); return }
                    fail()
                })
            }
        })
    })
}

function sendSessionHeartbeat(timeSeconds, state, callback) {
    if (!session.key) return

    // Strict in-order delivery: two independent parallel PATCH requests are
    // not guaranteed to arrive in the order they were sent (long buffering
    // often makes the player emit pause/playing back-to-back). Coalesce into
    // the LATEST known position/state instead of firing one per event.
    if (session.heartbeatInFlight) {
        session.pendingHeartbeat = { timeSeconds: timeSeconds, state: state, callback: callback, sessionKey: session.key }
        return
    }
    session.heartbeatInFlight = true
    session.lastUpdateTime = Date.now()
    session.lastReportedState = state || 'playing'

    var key = session.key
    var payload = { progress_seconds: Math.round(timeSeconds), state: state || 'playing' }
    // The real file duration, once known — corrects the server-side percent
    // calculation away from whatever guess was sent at session start.
    if (session.duration > 0) payload.runtime = Math.round(session.duration / 60)

    function afterSettled() {
        session.heartbeatInFlight = false
        var pending = session.pendingHeartbeat
        session.pendingHeartbeat = null

        // A /complete deferred because THIS heartbeat was in flight takes
        // priority — the session is already done, a stale pending
        // intermediate heartbeat no longer means anything.
        if (pendingCompleteAfterHeartbeat && pendingCompleteAfterHeartbeat === key) {
            var completeKey = pendingCompleteAfterHeartbeat
            pendingCompleteAfterHeartbeat = null
            fireCompleteRequest(completeKey)
            return
        }
        // sessionKey may have changed (a new session started) while this was
        // in flight — a stale pending call from the PREVIOUS session is
        // simply dropped.
        if (pending && pending.sessionKey === session.key) {
            sendSessionHeartbeat(pending.timeSeconds, pending.state, pending.callback)
        }
    }

    console.log('ScrobTimeline', 'sending heartbeat', key, payload)

    api.updateSession(key, payload, function () {
        console.log('ScrobTimeline', 'heartbeat sent successfully')
        if (callback) callback()
        afterSettled()
    }, function (err, status) {
        if (status === 404) {
            // Already gone server-side (likely the same background auto-
            // completer) — mark completed locally so further pause/playing/
            // seeked don't keep hitting the same 404 through end credits.
            console.log('ScrobTimeline', 'session already gone server-side (404), marking completed locally')
            if (session.key === key) session.completed = true
            if (callback) callback()
            afterSettled()
            return
        }
        console.warn('ScrobTimeline', 'failed to send heartbeat, queued for retry', err)
        enqueueRetry({
            type: 'custom',
            run: function (done, fail) {
                api.updateSession(key, payload, done, function (e2, s2) {
                    if (s2 === 404) { done(); return }
                    fail()
                })
            }
        })
        if (callback) callback()
        afterSettled()
    })
}

// Normalizes one GET /history/watch-status item into pullWriteTimeline()'s
// shape — kept separate so the bulk pull (continue-watching, different
// field names) can build the same shape from its own response later.
// `collector`, when given, batches into one writeTimelineSilent() call
// instead of writing per item - see pullWriteTimeline().
function applyWatchStatusItem(item, force, collector) {
    pullWriteTimeline({
        isSeries: item.media_type === 'episode',
        tmdbId: item.media_type === 'episode' ? item.series_tmdb_id : item.tmdb_id,
        originalName: item.original_name,
        season: item.season_number,
        episode: item.episode_number,
        watched: !!item.watched,
        percent: item.percent,
        time: item.time,
        duration: item.duration,
        runtimeMinutes: item.runtime_minutes,
        updatedAt: item.updated_at
    }, force, collector)
}

// Normalizes one GET /history/continue-watching item (format_event() shape:
// nested `media`, progress fields at the top level) into
// pullWriteTimeline()'s shape. Always partial progress, never "watched" —
// /continue-watching is sourced from PlaybackProgress alone, which only
// ever holds the 5%-90% in-progress window (backend/routers/history.py).
function applyContinueWatchingItem(item, collector) {
    var media = item.media || {}
    var isSeries = media.type === 'episode'
    pullWriteTimeline({
        isSeries: isSeries,
        tmdbId: isSeries ? media.show_tmdb_id : media.tmdb_id,
        originalName: isSeries ? media.show_original_title : media.original_title,
        season: media.season_number,
        episode: media.episode_number,
        watched: false,
        // format_event() passes PlaybackProgress.progress_percent through as
        // a 0-1 fraction, unlike /history/watch-status's own 0-100 `percent`.
        percent: (item.progress_percent || 0) * 100,
        time: item.progress_seconds,
        duration: null,
        runtimeMinutes: media.runtime,
        updatedAt: item.watched_at // aliases PlaybackProgress.updated_at, see format_event()
    }, false, collector)
}

// Bulk pull: everything currently in progress, at login/profile-switch/app
// start — so the "continue watching" row is already correct without
// waiting for the user to open each card individually (on-demand pull
// above only fires per-card). Exported for main.js to call alongside its
// existing Lampa.Timeline.read()/Lampa.Favorite.read() calls.
export function pullContinueWatching() {
    if (!running) return
    var sameProfile = profileSnapshot()
    api.getContinueWatching(function (items) {
        if (!sameProfile()) return
        var collector = []
        for (var i = 0; i < items.length; i++) applyContinueWatchingItem(items[i], collector)
        writeTimelineSilent(collector)
        if (collector.length) scheduleMainRepaint()
    }, function (err) {
        console.warn('ScrobTimeline', 'continue-watching pull failed', err)
    })
}

// Point-in-time pull: fires when a movie/show's own full card opens (not
// episode lists, search, settings, or any other screen — 'activity' fires
// for ALL of those). Exact filter/field path ported from the old scrob.js,
// already proven against this same event (lines 677-679).
function onActivityStart(e) {
    if (!running) return
    if (!e || e.type !== 'start' || e.component !== 'full') return
    var card = e.object && (e.object.card || (e.object.data && e.object.data.movie) || e.object.movie)
    if (!hasTmdbId(card)) return

    var isSeries = !!(card.number_of_seasons || card.first_air_date || card.type === 'tv')
    var sameProfile = profileSnapshot()
    api.getWatchStatus(card.id, isSeries ? 'tv' : 'movie', function (items) {
        if (!sameProfile()) return
        var collector = []
        for (var i = 0; i < items.length; i++) applyWatchStatusItem(items[i], false, collector)
        writeTimelineSilent(collector)
    }, function (err) {
        console.warn('ScrobTimeline', 'watch-status request failed', err)
    })
}

// Socket-triggered pull (§5.1.1/§5.4, Гілка 9) — a playback_session.started/
// playing/paused event arrived for this account, from any device. The socket
// payload itself doesn't carry enough identity for a targeted pull (playing/
// paused have no tmdb_id at all; started's media_tmdb_id is frequently null
// for an episode) and enriching it would need a server change - instead,
// just re-run the same on-demand pull as onActivityStart() above for
// whatever full card happens to already be open right now. Harmless no-op
// when nothing relevant is open or the event was about a different title
// entirely (pullWriteTimeline()'s own LWW/active-session guards still apply).
function pullActiveCard() {
    if (!running) return
    var active = Lampa.Activity.active()
    if (!active || active.component !== 'full') return
    var card = active.card_data || active.card || active.movie
    if (!hasTmdbId(card)) return

    var isSeries = !!(card.number_of_seasons || card.first_air_date || card.type === 'tv')
    var sameProfile = profileSnapshot()
    api.getWatchStatus(card.id, isSeries ? 'tv' : 'movie', function (items) {
        if (!sameProfile()) return
        var collector = []
        for (var i = 0; i < items.length; i++) applyWatchStatusItem(items[i], false, collector)
        writeTimelineSilent(collector)
    }, function (err) {
        console.warn('ScrobTimeline', 'watch-status request failed (socket-triggered)', err)
    })
}

// ─── Prefetch (SYNC-ARCHITECTURE-PLAN.md §5.2.7) ───────────
// Lampa's own "Продовжити перегляд" row (continue_watch) hides an ongoing
// show once its next-to-air episode's PREVIOUS one reads >=90% watched in
// the local Timeline (file_view) - but on-demand pull (onActivityStart
// above) only ever fills that in once the user opens the show's own full
// card. On a fresh app start file_view is empty for everything, so every
// caught-up ongoing show wrongly stays in the row until opened once by
// hand. Batches every enabled Favorite-list candidate's watch-status up
// front instead, so the row's own filter already has real data on first
// paint.
var PREFETCH_CHUNK_SIZE = 100
// True once a prefetch run has completed successfully THIS session (app
// launch to reload/close) - every trigger below (start(), profile switch,
// each `main` visit) shares this one flag, so only the very first one that
// actually succeeds does real work; the rest are a single boolean check.
// Deliberately NOT persisted to Lampa.Storage: an in-memory flag already
// means "at most once per page load, always fresh again on reload", with
// none of a persisted TTL's staleness window.
var prefetched = false
var prefetchInFlight = false
// Bumped on stop()/resetPrefetch()/forcePrefetch() - any chunk response still
// in flight from an earlier run (e.g. a profile switch landed mid-batch)
// captures the generation it started under and compares against this on
// arrival; a mismatch means "some later run has already reset/superseded
// this one" and the response is dropped silently, touching neither
// `prefetched`/`prefetchInFlight` (already whatever the newer run set them
// to) nor Timeline (would otherwise write the PREVIOUS profile's watch
// state into whatever profile is active by the time this lands). Same
// pattern as session.gen above, for the same reason.
var prefetchGeneration = 0

// ─── Post-switch repaint of the main screen ─────────────────
// Neither bulk pull (pullContinueWatching()/runPrefetch()) repaints what's
// already on screen (see runPrefetchChunks() for why no state:changed
// broadcast) - fine at app start, but right after a profile switch the
// main screen was just rebuilt (profiles.js softRefresh()) from the
// restored backup's file_view, before either pull landed, so the
// continue-watching row kept showing stale titles until the next visit.
// For a short window after a switch, a pull that actually wrote something
// asks core to refresh the CURRENT activity only - activity.refresh()
// (core Activity slide: re-creates it via Activity.replace() only if it's
// still the active one), never Activity's refresh(true) over the whole
// navigation stack. Debounced so both pulls landing close together cost
// one repaint.
var REPAINT_WINDOW_MS = 30000
var REPAINT_DEBOUNCE_MS = 1000
var repaintUntil = 0
var repaintTimer = null
// Skip the repaint when main was already rebuilt AFTER the last pulled
// write - profiles.js's switchProfile() calls a plain Favorite.read(),
// whose state:changed makes core itself refresh every activity ~1.4s
// later (Activity refresh(true) 1s + slide runRefresh() 400ms); a pull
// landing before that is already on screen, and repainting again was a
// visible second, pointless rebuild (found live 2026-09-27).
var lastPullWriteAt = 0
var mainBuiltAt = 0

function scheduleMainRepaint() {
    if (Date.now() > repaintUntil) return
    lastPullWriteAt = Date.now()
    if (repaintTimer) clearTimeout(repaintTimer)
    repaintTimer = setTimeout(function () {
        repaintTimer = null
        if (!running) return
        if (mainBuiltAt >= lastPullWriteAt) return
        var active = Lampa.Activity.active()
        if (!active || active.component !== 'main') return
        if (!active.activity || typeof active.activity.refresh !== 'function') return
        console.log('ScrobTimeline', 'repaint main after profile switch')
        active.activity.refresh()
    }, REPAINT_DEBOUNCE_MS)
}

function prefetchCandidateKeys() {
    var keys = []
    if (Lampa.Storage.get(KEYS.PREFETCH_HISTORY, true)) keys.push('history')
    if (Lampa.Storage.get(KEYS.PREFETCH_BOOK, false)) keys.push('book')
    if (Lampa.Storage.get(KEYS.PREFETCH_LIKE, false)) keys.push('like')
    if (Lampa.Storage.get(KEYS.PREFETCH_WATH, false)) keys.push('wath')
    return keys
}

// Unique {tmdbId, type} pool across every enabled candidate list - the same
// card can legitimately sit in more than one list (e.g. both history and
// book), and detectMediaType() filters out person cards (a Favorite list is
// a card pool, not guaranteed movie/show-only). `type` uses the same 'tv'/
// 'movie' convention this file's other API calls already use (onActivityStart/
// pullActiveCard above), not mapping.js's 'series' (a different, list-sync-
// specific convention).
function collectPrefetchCandidates() {
    var seen = {}
    var items = []
    var keys = prefetchCandidateKeys()
    for (var k = 0; k < keys.length; k++) {
        var cards = Lampa.Favorite.get({ type: keys[k] }) || []
        for (var i = 0; i < cards.length; i++) {
            var card = cards[i]
            if (!hasTmdbId(card)) continue
            var mediaType = detectMediaType(card)
            if (mediaType === 'person') continue
            var type = mediaType === 'series' ? 'tv' : 'movie'
            var dedupeKey = type + ':' + card.id
            if (seen[dedupeKey]) continue
            seen[dedupeKey] = true
            items.push({ tmdbId: card.id, type: type })
        }
    }
    return items
}

// One chunk at a time, not all in parallel — keeps the burst of DB work this
// causes server-side bounded to one batch query at a time, same spirit as
// the external-player push's own "don't hammer a weak Android TV box's
// network" reasoning (§5.1.1 point 5).
//
// `collector` accumulates writes across ALL chunks of this run - flushed
// once via writeTimelineSilent() (one Storage.get/set for the whole
// prefetch, not one per item/chunk) on both completion and failure (a later
// chunk failing must not lose whatever earlier chunks already collected -
// same "already-applied chunks are harmless to keep" intent the old
// per-item-write design had).
function runPrefetchChunks(chunks, index, gen, collector, sameProfile) {
    if (gen !== prefetchGeneration) return // superseded mid-flight - see prefetchGeneration above
    // Профіль CUB перемкнули посеред prefetch (зміну профілю Scrob уже ловить
    // prefetchGeneration) - зібране належить попередньому, відкидаємо все.
    // prefetched лишається false, тож наступний вхід на main почне заново.
    if (!sameProfile()) {
        prefetchInFlight = false
        return
    }

    if (index >= chunks.length) {
        writeTimelineSilent(collector)
        if (collector.length) scheduleMainRepaint()
        prefetched = true
        prefetchInFlight = false
        // Live fix 2026-09-19: this used to ALSO broadcast
        // Lampa.Listener.send('state:changed', {target:'favorite',
        // reason:'read'}) here, to make the just-filled data show up on the
        // CURRENT screen immediately - but that's the exact same signal
        // Lampa.Activity's own core listener reacts to with refresh(true) on
        // EVERY cached activity (up to pages_save_total, not just the
        // current screen) - the same "Android reloads other plugins'
        // content" bug class already fixed once for
        // Lampa.Favorite.read()/read(true) (engine.js's writeFavorite()).
        // Removed for the same reason and the same accepted trade-off: the
        // already-refreshed Timeline cache (writeTimelineSilent() above)
        // takes effect on the NEXT render (Timeline.view(hash) reads it
        // directly) rather than live-updating whatever's already on screen.
        console.log('ScrobTimeline', 'prefetch complete,', chunks.length, 'chunk(s)')
        return
    }
    api.getBatchWatchStatus(chunks[index], function (items) {
        if (gen !== prefetchGeneration) return // ditto - a stale response landed after the check above too
        for (var i = 0; i < items.length; i++) applyWatchStatusItem(items[i], false, collector)
        runPrefetchChunks(chunks, index + 1, gen, collector, sameProfile)
    }, function (err) {
        if (gen !== prefetchGeneration) return
        if (!sameProfile()) {
            prefetchInFlight = false
            return
        }
        // All-or-nothing (SYNC-ARCHITECTURE-PLAN.md §9 п.6): deliberately NOT
        // queued through enqueueRetry (§5.1's retry queue is for mutations;
        // this is a read-only snapshot) - `prefetched` just stays false, so
        // the next `main` visit retries the WHOLE pool from scratch. Chunks
        // already collected before this failure are flushed anyway (harmless
        // to redo - applyWatchStatusItem()/pullWriteTimeline() is
        // idempotent, LWW-guarded).
        writeTimelineSilent(collector)
        if (collector.length) scheduleMainRepaint()
        prefetchInFlight = false
        console.warn('ScrobTimeline', 'batch watch-status prefetch failed', err)
    })
}

function runPrefetch() {
    if (!running || prefetched || prefetchInFlight) return
    var candidates = collectPrefetchCandidates()
    // Deliberately NOT `prefetched = true` here - an empty pool right now
    // (e.g. Favorite/Bookmarks data hasn't finished loading yet at plugin
    // start) would otherwise permanently block any future retry this
    // session, even once the same list genuinely has candidates a moment
    // later. A bare return costs nothing (no network call happened) and
    // leaves every later trigger (next `main` visit, forcePrefetch(), ...)
    // free to try again.
    if (!candidates.length) return

    prefetchInFlight = true
    var gen = prefetchGeneration
    var chunks = []
    for (var i = 0; i < candidates.length; i += PREFETCH_CHUNK_SIZE) {
        chunks.push(candidates.slice(i, i + PREFETCH_CHUNK_SIZE))
    }
    console.log('ScrobTimeline', 'prefetch starting,', candidates.length, 'candidate(s),', chunks.length, 'chunk(s)')
    runPrefetchChunks(chunks, 0, gen, [], profileSnapshot())
}

// Separate 'activity' listener from onActivityStart() above (that one only
// cares about component 'full') - the home screen is Lampa's own 'main'
// component (confirmed against app.min.js's own Activity.push({component:
// 'main', ...}) call sites). A no-op past the first successful run this
// session, or while one is already in flight - see `prefetched` above.
function onMainScreenActivity(e) {
    if (!running) return
    // 'init' fires only when core actually (re)creates the main activity
    // (Activity create(), incl. every Activity.replace()), not on a plain
    // back-navigation 'start' - see scheduleMainRepaint().
    if (e && e.type === 'init' && e.component === 'main') mainBuiltAt = Date.now()
    if (!e || e.type !== 'start' || e.component !== 'main') return
    runPrefetch()
}

// Candidate-list settings changed (main.js's prefetch toggles) - re-run
// against the new pool on the next `main` visit rather than mid-navigation.
// Bumps the generation too - a chunk sequence already in flight against the
// OLD pool must not keep writing into Timeline nor mark this new intent
// `prefetched` once it (coincidentally) finishes.
export function resetPrefetch() {
    prefetched = false
    prefetchInFlight = false
    prefetchGeneration++
}

// "Синхронізувати зараз" button (main.js) - resets AND re-runs immediately,
// matching forceSync()'s own immediate-effect expectation instead of
// waiting for the next `main` visit.
export function forcePrefetch() {
    resetPrefetch()
    runPrefetch()
}

// ─── Profile switch ─────────────────────────────────────────
// switchProfile() (utils/profiles.js) never calls start()/stop() directly —
// it (like engine.js's own list-sync) just sets KEYS.ACTIVE_PROFILE_ID and
// relies on whoever cares about that to notice. engine.js has always had
// this listener (setupProfileListener() there); porting the exact same
// pattern here — a previously-missing gap, this module ran unrestarted
// across a profile switch until now.
function setupProfileListener() {
    var lastProfileId = Lampa.Storage.get(KEYS.ACTIVE_PROFILE_ID)

    profileListener = function (e) {
        if (e.name === KEYS.ACTIVE_PROFILE_ID) {
            var newId = Lampa.Storage.get(KEYS.ACTIVE_PROFILE_ID)
            if (newId !== lastProfileId) {
                lastProfileId = newId
                stop()
                // Armed after stop() (which disarms it) - covers the bulk
                // pulls this start() kicks off, see scheduleMainRepaint().
                repaintUntil = Date.now() + REPAINT_WINDOW_MS
                start()
            }
        }
    }

    Lampa.Storage.listener.follow('change', profileListener)
}

// ─── Lifecycle ──────────────────────────────────────────────

export function start() {
    if (running) return
    if (!hasSession()) {
        console.warn('ScrobTimeline', 'start skipped: no session')
        return
    }
    if (!Lampa.Storage.get(KEYS.SYNC_ENABLED)) {
        console.warn('ScrobTimeline', 'start skipped: sync disabled')
        return
    }

    running = true

    if (!listenersBound) {
        Lampa.Player.listener.follow('start', onPlayerStart)
        Lampa.Player.listener.follow('destroy', onPlayerDestroy)
        Lampa.Player.listener.follow('external', onExternalPlayerStart)
        Lampa.Timeline.listener.follow('update', onTimelineUpdate)
        Lampa.Listener.follow('activity', onActivityStart)
        Lampa.Listener.follow('activity', onMainScreenActivity)
        document.addEventListener('pause', onNativeVideoPause, true)
        document.addEventListener('playing', onNativeVideoPlaying, true)
        document.addEventListener('seeked', onNativeVideoSeeked, true)
        document.addEventListener('error', onNativeVideoError, true)
        document.addEventListener('durationchange', onNativeVideoDurationChange, true)
        // Ознака ручної дії (див. recentUserInput()): пульт/клавіатура (Lampa
        // Keypad слухає keydown/keyup на window), миша і дотик.
        ;['keydown', 'keyup', 'mousedown', 'click', 'touchstart', 'touchend'].forEach(function (type) {
            window.addEventListener(type, onUserInput, true)
        })
        // engine.js owns the actual socket connection and calls handler.js's
        // registerHandlers() on it independently of this module's lifecycle -
        // this just makes sure playback_session.* events have somewhere to
        // go once that happens (order between the two doesn't matter,
        // requestPlaybackPull() reads this at call time, not bind time).
        bindPlaybackUpdate(pullActiveCard)
        listenersBound = true
    }
    setupProfileListener()
    console.log('ScrobTimeline', 'started')
    // Bulk pull once per start() — covers login, the sync toggle,
    // restoreSession() on app launch, AND now a profile switch (via
    // setupProfileListener() above), without needing a separate hook at
    // each call site.
    pullContinueWatching()
    runPrefetch()
}

export function stop() {
    running = false
    console.log('ScrobTimeline', 'stopped')
    // Listeners stay bound intentionally: Lampa.Player/Timeline's global
    // listener buses have no targeted unfollow-by-reference API worth
    // relying on here, and every handler above already checks `running`
    // first, making this a clean no-op while stopped.

    if (profileListener) {
        Lampa.Storage.listener.remove('change', profileListener)
        profileListener = null
    }

    // Reset conditions 1+2 (§5.2.7 point 4): a profile switch goes through
    // exactly this stop()/start() cycle (setupProfileListener() above), and
    // so does logout/sync-disable - the next start() (if any) re-collects
    // the pool from scratch rather than trusting a previous profile's result.
    // The generation bump is the important part here: a chunk request still
    // in flight for the PROFILE BEING LEFT must not land its data into the
    // next profile's Timeline once its response arrives after this point.
    prefetched = false
    prefetchInFlight = false
    prefetchGeneration++

    repaintUntil = 0
    if (repaintTimer) {
        clearTimeout(repaintTimer)
        repaintTimer = null
    }

    resetSessionState()
    resetExternalContext()
}
