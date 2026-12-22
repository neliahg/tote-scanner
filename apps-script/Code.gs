// Tote Scanner — Google Apps Script backend
// Paste into the Google Sheet: Extensions → Apps Script.
// After saving: Deploy → Manage deployments → ✏️ Edit → Version: "New version" → Deploy
// (editing the existing deployment keeps the same /exec URL).
//
// First admin: reload the sheet, then use the menu  Tote Scanner → Create admin user.

var SCANS = "Scans";
var USERS = "Users";
var SESSIONS = "Sessions";

var SCAN_HEADERS = ["Barcode", "Received", "Scanned", "Device", "User", "Latitude", "Longitude", "Accuracy (m)", "Map", "Source"];
var USER_HEADERS = ["Username", "Name", "Role", "Active", "Salt", "Hash", "Created"];
var SESSION_HEADERS = ["TokenHash", "Username", "Created", "LastSeen", "Device"];
var LOG = "Log";
var LOG_HEADERS = ["Time", "Event", "Detail", "User", "Device", "Phone / browser"];

var SESSION_DAYS = 365;      // how long a phone stays signed in
var MAX_FAILED_LOGINS = 15;  // then locked for 15 minutes
var HASH_ROUNDS = 500;

// ============ Web app entry points ============

function doPost(e) {
  var data;
  try {
    data = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: "bad request" });
  }

  sheetMemo_ = {};
  rowsMemo_ = {};

  // Only actions that change rows need the lock, so a slow login doesn't hold up scans
  var lock = null;
  if (data.action === "scan" || data.action === "scans" || data.action === "saveUser" || data.action === "logout") {
    lock = LockService.getScriptLock();
    lock.waitLock(15000);
  }
  try {
    switch (data.action) {
      case "login":     return json_(login_(data));
      case "logout":    return json_(logout_(data));
      case "me":        return json_(me_(data));
      case "scan":      return json_(scan_(data));
      case "scans":     return json_(scans_(data));
      case "listUsers": return json_(listUsers_(data));
      case "saveUser":  return json_(saveUser_(data));
      case "ocr":       return json_(ocr_(data));
      case "log":       return json_(log_(data));
      default:          return json_({ ok: false, error: "unknown action" });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
    if (lock) lock.releaseLock();
  }
}

// Opening the /exec URL in a browser confirms the script is live
function doGet() {
  return json_({ ok: true, status: "tote-scanner running" });
}

// ============ Actions ============

function login_(data) {
  var username = normUser_(data.username);
  var password = String(data.password || "");
  if (!username || !password) return { ok: false, error: "יש להזין מספר עובד וסיסמה" };

  var cache = CacheService.getScriptCache();
  var failKey = "fail:" + username;
  var fails = Number(cache.get(failKey) || 0);
  if (fails >= MAX_FAILED_LOGINS) return { ok: false, error: "יותר מדי ניסיונות. נסו שוב בעוד 15 דקות" };

  var u = findUser_(username);
  if (!u || hash_(u.salt, password) !== u.hash) {
    cache.put(failKey, String(fails + 1), 900);
    return { ok: false, error: "מספר עובד או סיסמה שגויים" };
  }
  if (!u.active) return { ok: false, error: "המשתמש מושבת. פנו למנהל" };
  cache.remove(failKey);

  var token = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
  var now = new Date();
  var th = sha_(token);
  sheet_(SESSIONS, SESSION_HEADERS).appendRow(["'" + th, "'" + username, now, now, "'" + String(data.device || "")]);
  dirty_(SESSIONS);
  cacheSession_(th, username, now.getTime());
  return { ok: true, token: token, user: publicUser_(u) };
}

function logout_(data) {
  if (data.token) deleteSessions_(function (row) { return row[0] === sha_(data.token); });
  return { ok: true };
}

function me_(data) {
  var auth = auth_(data, true);
  if (!auth) return authFailed_(data);
  return { ok: true, user: publicUser_(auth.user) };
}

// One scan per request (phones still running the older app version)
function scan_(data) {
  var auth = auth_(data);
  if (!auth) return authFailed_(data);
  if (!data.barcode) return { ok: false, error: "missing barcode" };
  var added = saveScans_([data], auth.user.username, data.device);
  return added ? { ok: true } : { ok: true, duplicate: true };
}

// A whole stack in one request
function scans_(data) {
  var auth = auth_(data);
  if (!auth) return authFailed_(data);
  if (!Array.isArray(data.items)) return { ok: false, error: "missing items" };
  if (data.items.length > MAX_BATCH) return { ok: false, error: "too many items" };
  var items = data.items.filter(function (it) { return it && it.barcode; });
  return { ok: true, added: saveScans_(items, auth.user.username, data.device) };
}

