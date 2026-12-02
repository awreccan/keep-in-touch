/**
 * Keep In Touch — Google Sheets backend (Apps Script web app)
 * =============================================================
 * The Google Sheet IS the human-editable database. A human opens the Sheet,
 * clicks any cell, edits, and it autosaves natively. This script exposes that
 * same Sheet to the renderer (index.html) as a tiny JSON API.
 *
 * One Sheet can hold MANY projects: each project = one tab (sheet) named after
 * the project (e.g. "work", "family"). The renderer passes ?project=NAME.
 *
 * SECURITY: deploy with "Execute as: Me" and "Who has access: Anyone".
 * The deployment URL is an unguessable secret — treat it like a password.
 * Optionally set a SHARED_TOKEN below and the renderer must send it.
 *
 * Columns (row 1 = headers, edited freely by the human):
 *   id | name | cadenceDays | lastMet | history | remindDays | archived | rank | snoozedUntil | suggestDismissed
 *   - lastMet: convenience YYYY-MM-DD (max of history); the script keeps it in sync
 *   - history: comma-separated YYYY-MM-DD dates (append-only; the source of truth)
 *   - remindDays: blank = inherit global
 *   - archived: TRUE/FALSE
 *   - rank: integer for "My ranking" mode (blank ok)
 *   - snoozedUntil: YYYY-MM-DD; person is hidden + excluded from reminders until this date (blank = not snoozed)
 *   - suggestDismissed: a cadence number the user rejected for the adaptive suggestion (blank = none)
 */

var SHARED_TOKEN = ""; // optional; if set, renderer must send ?token=...
// Columns 0-10 are the original schema. Columns 11-13 (tier, keyDates, cadenceAnchor)
// were APPENDED for roadmap features #9/#6/#7; columns 14-16 (phone, email, thread)
// are APPENDED for #1/#5 — appended (not inserted) so a Sheet still on an older column
// layout reads back fine (trailing cells are simply absent/blank).
// Per-meeting channel (#8) rides INSIDE the existing notes-JSON value, no new column.
var HEADERS = ["id", "name", "cadenceDays", "lastMet", "history", "remindDays", "archived", "rank", "snoozedUntil", "suggestDismissed", "notes", "tier", "keyDates", "cadenceAnchor", "phone", "email", "thread"];

function doGet(e) {
  return handle(e, "GET");
}
function doPost(e) {
  return handle(e, "POST");
}

function handle(e, method) {
  try {
    if (SHARED_TOKEN && (!e.parameter || e.parameter.token !== SHARED_TOKEN)) {
      return json({ error: "unauthorized" });
    }
    // ?action=projects → list existing project tab names (so a fresh device can
    // discover projects already in this Sheet). Handled BEFORE getOrCreateSheet
    // so it never creates a stray tab.
    if (e.parameter && e.parameter.action === "projects") {
      var names = SpreadsheetApp.getActiveSpreadsheet().getSheets()
        .map(function (s) { return s.getName(); })
        .filter(function (n) { return n !== "kit-registry"; });   // hide sync-plumbing tab
      return json({ projects: names });
    }
    // ?action=reminderStatus → the daily email's on/off setting, the dry-run decision and the
    // trigger list, read-only. ?action=reminderOff (POST only) turns the email off and removes
    // its trigger. Both run BEFORE getOrCreateSheet, so neither creates a tab.
    if (e.parameter && e.parameter.action === "reminderStatus") {
      return json(reminderStatus());
    }
    if (e.parameter && e.parameter.action === "reminderOff") {
      if (method !== "POST") return json({ error: "reminderOff needs a POST" });
      uninstallDailyReminder();
      return json(reminderStatus());
    }
    // ?action=reminderSettings&project=NAME → that project's email setting, read-only.
    // ?action=setReminderEmail&project=NAME&on=1|0 (POST only) → turns the email on or off for that
    // project; the body is ignored. Both are what the app's Settings panel calls, and both run before
    // getOrCreateSheet, so neither creates a tab or writes a row.
    if (e.parameter && e.parameter.action === "reminderSettings") {
      return json(reminderSettingsFor(e.parameter.project));
    }
    if (e.parameter && e.parameter.action === "setReminderEmail") {
      if (method !== "POST") return json({ error: "setReminderEmail needs a POST" });
      return json(setReminderEmail(e.parameter.project, e.parameter.on));
    }
    var project = (e.parameter && e.parameter.project) || "default";
    var sheet = getOrCreateSheet(project);

    if (method === "POST") {
      var body = JSON.parse(e.postData.contents);
      writeState(sheet, body);
      return json({ ok: true, project: project, count: Object.keys(body.items || {}).length });
    }
    return json(readState(sheet, project));
  } catch (err) {
    return json({ error: String(err) });
  }
}

