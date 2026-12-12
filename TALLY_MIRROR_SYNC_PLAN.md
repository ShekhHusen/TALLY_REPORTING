# Tally → Firebase Mirror Sync — Plan

**Lakshya:** Tally hi asli hisaab rahe. Firebase uski poori copy rakhe, taaki Tally band ho tab bhi purana data dikhe. Sync sirf badla hua data bheje. Statement khud bataye ki wo Tally se mil raha hai ya nahi, taaki manual matching ki zaroorat na pade.

---

## 1. Abhi kya hota hai (code se)

| Hissa | Abhi | Dikkat |
|---|---|---|
| Voucher save | `executeFirestorePush` (`src/utils/tallyFirestorePush.js`) — id = Tally GUID, new/changed/cancelled pehchanta hai | Theek hai, ise hi use karenge |
| Balance | FY doc me `totalDebit/totalCredit` me delta **joda** jata hai (line 323) | Ek galti hamesha reh jaati hai (double push, Dr/Cr ulta, Excel + Tally dono) |
| Incremental sync | AlterID se naye/badle vouchers (`fetchIncrementalVouchers`) | **Deleted** voucher kabhi nahi aata |
| Opening | FY doc `openingBalance` — import ya hath se (`EditAccountModal`) | Tally se kabhi mila nahi |
| Manual entry | `PushTransactionModal` → `addDoc` (random id), `transactionOperations` edit/delete | Tally me nahi hote, isliye app ≠ Tally |
| Jaanch | Compare tab (hath se) | Roz chalana padta hai |

---

## 2. Naya design (ek nazar me)

```
Tally ──(1) pehchaan list: GUID + AlterID + date + cancelled   ← chhoti, poora FY ek request
      ──(2) ledger balances: opening + closing                 ← 1–2 request
      ──(3) sirf badle hue vouchers poore                      ← date-windows me
                         │
                  diff with Firebase "month index"             ← har mahine 1 read
                         │
Firebase ←── sirf naya / badla likho, Tally me nahi hai to hatao, balance Tally wala
```

### Naya Firestore data

1. **`syncIndex/{fyId}_{YYYY-MM}`** (naya collection, har mahine ek doc)
   `{ fyId, month, vouchers: { [guid]: alterId }, count, syncedAt }`
   - Ek mahine me ~1,500 voucher ≈ 100–150 KB (limit 1 MB).
   - Sirf Tally se aaye voucher isme hote hain, isliye manual entry kabhi delete nahi hogi.
2. **FY balance doc** (`accounts/{id}/fiscalYears/{fyId}`) me naye fields:
   `tallyOpening, tallyClosing, tallySyncedAt, inSync (true/false)`.
   - Opening Tally se aayegi.
   - `inSync` = opening + vouchers ka Dr − Cr, Tally closing ke barabar hai ya nahi.
3. **Transaction** me `source: 'tally' | 'manual'`.
   - Purane docs: GUID/`nogid-` id = tally, random id = manual. Migration likhne ki zaroorat nahi; padhte waqt yahi niyam lagega.
4. **`fiscalYears/{id}.locked`** — band FY ka sync kabhi nahi chalega.

---

## 3. Kaam ke steps

### Step 1 — Tally se "pehchaan" aur balance (`src/utils/tallyService.js`)
- `buildVoucherFingerprintXML` + `fetchVoucherFingerprints(company, fromIso, toIso)`.
  - Sirf `GUID, ALTERID, DATE, ISCANCELLED, ISOPTIONAL` fetch karega.
  - Bada ho to `fetchInDateWindows` se tukdon me (ye pichhle fix me ban chuka hai).
- **Sabse pehle asli Tally pe check:** poore FY ki list ka size aur time. Andaza: ~100 byte/voucher, yaani ek request me ho jana chahiye.
- `loadTallyBalances` (`tallyCompare.js`) ko hi balance ke liye use karna (FY start se closing — pichhla fix).

### Step 2 — Month index (`src/utils/syncIndex.js`, naya)
- `loadIndexes(fy)` → FY ke ≤12 docs (1 query).
- `saveIndexes(changedMonths)` → sirf badle mahine likhe.
- **Pehli baar (bootstrap):** FY ke saare transactions Firebase se ek baar padh ke index banao.
  - Isme jitne voucher hain, utne reads lagenge (ek hi baar).
  - Yahi step purani gadbad pakdega: duplicate (`nogid-…` + GUID), Tally me delete ho chuke voucher, aur do baar aaye voucher.

### Step 3 — Mirror engine (`src/utils/tallyMirror.js`, naya)
- `planMirror(fy)` — **kuch nahi likhta**, sirf bataata hai:
  - Naye (Tally me hai, index me nahi).
  - Badle (AlterID alag).
  - Hatane wale (index me hai, Tally me nahi; ya ab cancelled/optional).
  - Kitne accounts ka balance badlega, aur kitne `inSync = false` honge.
- `applyMirror(plan)`:
  1. Badle/naye vouchers ki **sirf unki dates** ke window Tally se laao (`fetchVouchers` windowed), GUID se chhanto.
  2. `executeFirestorePush` se likho.
     - Hatane wale `{ ...old, isCancelled: true, cancelReason: 'deleted' }` ban ke jaate hain. Pipeline ye pehle se samajhta hai, aur balance bhi ulta kar deta hai.
  3. Index update.
  4. Tally balance FY docs me (sirf badle hue), `inSync` set.