var MAX_BATCH = 200;
var RESEND_CHECK_MS = 5 * 60000;   // scans older than this are also looked up in the sheet

// Adds the scans that aren't in the sheet yet and returns how many were added.
// Runs under the script lock (see doPost).
function saveScans_(items, username, device) {
  if (!items.length) return 0;
  var cache = CacheService.getScriptCache();
  var cacheKeys = items.filter(function (it) { return it.id; }).map(function (it) { return "scan:" + it.id; });
  var known = cacheKeys.length ? cache.getAll(cacheKeys) : {};
  var sheet = sheet_(SCANS, SCAN_HEADERS);
  var now = new Date();

  // A phone can resend a scan days later, if the app was closed before the answer
  // arrived. The cache forgets after 6 hours, so older scans are checked in the sheet.
  var times = items.map(function (it) { return it.scannedAt ? new Date(it.scannedAt).getTime() : NaN; });
  var old = times.filter(function (t) { return t < now.getTime() - RESEND_CHECK_MS; });
  var inSheet = old.length ? savedSince_(sheet, Math.min.apply(null, old)) : {};

  var seen = {}, rows = [];
  items.forEach(function (it, i) {
    var key = scanKey_(it.barcode, times[i], username);
    if ((it.id && known["scan:" + it.id]) || (key && (inSheet[key] || seen[key]))) return;
    if (key) seen[key] = true;
    var lat = num_(it.lat), lng = num_(it.lng), acc = num_(it.acc);
    var hasLoc = lat !== "" && lng !== "";
    rows.push([
      "'" + it.barcode,                                 // apostrophe keeps leading zeros
      now,                                              // time received
      isNaN(times[i]) ? "" : new Date(times[i]),        // time scanned on the phone
      device || "",
      username,
      lat,
      lng,
      acc === "" ? "" : Math.round(acc),
      hasLoc ? "https://maps.google.com/?q=" + lat + "," + lng : "",
      { camera: "מצלמה", manual: "הקלדה", photo: "צילום ערימה" }[it.source] || ""
    ]);
  });

  if (rows.length) {
    var first = sheet.getLastRow() + 1;
    var missing = first + rows.length - 1 - sheet.getMaxRows();
    if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing);
    sheet.getRange(first, 1, rows.length, SCAN_HEADERS.length).setValues(rows);
    SpreadsheetApp.flush();   // written before the lock is released, so the next phone gets the next free row
  }
  var remember = {};
  cacheKeys.forEach(function (k) { remember[k] = "1"; });
  if (cacheKeys.length) cache.putAll(remember, 21600);   // 6 hours
  return rows.length;
}

// Same tote, same second, same user = the same scan
function scanKey_(barcode, time, username) {
  return isNaN(time) ? "" : String(barcode).trim() + "|" + Math.round(time / 1000) + "|" + key_(username);
}

// Scans already in the sheet that were received after the given time.
// Rows are in order of arrival, so it reads from the bottom up and stops when it is far enough back.
function savedSince_(sheet, since) {
  var out = {}, stop = since - 86400000;   // one day of slack for phones with a wrong clock
  var last = sheet.getLastRow(), CHUNK = 1000;
  while (last >= 2) {
    var first = Math.max(2, last - CHUNK + 1);
    var values = sheet.getRange(first, 1, last - first + 1, 5).getValues();
    values.forEach(function (v) {
      if (v[2] instanceof Date) out[scanKey_(v[0], v[2].getTime(), v[4])] = true;
    });
    if (values[0][1] instanceof Date && values[0][1].getTime() < stop) break;
    last = first - 1;
  }
  return out;
}

// ============ Reading tote numbers from a photo of a stack ============
// Google's text recognition runs when Drive converts an image into a Google Doc.
// The Doc exists only for the few seconds it takes to read it, then it is
// deleted permanently (not moved to the trash). Needs the "Drive API" service
// added in the Apps Script editor (Services → + → Drive API).

var OCR_PREFIX = "tote-ocr-tmp-";
// Tote numbers: exactly 6 digits, first digit 2, 3 or 4, printed as "NN NN NN"
var TOTE_PATTERN = /(?:^|[^\d])([234]\d) (\d{2}) (\d{2})(?![\d])/g;

