# Tote Scanner

A phone web app that scans tote barcodes and QR codes and saves each scan to the **arkaliot_scanner** Google Sheet, with the user who scanned it and the phone's location.

App: https://neliahg.github.io/tote-scanner/

## Files
- `index.html`: the app (login, scanner, user management)
- `manifest.webmanifest`, `sw.js`, `icons/`: let phones save the app to the home screen
- `apps-script/Code.gs`: the Google Apps Script backend that writes to the sheet

## Sheet tabs (created automatically)
| Tab | Columns |
|---|---|
| **Scans** | Barcode, Received, Scanned, Device, User, Latitude, Longitude, Accuracy (m), Map, Source (מצלמה / הקלדה / צילום ערימה) |
| **Users** | Username, Name, Role, Active, Salt, Hash, Created |
| **Sessions** | TokenHash, Username, Created, LastSeen, Device |

Passwords and login tokens are stored only as hashes. Don't edit the Salt / Hash / TokenHash columns by hand.

## Setup / updating the script
1. In the sheet: **Extensions → Apps Script**, replace the code with `apps-script/Code.gs`, Save.
2. **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy.**
   Editing the existing deployment keeps the same `/exec` URL (the one in `SCRIPT_URL` in `index.html`).
3. **Photo reading (one time):** in the Apps Script editor, **Services → ➕ → Drive API → Add**. Then reload the sheet and run **Tote Scanner → Check photo reading setup** (approve the permissions it asks for), and redeploy as in step 2.
4. **First admin:** reload the sheet → menu **Tote Scanner → Create admin user** (authorize on first run).

## Users
- Sign in once per phone; the login is kept for 365 days.
- Admins see a **משתמשים** button: add users, change display name or role (סורק / מנהל), reset passwords, deactivate.
- Deactivating a user or resetting their password signs them out on every phone.
- 15 wrong passwords lock that username for 15 minutes.
- An admin can't remove their own admin role or deactivate themselves.
- **Many users at once:** in the sheet, menu **Tote Scanner → Import users from the Import tab**. The first run creates an **Import** tab with columns Username, Name, Password, Role (user / admin, or סורק / מנהל). Paste the list, run the menu item again, and check the Result column.
  - An empty Password gives a new user a random 6-digit password, written into the row.
  - Existing usernames are updated; empty Password / Name / Role cells keep their current values.
  - After handing out the passwords, delete them from the Import tab.
- Manage users in the app, not by typing in the Users tab: the script caches users and logins for 10 minutes, so direct edits to the tab can take up to 10 minutes to apply.

## Log tab (troubleshooting)
The script writes a row to a **Log** tab in the sheet when:
- the server refuses a sign-in (`signed_out`, with the reason: `session_not_found`, `expired`, `user_not_found:…`, `inactive:…`);
- a phone can't open the camera (`camera_error`, with the browser's error), or the camera opens with no picture (`camera_no_picture`).
Each row has the user, device id and phone/browser, so iPhone problems can be told apart from Android ones.

## iPhone
- Stack photo (📷 צילום ערימה) uses the iPhone's own camera, works without the live scanner, and doesn't save to the photo library.
- If the live camera won't open or shows no picture, a help sheet explains why and offers 📷 צילום ברקוד / 📷 צילום ערימה with the phone's camera. Also reachable from „📷 המצלמה לא נפתחת?”.

## Home-screen shortcut
- **📲 שמור קיצור דרך בדף הבית** appears on the login and scan screens.
  - Android (Chrome): opens the phone's own install prompt; the app then opens full screen from its icon.
  - iPhone: Apple doesn't allow a site to open that prompt, so the button shows the steps: Share → „הוסף למסך הבית” → „הוסף” (Safari only).
  - Hidden when the app is already opened from the home screen.
- On iPhone, the home-screen app keeps its own login, so users sign in once more there.
- `sw.js` caches nothing, so the home-screen app always loads the latest version.

## Scanning
- Tap **התחל סריקה** to start the camera and location (a tap is required on iPhone).
- If the wrong camera opens (front, or a blurry ultra-wide lens), tap **🔄 החלף מצלמה** under the camera until the right one shows. The phone remembers the choice. The button only appears on phones with more than one camera.
- **Stack photo:** with the camera running, tap **📷 צילום ערימה** to enter photo mode: barcode reading pauses (no beeps), the view widens, and **📸 צלם** takes the photo (**ביטול** goes back). The numbers are read in the background (about 5–10 s) while scanning continues; tap **📷 תוצאות מוכנות** to review the list, untick anything wrong, and tap **שמור**. Only numbers of exactly 6 digits starting with 2, 3 or 4 are accepted. Totes already scanned in this session are unticked.
  - The photo is taken inside the app, so it never goes to the phone's gallery, and it's dropped from memory after saving or cancelling.
  - The server reads it with Google's text recognition by converting it into a temporary Google Doc in the script owner's Drive, which is deleted permanently (not to the trash) right after reading. Leftovers from interrupted requests are removed automatically after 5 minutes.
  - Needs a connection at the time of the photo.
- To type a code, tap **⌨ הקלדת ברקוד** under the camera; typed codes are always accepted, even if they repeat the last one.
- A code is accepted only after the camera reads the exact same value 3 times in a row (stops misreads from blurry frames). Then a 1-second pause before the next code.
- The same code twice in a row is ignored; a different code in between allows it again.
- Waiting scans are sent together in one request, so a full stack takes seconds. Leaving the app sends whatever is left; opening it again continues right away.
- A colored line shows the state: yellow = still sending, red = not sent, green = all sent.
- Without a connection, scans wait on the phone (⏳) and are sent when the app is open and the connection returns (✓). A scan sent twice is saved once (same tote, second and user).
  Unsent scans belong to the user who scanned them, and are sent the next time that user is signed in on that phone.
- Location is attached when the phone has a fix from the last 2 minutes. Indoors, accuracy is typically 10–50 m.
