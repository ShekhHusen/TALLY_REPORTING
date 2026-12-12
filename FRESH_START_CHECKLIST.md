# Fresh database (`tally-reporting`) — checklist

Purana project `jbmt-reporting` backup ki tarah waise hi rehne do.

## Code me ho chuka
- [x] App aur Tally proxy ka default project `tally-reporting`
- [x] `admin`/`admin` se khud admin ban jaane wala raasta band
- [x] Pehli sync me hi naye accounts group, address, contact aur Tally GUID ke saath bante hain
- [x] Purane FY ki sync current FY ke naam/details ko nahi badalti (sirf khaali field bharti hai)
- [x] Installer v1.0.1: purane PC ki setting ko khud naye project par le jaata hai, pairing code wahi rehta hai
- [x] `firestore.indexes.json` (indexes ki definition)

## Aapko karna hai

### 1. Login aur Firestore rules (isi kram me)
1. Firebase → Authentication → Sign-in method → **Email/Password** enable karo (sirf pehla switch; "Email link" nahi). Google on rehne do.
2. Naya code push/deploy karo (section 4 bhi dekho).
3. App me **Google** se login karo (admin).
4. **Users** tab kholo. Purane users par "Set a password to let them sign in" dikhega: Edit → status, naya password (kam se kam 8 akshar) → Save. Password user ko khud batao; baad me kahin dikhega nahi.
5. Ek user se login karke dekho.
6. `firestore.rules` ka poora text Firebase → Firestore Database → **Rules** me paste karke **Publish** karo.
   Rules local emulator par test ho chuke hain (157 checks pass). Step 1–5 poore hone se pehle publish mat karo, warna users login nahi kar payenge.
7. Publish ke baad admin aur ek user, dono se Accounts, Follow-ups, Employee aur Tally Sync kholkar dekho.
   Dikkat ho to usi page ke history se purane rules wapas la sakte ho.

Yaad rahe:
- User apna password upar profile menu se badalta hai. Bhool jaye to Super Admin Users tab se naya set karta hai.
- Users ko sirf Super Admin badal sakta hai. Employees ki salary sirf admin ko dikhti hai, baaki ko sirf apni.
- "Ek hi account dikhao" wali limit abhi band hai.
- Rules publish hone ke baad connector ko login chahiye (section 3, step 4). Login na dein to har Windows/connector restart ke baad Tally wale PC par app me ek baar **Tally Sync** tab kholna padega, tabhi doosre devices ko naya link milega.

### 2. Firestore indexes banao (har link kholo → Create / Save; banne me kuch minute)
1. [Account + date](https://console.firebase.google.com/v1/r/project/tally-reporting/firestore/indexes?create_composite=ClRwcm9qZWN0cy90YWxseS1yZXBvcnRpbmcvZGF0YWJhc2VzLyhkZWZhdWx0KS9jb2xsZWN0aW9uR3JvdXBzL3RyYW5zYWN0aW9ucy9pbmRleGVzL18QARoZChVpbnZvbHZlZEFjY291bnRzTG93ZXIYARoICgRkYXRlEAIaDAoIX19uYW1lX18QAg)
2. [Voucher type + date](https://console.firebase.google.com/v1/r/project/tally-reporting/firestore/indexes?create_composite=ClRwcm9qZWN0cy90YWxseS1yZXBvcnRpbmcvZGF0YWJhc2VzLyhkZWZhdWx0KS9jb2xsZWN0aW9uR3JvdXBzL3RyYW5zYWN0aW9ucy9pbmRleGVzL18QARoICgR0eXBlEAEaCAoEZGF0ZRACGgwKCF9fbmFtZV9fEAI)
3. [Account + type + date](https://console.firebase.google.com/v1/r/project/tally-reporting/firestore/indexes?create_composite=ClRwcm9qZWN0cy90YWxseS1yZXBvcnRpbmcvZGF0YWJhc2VzLyhkZWZhdWx0KS9jb2xsZWN0aW9uR3JvdXBzL3RyYW5zYWN0aW9ucy9pbmRleGVzL18QARoZChVpbnZvbHZlZEFjY291bnRzTG93ZXIYARoICgR0eXBlEAEaCAoEZGF0ZRACGgwKCF9fbmFtZV9fEAI)
4. [Fiscal year balances](https://console.firebase.google.com/v1/r/project/tally-reporting/firestore/indexes?create_exemption=ClVwcm9qZWN0cy90YWxseS1yZXBvcnRpbmcvZGF0YWJhc2VzLyhkZWZhdWx0KS9jb2xsZWN0aW9uR3JvdXBzL2Zpc2NhbFllYXJzL2ZpZWxkcy9meUlkEAIaCAoEZnlJZBAB)

### 3. Tally wale PC par naya installer
1. `tally-proxy/dist/JBTTallyConnector.exe` (**v1.1.0**) us PC par copy karke chalao.
2. Setup Firebase database poochhega: wahi rakhna ho to Enter, warna Firebase config paste karke Enter.
   (Ya setup file ke saath `firebase-config.txt` me config rakh do, to poochhega nahi.)
3. Tally band karke dobara kholo.
4. Rules publish karne ke baad: Users tab me ek alag user banao (sirf "Tally Entry" tab), phir status page → "Database ya login badlein" me uska username/password daalo.

**Baad me database badalna ho:** Tally wale PC par Start menu → "JBT Tally Connector" → "Database ya login badlein" → naya config paste → Save. Exe dobara install nahi karni, pairing code wahi rehta hai.
Web app ko bhi usi project par lana hoga: Vercel me `VITE_FIREBASE_*` badlo aur redeploy karo.

### 4. Vercel
`VITE_FIREBASE_*` variables agar purane project ke set hain to hatao ya naye karo. Phir code push aur redeploy.
Firebase → Authentication → Authorized domains me Vercel ka domain hona chahiye.

### 5. Asli data
Section 1 poora hone ke baad hi daalo.

## Data bharne ka kram
1. **Settings → Fiscal Years** banao (saare saal; current FY zaroor).
2. **Tally Sync → Mirror, current FY pehle:** sahi company chuno → "Sync now" → confirm.
   Accounts aur vouchers dono isi se bante hain — alag "Masters push" ki zaroorat nahi.
   (Jis ledger me balance aur voucher dono nahi, wo app me nahi banta.)
3. **Phir purane FY**, ek-ek karke, unki company ke saath.
   Free plan: 20,000 writes/din — har voucher 1 write, har account ke 2. Bada FY ho to ek din me ek.
4. **Compare** tab: har FY me match dekho.
5. Purane FY **lock** karo.

## Jo Tally se nahi aayega
Employees, attendance, follow-ups, app me haath se dale vouchers, "verified" ke nishaan, users ki ignored list.