function ocr_(data) {
  var auth = auth_(data);
  if (!auth) return authFailed_(data);
  if (!data.image) return { ok: false, error: "missing image" };
  if (typeof Drive === "undefined") return { ok: false, error: "קריאת תמונות לא הופעלה בשרת (Drive API)" };

  var blob = Utilities.newBlob(Utilities.base64Decode(data.image), "image/jpeg", "photo.jpg");
  var name = OCR_PREFIX + Date.now() + "-" + Math.floor(Math.random() * 1e6);
  var id = null;
  try {
    id = createOcrDoc_(name, blob);
    var text = DocumentApp.openById(id).getBody().getText();
    return { ok: true, numbers: toteNumbers_(text) };
  } finally {
    if (id) { try { Drive.Files.remove(id); } catch (e) {} }   // permanent delete, skips the trash
    cleanupOcrLeftovers_();
  }
}

function createOcrDoc_(name, blob) {
  if (Drive.Files.create) {   // Drive API v3 (default for new projects)
    return Drive.Files.create({ name: name, mimeType: MimeType.GOOGLE_DOCS }, blob, { ocrLanguage: "en", fields: "id" }).id;
  }
  return Drive.Files.insert({ title: name }, blob, { ocr: true, ocrLanguage: "en" }).id;   // v2
}

function toteNumbers_(text) {
  var seen = {}, out = [], m;
  TOTE_PATTERN.lastIndex = 0;
  while ((m = TOTE_PATTERN.exec(text)) !== null) {
    var n = m[1] + m[2] + m[3];
    if (!seen[n]) { seen[n] = true; out.push(n); }
  }
  return out;
}

// Removes temporary OCR files left behind by an interrupted request (checked every 15 minutes)
function cleanupOcrLeftovers_() {
  var cache = CacheService.getScriptCache();
  if (cache.get("ocrClean")) return;
  cache.put("ocrClean", "1", 900);
  try {
    var cutoff = Date.now() - 5 * 60000, files;
    if (Drive.Files.create) {
      files = (Drive.Files.list({ q: "name contains '" + OCR_PREFIX + "' and trashed = false", fields: "files(id,createdTime)", pageSize: 100 }).files || [])
        .map(function (f) { return { id: f.id, t: new Date(f.createdTime).getTime() }; });
    } else {
      files = (Drive.Files.list({ q: "title contains '" + OCR_PREFIX + "' and trashed = false", maxResults: 100 }).items || [])
        .map(function (f) { return { id: f.id, t: new Date(f.createdDate).getTime() }; });
    }
    files.forEach(function (f) { if (f.t < cutoff) { try { Drive.Files.remove(f.id); } catch (e) {} } });
  } catch (e) {}
}

function listUsers_(data) {
  var auth = auth_(data);
  if (!auth) return authFailed_(data);
  if (auth.user.role !== "admin") return { ok: false, error: "אין הרשאת מנהל" };

  var lastSeen = {};
  readRows_(SESSIONS, SESSION_HEADERS).forEach(function (r) {
    var t = r.values[3] instanceof Date ? r.values[3].getTime() : 0;
    if (!lastSeen[r.values[1]] || t > lastSeen[r.values[1]]) lastSeen[r.values[1]] = t;
  });

  var users = readRows_(USERS, USER_HEADERS).map(function (r) {
    var u = rowToUser_(r.values);
    var p = publicUser_(u);
    p.active = u.active;
    p.lastSeen = lastSeen[u.username] ? new Date(lastSeen[u.username]).toISOString() : "";
    return p;
  });
  return { ok: true, users: users, me: auth.user.username };
}

function saveUser_(data) {
  var auth = auth_(data);
  if (!auth) return authFailed_(data);
  if (auth.user.role !== "admin") return { ok: false, error: "אין הרשאת מנהל" };

  var u = data.user || {};
  var username = normUser_(u.username);
  if (!/^[a-z0-9._-]{2,30}$/.test(username)) {
    return { ok: false, error: "מספר עובד: 2–30 תווים (ספרות, או אותיות באנגלית)" };
  }
  var role = u.role === "admin" ? "admin" : "user";
  var active = u.active !== false;
  var password = String(u.password || "");
  if (password && password.length < 4) return { ok: false, error: "סיסמה: לפחות 4 תווים" };

  if (username === auth.user.username && (role !== "admin" || !active)) {
    return { ok: false, error: "לא ניתן להסיר הרשאת מנהל או להשבית את המשתמש שלך" };
  }

  var result = upsertUser_(username, String(u.name || "").trim(), role, active, password, !!u.isNew);
  if (!result.ok) return result;

  // Disabling a user or resetting their password signs them out everywhere
  if (!active || password) {
    deleteSessions_(function (row) { return key_(row[1]) === key_(username); });
  }
  // Send the updated list back so the admin screen doesn't need a second request
  return listUsers_(data);
}