function getOrCreateSheet(project) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(project);
  if (!sheet) {
    sheet = ss.insertSheet(project);
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight("bold");
    sheet.setFrozenRows(1);
  }
  return sheet;
}

// A cell that Google Sheets auto-typed as a Date stringifies to a locale string
// like "Thu Apr 30 2026 00:00:00 GMT-0700 (Pacific Daylight Time)" — which, once
// split/sorted, becomes garbage. Coerce real Dates to YYYY-MM-DD; pass strings through.
function cellToText(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd");
  }
  return String(v == null ? "" : v).trim();
}

function readState(sheet, project) {
  var values = sheet.getDataRange().getValues();
  var items = {};
  var manualOrder = [];
  var ranked = [];
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var id = String(row[0] || "").trim();
    var name = String(row[1] || "").trim();
    if (!id && !name) continue;          // skip blank rows
    if (!id) id = "p_row" + r;           // human added a name without id
    // history may be one date-typed cell, or comma/space-joined dates; coerce Dates first
    var historyRaw = cellToText(row[4]);
    var dates = historyRaw ? historyRaw.split(/[,\s]+/).map(cellToText).filter(String) : [];
    dates.sort();
    // notes column (10) holds a JSON map {date: value}; value is either a note STRING
    // (original form) or an object {note?, ch?} (v1.37+, ch = per-meeting channel #8).
    // Reattach as {date, note?, ch?} objects, tolerant of both forms.
    var notesMap = {};
    try { var nm = JSON.parse(String(row[10] || "").trim() || "{}"); if (nm && typeof nm === "object") notesMap = nm; } catch (e) {}
    var history = dates.map(function (d) {
      var v = notesMap[d];
      if (v == null) return { date: d };
      if (typeof v === "object") {
        var o = { date: d };
        if (v.note) o.note = String(v.note);
        if (v.ch) o.ch = String(v.ch);
        return o;
      }
      return { date: d, note: String(v) };   // legacy string note
    });
    var item = {
      id: id,
      name: name,
      cadenceDays: parseInt(row[2], 10) || 30,
      history: history,
      remindDays: row[5] === "" || row[5] === null ? null : parseInt(row[5], 10),
      archived: row[6] === true || String(row[6]).toUpperCase() === "TRUE"
    };
    var snoozedUntil = cellToText(row[8]);                // Date-typed cell → YYYY-MM-DD
    if (snoozedUntil) item.snoozedUntil = snoozedUntil;   // optional; absent if blank
    var sd = row[9] === "" || row[9] === null || row[9] === undefined ? null : parseInt(row[9], 10);
    if (sd != null && !isNaN(sd)) item.suggestDismissed = sd;   // cadence value the user rejected
    // Appended columns (absent on old 11-col sheets → undefined → skipped):
    var tier = cellToText(row[11]);                       // #9 relationship tier label
    if (tier) item.tier = tier;
    var keyDatesRaw = String(row[12] == null ? "" : row[12]).trim();   // #6 JSON {birthday,...}
    if (keyDatesRaw) { try { var kd = JSON.parse(keyDatesRaw); if (kd && typeof kd === "object") item.keyDates = kd; } catch (e) {} }
    var anchor = cellToText(row[13]);                     // #7 explicit next-due anchor date
    if (anchor) item.cadenceAnchor = anchor;
    var phone = cellToText(row[14]);                      // #1 reach-out phone (synced)
    if (phone) item.phone = phone;
    var email = cellToText(row[15]);                      // #1 reach-out email (synced)
    if (email) item.email = email;
    var thread = cellToText(row[16]);                     // #5 "pick up next time" talking point (synced)
    if (thread) item.thread = thread;
    items[id] = item;
    var rank = row[7] === "" || row[7] === null ? null : parseInt(row[7], 10);
    if (rank !== null && !isNaN(rank)) ranked.push({ id: id, rank: rank });
  }
  ranked.sort(function (a, b) { return a.rank - b.rank; });
  manualOrder = ranked.map(function (x) { return x.id; });
  return {
    schemaVersion: 1,
    project: project,
    globalRemindDays: readGlobal(sheet),
    mode: "auto",
    manualOrder: manualOrder,
    items: items
  };
}

