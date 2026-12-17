// Scrob sync — mirror storage with Tracker-model staleness.
// Per-profile mirror: scrob_sync_mirror_{profile_id}
// Structure: { lists: { "[Lampa] Name": { list_id, items: { "type:tmdb_id": item_id } } },
//              version, time, updated_at }
// version/time follow Lampa core Tracker (src/core/tracker.js): bumped on every
// converged save; profile switch resets them so the next update fetches fresh state.

import { KEYS } from '../storage'

// ─── Журнал: що локально змінив сам Scrob ─────────────────
// Вибране змінюють двоє - Scrob і lampac, і lampac про зміни Scrob не знає. Коли levende
// при перемиканні профілю бере favorite з lampac, додане через Scrob зникає, а прибране
// повертається, і без журналу це не відрізнити від дій користувача.
// Запис списку: own[key] - SCROB_ADDED / SCROB_REMOVED; replaced - favorite підмінили,
// список ще не звірено; journal - журнал повний (без нього не знаємо, звідки старі картки).
// Лежить у дзеркалі, тож скидається й переноситься разом із ним.
export var SCROB_ADDED = 1
export var SCROB_REMOVED = -1
// Чи є прибрана картка ще в lampac, невідомо, тому позначки не очищаються самі -
// лише обмежуємо їх кількість, найстаріші відкидаємо.
var MAX_REMOVED_MARKS = 500

function setOwnMark(list, elemKey, mark) {
    if (!list.own) list.own = {}
    delete list.own[elemKey] // щоб нова позначка стала останньою за порядком
    if (!mark) return
    list.own[elemKey] = mark
    if (mark !== SCROB_REMOVED) return
    var removed = Object.keys(list.own).filter(function (key) { return list.own[key] === SCROB_REMOVED })
    for (var i = 0; i < removed.length - MAX_REMOVED_MARKS; i++) delete list.own[removed[i]]
}

export function getOwnMark(listName, elemKey) {
    var list = getList(listName)
    return (list && list.own && list.own[elemKey]) || 0
}

// Картку змінив користувач (подію отримав і lampac) - позначка Scrob більше не діє.
// Тип картки в позначці може відрізнятися від визначеного локально, тож лише за id.
export function forgetOwnMarks(listName, tmdbId) {
    var m = get()
    var list = m.lists[listName]
    if (!list || !list.own) return
    var found = Object.keys(list.own).filter(function (key) {
        return key.substring(key.indexOf(':') + 1) === String(tmdbId)
    })
    if (!found.length) return
    for (var i = 0; i < found.length; i++) delete list.own[found[i]]
    save(m)
}

// Favorite активного профілю підмінили цілком даними lampac. Кожен список тримає ознаку,
// доки його не звірять, - і після перезапуску теж.
export function markReplaced() {
    var m = get()
    for (var name in m.lists) m.lists[name].replaced = 2
    m.time = 0 // звірити одразу
    Lampa.Storage.set(mirrorKey(), m)
}

export function isReplaced(listName) {
    var list = getList(listName)
    return !!(list && list.replaced)
}

export function hasJournal(listName) {
    var list = getList(listName)
    return !!(list && list.journal)
}

// Список після підміни звірено. again - частину карток поки не повернути (заважає інша
// позначка, яку прибере звірка сусіднього списку): ще один прохід, але не більше.
export function passReplaced(listName, again) {
    var m = get()
    var list = m.lists[listName]
    if (!list || !list.replaced) return
    if (again && list.replaced > 1) {
        list.replaced = 1
    } else {
        delete list.replaced
        list.journal = 1
    }
    save(m)
}

// Get the storage key for the active profile's mirror
function mirrorKey() {
    var pid = Lampa.Storage.get(KEYS.ACTIVE_PROFILE_ID) || 'default'
    return 'scrob_sync_mirror_' + pid
}

// Get the initial-done flag key for the active profile
export function initialDoneKey() {
    var pid = Lampa.Storage.get(KEYS.ACTIVE_PROFILE_ID) || 'default'
    return 'scrob_sync_initial_done_' + pid
}

// Default mirror structure
function emptyMirror() {
    return {
        lists: {},
        version: 0,
        time: 0,
        updated_at: 0
    }
}

// Read the mirror from storage
export function get() {
    var raw = Lampa.Storage.get(mirrorKey(), 'none')
    if (raw === 'none' || !raw) return emptyMirror()
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw) } catch (e) { return emptyMirror() }
    }
    return raw
}

