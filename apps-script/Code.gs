// Paste into the Google Sheet: Extensions → Apps Script.
// After saving: Deploy → Manage deployments → Edit → Version: "New version" → Deploy
// (this keeps the same /exec URL).

var SHEET_NAME = "Scans";

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000); // two phones scanning at once won't overwrite each other

  try {
    var data = JSON.parse(e.postData.contents);
    if (!data.barcode) return json_({ ok: false, error: "missing barcode" });

    // If the phone resends a scan after a dropped connection, don't add it twice
    var cache = CacheService.getScriptCache();
    if (data.id && cache.get(data.id)) return json_({ ok: true, duplicate: true });

    getSheet_().appendRow([
      "'" + data.barcode,                               // apostrophe keeps leading zeros
      new Date(),                                       // time received
      data.scannedAt ? new Date(data.scannedAt) : "",   // time scanned on the phone
      data.device || ""
    ]);

    if (data.id) cache.put(data.id, "1", 21600); // remember for 6 hours
    return json_({ ok: true });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

// Opening the /exec URL in a browser confirms the script is live
function doGet() {
  return json_({ ok: true, status: "tote-scanner running" });
}

function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    // New spreadsheet: reuse the first tab if it's empty, otherwise add a new tab
    var first = ss.getSheets()[0];
    if (first.getLastRow() === 0) {
      sheet = first;
      sheet.setName(SHEET_NAME);
    } else {
      sheet = ss.insertSheet(SHEET_NAME);
    }
    sheet.appendRow(["Barcode", "Received", "Scanned", "Device"]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