// ============ Log tab: why sign-ins fail, camera errors from phones ============

function authFailed_(data) {
  logRow_("signed_out", authFail_, "", data);
  return { ok: false, auth: false, reason: authFail_ };
}

// Called by the app (camera errors etc.). Works without a session; text is capped.
function log_(data) {
  var auth = data.token ? auth_(data) : null;
  logRow_(String(data.event || "app").slice(0, 40), String(data.detail || "").slice(0, 500), auth ? auth.user.username : "", data);
  return { ok: true };
}

function logRow_(event, detail, user, data) {
  try {
    sheet_(LOG, LOG_HEADERS).appendRow([new Date(), "'" + event, "'" + detail, "'" + (user || ""),
      "'" + String(data.device || "").slice(0, 40), "'" + String(data.ua || "").slice(0, 300)]);
  } catch (e) {}
}

// ============ Users & sessions ============
// Sessions and users are kept in Google's cache for 10 minutes, so most
// requests don't need to read the Users / Sessions tabs at all.
// Changes made through the app clear the cache right away; changes typed
// directly into the Users tab take up to 10 minutes to apply.

var CACHE_SECONDS = 600;

function cacheSession_(tokenHash, username, createdMs) {
  CacheService.getScriptCache().put("sess:" + tokenHash, JSON.stringify({ u: username, c: createdMs }), CACHE_SECONDS);
}

var authFail_ = "";   // why the last auth_ call failed, for the Log tab

function auth_(data, touch) {
  authFail_ = "no_token";
  if (!data.token) return null;
  var th = sha_(data.token);
  var cache = CacheService.getScriptCache();
  var hit = touch ? null : cache.get("sess:" + th);
  var username, created;

  if (hit) {
    hit = JSON.parse(hit);
    username = hit.u; created = hit.c;
  } else {
    var rows = readRows_(SESSIONS, SESSION_HEADERS), found = null;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].values[0] === th) { found = rows[i]; break; }
    }
    if (!found) { authFail_ = "session_not_found"; return null; }
    username = key_(found.values[1]);
    created = found.values[2] instanceof Date ? found.values[2].getTime() : 0;
    if (touch) {
      sheet_(SESSIONS, SESSION_HEADERS).getRange(found.row, 4).setValue(new Date());
      dirty_(SESSIONS);
    }
    cacheSession_(th, username, created);
  }

  if (Date.now() - created > SESSION_DAYS * 86400000) { authFail_ = "expired"; return null; }
  var user = findUser_(username);
  if (!user) { authFail_ = "user_not_found:" + username; return null; }
  if (!user.active) { authFail_ = "inactive:" + username; return null; }
  authFail_ = "";
  return { user: user };
}

function upsertUser_(username, name, role, active, password, mustBeNew) {
  var sheet = sheet_(USERS, USER_HEADERS);
  var rows = readRows_(USERS, USER_HEADERS);   // fresh from the sheet: row numbers must be exact
  var result = null;
  for (var i = 0; i < rows.length && !result; i++) {
    if (key_(rows[i].values[0]) !== key_(username)) continue;
    if (mustBeNew) return { ok: false, error: "מספר העובד כבר קיים" };
    var row = rows[i].row;
    sheet.getRange(row, 2, 1, 3).setValues([["'" + name, role, active]]);
    if (password) {
      var salt = Utilities.getUuid();
      sheet.getRange(row, 5, 1, 2).setValues([[salt, "'" + hash_(salt, password)]]);
    }
    result = { ok: true };
  }
  if (!result) {
    if (!password) return { ok: false, error: "למשתמש חדש חובה להגדיר סיסמה" };
    var s = Utilities.getUuid();
    sheet.appendRow(["'" + username, "'" + name, role, active, s, "'" + hash_(s, password), new Date()]);
    result = { ok: true };
  }
  dirty_(USERS);
  CacheService.getScriptCache().remove("users");
  return result;
}

function allUsers_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get("users");
  if (hit) return JSON.parse(hit);
  var users = readRows_(USERS, USER_HEADERS).map(function (r) { return rowToUser_(r.values); });
  cache.put("users", JSON.stringify(users), CACHE_SECONDS);
  return users;
}