// Save the mirror to storage
export function save(mirror) {
    var now = Date.now()
    mirror.time = now
    mirror.version = (mirror.version || 0) + 1
    mirror.updated_at = now
    Lampa.Storage.set(mirrorKey(), mirror)
}

// Current tracker stamp: { version, time } (Tracker model from Lampa core)
export function tracker() {
    var m = get()
    return { version: m.version || 0, time: m.time || 0 }
}

// True when the mirror snapshot is older than the given age (ms)
export function isStale(maxAgeMs) {
    var m = get()
    return (Date.now() - (m.time || 0)) > maxAgeMs
}

// Reset the mirror to empty
export function reset() {
    Lampa.Storage.set(mirrorKey(), emptyMirror())
}

// Лишити дзеркало, але вважати застарілим - найближчий start() звірить одразу
export function expire() {
    var m = get()
    m.time = 0
    Lampa.Storage.set(mirrorKey(), m)
}

// Get a list entry by name (returns undefined if not found)
export function getList(name) {
    var m = get()
    return m.lists[name]
}

// Set a list entry by name
export function setList(name, listId) {
    var m = get()
    var previous = m.lists[name]
    var list = { list_id: listId, items: previous ? previous.items : {} }
    // Журнал стосується саме цього списку на сервері
    if (previous && previous.list_id === listId) {
        if (previous.own) list.own = previous.own
        if (previous.replaced) list.replaced = previous.replaced
        if (previous.journal) list.journal = previous.journal
    }
    m.lists[name] = list
    save(m)
}

// Get item_id from mirror for a specific list and element key
export function getItemId(listName, elemKey) {
    var list = getList(listName)
    if (!list) return null
    return list.items[elemKey] || null
}

// Set item_id in mirror for a specific list and element key.
// own - SCROB_ADDED, якщо картку щойно додав локально Scrob.
export function setItemId(listName, elemKey, itemId, own) {
    var m = get()
    if (!m.lists[listName]) {
        m.lists[listName] = { list_id: null, items: {} }
    }
    var list = m.lists[listName]
    list.items[elemKey] = itemId
    if (own) setOwnMark(list, elemKey, own)
    // Картка знову є на сервері - позначка про видалення застаріла
    else if (list.own && list.own[elemKey] === SCROB_REMOVED) delete list.own[elemKey]
    save(m)
}

// Remove a whole list entry from the mirror (e.g. deleted server-side -
// own get+mutate+save cycle, same pattern as setItemId/removeItemId above,
// so it never races a concurrent write within the same convergeAll() pass).
export function removeList(name) {
    var m = get()
    if (m.lists[name]) {
        delete m.lists[name]
        save(m)
    }
}

// Mark an element as permanently unpushable for this list - e.g. TMDB no
// longer recognizes its tmdb_id/media_type (a removed/merged entry - the
// list itself is valid, addListItem() 404s on the media lookup specifically,
// found live 2026-09-20). Retrying never succeeds, so convergeOneList()'s
// toPush diff excludes it going forward instead of rediscovering and
// re-pushing the same doomed item every poll cycle.
export function markItemFailed(listName, elemKey) {
    var m = get()
    if (!m.lists[listName]) m.lists[listName] = { list_id: null, items: {}, failed: {} }
    if (!m.lists[listName].failed) m.lists[listName].failed = {}
    m.lists[listName].failed[elemKey] = true
    save(m)
}

// Check whether an element was marked permanently unpushable for this list.
export function isItemFailed(listName, elemKey) {
    var list = getList(listName)
    return !!(list && list.failed && list.failed[elemKey])
}

// Remove item_id from mirror for a specific list and element key.
// own - SCROB_REMOVED, якщо картку прибрали на сервері, а не користувач тут.
export function removeItemId(listName, elemKey, own) {
    var m = get()
    if (m.lists[listName] && m.lists[listName].items) {
        delete m.lists[listName].items[elemKey]
        if (own || m.lists[listName].own) setOwnMark(m.lists[listName], elemKey, own)
        save(m)
    }
}

// Get all element keys for a list
export function getListElementKeys(listName) {
    var list = getList(listName)
    if (!list) return []
    return Object.keys(list.items)
}

// Check if initial sync has been done for the active profile
export function isInitialDone() {
    return !!Lampa.Storage.get(initialDoneKey())
}

// Mark initial sync as done
export function markInitialDone() {
    Lampa.Storage.set(initialDoneKey(), true)
}

// Clear initial done flag (for profile switch re-sync)
export function clearInitialDone() {
    Lampa.Storage.set(initialDoneKey(), false)
}