// Extract the YYYY-MM-DD date from a history entry (string OR {date,note} object).
function histDateOf(entry) {
  return (entry && typeof entry === "object") ? (entry.date || "") : (entry || "");
}

function writeState(sheet, state) {
  var items = state.items || {};
  var order = state.manualOrder || [];
  var rows = [HEADERS];
  Object.keys(items).forEach(function (id) {
    var it = items[id];
    // history entries may be plain ISO strings (legacy) or {date,note} objects (v1.11+).
    // The history cell stays human-readable DATES; per-date notes go in the notes
    // column as a JSON map {date: note} so notes round-trip across devices.
    var entries = (it.history || []);
    var history = entries.map(histDateOf).filter(String).sort();
    // notes value: keep the legacy STRING form when only a note exists (compact +
    // back-compatible); use {note?,ch?} object only when a channel (#8) is present.
    var notesMap = {};
    entries.forEach(function (e) {
      if (!e || typeof e !== "object" || !e.date) return;
      if (e.ch) {
        var o = {};
        if (e.note) o.note = String(e.note);
        o.ch = String(e.ch);
        notesMap[e.date] = o;
      } else if (e.note) {
        notesMap[e.date] = String(e.note);
      }
    });
    var notesCell = Object.keys(notesMap).length ? JSON.stringify(notesMap) : "";
    var lastMet = history.length ? history[history.length - 1] : "";
    var rank = order.indexOf(id);
    rows.push([
      it.id || id,
      it.name || "",
      it.cadenceDays || 30,
      lastMet,
      history.join(", "),
      it.remindDays == null ? "" : it.remindDays,
      it.archived ? true : false,
      rank === -1 ? "" : rank,
      it.snoozedUntil || "",
      it.suggestDismissed == null ? "" : it.suggestDismissed,
      notesCell,
      it.tier || "",                                                  // #9
      (it.keyDates && Object.keys(it.keyDates).length) ? JSON.stringify(it.keyDates) : "",  // #6
      it.cadenceAnchor || "",                                         // #7
      it.phone || "",                                                 // #1
      it.email || "",                                                 // #1
      it.thread || ""                                                 // #5
    ]);
  });
  sheet.clearContents();
  sheet.getRange(1, 1, rows.length, HEADERS.length).setValues(rows);
  sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight("bold");
  writeGlobal(sheet, state.globalRemindDays);
}

/* globalRemindDays stored in a document property so it survives edits */
function readGlobal(sheet) {
  var props = PropertiesService.getDocumentProperties();
  var v = props.getProperty("globalRemindDays");
  return v == null ? 3 : parseInt(v, 10);
}
function writeGlobal(sheet, v) {
  if (v == null) return;
  PropertiesService.getDocumentProperties().setProperty("globalRemindDays", String(v));
}