// Employee numbers like 80567 come back from Sheets as numbers: always compare as text
function key_(v) { return String(v === null || v === undefined ? "" : v).trim().toLowerCase(); }

function findUser_(username) {
  var k = key_(username);
  var users = allUsers_();
  for (var i = 0; i < users.length; i++) {
    if (key_(users[i].username) === k) return users[i];
  }
  return null;
}

function rowToUser_(v) {
  return {
    username: key_(v[0]),
    name: String(v[1] || ""),
    role: v[2] === "admin" ? "admin" : "user",
    active: v[3] === true || String(v[3]).toUpperCase() === "TRUE",
    salt: String(v[4]),
    hash: String(v[5])
  };
}

function publicUser_(u) {
  return { username: u.username, name: u.name || u.username, role: u.role };
}

function deleteSessions_(match) {
  var sheet = sheet_(SESSIONS, SESSION_HEADERS);
  var rows = readRows_(SESSIONS, SESSION_HEADERS);
  var cache = CacheService.getScriptCache();
  for (var i = rows.length - 1; i >= 0; i--) {
    if (match(rows[i].values)) {
      sheet.deleteRow(rows[i].row);
      cache.remove("sess:" + rows[i].values[0]);
    }
  }
  dirty_(SESSIONS);
}

// ============ Sheet helpers ============

// Per-request memory: each tab is opened and read at most once per request
var sheetMemo_ = {};
var rowsMemo_ = {};
function dirty_(name) { delete rowsMemo_[name]; }

function sheet_(name, headers) {
  if (sheetMemo_[name]) return sheetMemo_[name];
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    var first = ss.getSheets()[0];
    if (name === SCANS && first.getLastRow() === 0) {
      sheet = first.setName(name);       // reuse an empty first tab
    } else {
      sheet = ss.insertSheet(name);
    }
  }
  // Make sure the header row is complete (older versions had fewer columns).
  // Checked at most every 6 hours, not on every request.
  var cache = CacheService.getScriptCache();
  var hdrKey = "hdr:" + name + ":" + headers.length;
  if (!cache.get(hdrKey) || sheet.getLastRow() === 0) {
    var current = sheet.getLastColumn() ? sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0] : [];
    if (current.length < headers.length || current[0] !== headers[0]) {
      if (sheet.getLastRow() === 0) sheet.appendRow(headers);
      else if (current[0] === headers[0]) sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      else { sheet.insertRowBefore(1); sheet.getRange(1, 1, 1, headers.length).setValues([headers]); }
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, headers.length).setFontWeight("bold");
    }
    cache.put(hdrKey, "1", 21600);
  }
  sheetMemo_[name] = sheet;
  return sheet;
}

function readRows_(name, headers) {
  if (rowsMemo_[name]) return rowsMemo_[name];
  var sheet = sheet_(name, headers);
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var values = sheet.getRange(2, 1, last - 1, headers.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    if (values[i][0] !== "") out.push({ row: i + 2, values: values[i] });
  }
  rowsMemo_[name] = out;
  return out;
}

// ============ Utilities ============

function hash_(salt, password) {
  var h = password;
  for (var i = 0; i < HASH_ROUNDS; i++) {
    h = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + h, Utilities.Charset.UTF_8));
  }
  return h;
}

function sha_(text) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8));
}

function normUser_(s) {
  return String(s || "").trim().toLowerCase();
}

function num_(x) {
  var n = Number(x);
  return x === null || x === undefined || x === "" || isNaN(n) ? "" : n;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============ Sheet menu: create the first admin ============

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Tote Scanner")
    .addItem("Create admin user", "createAdmin")
    .addSeparator()
    .addItem("Import users from the Import tab", "importUsers")
    .addSeparator()
    .addItem("Check photo reading setup", "checkPhotoSetup")
    .addToUi();
}

// Running this once also asks for the Drive / Docs permissions photo reading needs
function checkPhotoSetup() {
  var ui = SpreadsheetApp.getUi();
  if (typeof Drive === "undefined") {
    ui.alert("Photo reading is not enabled yet.\n\nIn the Apps Script editor: Services (left side) → + → Drive API → Add.\n" +
             "Then save, redeploy (Manage deployments → ✏️ → New version) and run this check again.");
    return;
  }
  var doc = DocumentApp.create(OCR_PREFIX + "check");   // proves Docs access, then removed right away
  Drive.Files.remove(doc.getId());
  ui.alert("Photo reading is ready. ✓\nRemember to redeploy (Manage deployments → ✏️ → New version) if you haven't yet.");
}

