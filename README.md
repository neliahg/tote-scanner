# Tote Scanner

A phone web app that scans barcodes and QR codes on totes and saves each scan to a Google Sheet.

## Files
- `index.html`: the scanner app (camera, counter, scan log, sending to the Sheet)
- `apps-script/Code.gs`: the Google Apps Script that writes rows to the `Scans` sheet

## Setup
1. **Google Sheet:** open the sheet → Extensions → Apps Script → replace the code with `apps-script/Code.gs` → Save.
2. **Deploy:** Deploy → Manage deployments → Edit (pencil) → Version: *New version* → Deploy.
   Execute as: *Me*, Who has access: *Anyone*. The `/exec` URL stays the same.
3. **App:** `SCRIPT_URL` at the top of the script in `index.html` must match the `/exec` URL.
4. **Hosting:** GitHub repo → Settings → Pages → Source: *Deploy from a branch* → `main` / root.
   The app will be at `https://neliahg.github.io/tote-scanner/`. The camera needs HTTPS, which Pages provides.

## Sheet columns
| Barcode | Received | Scanned | Device |
|---|---|---|---|

## Behavior
- Tap **התחל סריקה** to start the camera. A tap is required on iPhone for the camera and sound.
- The same code scanned twice in a row is ignored; scanning a different code in between allows it again.
- If there's no connection, scans wait on the phone (⏳) and are sent automatically when the connection returns (✓).