function json(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* =============================================================
 * Daily email reminders (F9)
 * -------------------------------------------------------------
 * A time-driven trigger emails the Sheet owner a digest of due/overdue
 * contacts across ALL project tabs — so reminders arrive even when every
 * device is closed, on any platform, with no Web Push setup.
 *
 * READ-ONLY against the Sheet + Document Properties: this path performs ZERO
 * Sheet writes and ZERO Document-Property writes (it only reads them; it writes
 * its own Script Properties for config). It never calls writeState, so it
 * cannot perturb the autosave round-trip or globalRemindDays.
 *
 * EACH PROJECT HAS ITS OWN EMAIL SETTING, and the digest covers only the projects
 * whose setting is on. The app's Settings panel shows the open project's setting and
 * changes it (GET ?action=reminderSettings, POST ?action=setReminderEmail); the value
 * is the Script Property "emailReminders:<project>", "on" or "off".
 * A project with no setting of its own follows the Sheet-wide default, the Script
 * Property reminderEnabled: on only for an explicit yes ("true", "yes", "on" or "1",
 * any case), so unset means off. Running installDailyReminder() sets that default to
 * on; uninstallDailyReminder() or POST ?action=reminderOff turns every project off.
 * Turning a project on arms the daily trigger; a run that finds no project on deletes
 * its own trigger, so no trigger stays behind with nothing to send. Check it without
 * sending anything: run previewDailyReminders(), or GET ?action=reminderStatus.
 *
 * A project whose name contains "test" (any case) and has no setting of its own is a
 * test project and is never part of the digest; neither is the kit-registry tab.
 *
 * SETUP (once, from the Apps Script editor): run installDailyReminder().
 * Approve the MailApp (send email) consent when prompted, and set/verify the
 * project timezone under File > Project Settings. See backend/DEPLOY.md.
 * ============================================================= */

function gasEscapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// Midnight (ms) of a YYYY-MM-DD string in the script's timezone. Tolerates a
// {date,note} history OBJECT (readState builds objects) by extracting the date
// first, so the email digest never throws on a real (history-bearing) contact.
function gasDateMidnightMs(ymd) {
  var s = histDateOf(ymd);                 // accepts a string OR a {date} object
  if (!s || typeof s !== "string") return NaN;
  var parts = s.split("-");
  // Construct in UTC then treat as a plain calendar day; day-math below is
  // difference-based so a consistent basis for both dates is all that matters.
  return Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
}

// Days until next-due for an item, or null if never met. Mirrors the frontend.
function gasDaysUntilDue(item, todayStr) {
  if (!item.history || !item.history.length) return null;
  // history entries are {date,note?} objects (readState); extract the date string
  // before date math — feeding the raw object to gasDateMidnightMs used to throw
  // and silently drop the whole tab from the digest.
  var lm = histDateOf(item.history[item.history.length - 1]);   // history is sorted ascending
  var nextDueMs = gasDateMidnightMs(lm) + (item.cadenceDays || 30) * 86400000;
  return Math.round((nextDueMs - gasDateMidnightMs(todayStr)) / 86400000);
}

var REMINDER_ON_VALUES = ["true", "yes", "on", "1"];
var REMINDER_HANDLER = "sendDailyReminders";
var EMAIL_SETTING_PREFIX = "emailReminders:";   // + project name -> "on" | "off"
var REGISTRY_TAB = "kit-registry";              // sync plumbing for the app, not a project

// The email is on only for an explicit yes; unset or anything else is off.
function reminderEnabledFrom(raw) {
  return REMINDER_ON_VALUES.indexOf(String(raw == null ? "" : raw).trim().toLowerCase()) !== -1;
}

// Test projects (agent-created tabs such as "testandroidcreate" or "cc-synctest-1781043311")
// never go into the digest unless the project's own setting turns the email on.
function isTestProject(name) {
  return /test/i.test(String(name));
}

// Whether the digest covers this project, and where that answer comes from: "project" for the
// project's own setting, "default" for the Sheet-wide default (defaultOn).
function emailDecisionFor(props, name, defaultOn) {
  var own = props.getProperty(EMAIL_SETTING_PREFIX + name);
  if (own === "on" || own === "off") return { on: own === "on", source: "project" };
  if (isTestProject(name)) return { on: false, source: "default", testProject: true };
  return { on: defaultOn, source: "default" };
}

// Arms one daily trigger if none exists; returns true when it created one.
function ensureReminderTrigger(hour) {
  var exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === REMINDER_HANDLER; });
  if (!exists) ScriptApp.newTrigger(REMINDER_HANDLER).timeBased().atHour(hour).everyDays(1).create();
  return !exists;
}

