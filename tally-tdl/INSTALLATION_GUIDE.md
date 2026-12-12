# 🔌 Jay Baudhimai Tally Web Sync — Setup & Usage Guide (v2.3.0 Portable)

Yeh guide TallyPrime me **Web Reporting Connector (TDL)** ko kisi bhi computer aur kisi bhi alag-alag folders me setup karne ke liye hai.

---

## ⚡ Sabse Aasaan Setup: `JBTTallyConnector.exe` (recommended)

Ek hi file. Node.js, npm, Git ya folder path — kuch nahi chahiye.

1. `JBTTallyConnector.exe` Tally wale computer pe copy karo aur **double-click** karo.
   - Windows "protected your PC" dikhaye to **More info → Run anyway** (file signed nahi hai).
   - `tally.ini` Program Files me hota hai, isliye Windows ek baar **"Yes"** (admin) poochega.
2. Setup khud karta hai:
   - `%LOCALAPPDATA%\JBTTallyConnector` me install (admin ki zaroorat nahi)
   - Har TallyPrime ke `tally.ini` me TDL load + `Client Server=Both` + port 9000 (pehle `tally.ini.jbt-backup` banata hai)
   - Windows start hote hi connector chalu, Start menu + Desktop shortcut "JBT Tally Connector"
   - Cloudflare internet access + **pairing code** — status page browser me khul jata hai
3. TallyPrime khula tha to **ek baar band karke dobara kholo** (TDL load hone ke liye).
4. Doosre device pe web app → Tally Sync → Settings me pairing code ek baar daalo.

Roz ka kaam: kuch nahi. PC on, Tally khula → web app connected.

| Kaam | Kaise |
|---|---|
| Status / pairing code dekhna | Start menu → **JBT Tally Connector** (ya `http://localhost:3001`) |
| Firebase database / login badalna | Start menu → "JBT Tally Connector" → **Database ya login badlein** → config paste → Save (dobara install nahi) |
| Update | Naya `JBTTallyConnector.exe` double-click (pairing code wahi rehta hai) |
| Hatana | Settings → Apps → **JBT Tally Connector** → Uninstall |
| Log | `%LOCALAPPDATA%\JBTTallyConnector\connector.log` |

Connector sirf isi PC (`127.0.0.1`) pe sunta hai, isliye Windows Firewall popup nahi aata; bahar ke devices Cloudflare tunnel se aate hain. Office Wi-Fi URL chahiye to `%LOCALAPPDATA%\JBTTallyConnector\proxy-remote.json` me `"lanAccess": true` likho.

**Ek waqt me ek Tally PC:** sab PC ek hi Firebase field me apna tunnel URL likhte hain, aur har PC ka pairing code alag hota hai.

**Exe banana (developer):** `cd tally-proxy` → `npm install` → `npm run build:exe` → `tally-proxy/dist/JBTTallyConnector.exe` (~105 MB, git me commit nahi hota — Google Drive / GitHub Release se share karo).

Neeche ka manual setup (Node.js + folders) sirf development ke liye hai.

---

## 🌟 Dual Path Configuration (TDL & Proxy Kahi Bhi Ho Sakte Hain)

Ab aap Tally ke andar hi **dono paths** alag-alag specify kar sakte hain:
1. **TDL Folder Path**: Jahan `JayBaudhimaiWebSync.tdl`, `start-proxy-silent.vbs`, aur `stop-proxy.bat` rakhe hain.
2. **Proxy Folder Path**: Jahan `tally-proxy` (yani `server.js` aur `node_modules`) rakha hai.

> Dono folders chahe alag-alag drive me hon (jaise `C:\Tally\tally-tdl` aur `D:\Servers\tally-proxy`), yeh bilkul smooth kaam karega!

---

## 🔌 Zero-Touch Auto-Connect (v2.3)

Ek baar setup ke baad roz ka kaam bas itna hai: **TallyPrime kholo → web app khud connect ho jayega.** "Test Connection" dabane ki zaroorat nahi.

Kaise kaam karta hai:
1. Tally khulte hi TDL `start-proxy-silent.vbs` chalata hai. Proxy pehle se chal raha ho to dobara start nahi hota; `node_modules` na ho to pehli baar `npm install` khud ho jata hai.
2. Web app (Vercel live site) har 3 second me `http://localhost:3001` dhoondhta rehta hai aur Tally milte hi connect ho jata hai. Tally band karke dobara kholne par bhi khud reconnect hota hai.
3. Status pill batata hai kya chal raha hai: **Proxy Offline** (proxy band hai), **Waiting for TallyPrime** (proxy chal raha hai, Tally nahi mila), **No Company Open**, ya **Connected**.

One-time checklist (har PC par ek baar):
- TallyPrime me TDL load ho (neeche Step 1) aur Node.js install ho.
- Tally me **F1 > Settings > Connectivity** → "TallyPrime acts as" = **Server / Both**, Port = **9000**.
- Chrome pehli baar **local network / "apps and services on this device"** permission maange to **Allow** karein.

---

## 🌍 Remote Access — Doosre Computer / Office ke Bahar se (v2.4)

Live site HTTPS par hai, isliye browser doosre PC se `http://192.168.x.x` par jaane nahi deta. Iska hal **Cloudflare tunnel** hai:

1. Proxy start hote hi `cloudflared` chalata hai. Agar wo install nahi hai, to pehli baar Cloudflare ki official GitHub release se `tally-proxy\bin\cloudflared.exe` khud download ho jata hai.
2. Tunnel ek HTTPS URL deta hai (`https://xxxx.trycloudflare.com`). Naya URL internet pe chalne lage (aam taur pe 1–2 minute, status: "Getting ready"), tabhi proxy ise Firestore (`system/metadata.tallyTunnelUrl`) me daalta hai. Proxy band hone pe (Ctrl+C, `--stop`, update, uninstall) URL Firestore se hata diya jata hai; bijli jaane jaise achanak band hone pe agli start pe hatta hai.
3. Doosre devices par web app ye URL Firestore se khud utha leta hai. Proxy restart hone par URL badal jata hai, phir bhi devices naya URL apne aap pakad lete hain.

**Har naye device par sirf ek baar:**
- Tally PC par web app me **Tally Sync → Settings → Remote Access** se **pairing code** copy karein.
- Doosre device par web app kholein, "Pairing Code Required" box me code paste karke **Connect** dabayein. Code browser me save ho jata hai.

**Security:**
- Tally PC ke bahar se aane wali har request ko pairing code chahiye (LAN se aane wali bhi). Code `tally-proxy\proxy-remote.json` me rehta hai. Ye file git me nahi jaati.
- Code kisi ke saath share na karein. Code badalna ho to `proxy-remote.json` delete karke proxy restart karein. Naya code banega, aur sab devices ko dobara pair karna hoga.
- Tunnel band karna ho to `proxy-remote.json` me `"tunnelEnabled": false` kar dein.

Zaroori: Tally PC chalu ho, TallyPrime khula ho aur internet ho. Tabhi bahar se connection banega.

---

## ⚡ Quick 1-Minute Setup

### Step 1: TallyPrime Kholein
- TallyPrime open karein (Company open karein).
- Keyboard par **`F1`** (Help) → **`TDLs & Add-Ons`** → **`F4` (Manage Local TDLs)**.
- `JayBaudhimaiWebSync.tdl` load karein (agar pehle se loaded hai toh Tally restart karein).

### Step 2: Gateway of Tally par 'W' Dabayein
1. Gateway of Tally par **`W`** dabayein (Web Sync Connector).
2. Configuration screen khulegi jisme 2 boxes milenge:
   - **`TDL Folder Path :`** `[ C:\Users\dell\Documents\GitHub\TALLY_REPORTING\tally-tdl ]`
   - **`Proxy Folder Path :`** `[ C:\Users\dell\Documents\GitHub\TALLY_REPORTING\tally-proxy ]`
3. Agar kisi aur computer me hain, toh apne folders ka sahi path type ya paste (**Ctrl+V**) karein.
4. **`Ctrl + A`** dabakar **Save** kar dein!
5. **Bas!** Settings permanently save ho gayi hain.

---

## 🖥️ Screen Layout (Tally Ke Andar)

```
+----------------------------------------------------------------------------------+
| JAY BAUDHIMAI TRADERS - WEB REPORTING CONNECTOR                    v2.2 Portable |
| -------------------------------------------------------------------------------- |
|                                                                                  |
| [ 1. FOLDER PATH CONFIGURATION ]                                                 |
|           TDL Folder Path :  [C:\Users\dell\Documents\GitHub\TALLY_REPORTING\...]|
|         Proxy Folder Path :  [C:\Users\dell\Documents\GitHub\TALLY_REPORTING\...]|
|   --> TDL folder me scripts hoti hain aur Proxy folder me server.js hota hai    |
| -------------------------------------------------------------------------------- |
|                                                                                  |
| [ 2. CURRENT STATUS ]                                                            |
|          Active Company :  JBMT                                                  |
|            Sync Service :  ENABLED (Active)                                      |
|        Configured Ports :  Tally HTTP Port: 9000   |   Proxy Port: 3001          |
| -------------------------------------------------------------------------------- |
|                                                                                  |
| [ 3. CONNECTOR PREFERENCES ]                                                     |
|        Enable Web Sync :  [ Yes ]                                                |
|       Auto-Start Proxy :  [ Yes ]                                                |
|         Web Portal URL :  [ http://localhost:3000 ]                              |
| -------------------------------------------------------------------------------- |
| Quick Buttons: [F4] Open Portal  [F5] Start Proxy  [F6] Stop Proxy  [Alt+W] Toggle|
| Press Enter through fields to save, or press Ctrl+A to save immediately.        |
+----------------------------------------------------------------------------------+
```

---

## 🎮 Shortcut Keys & Quick Buttons

| Shortcut / Button | Function |
| :--- | :--- |
| **`W`** (Gateway of Tally) | Settings screen open karein jahan TDL aur Proxy dono paths set hote hain |
| **`Alt + W`** | Quick Sync ON / OFF Toggle |
| **`F4`** | Web Portal direct default browser me kholein |
| **`F5`** | Proxy Server manual start karein |
| **`F6`** | Proxy Server stop karein |
| **`Ctrl + A`** | Preferences ko permanently save karein |

---

## 💻 Kisi Naye Computer Par Setup Kaise Karein?

1. `tally-tdl` folder jahan marzi wahan rakhein (e.g. `C:\MyTDL`).
2. `tally-proxy` folder jahan marzi wahan rakhein (e.g. `D:\Apps\tally-proxy`).
3. `tally-proxy` folder me ek baar command prompt kholein aur `npm install` run karein.
4. TallyPrime me `JayBaudhimaiWebSync.tdl` load karein.
5. Gateway of Tally par **`W`** dabayein aur dono paths enter karke **`Ctrl + A`** se save kar dein!
