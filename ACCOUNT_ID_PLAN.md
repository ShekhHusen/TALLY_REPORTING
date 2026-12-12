# Plan: Account ko naam ki jagah ID se pehchanna (rename-proof system)

## Abhi kya problem hai

- Har voucher ke andar account ka **naam** save hota hai, jaise `{ name: "Ram Traders", amount: 1180 }`.
- Statement, interest, aging, cash flow, Compare aur balance update — sab entry ko account se **naam se** match karte hain.
- Isliye Tally me ledger rename hone par app ko us account ke **har voucher** me naam badalna padta hai:
  - 500 voucher = 500 read + 500 write;
  - Cash jaise bade account (~4,500 voucher) = ~4,500 write — free plan ke 20,000 writes/din ka chautha hissa.
- Ye rename ke time slow hai, mehnga hai, aur beech me ruk jaye to aadha-adhura data reh sakta hai.

## Naya idea (ek line me)

Voucher ki har entry me account ka **ID** save hoga (naam sirf dikhane ke liye).
Account doc me Tally ledger ka **GUID** save hoga.
Rename hone par sirf **account doc ka naam** badlega — **1 write**, voucher ko chhuna hi nahi padega.

```
Tally ledger (GUID: abc-123, naam: "Ram Traders Pvt Ltd")
        │  GUID se match
        ▼
App account doc (id: X9f..., tallyGuids: ["abc-123"], name: "Ram Traders Pvt Ltd")
        ▲  accountId se match
        │
Voucher entry { accountId: "X9f...", name: "Ram Traders", amount: 1180 }
                                     └─ purana naam bhi rahe to farak nahi padta
```

## Zaroori design faisle

1. **Voucher me app ka account doc ID (`accountId`) rahega, Tally GUID nahi.**
   - Manual / Excel entries ke accounts ka Tally GUID hota hi nahi, par doc ID sabka hota hai.
   - Tally voucher ke XML me ledger ka GUID nahi aata, sirf naam aata hai. Isliye push ke time
     `naam → GUID` (Tally ki ledger list se, usi waqt ki) `→ account doc ID` resolve hoga.
     Push usi waqt hota hai jab ledger list li gayi, to naam hamesha current hota hai.

2. **Account doc me `tallyGuids` ek array hoga, ek field nahi.**
   - Aapki Tally company har saal alag hai ("… 83/84"). Alag company me same ledger ka GUID alag ho sakta hai.
   - Naye saal ki company ki pehli sync me ledger naam se match hoga aur uska naya GUID usi account me jud jayega.
     Purane saal ka history same account par rahega.

3. **Account doc ID nahi badlenge.**
   - Doc ID badalne ka matlab fiscalYears subcollection, follow-ups sab move karna — risky aur mehnga.
   - Naye accounts bhi abhi jaisa random ID hi lenge.

4. **Naam dikhane ke liye ek `accountId → current naam` map** (accounts list pehle se cache me aati hai).
   - Voucher me jo naam saved hai wo purana bhi ho sakta hai; screen par hamesha account ka current naam dikhega.
   - Map na ho to saved naam dikhega (fallback).

5. **Jab tak migration na ho, sab kuch purane tarike se bhi chalega.**
   - Har jagah: entry me `accountId` ho to ID se match, nahi to naam se (abhi jaisa).
   - Isse phases me release kar sakte hain, kuch bhi ek din me tootega nahi.

## Kaam ke phases

### Phase 1 — Naye vouchers me ID likhna (kuch todta nahi) — ✅ ho gaya (helper: `src/utils/accountRefs.js`)
- `voucherRecord.js` / `tallyFirestorePush.js`: har entry me `accountId`; `involvedAccountIds` pehle jaisa.
- Push ke time resolve: `naam → GUID (Tally ledger list) → account (tallyGuids)`, na mile to naam se (fallback).
- Naya account banate waqt (`isNewAutoCreated`, `createdFromTally`) `tallyGuids` bhi save ho.
- Manual entry (`PushTransactionModal`, `EditTransactionModal`, `transactionOperations.js`):
  account list se chuna gaya hai, to ID pehle se pata hai — entry me daal do.
- Excel import (`ImportCenter.jsx`): import ke time naam → ID.
- **Firebase kharcha:** extra kuch nahi (ID usi doc me likhi jati hai).