// The open project's setting, as the app's Settings panel shows it.
function reminderSettingsFor(project) {
  var name = String(project || "").trim();
  if (!name || name === REGISTRY_TAB) return { error: "name the project whose email setting to read" };
  var cfg = getReminderConfig();
  var d = emailDecisionFor(PropertiesService.getScriptProperties(), name, cfg.enabled);
  var trigger = null;   // null when Google's trigger service does not answer; the setting itself is still known
  try {
    trigger = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === REMINDER_HANDLER; });
  } catch (err) { Logger.log("reminderSettings: trigger list unavailable: " + err); }
  return { project: name, emailOn: d.on, source: d.source, hour: cfg.hour, trigger: trigger };
}

// Turns the email on (on="1") or off (on="0") for one project. On arms the daily trigger first and
// saves "on" only once the trigger exists, so a failed call leaves the setting as it was. Off saves
// "off" first; a trigger left behind with no project on removes itself on its next run.
function setReminderEmail(project, on) {
  var name = String(project || "").trim();
  if (!name || name === REGISTRY_TAB) return { error: "name the project whose email setting to change" };
  if (on !== "1" && on !== "0") return { error: "on must be 1 or 0" };
  var props = PropertiesService.getScriptProperties();
  if (on === "1") {
    ensureReminderTrigger(getReminderConfig().hour);
    props.setProperty(EMAIL_SETTING_PREFIX + name, "on");
  } else {
    props.setProperty(EMAIL_SETTING_PREFIX + name, "off");
    try {
      if (!planDailyReminders().enabled) removeReminderTriggers();
    } catch (err) { Logger.log("setReminderEmail: trigger not removed now (it removes itself on its next run): " + err); }
  }
  return reminderSettingsFor(name);
}

function getReminderConfig() {
  var props = PropertiesService.getScriptProperties();
  var hour = parseInt(props.getProperty("reminderHour"), 10);
  if (isNaN(hour) || hour < 0 || hour > 23) hour = 8;
  var recipient = (props.getProperty("reminderRecipient") || "").trim();
  if (!recipient) recipient = Session.getEffectiveUser().getEmail();
  var raw = props.getProperty("reminderEnabled");
  return { enabled: reminderEnabledFrom(raw), enabledRaw: raw, hour: hour, recipient: recipient };
}

// Deletes every sendDailyReminders trigger in this project; returns how many it deleted.
function removeReminderTriggers() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === REMINDER_HANDLER) { ScriptApp.deleteTrigger(t); n++; }
  });
  return n;
}

// The digest decision, computed without sending anything. sendDailyReminders,
// previewDailyReminders and ?action=reminderStatus all use it.
// plan.enabled is true when at least one project's email is on; plan.total counts the people due in
// those projects only. Each projects row gives the project's setting and its due count.
function planDailyReminders() {
  var cfg = getReminderConfig();
  var props = PropertiesService.getScriptProperties();
  var todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
  var plan = { enabled: false, defaultOn: cfg.enabled, enabledRaw: cfg.enabledRaw, recipient: cfg.recipient,
    hour: cfg.hour, today: todayStr, projects: [], sections: [], total: 0, wouldSend: false, reason: "" };
  SpreadsheetApp.getActiveSpreadsheet().getSheets().forEach(function (sheet) {
    var name = sheet.getName();
    if (name === REGISTRY_TAB) return;
    var email = emailDecisionFor(props, name, cfg.enabled);
    if (email.testProject) { plan.projects.push({ name: name, skipped: "test project" }); return; }
    var row = { name: name, email: email.on ? "on" : "off", emailSource: email.source };
    plan.projects.push(row);
    if (email.on) plan.enabled = true;
    try {
      var due = collectDueForProject(readState(sheet, name));
      var n = due.overdue.length + due.dueSoon.length + due.neverMet.length;
      row.due = n;
      if (email.on && n > 0) { plan.sections.push({ project: name, due: due }); plan.total += n; }
    } catch (err) {
      row.skipped = "unreadable: " + err;
    }
  });
  if (!plan.enabled) plan.reason = "email is off for every project (Sheet-wide default reminderEnabled=" +
    JSON.stringify(cfg.enabledRaw) + ")";
  else if (plan.total === 0) plan.reason = "email is on for some projects, but nobody in them is due";
  else { plan.wouldSend = true; plan.reason = "email is on; " + plan.total + " people are due"; }
  return plan;
}