// ============ Sheet menu: bulk import users ============
// Fill the "Import" tab (Username, Name, Password, Role), then run the menu item.
// Existing usernames are updated; blank Password / Name / Role cells keep their current values.
// New users with a blank password get a random 6-digit one, written into the row.

var IMPORT = "Import";
var IMPORT_HEADERS = ["Username", "Name", "Password", "Role", "Result"];

function importUsers() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(IMPORT);

  if (!sheet || sheet.getLastRow() < 2) {
    if (!sheet) {
      sheet = ss.insertSheet(IMPORT);
      sheet.appendRow(IMPORT_HEADERS);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, IMPORT_HEADERS.length).setFontWeight("bold");
      sheet.getRange("A:C").setNumberFormat("@");   // keep passwords like 0123 as typed
    }
    ss.setActiveSheet(sheet);
    ui.alert("Fill the Import tab: Username, Name, Password, Role (user / admin, or סורק / מנהל).\n" +
             "Leave Password empty to get a random one. Then run this menu item again.");
    return;
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var created = 0, updated = 0, failed = 0;
  try {
    var n = sheet.getLastRow() - 1;
    var rows = sheet.getRange(2, 1, n, 4).getDisplayValues();
    var seen = {};
    var passwords = [], results = [];

    for (var i = 0; i < rows.length; i++) {
      var username = normUser_(rows[i][0]);
      var name = String(rows[i][1]).trim();
      var password = String(rows[i][2]).trim();
      var roleText = String(rows[i][3]).trim().toLowerCase();
      var result;

      if (!username) {
        result = "";
      } else if (!/^[a-z0-9._-]{2,30}$/.test(username)) {
        result = "✗ מספר עובד לא תקין";
      } else if (seen[username]) {
        result = "✗ מופיע פעמיים ברשימה";
      } else if (password && password.length < 4) {
        result = "✗ סיסמה קצרה מ-4 תווים";
      } else {
        seen[username] = true;
        var existing = findUser_(username);
        // Empty Role / Name cells keep an existing user's current values
        var role = (roleText === "admin" || roleText === "מנהל") ? "admin"
                 : (roleText === "user" || roleText === "סורק") ? "user"
                 : existing ? existing.role : "user";
        if (!name && existing) name = existing.name;
        if (!existing && !password) password = String(Math.floor(100000 + Math.random() * 900000));
        // Keep an existing user's active state
        var r = upsertUser_(username, name, role, existing ? existing.active : true, password, false);
        if (!r.ok) {
          result = "✗ " + r.error;
        } else {
          if (existing && password) deleteSessions_(function (row) { return key_(row[1]) === key_(username); });
          result = existing ? (password ? "✓ עודכן + סיסמה חדשה" : "✓ עודכן") : "✓ נוצר";
        }
      }
      if (result.charAt(0) === "✓") { if (result.indexOf("נוצר") > 0) created++; else updated++; }
      else if (result) failed++;
      passwords.push([password]);
      results.push([result]);
    }
    sheet.getRange(2, 3, n, 1).setNumberFormat("@").setValues(passwords);
    sheet.getRange(2, 5, n, 1).setValues(results);
  } finally {
    lock.releaseLock();
  }

  ui.alert("Created: " + created + "   Updated: " + updated + "   Errors: " + failed + "\n\n" +
           "See the Result column. After handing out the passwords, delete the passwords " +
           "from the Import tab (or delete the tab).");
}

function createAdmin() {
  var ui = SpreadsheetApp.getUi();
  var r1 = ui.prompt("Create admin", "Username (English letters / numbers):", ui.ButtonSet.OK_CANCEL);
  if (r1.getSelectedButton() !== ui.Button.OK) return;
  var username = normUser_(r1.getResponseText());
  if (!/^[a-z0-9._-]{2,30}$/.test(username)) { ui.alert("Invalid username"); return; }

  var r2 = ui.prompt("Create admin", "Password (at least 4 characters):", ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() !== ui.Button.OK) return;
  var password = r2.getResponseText();
  if (password.length < 4) { ui.alert("Password too short"); return; }

  var r3 = ui.prompt("Create admin", "Display name (optional):", ui.ButtonSet.OK_CANCEL);
  if (r3.getSelectedButton() !== ui.Button.OK) return;

  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    upsertUser_(username, r3.getResponseText().trim(), "admin", true, password, false);
  } finally {
    lock.releaseLock();
  }
  ui.alert("Admin \"" + username + "\" is ready. Sign in to the app with it.");
}