### Phase 2 — Padhne wale code ko ID se match karna — ✅ ho gaya (amount / balance / Compare)
> Do cheezein Phase 4 me shift ki: (1) "By X" me current naam dikhana — abhi rename par voucher ke
> naam bhi badalte hain, isliye abhi zaroorat nahi; (2) Transactions search ID se — iske liye Firestore
> me naya index chahiye, Phase 4 me `previousNames` se bina naye index ke karenge.
Ek common helper banega: `entryAmountsFor(txn, account)` — pehle `accountId`, phir naam. Ye in sab me lagega:
- `AccountStatementModal.jsx`, `AccountsTab.jsx` (statement, PDF/Excel export)
- `interestCalculation.js`, `agingCalculation.js`, `cashFlowCalculation.js`
- `TransactionTable.jsx` ("By X" naam current naam se)
- `tallyCompare.js` (Compare: Tally ledger ↔ account GUID se, voucher drill-down ID se)
- `mirrorDiff.js` `totalsByAccount`, `tallyFirestorePush.js` balance deltas — key naam ki jagah account ID
- `tallyMirror.js` `applyTallyBalances` — Tally ledger ↔ account GUID se
- `TransactionsTab.jsx`, `TodayInterferenceModal.jsx` search — `involvedAccountsLower` ki jagah `involvedAccountIds`

### Phase 3 — Purane data ka ek baar migration — ✅ tool ready (Tally Sync tab → "Account ID upgrade" card; chalana baaki)
> Card Settings ki jagah Tally Sync tab me hai, kyunki step 1 ko Tally connection chahiye.
> Test database dry run: 6,615 voucher, sab update honge, 0 bina-account naam, upgrade ke baad 0 amount farak.
Tally connected hona chahiye. Button: "Upgrade data to account IDs".
1. **Accounts link karna:** Tally ledger list lekar naam se match → account me `tallyGuids` save.
   - Duplicate docs (same naam ke 2 doc) ho to ek primary chuna jayega, baaki `mergedInto: primaryId`.
   - Jo ledger app me naam se nahi mile → list dikhegi, aap haath se jod sakte hain.
2. **Vouchers update:** har voucher ki entries me `accountId` daalna.
   - 1 read + 1 write per voucher, **sirf ek baar**.
   - Test database: 6,615 voucher → ~6,615 write (ek din ki limit me aaram se).
   - Live me purane saal bhi hain to zyada hoga; migration month-by-month chalega aur **ruk kar
     dobara wahi se shuru** ho sakta hai (resumable), taki 20,000 writes/din cross na ho.
3. Migration ke baad Compare tab se check: sab accounts match.

### Phase 4 — Rename ko 1 write banana — ✅ ho gaya
> Rename par ab sirf account doc (+ follow-ups) likhe jaate hain, vouchers nahi. Screen par current naam
> dikhta hai (ID se; ID na ho to previousNames se). Search, edit/delete aur push purane naam se bhi account
> dhoondhte hain. Tally sync me saved voucher current naam se compare hota hai, isliye "changed" nahi aata.
> Tally ka ledger (GUID wala) purane naam par match nahi hota, taki purana naam dobara bane to galat account na mile.
- `ledgerRenames.js` simple ho jayega: GUID same, naam alag → sirf account doc ka `name` update
  (+ `previousNames`). Voucher aur follow-up nahi chhune.
- Abhi wala "har voucher me naam badlo" code hata denge.
- Conflict wala case (naya naam pehle se alag account hai) pehle jaisa warning dega.

### Phase 5 (baad me, optional) — Duplicate accounts ki safai — ✅ tool ready (Account ID card → step 3; chalana baaki)
> Find: same naam ke docs dhoondhta hai (sirf read). Merge: kept account me GUID/purane naam jodta hai, jo FY sirf
> duplicate me hai use copy karta hai, vouchers/follow-ups/users ki ignored list ka ID badalta hai, aur aakhir me
> duplicate docs delete karta hai. Beech me ruk jaye to dobara Find + Merge safe hai. Test database me 0 duplicates.
- `mergedInto` wale docs ke FY balances primary me mila kar duplicate docs delete.

## Iske baad future me kya easy ho jayega
- **Rename:** 1 write, turant. Kitne bhi voucher ho.
- **Same naam ke do accounts** (alag group me) bhi sambhal sakte hain.
- **Naye saal ki Tally company:** account history ek hi account par rahegi.
- **Search / statement fast:** ID se query, naam ki spelling ka jhanjhat nahi.

## Risk aur unka ilaaj
| Risk | Ilaaj |
|---|---|
| Migration beech me ruk jaye | Resumable — har month ke baad progress save, dobara wahi se |
| Kuch entries me `accountId` na ho (purana / manual data) | Har jagah naam wala fallback rahega |
| Tally ledger naam se app me na mile | Migration ke end me list, haath se link karne ka option |
| Live data par galti | Pehle test database (`reporting-cfd7f`) par poora chala ke dekhenge, phir live |

## Andaaza (kaam)
- Phase 1 + 2: sabse bada kaam (~20 files), par har step test ho sakta hai.
- Phase 3: migration tool + test database par dry run.
- Phase 4: chhota.
- Har phase ke baad build + Node tests + browser check, aur live se pehle test database par trial.