// Dry run, runnable from the editor: logs and returns the decision, sends nothing, deletes nothing.
function previewDailyReminders() {
  var plan = planDailyReminders();
  Logger.log("Dry run: wouldSend=" + plan.wouldSend + " — " + plan.reason + " — projects: " +
    JSON.stringify(plan.projects));
  return plan;
}

// Read-only status for ?action=reminderStatus: the setting, the decision and the triggers.
// Project names and counts only — it names no person.
function reminderStatus() {
  var plan = planDailyReminders();
  return {
    enabled: plan.enabled, defaultOn: plan.defaultOn, reminderEnabled: plan.enabledRaw, wouldSend: plan.wouldSend,
    reason: plan.reason, hour: plan.hour, today: plan.today, total: plan.total, projects: plan.projects,
    triggers: ScriptApp.getProjectTriggers().map(function (t) { return t.getHandlerFunction(); })
  };
}

// Group an item set (a readState result) into overdue / dueSoon / neverMet.
function collectDueForProject(state) {
  var todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
  var global = state.globalRemindDays;
  var overdue = [], dueSoon = [], neverMet = [];
  Object.keys(state.items).forEach(function (id) {
    var item = state.items[id];
    if (item.archived === true) return;
    if (item.snoozedUntil && item.snoozedUntil >= todayStr) return;   // snoozed: skip until date passes
    var d = gasDaysUntilDue(item, todayStr);
    var eff = item.remindDays != null ? item.remindDays : global;
    if (isNaN(eff)) eff = global;   // garbage cell can't silently suppress a contact
    if (d === null) { neverMet.push({ name: item.name, label: "Never met", d: -1e9 }); }
    else if (d < 0) { overdue.push({ name: item.name, label: "Overdue " + (-d) + "d", d: d }); }
    else if (d <= eff) { dueSoon.push({ name: item.name, label: "Due in " + d + "d", d: d }); }
  });
  var byD = function (a, b) { return a.d - b.d; };
  overdue.sort(byD); dueSoon.sort(byD); neverMet.sort(byD);
  return { overdue: overdue, dueSoon: dueSoon, neverMet: neverMet };
}

// Sets the Sheet-wide default to ON (running the installer is the opt-in), so every project
// without a setting of its own is emailed, and arms one daily trigger. Idempotent. Run from the editor.
function installDailyReminder() {
  removeReminderTriggers();
  var cfg = getReminderConfig();
  ScriptApp.newTrigger(REMINDER_HANDLER).timeBased().atHour(cfg.hour).everyDays(1).create();
  PropertiesService.getScriptProperties().setProperty("reminderEnabled", "true");
  Logger.log("Daily reminder installed: recipient=" + cfg.recipient + " hour=" + cfg.hour);
}

// Re-creates the daily trigger at reminderHour, because a trigger's hour can't be edited in place.
// Changes no setting, and arms no trigger while every project is off. Run from the editor after
// changing reminderHour.
function rescheduleDailyReminder() {
  removeReminderTriggers();
  if (planDailyReminders().enabled) ensureReminderTrigger(getReminderConfig().hour);
  Logger.log("Daily reminder trigger re-created at hour " + getReminderConfig().hour + " if any project is on.");
}

