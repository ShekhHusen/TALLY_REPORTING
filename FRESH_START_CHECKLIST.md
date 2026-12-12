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

### 1. Users
Users tab me har user ka apna strong password rakho.

### 2. Firestore indexes banao (har link kholo → Create / Save; banne me kuch minute)
1. [Account + date](https://console.firebase.google.com/v1/r/project/tally-reporting/firestore/indexes?create_composite=ClRwcm9qZWN0cy90YWxseS1yZXBvcnRpbmcvZGF0YWJhc2VzLyhkZWZhdWx0KS9jb2xsZWN0aW9uR3JvdXBzL3RyYW5zYWN0aW9ucy9pbmRleGVzL18QARoZChVpbnZvbHZlZEFjY291bnRzTG93ZXIYARoICgRkYXRlEAIaDAoIX19uYW1lX18QAg)
2. [Voucher type + date](https://console.firebase.google.com/v1/r/project/tally-reporting/firestore/indexes?create_composite=ClRwcm9qZWN0cy90YWxseS1yZXBvcnRpbmcvZGF0YWJhc2VzLyhkZWZhdWx0KS9jb2xsZWN0aW9uR3JvdXBzL3RyYW5zYWN0aW9ucy9pbmRleGVzL18QARoICgR0eXBlEAEaCAoEZGF0ZRACGgwKCF9fbmFtZV9fEAI)
3. [Account + type + date](https://console.firebase.google.com/v1/r/project/tally-reporting/firestore/indexes?create_composite=ClRwcm9qZWN0cy90YWxseS1yZXBvcnRpbmcvZGF0YWJhc2VzLyhkZWZhdWx0KS9jb2xsZWN0aW9uR3JvdXBzL3RyYW5zYWN0aW9ucy9pbmRleGVzL18QARoZChVpbnZvbHZlZEFjY291bnRzTG93ZXIYARoICgR0eXBlEAEaCAoEZGF0ZRACGgwKCF9fbmFtZV9fEAI)
4. [Fiscal year balances](https://console.firebase.google.com/v1/r/project/tally-reporting/firestore/indexes?create_exemption=ClVwcm9qZWN0cy90YWxseS1yZXBvcnRpbmcvZGF0YWJhc2VzLyhkZWZhdWx0KS9jb2xsZWN0aW9uR3JvdXBzL2Zpc2NhbFllYXJzL2ZpZWxkcy9meUlkEAIaCAoEZnlJZBAB)

### 3. Tally wale PC par naya installer
`tally-proxy/dist/JBTTallyConnector.exe` (v1.0.1) us PC par chalao, phir Tally band karke dobara kholo.

### 4. Vercel
`VITE_FIREBASE_*` variables agar purane project ke set hain to hatao ya naye karo. Phir code push aur redeploy.
Firebase → Authentication → Authorized domains me Vercel ka domain hona chahiye.

### 5. Firestore Rules
Asli data daalne se pehle rules aur login ka review karo.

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
