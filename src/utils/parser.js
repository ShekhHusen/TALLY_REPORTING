import { buildVoucherRecord, parseTallyAmount } from './voucherRecord';

export function processMaster(json) {
    const messages = Array.isArray(json.tallymessage) ? json.tallymessage : (json.tallymessage ? [json.tallymessage] : []);
    return messages
        .filter(m => m.metadata && m.metadata.type === 'Ledger')
        .map(m => {
            const name = m.metadata.name || '';
            const group = m.parent || '';
            
            let ob = parseFloat(m.openingbalance || '0');
            let obType = ob < 0 ? 'Dr' : (ob > 0 ? 'Cr' : '');
            let obAmount = Math.abs(ob);

            let address = '';
            if (m.ledmailingdetails && m.ledmailingdetails[0] && m.ledmailingdetails[0].address) {
                const addrData = m.ledmailingdetails[0].address;
                if (Array.isArray(addrData)) {
                    address = addrData.filter(a => typeof a === 'string').join(', ');
                } else if (typeof addrData === 'string') {
                    address = addrData;
                }
            } else if (m.oldaddress) {
                const oldAddr = m.oldaddress;
                if (Array.isArray(oldAddr)) {
                    address = oldAddr.filter(a => typeof a === 'string').join(', ');
                } else if (typeof oldAddr === 'string') {
                    address = oldAddr;
                }
            }

            let contact = m.ledgercontact || '';
            if (!contact && m.contactdetails && m.contactdetails[0]) {
                contact = m.contactdetails[0].name || '';
            }

            return {
                id: m.guid || crypto.randomUUID(),
                ...(m.guid ? { tallyGuids: [m.guid] } : {}),
                name,
                group,
                openingBalance: obAmount,
                openingBalanceType: obType,
                address,
                contact
            };
        });
}

/**
 * Transactions.json (Tally JSON export) → transaction records.
 * Uses the same builder as the Tally Sync tab (utils/voucherRecord.js), so both
 * sources store identical records. Cancelled/optional/deleted vouchers come back
 * flagged `isCancelled` so the push can remove any copy saved earlier.
 */
export function processTransactions(json) {
    const messages = Array.isArray(json.tallymessage) ? json.tallymessage : (json.tallymessage ? [json.tallymessage] : []);
    const toArray = (val) => Array.isArray(val) ? val : (val ? [val] : []);
    const yes = (val) => val === true || String(val).toLowerCase() === 'yes' || String(val).toLowerCase() === 'true';
    const deemed = (val) => (val === undefined || val === null || val === '' ? undefined : yes(val));
    const toLine = (entry) => ({
        name: entry.ledgername || '',
        amount: parseTallyAmount(entry.amount),
        deemedPositive: deemed(entry.isdeemedpositive),
    });

    const records = [];
    messages
        .filter(m => m.metadata && m.metadata.type === 'Voucher')
        .forEach(m => {
            const inventory = [];
            const allocationLines = [];
            toArray(m.allinventoryentries).forEach(inv => {
                inventory.push({
                    itemName: inv.stockitemname || '',
                    qty: String(inv.actualqty || inv.billedqty || '').trim(),
                    rate: inv.rate || '',
                    amount: Math.abs(parseTallyAmount(inv.amount))
                });
                toArray(inv.accountingallocations).forEach(a => allocationLines.push(toLine(a)));
            });

            // A voucher carries either ALLLEDGERENTRIES or LEDGERENTRIES
            const ledgerSource = toArray(m.allledgerentries).length > 0 ? m.allledgerentries : m.ledgerentries;
            const ledgerLines = toArray(ledgerSource).map(toLine);

            const record = buildVoucherRecord({
                guid: m.guid || m.remoteid || '',
                date: m.date || '',
                type: m.vouchertypename || '',
                voucherNo: m.vouchernumber || '',
                narration: m.narration || '',
                enteredBy: m.enteredby || '',
                partyLedger: m.partyledgername || '',
                alterId: m.alterid,
                masterId: m.masterid,
                isCancelled: yes(m.iscancelled),
                isOptional: yes(m.isoptional),
                isDeleted: yes(m.isdeleted),
                ledgerLines,
                allocationLines,
                inventory,
            });
            if (record) records.push(record);
        });
    return records;
}