// Turns the email OFF for every project, own settings included, sets the Sheet-wide default to off
// and removes the trigger. Also reached by POST ?action=reminderOff.
function uninstallDailyReminder() {
  var n = removeReminderTriggers();
  var props = PropertiesService.getScriptProperties();
  props.setProperty("reminderEnabled", "false");
  SpreadsheetApp.getActiveSpreadsheet().getSheets().forEach(function (sheet) {
    var name = sheet.getName();
    if (name !== REGISTRY_TAB) props.setProperty(EMAIL_SETTING_PREFIX + name, "off");
  });
  Logger.log("Daily reminder uninstalled: email off for every project, " + n + " trigger(s) removed.");
}

// Trigger handler — also runnable manually from the editor for testing.
function sendDailyReminders() {
  var plan = planDailyReminders();
  if (!plan.enabled) {
    // No project is on, so nothing will be sent until one is turned on (which re-arms the
    // trigger); the trigger removes itself.
    var n = removeReminderTriggers();
    Logger.log("No email: " + plan.reason + "; removed " + n + " trigger(s).");
    return plan;
  }
  if (!plan.wouldSend) { Logger.log("No email: " + plan.reason + "."); return plan; }
  if (MailApp.getRemainingDailyQuota() <= 0) { Logger.log("Mail quota exhausted; skipping."); return plan; }
  var digest = buildDigest(plan.sections, plan.today, plan.total);
  try {
    MailApp.sendEmail({ to: plan.recipient, subject: digest.subject, body: digest.body, htmlBody: digest.htmlBody });
    Logger.log("Sent digest to " + plan.recipient + " (" + plan.total + " people).");
  } catch (err) { Logger.log("sendEmail failed (check MailApp consent): " + err); }
  return plan;
}

function buildDigest(sections, todayStr, total) {
  var subject = "Keep In Touch — " + total + " " + (total === 1 ? "person" : "people") + " to reach out to";
  // colors from index.html :root
  var C = { overdue: "#e0463f", dueSoon: "#c87b13", muted: "#677488", accent: "#2f6df0" };
  var bandHtml = function (title, color, rows) {
    if (!rows.length) return "";
    var lis = rows.map(function (x) {
      return '<tr><td style="padding:4px 0;color:' + color + ';font-weight:700;white-space:nowrap;width:90px;">'
        + x.label + '</td><td style="padding:4px 0;">' + gasEscapeHtml(x.name) + '</td></tr>';
    }).join("");
    return '<div style="margin:8px 0 4px;font-size:13px;font-weight:700;color:' + color + ';">' + title
      + '</div><table style="border-collapse:collapse;font-size:14px;width:100%;">' + lis + '</table>';
  };
  var html = '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:600px;margin:0 auto;color:#1b2330;">'
    + '<h2 style="font-size:18px;margin:0 0 4px;">👋 Keep In Touch</h2>'
    + '<p style="color:' + C.muted + ';font-size:13px;margin:0 0 14px;">People to reach out to as of ' + todayStr + '</p>';
  var text = "Keep In Touch — people to reach out to as of " + todayStr + "\n";
  sections.forEach(function (s) {
    html += '<div style="margin:18px 0 4px;font-size:15px;font-weight:700;border-bottom:1px solid #d9dee5;padding-bottom:4px;">'
      + gasEscapeHtml(s.project) + '</div>';
    text += "\n[" + s.project + "]\n";
    html += bandHtml("Overdue", C.overdue, s.due.overdue);
    html += bandHtml("Due soon", C.dueSoon, s.due.dueSoon);
    html += bandHtml("Never met", C.muted, s.due.neverMet);
    [].concat(s.due.overdue, s.due.dueSoon, s.due.neverMet).forEach(function (x) {
      text += "  " + x.label + " — " + x.name + "\n";
    });
  });
  html += '<p style="color:' + C.muted + ';font-size:12px;margin-top:20px;">Reach out, then tap “✔ Met today” in the app.</p></div>';
  return { subject: subject, body: text, htmlBody: html };
}