- Manual (`source: 'manual'`) vouchers ko kabhi nahi chhuta.

### Step 4 — Khud theek hona (self-heal)
- Mirror ke baad jin accounts ka `inSync = false` hai (aam taur pe 0), unpe per-account repair chalega.
  - Ye Compare tab ka hi code hai: `fetchTallyAccountVouchers` → `compareAccountVouchers` → missing/changed push, extra hatao.
  - Ek baar me max ~20 accounts; baaki list me dikhenge.

### Step 5 — Balance ka niyam (`tallyFirestorePush.js`)
- **Tally wale accounts:** opening aur closing hamesha Tally se. `totalDebit/totalCredit` vouchers se (delta jaisa abhi), aur jaanch `inSync` se.
- **Sirf-app accounts (manual):** jaisa abhi hai.
- "Sync Balances" (`ImportCenter.jsx`) aur Compare ka "Use Tally opening" tab bhi rahenge, lekin roz ki zaroorat nahi.

### Step 6 — UI
- **Tally Sync tab → "Mirror Sync" card:**
  - Aakhri sync ka samay aur status.
  - **"Sync now"** button.
  - **Pehli baar:** preview (X naye, Y badle, Z hatane, N accounts) → **Confirm** ke baad hi likhega.
  - Result: kya hua, aur kaunse account abhi bhi nahi mil rahe.
- **Auto:** jab connector online ho → app khulne pe ek mirror, phir har 30 min.
  - Incremental AlterID sync (abhi wala) chalta rahega.
  - Mirror sirf current FY (aur pichhla FY agar locked nahi) pe chalega.
- **Statement (`AccountStatementModal.jsx`):** upar badge, koi extra read nahi (FY doc se hi):
  - `✓ Tally se mila · 6 Dec 3:40 PM`, ya
  - `⚠ Tally se nahi mil raha — Sync karo`.
- **Settings → Fiscal Years:** "Lock" toggle.
- **Tally voucher ko app me edit/delete:** band. "Tally me badlo" message dikhega, kyunki agla sync wapas Tally jaisa kar dega.
  - Manual entry wale pe pehle jaisa chalega.

### Step 7 — Firestore rules
- `syncIndex` ke liye admin read/write rule.

---

## 4. Firestore ka kharcha

| Kaam | Reads | Writes |
|---|---|---|
| Pehli baar (har FY, ek hi baar) | Us FY ke Firebase vouchers jitne | Sirf jo galat/missing hain + ~12 index + jinka balance badla (max ~722) |
| Roz ka mirror | ~12 (index) + badle vouchers | Badle vouchers + badle index + badle balance |
| Locked FY | 0 | 0 |
| Statement kholna | Abhi jitna hi (badge FY doc se) | 0 |

Free plan: roz 50,000 reads aur 20,000 writes. Roz ka kaam 1% se kam.

---

## 5. Aapke faisle (implement se pehle)

1. **App me manual entry** (Import tab → "Push Transaction"): Tally wali company ke liye **band** karein (entry Tally Entry tab se, jo Tally me jaati hai aur sync se wapas aati hai) — *recommended* — ya `manual` label ke saath chalne dein?
2. **Pehli baar mili purani gadbad** (duplicate, Tally me delete ho chuke): preview dikha ke **Confirm pe hatayein** (*recommended*), ya sirf list dikhayein?
3. **Auto mirror:** app khulne pe + har 30 min jab connector online ho (*recommended*), ya sirf button se?
4. **Purane FY lock** karne ka option chahiye? (*recommended: haan*)

---

## 6. Jaanch (verification)

1. **Node test** (scratchpad, nakli data): naya / badla / delete / cancel / optional / manual untouched / `nogid-` duplicate / do mahine me badli date — sab sahi plan.
2. **Asli Tally, dry run:** FY 83/84 pe `planMirror` → counts dekho (kuch likhega nahi). Inhe Compare tab ke nateeje se milao.
3. **Apply:** phir Compare tab me mismatch ~0 hona chahiye (sirf manual entry wale bachenge).
4. Dobara Sync now → "0 badla" aana chahiye (idempotent).
5. Tally me ek voucher **delete**, ek **cancel**, ek **edit** karo → Sync → teeno app me sahi.
6. Firebase console me us din ke reads/writes dekho.

---

## 7. Kram (order) aur andaza

| # | Kaam | Files |
|---|---|---|
| 1 | Fingerprint export + test asli Tally pe | `tallyService.js` |
| 2 | Month index + bootstrap | `syncIndex.js` (naya) |
| 3 | planMirror / applyMirror + node tests | `tallyMirror.js` (naya), `tallyFirestorePush.js` |
| 4 | Tally balance + `inSync` | `tallyFirestorePush.js`, `tallyCompare.js` |
| 5 | Mirror Sync card + auto | `TallySyncTab.jsx` |
| 6 | Statement badge, FY lock, edit/delete rok | `AccountStatementModal.jsx`, `SettingsTab.jsx`, `transactionOperations.js`, `PushTransactionModal.jsx` |
| 7 | Dry run → apply → verify asli data pe | — |

Steps 1–4 ek saath ek kaam hain (engine). Step 5–6 UI hai, engine ke baad.
