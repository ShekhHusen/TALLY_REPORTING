import { buildVoucherRecord, parseTallyAmount } from './voucherRecord';
/**
 * tallyService.js — Tally API Communication Module
 * 
 * Handles all HTTP communication with TallyPrime via its XML-over-HTTP API.
 * Uses Collection-based TDL queries for reliable data fetching.
 * Parses XML responses since TallyPrime may not support JSON export.
 * 
 * All data fetched stays LOCAL — no Firestore writes from this module.
 */

// The browser talks to the local tally-proxy on the Tally PC. Loopback is the only
// plain-HTTP address an HTTPS site (Vercel) is allowed to call, so it is the default.
export const DEFAULT_TALLY_HOST = 'localhost';
export const DEFAULT_TALLY_PORT = '3001';
export const DEFAULT_TALLY_URL = `http://${DEFAULT_TALLY_HOST}:${DEFAULT_TALLY_PORT}`;
const LOOPBACK_CANDIDATES = ['http://localhost:3001', 'http://127.0.0.1:3001'];
const PROBE_TIMEOUT_MS = 2500;         // localhost
const REMOTE_PROBE_TIMEOUT_MS = 8000;  // Cloudflare tunnel / network

/** Pairing-code header for remote (non-localhost) proxy URLs. */
function authHeaders(url) {
    if (isLoopbackUrl(url)) return {};
    const token = getPairingCode();
    return token ? { 'X-Tally-Token': token } : {};
}
const REQUEST_TIMEOUT_MS = 60000; // 60 seconds for large datasets

// ─────────────────────────────────────────────────────────
// Core Request Function
// ─────────────────────────────────────────────────────────

/**
 * Send an XML request to TallyPrime and return the response text.
 * @param {string} xmlPayload - XML envelope string
 * @param {string} tallyUrl - Tally endpoint URL
 * @returns {Promise<string>} Raw response text (XML)
 */
async function sendRawRequest(xmlPayload, tallyUrl = DEFAULT_TALLY_URL) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
        const response = await fetch(tallyUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'text/xml',
                'Connection': 'close',
                'Accept': '*/*',
                ...authHeaders(tallyUrl),
            },
            body: xmlPayload,
            signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (response.status === 401) {
            const err = new Error('Pairing code missing or wrong for remote Tally access.');
            err.code = 'UNAUTHORIZED';
            throw err;
        }
        if (!response.ok) {
            // The proxy sends { error, detail } — show it, it says what actually went wrong
            const body = await response.text().catch(() => '');
            let detail = '';
            try { const j = JSON.parse(body); detail = [j.error, j.detail].filter(Boolean).join(': '); } catch { detail = body.slice(0, 120); }
            const err = new Error(`Tally HTTP Error: ${response.status}${detail ? ` (${detail})` : ''}`);
            err.status = response.status;
            throw err;
        }

        return await response.text();
    } catch (error) {
        clearTimeout(timeoutId);

        if (error.name === 'AbortError') {
            throw new Error('Tally request timed out. Is TallyPrime running?');
        }
        if (error.message.includes('Failed to fetch') || error.message.includes('NetworkError')) {
            throw new Error(
                'Cannot reach the Tally proxy. Open TallyPrime (the TDL starts the proxy automatically) ' +
                `or press F5 in Tally's Web Sync screen. Attempted URL: ${tallyUrl}`
            );
        }
        throw error;
    }
}


// ─────────────────────────────────────────────────────────
// XML Builder Functions (Collection-based TDL queries)
// ─────────────────────────────────────────────────────────

/** Build XML to list all companies loaded in Tally */
export function buildListCompaniesXML() {
    return `<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>List of Companies</ID>
    </HEADER>
    <BODY>
        <DESC>
            <STATICVARIABLES>
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>
        </DESC>
    </BODY>
</ENVELOPE>`;
}

/**
 * Build XML to export all Ledger masters via Collection TDL.
 * @param {{ fromDate?: string, toDate?: string }} [period] YYYYMMDD — with toDate, CLOSINGBALANCE is "as on" that date
 */
export function buildLedgerExportXML(companyName, { fromDate, toDate } = {}) {
    return `<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>CustomLedgerList</ID>
    </HEADER>
    <BODY>
        <DESC>
            <STATICVARIABLES>
                ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                ${fromDate ? `<SVFROMDATE TYPE="Date">${fromDate}</SVFROMDATE>` : ''}
                ${toDate ? `<SVTODATE TYPE="Date">${toDate}</SVTODATE>` : ''}
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>
            <TDL>
                <TDLMESSAGE>
                    <COLLECTION NAME="CustomLedgerList" ISINITIALIZE="Yes">
                        <TYPE>Ledger</TYPE>
                        <FETCH>NAME, PARENT, OPENINGBALANCE, CLOSINGBALANCE, ADDRESS.LIST, LEDMAILINGDETAILS.LIST, LEDGERPHONE, LEDGERMOBILE, GUID</FETCH>
                    </COLLECTION>
                </TDLMESSAGE>
            </TDL>
        </DESC>
    </BODY>
</ENVELOPE>`;
}

/** Build XML to export all Stock Item masters via Collection TDL */
export function buildStockItemExportXML(companyName) {
    return `<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>CustomStockItemList</ID>
    </HEADER>
    <BODY>
        <DESC>
            <STATICVARIABLES>
                ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>
            <TDL>
                <TDLMESSAGE>
                    <COLLECTION NAME="CustomStockItemList" ISINITIALIZE="Yes">
                        <TYPE>StockItem</TYPE>
                        <FETCH>NAME, PARENT, CATEGORY, BASEUNITS, OPENINGBALANCE, OPENINGRATE, OPENINGVALUE, CLOSINGBALANCE, CLOSINGRATE, CLOSINGVALUE, GUID, DESCRIPTION</FETCH>
                    </COLLECTION>
                </TDLMESSAGE>
            </TDL>
        </DESC>
    </BODY>
</ENVELOPE>`;
}

/** Build XML to export Vouchers (transactions) via Collection TDL for a date range */
export function buildVoucherExportXML(companyName, fromDate, toDate) {
    return `<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>CustomVoucherList</ID>
    </HEADER>
    <BODY>
        <DESC>
            <STATICVARIABLES>
                ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                ${fromDate ? `<SVFROMDATE TYPE="Date">${fromDate}</SVFROMDATE>` : ''}
                ${toDate ? `<SVTODATE TYPE="Date">${toDate}</SVTODATE>` : ''}
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>
            <TDL>
                <TDLMESSAGE>
                    <COLLECTION NAME="CustomVoucherList" ISINITIALIZE="Yes">
                        <TYPE>Voucher</TYPE>
                        <CHILDORDER>$$Date:$$Value</CHILDORDER>
                        <FETCH>DATE, VOUCHERTYPENAME, VOUCHERNUMBER, REFERENCE, PARTYLEDGERNAME, AMOUNT, NARRATION, ENTEREDBY, GUID, REMOTEID, ALTERID, MASTERID, ISCANCELLED, ISOPTIONAL, ALLLEDGERENTRIES.LIST, LEDGERENTRIES.LIST, ALLINVENTORYENTRIES.LIST</FETCH>
                    </COLLECTION>
                </TDLMESSAGE>
            </TDL>
        </DESC>
    </BODY>
</ENVELOPE>`;
}

/**
 * Build XML to export only the vouchers of one ledger (Tally's "Ledger Vouchers")
 * for a date range. Same FETCH list as buildVoucherExportXML so the same parser works.
 */
// The ledger name goes in as the LedgerName variable, never as formula text: CHILDOF is
// evaluated, so a name like "2 WHEELER BATTERY A/C" was a "Bad formula" that made Tally
// show an error and close.
export function buildLedgerVoucherExportXML(companyName, ledgerName, fromDate, toDate) {
    return `<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>LedgerVoucherList</ID>
    </HEADER>
    <BODY>
        <DESC>
            <STATICVARIABLES>
                ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                ${fromDate ? `<SVFROMDATE TYPE="Date">${fromDate}</SVFROMDATE>` : ''}
                ${toDate ? `<SVTODATE TYPE="Date">${toDate}</SVTODATE>` : ''}
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
                <LEDGERNAME>${escapeXml(ledgerName)}</LEDGERNAME>
            </STATICVARIABLES>
            <TDL>
                <TDLMESSAGE>
                    <COLLECTION NAME="LedgerVoucherList" ISINITIALIZE="Yes">
                        <TYPE>Vouchers : Ledger</TYPE>
                        <CHILDOF>##LedgerName</CHILDOF>
                        <CHILDORDER>$$Date:$$Value</CHILDORDER>
                        <FETCH>DATE, VOUCHERTYPENAME, VOUCHERNUMBER, REFERENCE, PARTYLEDGERNAME, AMOUNT, NARRATION, ENTEREDBY, GUID, REMOTEID, ALTERID, MASTERID, ISCANCELLED, ISOPTIONAL, ALLLEDGERENTRIES.LIST, LEDGERENTRIES.LIST, ALLINVENTORYENTRIES.LIST</FETCH>
                    </COLLECTION>
                </TDLMESSAGE>
            </TDL>
        </DESC>
    </BODY>
</ENVELOPE>`;
}

/**
 * Build XML for a list of vouchers asking only for GUID, AlterID, date and cancelled /
 * optional flags — used by the mirror sync to find what changed. (Tally still adds its
 * default voucher header fields, ~1.5 KB per voucher, but no ledger / inventory lines.)
 */
export function buildVoucherFingerprintXML(companyName, fromDate, toDate) {
    return `<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>VoucherFingerprintList</ID>
    </HEADER>
    <BODY>
        <DESC>
            <STATICVARIABLES>
                ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                ${fromDate ? `<SVFROMDATE TYPE="Date">${fromDate}</SVFROMDATE>` : ''}
                ${toDate ? `<SVTODATE TYPE="Date">${toDate}</SVTODATE>` : ''}
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>
            <TDL>
                <TDLMESSAGE>
                    <COLLECTION NAME="VoucherFingerprintList" ISINITIALIZE="Yes">
                        <TYPE>Voucher</TYPE>
                        <FETCH>DATE, GUID, ALTERID, ISCANCELLED, ISOPTIONAL</FETCH>
                    </COLLECTION>
                </TDLMESSAGE>
            </TDL>
        </DESC>
    </BODY>
</ENVELOPE>`;
}

/** Build XML to export newly created or altered Vouchers via Collection TDL filtering by ALTERID */
export function buildIncrementalVoucherExportXML(companyName, alterIdThreshold = 0) {
    return `<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>IncrementalVoucherList</ID>
    </HEADER>
    <BODY>
        <DESC>
            <STATICVARIABLES>
                ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>
            <TDL>
                <TDLMESSAGE>
                    <COLLECTION NAME="IncrementalVoucherList" ISINITIALIZE="Yes">
                        <TYPE>Voucher</TYPE>
                        <CHILDORDER>$$Date:$$Value</CHILDORDER>
                        <FETCH>DATE, VOUCHERTYPENAME, VOUCHERNUMBER, REFERENCE, PARTYLEDGERNAME, AMOUNT, NARRATION, ENTEREDBY, GUID, REMOTEID, ALTERID, MASTERID, ISCANCELLED, ISOPTIONAL, ALLLEDGERENTRIES.LIST, LEDGERENTRIES.LIST, ALLINVENTORYENTRIES.LIST</FETCH>
                        <FILTER>OnlyAlteredVouchers</FILTER>
                    </COLLECTION>
                    <SYSTEM TYPE="Formulae" NAME="OnlyAlteredVouchers">$$Number:$ALTERID &gt; ${alterIdThreshold}</SYSTEM>
                </TDLMESSAGE>
            </TDL>
        </DESC>
    </BODY>
</ENVELOPE>`;
}

/** Build XML to quickly fetch current max ALTERID from Tally vouchers */
export function buildMaxAlterIdQueryXML(companyName) {
    return `<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>MaxAlterIdQuery</ID>
    </HEADER>
    <BODY>
        <DESC>
            <STATICVARIABLES>
                ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>
            <TDL>
                <TDLMESSAGE>
                    <COLLECTION NAME="MaxAlterIdQuery" ISINITIALIZE="Yes">
                        <TYPE>Voucher</TYPE>
                        <FETCH>ALTERID</FETCH>
                    </COLLECTION>
                </TDLMESSAGE>
            </TDL>
        </DESC>
    </BODY>
</ENVELOPE>`;
}

// ─────────────────────────────────────────────────────────
// High-Level Fetch Functions
// ─────────────────────────────────────────────────────────

/**
 * Test connection to Tally and return loaded companies.
 * @returns {{ connected: boolean, companies: string[], error?: string }}
 */
export async function testConnection(tallyUrl = DEFAULT_TALLY_URL) {
    try {
        const xml = buildListCompaniesXML();
        const responseText = await sendRawRequest(xml, tallyUrl);

        if (!responseText || responseText.trim().length === 0) {
            return { connected: false, companies: [], error: 'Empty response from Tally' };
        }

        const companies = extractCompanyNamesFromXML(responseText);
        return { connected: true, companies };
    } catch (error) {
        return { connected: false, companies: [], error: error.message };
    }
}

// ─────────────────────────────────────────────────────────
// Endpoint Discovery (zero-touch auto-connect)
// ─────────────────────────────────────────────────────────

const stripSlash = (u) => (u || '').trim().replace(/\/+$/, '');

export function isLoopbackUrl(url) {
    try {
        const { hostname } = new URL(url);
        return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
    } catch {
        return false;
    }
}

/** True when the browser would block this URL as mixed content (HTTPS page → non-loopback HTTP). */
export function isBlockedByMixedContent(url) {
    try {
        if (typeof window === 'undefined' || window.location.protocol !== 'https:') return false;
        return new URL(url).protocol === 'http:' && !isLoopbackUrl(url);
    } catch {
        return false;
    }
}

/**
 * Ping the proxy's /health endpoint.
 * `remote` (tunnel URL, pairing code) is only returned when called from the Tally PC itself.
 * @returns {Promise<{ proxyUp: boolean, tallyReachable: boolean, unauthorized: boolean, remote: object|null }>}
 */
export async function probeProxy(url) {
    const down = { proxyUp: false, tallyReachable: false, unauthorized: false, remote: null };
    try {
        const res = await fetch(`${stripSlash(url)}/health`, {
            method: 'GET',
            cache: 'no-store',
            headers: authHeaders(url),
            signal: AbortSignal.timeout(isLoopbackUrl(url) ? PROBE_TIMEOUT_MS : REMOTE_PROBE_TIMEOUT_MS),
        });
        if (res.status === 401) return { ...down, proxyUp: true, unauthorized: true };
        if (!res.ok) return down;
        const data = await res.json().catch(() => null);
        if (!data || data.status !== 'ok') return down;
        return { proxyUp: true, tallyReachable: !!data.tallyReachable, unauthorized: false, remote: data.remote || null };
    } catch {
        return down;
    }
}

/**
 * Find a working proxy endpoint and report what state Tally is in.
 * Candidate order on the Tally PC: saved → localhost → 127.0.0.1 → tunnel → shared.
 * On other devices (saved URL is remote): saved → tunnel → shared → localhost.
 * URLs the browser would block as mixed content are skipped.
 * @returns {Promise<{ url: string, state: 'proxy-offline'|'unauthorized'|'tally-closed'|'connected', companies: string[], remote: object|null, error?: string }>}
 */
export async function discoverTallyEndpoint({ savedUrl, sharedUrl, tunnelUrl } = {}) {
    const savedIsRemote = !!savedUrl && !isLoopbackUrl(savedUrl);
    const ordered = savedIsRemote
        ? [savedUrl, tunnelUrl, sharedUrl, ...LOOPBACK_CANDIDATES]
        : [savedUrl, ...LOOPBACK_CANDIDATES, tunnelUrl, sharedUrl];
    const candidates = [...new Set(
        ordered
            .map(stripSlash)
            .filter(Boolean)
            .filter(u => !isBlockedByMixedContent(u))
    )];

    let fallback = null;
    for (const url of candidates) {
        const probe = await probeProxy(url);
        if (!probe.proxyUp) continue;
        if (probe.unauthorized) {
            // Remember it, but keep looking (e.g. localhost may still work on the Tally PC)
            fallback = fallback || { url, state: 'unauthorized', companies: [], remote: null };
            continue;
        }
        if (!probe.tallyReachable) {
            return { url, state: 'tally-closed', companies: [], remote: probe.remote };
        }
        const conn = await testConnection(url);
        if (conn.connected) {
            return { url, state: 'connected', companies: conn.companies || [], remote: probe.remote };
        }
        return { url, state: 'tally-closed', companies: [], remote: probe.remote, error: conn.error };
    }

    return fallback || {
        url: stripSlash(savedUrl) || DEFAULT_TALLY_URL,
        state: 'proxy-offline',
        companies: [],
        remote: null,
    };
}

// Do not query the TDL's own collection (JBTWebSyncInfo) from here: when the TDL is not
// loaded in that Tally, the request makes Tally show "Could not find description!" and quit.

/**
 * Fetch all ledger masters from Tally.
 * Returns parsed array of ledger objects for the UI.
 */
export async function fetchLedgerMasters(companyName, tallyUrl = DEFAULT_TALLY_URL) {
    const xml = buildLedgerExportXML(companyName);
    const responseText = await sendRawRequest(xml, tallyUrl);

    if (!responseText || responseText.trim().length === 0) {
        throw new Error('Empty response from Tally. Check if company is loaded.');
    }

    // Check for error in response
    if (responseText.includes('<LINEERROR>')) {
        const errorMatch = responseText.match(/<LINEERROR>([^<]+)<\/LINEERROR>/);
        throw new Error(`Tally Error: ${errorMatch ? errorMatch[1] : 'Unknown error'}`);
    }

    return parseLedgersFromXML(responseText);
}

/** Throw on an empty / error Tally response. */
function assertTallyResponse(responseText) {
    if (!responseText || responseText.trim().length === 0) {
        throw new Error('Empty response from Tally. Check if company is loaded.');
    }
    if (responseText.includes('<LINEERROR>')) {
        const errorMatch = responseText.match(/<LINEERROR>([^<]+)<\/LINEERROR>/);
        throw new Error(`Tally Error: ${errorMatch ? errorMatch[1] : 'Unknown error'}`);
    }
}

/**
 * Ledger balances "as on" a date (closing balance at the end of that day).
 * @param {string} isoDate YYYY-MM-DD
 * @returns {Promise<Array>} same shape as fetchLedgerMasters
 */
export async function fetchLedgerBalancesAsOn(companyName, isoDate, tallyUrl = DEFAULT_TALLY_URL, { fromIso } = {}) {
    // Balance-sheet ledgers: CLOSINGBALANCE is cumulative up to toDate whatever the from date.
    // Income/expense ledgers: only the movement from fromDate — so for an FY closing pass
    // fromIso = FY start (with from = to they'd show just that one day).
    const toDate = toTallyDate(isoDate);
    const fromDate = fromIso ? toTallyDate(fromIso) : toDate;
    const responseText = await sendRawRequest(buildLedgerExportXML(companyName, { fromDate, toDate }), tallyUrl);
    assertTallyResponse(responseText);
    return parseLedgersFromXML(responseText);
}

/**
 * Vouchers of one ledger for a date range (YYYY-MM-DD), as transaction records.
 * Note: returns whatever Tally gives for the "Vouchers : Ledger" collection — callers
 * should check the result (see tallyCompare.fetchTallyAccountVouchers).
 */
export async function fetchLedgerVouchers(companyName, ledgerName, fromIso, toIso, tallyUrl = DEFAULT_TALLY_URL, { onProgress } = {}) {
    return fetchInDateWindows(fromIso, toIso, async (from, to) => {
        const xml = buildLedgerVoucherExportXML(companyName, ledgerName, toTallyDate(from), toTallyDate(to));
        const responseText = await sendRawRequest(xml, tallyUrl);
        if (!responseText || responseText.trim().length === 0) return [];
        if (responseText.includes('<LINEERROR>')) assertTallyResponse(responseText);
        return parseVouchersFromXML(responseText);
    }, onProgress);
}

// ─────────────────────────────────────────────────────────
// Large exports in date windows
// ─────────────────────────────────────────────────────────

const DAY_MS = 86400000;
const isoToUtc = (iso) => Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`);
const utcToIso = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Tally drops the connection on very large responses (seen at ~5 MB) → proxy 500 "terminated". */
const isTooBigError = (e) => [500, 503, 504, 524].includes(e?.status) || /terminated|timed out|timeout/i.test(e?.message || '');

/**
 * Run fetchRange(fromIso, toIso) over the period in windows (31 days to start). When Tally
 * fails on a window it is halved and retried, and the smaller size is kept for the rest,
 * so a busy ledger costs one or two failed tries instead of failing the whole export.
 * @returns {Promise<Array>} all records, in date order
 */
export async function fetchInDateWindows(fromIso, toIso, fetchRange, onProgress, { startDays = 31 } = {}) {
    const start = isoToUtc(fromIso);
    const end = isoToUtc(toIso);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return fetchRange(fromIso, toIso);

    const out = [];
    let days = startDays;
    let at = start;
    while (at <= end) {
        const winEnd = Math.min(at + (days - 1) * DAY_MS, end);
        try {
            onProgress?.(`Tally: ${utcToIso(at)} → ${utcToIso(winEnd)}...`);
            out.push(...await fetchRange(utcToIso(at), utcToIso(winEnd)));
            at = winEnd + DAY_MS;
        } catch (e) {
            if (!isTooBigError(e) || days <= 1) throw e;
            days = Math.max(1, Math.floor(days / 2));
        }
    }
    return out;
}

/**
 * Fetch all stock items (inventory) from Tally.
 * Returns parsed array of stock item objects for the UI.
 */
export async function fetchStockItems(companyName, tallyUrl = DEFAULT_TALLY_URL) {
    const xml = buildStockItemExportXML(companyName);
    const responseText = await sendRawRequest(xml, tallyUrl);

    if (!responseText || responseText.trim().length === 0) {
        throw new Error('Empty response from Tally. Check if company is loaded.');
    }

    if (responseText.includes('<LINEERROR>')) {
        const errorMatch = responseText.match(/<LINEERROR>([^<]+)<\/LINEERROR>/);
        throw new Error(`Tally Error: ${errorMatch ? errorMatch[1] : 'Unknown error'}`);
    }

    return parseStockItemsFromXML(responseText);
}

/**
 * Fetch all vouchers/transactions from Tally for a date range.
 * @param {string} fromDate - YYYYMMDD format
 * @param {string} toDate - YYYYMMDD format
 * Returns parsed array of transaction objects for the UI.
 */
export async function fetchVouchers(companyName, fromDate, toDate, tallyUrl = DEFAULT_TALLY_URL, { onProgress } = {}) {
    // Big periods in windows — a whole year in one response is too much for Tally
    if (fromDate && toDate) {
        return fetchInDateWindows(fromTallyDate(fromDate), fromTallyDate(toDate),
            (from, to) => fetchVoucherRange(companyName, toTallyDate(from), toTallyDate(to), tallyUrl), onProgress);
    }
    return fetchVoucherRange(companyName, fromDate, toDate, tallyUrl);
}

async function fetchVoucherRange(companyName, fromDate, toDate, tallyUrl) {
    const xml = buildVoucherExportXML(companyName, fromDate, toDate);
    const responseText = await sendRawRequest(xml, tallyUrl);

    if (!responseText || responseText.trim().length === 0) {
        throw new Error('Empty response from Tally. Check if company is loaded.');
    }

    if (responseText.includes('<LINEERROR>')) {
        const errorMatch = responseText.match(/<LINEERROR>([^<]+)<\/LINEERROR>/);
        throw new Error(`Tally Error: ${errorMatch ? errorMatch[1] : 'Unknown error'}`);
    }

    return parseVouchersFromXML(responseText);
}

/**
 * GUID → { alterId, date, excluded } for every voucher in the period. The id is the same
 * one parseVouchersFromXML uses (REMOTEID attribute, else GUID).
 * @param {string} fromIso YYYY-MM-DD
 * @param {string} toIso YYYY-MM-DD
 * @returns {Promise<Map<string, {alterId:number, date:string, excluded:boolean}>>}
 */
export async function fetchVoucherFingerprints(companyName, fromIso, toIso, tallyUrl = DEFAULT_TALLY_URL, { onProgress } = {}) {
    const out = new Map();
    await fetchInDateWindows(fromIso, toIso, async (from, to) => {
        const text = await sendRawRequest(buildVoucherFingerprintXML(companyName, toTallyDate(from), toTallyDate(to)), tallyUrl);
        if (!text || text.trim().length === 0) return [];
        if (text.includes('<LINEERROR>')) assertTallyResponse(text);
        const field = (xml, tag) => {
            const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([^<]*)</${tag}>`, 'i'));
            return m ? decodeXmlEntities(m[1].trim()) : '';
        };
        const re = /<VOUCHER\b([^>]*)>([\s\S]*?)<\/VOUCHER>/gi;
        let m;
        while ((m = re.exec(text)) !== null) {
            const remoteId = (m[1].match(/REMOTEID="([^"]+)"/i) || [])[1] || '';
            const guid = (decodeXmlEntities(remoteId) || field(m[2], 'GUID')).trim();
            if (!guid) continue;
            const rawDate = field(m[2], 'DATE');
            out.set(guid, {
                alterId: parseInt(field(m[2], 'ALTERID'), 10) || 0,
                date: /^\d{8}$/.test(rawDate) ? fromTallyDate(rawDate) : rawDate.slice(0, 10),
                excluded: /^yes$/i.test(field(m[2], 'ISCANCELLED')) || /^yes$/i.test(field(m[2], 'ISOPTIONAL')),
            });
        }
        return [];
    }, onProgress, { startDays: 31 }); // Tally still sends ~1.5 KB per voucher; a month is ~2 MB
    return out;
}

/**
 * Fetch newly created or altered vouchers since a given alterId threshold.
 * @param {string} companyName
 * @param {number} alterIdThreshold
 * @param {string} tallyUrl
 * @returns {Promise<{ vouchers: any[], maxAlterId: number }>}
 */
export async function fetchIncrementalVouchers(companyName, alterIdThreshold = 0, tallyUrl = DEFAULT_TALLY_URL) {
    const xml = buildIncrementalVoucherExportXML(companyName, alterIdThreshold);
    const responseText = await sendRawRequest(xml, tallyUrl);

    if (!responseText || responseText.trim().length === 0) {
        return { vouchers: [], maxAlterId: alterIdThreshold };
    }

    if (responseText.includes('<LINEERROR>')) {
        const errorMatch = responseText.match(/<LINEERROR>([^<]+)<\/LINEERROR>/);
        throw new Error(`Tally Error: ${errorMatch ? errorMatch[1] : 'Unknown error'}`);
    }

    const vouchers = parseVouchersFromXML(responseText);
    let maxAlterId = alterIdThreshold;
    for (const v of vouchers) {
        if (v.alterId && v.alterId > maxAlterId) {
            maxAlterId = v.alterId;
        }
    }
    return { vouchers, maxAlterId };
}

/**
 * Fetch current highest ALTERID from Tally to set initial baseline for auto-sync.
 */
export async function fetchCurrentMaxAlterId(companyName, tallyUrl = DEFAULT_TALLY_URL) {
    const xml = buildMaxAlterIdQueryXML(companyName);
    const responseText = await sendRawRequest(xml, tallyUrl);
    if (!responseText) return 0;
    const matches = [...responseText.matchAll(/<ALTERID[^>]*>([^<]+)<\/ALTERID>/gi)];
    const ids = matches.map(m => parseInt(m[1].trim(), 10)).filter(n => !isNaN(n));
    return ids.length > 0 ? Math.max(...ids) : 0;
}


// ─────────────────────────────────────────────────────────
// XML Parsing Functions
// ─────────────────────────────────────────────────────────

/**
 * Extract company names from the List of Companies XML response.
 */
function extractCompanyNamesFromXML(xmlText) {
    const names = [];
    // Match COMPANY NAME="..." attribute
    const companyMatches = xmlText.matchAll(/<COMPANY\s+NAME="([^"]+)"/gi);
    for (const m of companyMatches) {
        const name = decodeXmlEntities(m[1]);
        if (name && !names.includes(name)) names.push(name);
    }
    // Fallback: match <NAME> inside <COMPANY>
    if (names.length === 0) {
        const nameMatches = xmlText.matchAll(/<COMPANY[^>]*>[\s\S]*?<NAME[^>]*>([^<]+)<\/NAME>/gi);
        for (const m of nameMatches) {
            const name = decodeXmlEntities(m[1]).trim();
            if (name && !names.includes(name)) names.push(name);
        }
    }
    return names;
}

/**
 * Parse Ledger XML response into an array of account objects
 * compatible with the existing parser.js processMaster() output format.
 * Uses robust regex parsing to avoid browser DOMParser namespace failures on Tally UDF tags.
 */
function parseLedgersFromXML(xmlText) {
    const accounts = [];
    const lRegex = /<LEDGER\b[^>]*NAME="([^"]+)"[^>]*>([\s\S]*?)<\/LEDGER>/gi;
    let m;

    while ((m = lRegex.exec(xmlText)) !== null) {
        const name = m[1];
        const body = m[2];
        const parentM = body.match(/<PARENT[^>]*>([^<]+)<\/PARENT>/i);
        const obM = body.match(/<OPENINGBALANCE[^>]*>([^<]+)<\/OPENINGBALANCE>/i);
        const cbM = body.match(/<CLOSINGBALANCE[^>]*>([^<]+)<\/CLOSINGBALANCE>/i);
        const guidM = body.match(/<GUID[^>]*>([^<]+)<\/GUID>/i);
        const phoneM = body.match(/<LEDGERPHONE[^>]*>([^<]+)<\/LEDGERPHONE>/i);
        const mobileM = body.match(/<LEDGERMOBILE[^>]*>([^<]+)<\/LEDGERMOBILE>/i);

        // Address parts. TallyPrime keeps dated mailing details (the last one is current);
        // older releases only have the ledger's own ADDRESS.LIST.
        const mailing = body.match(/<LEDMAILINGDETAILS\.LIST\b[^>]*>[\s\S]*?<\/LEDMAILINGDETAILS\.LIST>/gi) || [];
        const withAddress = mailing.filter(b => /<ADDRESS[^>]*>[^<]+<\/ADDRESS>/i.test(b));
        const addrSource = withAddress.length > 0
            ? withAddress[withAddress.length - 1]
            : body.replace(/<LEDMAILINGDETAILS\.LIST\b[\s\S]*?<\/LEDMAILINGDETAILS\.LIST>/gi, '');
        const addrRegex = /<ADDRESS[^>]*>([^<]+)<\/ADDRESS>/gi;
        const addrs = [];
        let aM;
        while ((aM = addrRegex.exec(addrSource)) !== null) {
            const part = decodeXmlEntities(aM[1]).trim();
            if (part) addrs.push(part);
        }

        const ob = parseFloat((obM?.[1] || '0').replace(/[^0-9.\-]/g, '')) || 0;
        const cb = parseFloat((cbM?.[1] || '0').replace(/[^0-9.\-]/g, '')) || 0;
        const cleanParent = decodeXmlEntities(parentM?.[1] || '').replace(/[\x00-\x1F]/g, '').trim();

        accounts.push({
            name: decodeXmlEntities(name),
            group: cleanParent,
            openingBalance: Math.abs(ob),
            openingBalanceType: ob < 0 ? 'Dr' : (ob > 0 ? 'Cr' : ''),
            closingBalance: Math.abs(cb),
            closingBalanceType: cb < 0 ? 'Dr' : (cb > 0 ? 'Cr' : ''),
            address: addrs.join(', '),
            contact: decodeXmlEntities(mobileM?.[1] || phoneM?.[1] || ''),
            guid: guidM?.[1] || '',
        });
    }

    return accounts;
}

/**
 * Parse StockItem XML response into an array of inventory items.
 * Uses robust regex parsing to prevent DOMParser namespace issues.
 */
function parseStockItemsFromXML(xmlText) {
    const items = [];
    const itemRegex = /<STOCKITEM\b[^>]*NAME="([^"]+)"[^>]*>([\s\S]*?)<\/STOCKITEM>/gi;
    let m;

    while ((m = itemRegex.exec(xmlText)) !== null) {
        const rawName = m[1];
        const body = m[2];

        const parentM = body.match(/<PARENT[^>]*>([^<]+)<\/PARENT>/i);
        const catM = body.match(/<CATEGORY[^>]*>([^<]+)<\/CATEGORY>/i);
        const unitsM = body.match(/<BASEUNITS[^>]*>([^<]+)<\/BASEUNITS>/i);
        const obBalM = body.match(/<OPENINGBALANCE[^>]*>([^<]+)<\/OPENINGBALANCE>/i);
        const obRateM = body.match(/<OPENINGRATE[^>]*>([^<]+)<\/OPENINGRATE>/i);
        const obValM = body.match(/<OPENINGVALUE[^>]*>([^<]+)<\/OPENINGVALUE>/i);
        const cbBalM = body.match(/<CLOSINGBALANCE[^>]*>([^<]+)<\/CLOSINGBALANCE>/i);
        const cbRateM = body.match(/<CLOSINGRATE[^>]*>([^<]+)<\/CLOSINGRATE>/i);
        const cbValM = body.match(/<CLOSINGVALUE[^>]*>([^<]+)<\/CLOSINGVALUE>/i);
        const guidM = body.match(/<GUID[^>]*>([^<]+)<\/GUID>/i);
        const descM = body.match(/<DESCRIPTION[^>]*>([^<]+)<\/DESCRIPTION>/i);

        const cleanParent = decodeXmlEntities(parentM?.[1] || '').replace(/[\x00-\x1F]/g, '').trim();
        const cleanCat = decodeXmlEntities(catM?.[1] || '').replace(/[\x00-\x1F]/g, '').trim();
        const baseUnits = decodeXmlEntities(unitsM?.[1] || '').trim();

        const obBalStr = decodeXmlEntities(obBalM?.[1] || '').trim();
        const cbBalStr = decodeXmlEntities(cbBalM?.[1] || '').trim();

        const obQty = parseFloat(obBalStr.replace(/[^0-9.\-]/g, '')) || 0;
        const cbQty = parseFloat(cbBalStr.replace(/[^0-9.\-]/g, '')) || 0;

        const obVal = Math.abs(parseFloat((obValM?.[1] || '0').replace(/[^0-9.\-]/g, '')) || 0);
        const cbVal = Math.abs(parseFloat((cbValM?.[1] || '0').replace(/[^0-9.\-]/g, '')) || 0);

        items.push({
            id: guidM?.[1] || decodeXmlEntities(rawName),
            guid: guidM?.[1] || '',
            name: decodeXmlEntities(rawName),
            group: cleanParent || 'Primary',
            parent: cleanParent || 'Primary',
            category: cleanCat || '-',
            baseUnits: baseUnits || '-',
            openingBalance: obBalStr || '-',
            openingQty: obQty,
            openingRate: decodeXmlEntities(obRateM?.[1] || '').trim() || '-',
            openingValue: obVal,
            closingBalance: cbBalStr || '-',
            closingQty: cbQty,
            closingRate: decodeXmlEntities(cbRateM?.[1] || '').trim() || '-',
            closingValue: cbVal,
            description: decodeXmlEntities(descM?.[1] || '').trim(),
        });
    }

    return items;
}

/**
 * Parse Voucher XML response into transaction records.
 * Record building (Dr/Cr rule, ledger selection, ids, cancelled flag) lives in
 * utils/voucherRecord.js and is shared with the Import tab's JSON parser.
 * Uses regex parsing to prevent DOMParser from choking on undeclared UDF namespaces.
 */
export function parseVouchersFromXML(xmlText) {
    const transactions = [];
    const vRegex = /<VOUCHER\b([^>]*)>([\s\S]*?)<\/VOUCHER>/gi;
    // Removes nested *.LIST blocks (innermost first) so a field lookup only sees this
    // level's own tags (e.g. a ledger line's AMOUNT, not its BILLALLOCATIONS' AMOUNT).
    const stripLists = (xml) => {
        let out = xml;
        let prev;
        do {
            prev = out;
            out = out.replace(/<([A-Z0-9_.]+\.LIST)\b[^>]*>(?:(?!\.LIST\b)[\s\S])*?<\/\1>/gi, '');
        } while (out !== prev);
        return out;
    };
    const field = (xml, tag) => {
        const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([^<]*)</${tag}>`, 'i'));
        return m ? decodeXmlEntities(m[1].trim()) : '';
    };
    const isYes = (v) => String(v || '').trim().toLowerCase() === 'yes';
    const listBlocks = (xml, listTag) => {
        const t = listTag.replace(/\./g, '\\.');
        const re = new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)</${t}>`, 'gi');
        const blocks = [];
        let m;
        while ((m = re.exec(xml)) !== null) blocks.push(m[1]);
        return blocks;
    };
    const toLine = (block) => {
        const own = stripLists(block);
        const deemed = field(own, 'ISDEEMEDPOSITIVE');
        return {
            name: field(own, 'LEDGERNAME'),
            amount: parseTallyAmount(field(own, 'AMOUNT')),
            deemedPositive: deemed ? isYes(deemed) : undefined,
        };
    };

    let match;
    while ((match = vRegex.exec(xmlText)) !== null) {
        const attrs = match[1];
        const block = match[2];
        const top = stripLists(block);

        const remoteId = (attrs.match(/REMOTEID="([^"]+)"/i) || [])[1] || '';
        // REMOTEID is what earlier pushes used as the doc id (it equals the voucher GUID)
        const guid = decodeXmlEntities(remoteId) || field(top, 'GUID');

        // Ledger lines: a voucher carries ALLLEDGERENTRIES or LEDGERENTRIES
        let ledgerBlocks = listBlocks(block, 'ALLLEDGERENTRIES.LIST');
        if (ledgerBlocks.length === 0) ledgerBlocks = listBlocks(block, 'LEDGERENTRIES.LIST');
        const ledgerLines = ledgerBlocks.map(toLine);

        // Inventory lines + their accounting allocations (sales/purchase ledger)
        const inventory = [];
        const allocationLines = [];
        listBlocks(block, 'ALLINVENTORYENTRIES.LIST').forEach(invBlock => {
            const own = stripLists(invBlock);
            const itemName = field(own, 'STOCKITEMNAME');
            if (itemName) {
                inventory.push({
                    itemName,
                    qty: field(own, 'ACTUALQTY') || field(own, 'BILLEDQTY'),
                    rate: field(own, 'RATE'),
                    amount: Math.abs(parseTallyAmount(field(own, 'AMOUNT'))),
                });
            }
            listBlocks(invBlock, 'ACCOUNTINGALLOCATIONS.LIST').forEach(a => allocationLines.push(toLine(a)));
        });

        const record = buildVoucherRecord({
            guid,
            date: field(top, 'DATE'),
            type: field(top, 'VOUCHERTYPENAME'),
            voucherNo: field(top, 'VOUCHERNUMBER'),
            narration: field(top, 'NARRATION'),
            enteredBy: field(top, 'ENTEREDBY'),
            partyLedger: field(top, 'PARTYLEDGERNAME'),
            alterId: parseInt(field(top, 'ALTERID'), 10) || 0,
            masterId: parseInt(field(top, 'MASTERID'), 10) || 0,
            isCancelled: isYes(field(top, 'ISCANCELLED')),
            isOptional: isYes(field(top, 'ISOPTIONAL')),
            ledgerLines,
            allocationLines,
            inventory,
        });
        if (record) {
            record.voucherNumber = record.voucherNo; // legacy alias used by the Tally Sync UI
            transactions.push(record);
        }
    }

    return transactions;
}


// ─────────────────────────────────────────────────────────
// Date Helpers
// ─────────────────────────────────────────────────────────

/**
 * Convert YYYY-MM-DD (app format) to YYYYMMDD (Tally format)
 */
export function toTallyDate(isoDate) {
    if (!isoDate) return '';
    return String(isoDate).trim().slice(0, 10).replace(/[^0-9]/g, '');
}

/**
 * Convert YYYYMMDD (Tally format) to YYYY-MM-DD (app format)
 */
export function fromTallyDate(tallyDate) {
    if (!tallyDate || tallyDate.length !== 8) return '';
    return `${tallyDate.slice(0, 4)}-${tallyDate.slice(4, 6)}-${tallyDate.slice(6, 8)}`;
}


// ─────────────────────────────────────────────────────────
// Internal Helpers
// ─────────────────────────────────────────────────────────

/** Escape special XML characters in values */
function escapeXml(str) {
    if (!str) return '';
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/** Decode XML entities back to plain text */
function decodeXmlEntities(str) {
    if (!str) return '';
    return str
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#4;/g, '') // Tally control chars
        .replace(/[\x00-\x1F]/g, '') // strip other control chars
        .trim();
}

/** Get text content of first matching child element */
function getNodeText(parentNode, tagName) {
    if (!parentNode) return '';
    // getElementsByTagName handles all XML tag names (including dots like ALLLEDGERENTRIES.LIST)
    const elements = parentNode.getElementsByTagName(tagName);
    if (elements && elements.length > 0) {
        return elements[0].textContent?.trim() || '';
    }
    // Fallback using querySelector with escaped dots
    try {
        const escapedTag = tagName.replace(/\./g, '\\.');
        const node = parentNode.querySelector(escapedTag);
        if (node) return node.textContent?.trim() || '';
    } catch { /* ignore */ }
    return '';
}


// ─────────────────────────────────────────────────────────
// localStorage Helpers for Tally Sync Cache
// ─────────────────────────────────────────────────────────

const LS_KEYS = {
    URL: 'tallysync_url',
    COMPANY: 'tallysync_company',
    MASTERS: 'tallysync_masters',
    MASTERS_TS: 'tallysync_masters_ts',
    TXNS: 'tallysync_txns',
    TXNS_TS: 'tallysync_txns_ts',
    TXNS_FY: 'tallysync_txns_fy',
    ITEMS: 'tallysync_items',
    ITEMS_TS: 'tallysync_items_ts',
    LAST_ALTERID: 'tallysync_last_alterid',
    AUTOSYNC_ENABLED: 'tallysync_autosync_enabled',
    AUTOSYNC_INTERVAL: 'tallysync_autosync_interval',
    PAIRING_CODE: 'tallysync_pairing_code',
};

/** Pairing code for remote access (copied once from the Tally PC). */
export function getPairingCode() {
    try { return localStorage.getItem(LS_KEYS.PAIRING_CODE) || ''; }
    catch { return ''; }
}

export function savePairingCode(code) {
    try {
        const clean = (code || '').trim();
        if (clean) localStorage.setItem(LS_KEYS.PAIRING_CODE, clean);
        else localStorage.removeItem(LS_KEYS.PAIRING_CODE);
    } catch { /* ignore */ }
}

export function getSavedTallyUrl() {
    try {
        const saved = localStorage.getItem(LS_KEYS.URL);
        // Unset, direct Tally port (no CORS), or an address the HTTPS site can't reach → default proxy
        if (!saved || /:9000\/?$/.test(saved) || isBlockedByMixedContent(saved)) {
            return DEFAULT_TALLY_URL;
        }
        return saved;
    } catch {
        return DEFAULT_TALLY_URL;
    }
}

export function saveTallyUrl(url) {
    try { localStorage.setItem(LS_KEYS.URL, url); } catch { /* ignore */ }
}

export function getSavedCompany() {
    try { return localStorage.getItem(LS_KEYS.COMPANY) || ''; }
    catch { return ''; }
}

export function saveCompany(name) {
    try { localStorage.setItem(LS_KEYS.COMPANY, name); } catch { /* ignore */ }
}

export function cacheMasters(parsedAccounts) {
    try {
        localStorage.setItem(LS_KEYS.MASTERS, JSON.stringify(parsedAccounts));
        localStorage.setItem(LS_KEYS.MASTERS_TS, new Date().toISOString());
    } catch (e) {
        console.error('Failed to cache masters:', e);
    }
}

export function getCachedMasters() {
    try {
        const raw = localStorage.getItem(LS_KEYS.MASTERS);
        const ts = localStorage.getItem(LS_KEYS.MASTERS_TS);
        if (!raw) return { data: null, timestamp: null };
        return { data: JSON.parse(raw), timestamp: ts };
    } catch { return { data: null, timestamp: null }; }
}

export function cacheStockItems(items) {
    try {
        localStorage.setItem(LS_KEYS.ITEMS, JSON.stringify(items));
        localStorage.setItem(LS_KEYS.ITEMS_TS, new Date().toISOString());
    } catch (e) {
        console.error('Failed to cache stock items:', e);
    }
}

export function getCachedStockItems() {
    try {
        const raw = localStorage.getItem(LS_KEYS.ITEMS);
        const ts = localStorage.getItem(LS_KEYS.ITEMS_TS);
        if (!raw) return { data: null, timestamp: null };
        return { data: JSON.parse(raw), timestamp: ts };
    } catch { return { data: null, timestamp: null }; }
}

export function cacheTransactions(parsedTxns, fyObj) {
    try {
        localStorage.setItem(LS_KEYS.TXNS, JSON.stringify(parsedTxns));
        localStorage.setItem(LS_KEYS.TXNS_TS, new Date().toISOString());
        if (fyObj) localStorage.setItem(LS_KEYS.TXNS_FY, JSON.stringify(fyObj));

        // Update lastAlterId baseline if transactions contain alterIds
        if (Array.isArray(parsedTxns) && parsedTxns.length > 0) {
            const maxAlter = Math.max(0, ...(parsedTxns.map(t => t.alterId || 0)));
            if (maxAlter > 0) saveLastAlterId(maxAlter);
        }
    } catch (e) {
        console.error('Failed to cache transactions:', e);
    }
}

export function getLastAlterId() {
    try {
        const val = localStorage.getItem(LS_KEYS.LAST_ALTERID);
        return val ? parseInt(val, 10) : 0;
    } catch { return 0; }
}

export function saveLastAlterId(alterId) {
    try {
        if (alterId && alterId > 0) localStorage.setItem(LS_KEYS.LAST_ALTERID, String(alterId));
    } catch { /* ignore */ }
}

export function getAutoSyncSettings() {
    try {
        const enabled = localStorage.getItem(LS_KEYS.AUTOSYNC_ENABLED) === 'true';
        const interval = parseInt(localStorage.getItem(LS_KEYS.AUTOSYNC_INTERVAL) || '5', 10);
        return { enabled, interval: Math.max(2, interval) };
    } catch {
        return { enabled: false, interval: 5 };
    }
}

export function saveAutoSyncSettings(enabled, interval) {
    try {
        localStorage.setItem(LS_KEYS.AUTOSYNC_ENABLED, String(enabled));
        if (interval) localStorage.setItem(LS_KEYS.AUTOSYNC_INTERVAL, String(interval));
    } catch { /* ignore */ }
}

/**
 * Merge newly created or altered transactions into the cached list.
 * Updates in-place if existing, prepends if new.
 */
export function mergeIncrementalVouchers(newOrAlteredTxns) {
    if (!newOrAlteredTxns || newOrAlteredTxns.length === 0) {
        const cached = getCachedTransactions();
        return { merged: cached.data || [], createdCount: 0, alteredCount: 0, affectedTxns: [], totalCount: cached.data?.length || 0 };
    }

    const cached = getCachedTransactions();
    const currentList = Array.isArray(cached.data) ? [...cached.data] : [];
    let createdCount = 0;
    let alteredCount = 0;
    const affectedTxns = [];

    newOrAlteredTxns.forEach(newTxn => {
        const idx = currentList.findIndex(t => 
            (t.guid && newTxn.guid && t.guid === newTxn.guid) ||
            (t.id && newTxn.id && t.id === newTxn.id) ||
            (t.masterId && newTxn.masterId && t.masterId === newTxn.masterId)
        );

        if (idx >= 0) {
            // Altered / Updated voucher
            const updated = {
                ...currentList[idx],
                ...newTxn,
                _syncAction: 'altered',
                _syncTimestamp: Date.now(),
            };
            currentList[idx] = updated;
            affectedTxns.push(updated);
            alteredCount++;
        } else {
            // Newly created voucher
            const created = {
                ...newTxn,
                _syncAction: 'created',
                _syncTimestamp: Date.now(),
            };
            currentList.unshift(created);
            affectedTxns.push(created);
            createdCount++;
        }
    });

    // Update highest alterId in localStorage
    const highestAlterId = Math.max(
        getLastAlterId(),
        ...newOrAlteredTxns.map(t => t.alterId || 0)
    );
    saveLastAlterId(highestAlterId);

    // Save updated transactions to cache
    cacheTransactions(currentList, cached.fy);

    return {
        merged: currentList,
        createdCount,
        alteredCount,
        affectedTxns,
        totalCount: currentList.length,
    };
}

export function getCachedTransactions() {
    try {
        const raw = localStorage.getItem(LS_KEYS.TXNS);
        const ts = localStorage.getItem(LS_KEYS.TXNS_TS);
        const fy = localStorage.getItem(LS_KEYS.TXNS_FY);
        if (!raw) return { data: null, timestamp: null, fy: null };
        return { data: JSON.parse(raw), timestamp: ts, fy: fy ? JSON.parse(fy) : null };
    } catch { return { data: null, timestamp: null, fy: null }; }
}

export function clearTallySyncCache() {
    try {
        // Keep the pairing code — clearing cached data shouldn't un-pair this device
        Object.values(LS_KEYS)
            .filter(key => key !== LS_KEYS.PAIRING_CODE)
            .forEach(key => localStorage.removeItem(key));
    } catch { /* ignore */ }
}

export function getCacheSize() {
    try {
        let total = 0;
        Object.values(LS_KEYS).forEach(key => {
            const item = localStorage.getItem(key);
            if (item) total += item.length * 2; // approximate bytes (UTF-16)
        });
        return total;
    } catch { return 0; }
}

export function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}


// ─────────────────────────────────────────────────────────
// Tally Voucher / Invoice POST (Import Data) Builders
// ─────────────────────────────────────────────────────────

/**
 * Build XML to import an Accounting Voucher (Payment, Receipt, Journal, Contra) into TallyPrime.
 */
export function buildAccountingVoucherXML(voucher, companyName) {
    const vchType = voucher.type || 'Payment';
    const dateStr = toTallyDate(voucher.date || new Date().toISOString().slice(0, 10));
    const vchNo = voucher.voucherNumber ? `<VOUCHERNUMBER>${escapeXml(voucher.voucherNumber)}</VOUCHERNUMBER>` : '';
    const ref = voucher.reference ? `<REFERENCE>${escapeXml(voucher.reference)}</REFERENCE>` : '';
    const refDate = voucher.referenceDate ? `<REFERENCEDATE>${toTallyDate(voucher.referenceDate)}</REFERENCEDATE>` : '';
    const narr = voucher.narration ? `<NARRATION>${escapeXml(voucher.narration)}</NARRATION>` : '';

    const ledgerEntriesXML = (voucher.entries || []).map(entry => {
        const isDebit = entry.type === 'Dr';
        const amountVal = Math.abs(parseFloat(entry.amount) || 0);
        // In Tally XML for Accounting Vouchers:
        // Debit amount is negative (-), Credit amount is positive (+)
        const tallyAmount = isDebit ? `-${amountVal.toFixed(2)}` : amountVal.toFixed(2);
        const isPositive = isDebit ? 'Yes' : 'No';

        return `
        <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escapeXml(entry.ledgerName)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isPositive}</ISDEEMEDPOSITIVE>
            <AMOUNT>${tallyAmount}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>`;
    }).join('');

    return `<ENVELOPE>
    <HEADER>
        <TALLYREQUEST>Import Data</TALLYREQUEST>
    </HEADER>
    <BODY>
        <IMPORTDATA>
            <REQUESTDESC>
                <REPORTNAME>Vouchers</REPORTNAME>
                <STATICVARIABLES>
                    ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                </STATICVARIABLES>
            </REQUESTDESC>
            <REQUESTDATA>
                <TALLYMESSAGE xmlns:UDF="TallyUDF">
                    <VOUCHER DATE="${dateStr}" VCHTYPE="${escapeXml(vchType)}" ACTION="Create" OBJVIEW="Accounting Voucher View">
                        <DATE>${dateStr}</DATE>
                        <EFFECTIVEDATE>${dateStr}</EFFECTIVEDATE>
                        <VOUCHERTYPENAME>${escapeXml(vchType)}</VOUCHERTYPENAME>
                        ${vchNo}
                        ${ref}
                        ${refDate}
                        ${narr}
                        ${ledgerEntriesXML}
                    </VOUCHER>
                </TALLYMESSAGE>
            </REQUESTDATA>
        </IMPORTDATA>
    </BODY>
</ENVELOPE>`;
}

/**
 * Build XML to import an Item Invoice (Sales or Purchase) into TallyPrime.
 */
export function buildInvoiceVoucherXML(invoice, companyName) {
    const isSales = invoice.type === 'Sales';
    const vchType = isSales ? 'Sales' : 'Purchase';
    const dateStr = toTallyDate(invoice.date || new Date().toISOString().slice(0, 10));
    const vchNo = invoice.voucherNumber ? `<VOUCHERNUMBER>${escapeXml(invoice.voucherNumber)}</VOUCHERNUMBER>` : '';
    const ref = invoice.reference ? `<REFERENCE>${escapeXml(invoice.reference)}</REFERENCE>` : '';
    const refDate = invoice.referenceDate ? `<REFERENCEDATE>${toTallyDate(invoice.referenceDate)}</REFERENCEDATE>` : '';
    const narr = invoice.narration ? `<NARRATION>${escapeXml(invoice.narration)}</NARRATION>` : '';

    // Calculate items total
    let itemsTotal = 0;
    const inventoryEntriesXML = (invoice.items || []).map(item => {
        const qty = parseFloat(item.qty) || 0;
        const rate = parseFloat(item.rate) || 0;
        const amount = parseFloat(item.amount) || (qty * rate);
        itemsTotal += amount;
        const cleanUnit = (item.unit && item.unit !== '-' && item.unit !== 'None') ? item.unit.trim() : '';

        // For Sales: inventory is credited (ISDEEMEDPOSITIVE = No, amount positive)
        // For Purchase: inventory is debited (ISDEEMEDPOSITIVE = Yes, amount negative)
        const isPositive = isSales ? 'No' : 'Yes';
        const itemAmtFormatted = isSales ? amount.toFixed(2) : `-${amount.toFixed(2)}`;
        const rateStr = cleanUnit ? `${rate.toFixed(2)}/${cleanUnit}` : `${rate.toFixed(2)}`;
        const qtyStr = cleanUnit ? `${qty} ${cleanUnit}` : `${qty}`;

        return `
        <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>${escapeXml(item.itemName)}</STOCKITEMNAME>
            <ISDEEMEDPOSITIVE>${isPositive}</ISDEEMEDPOSITIVE>
            <RATE>${rateStr}</RATE>
            <ACTUALQTY>${qtyStr}</ACTUALQTY>
            <BILLEDQTY>${qtyStr}</BILLEDQTY>
            <AMOUNT>${itemAmtFormatted}</AMOUNT>
            <ACCOUNTINGALLOCATIONS.LIST>
                <LEDGERNAME>${escapeXml(invoice.accountLedger)}</LEDGERNAME>
                <ISDEEMEDPOSITIVE>${isPositive}</ISDEEMEDPOSITIVE>
                <AMOUNT>${itemAmtFormatted}</AMOUNT>
            </ACCOUNTINGALLOCATIONS.LIST>
        </ALLINVENTORYENTRIES.LIST>`;
    }).join('');

    // Additional Ledgers (Taxes, Freight, Discounts)
    let additionalTotal = 0;
    const additionalLedgersXML = (invoice.additionalLedgers || []).map(add => {
        const amt = parseFloat(add.amount) || 0;
        const isDeduction = add.type === 'Sub';
        const effectiveAmt = isDeduction ? -amt : amt;
        additionalTotal += effectiveAmt;

        let isPositive, formattedAmt;
        if (isSales) {
            isPositive = isDeduction ? 'Yes' : 'No';
            formattedAmt = isDeduction ? `-${amt.toFixed(2)}` : `${amt.toFixed(2)}`;
        } else {
            isPositive = isDeduction ? 'No' : 'Yes';
            formattedAmt = isDeduction ? `${amt.toFixed(2)}` : `-${amt.toFixed(2)}`;
        }

        return `
        <LEDGERENTRIES.LIST>
            <LEDGERNAME>${escapeXml(add.ledgerName)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isPositive}</ISDEEMEDPOSITIVE>
            <AMOUNT>${formattedAmt}</AMOUNT>
        </LEDGERENTRIES.LIST>`;
    }).join('');

    // Grand Total of Invoice
    const grandTotal = itemsTotal + additionalTotal;

    // Party Ledger Entry
    // For Sales: Party is Debited with Grand Total (ISDEEMEDPOSITIVE = Yes, amount negative)
    // For Purchase: Party is Credited with Grand Total (ISDEEMEDPOSITIVE = No, amount positive)
    const partyPositive = isSales ? 'Yes' : 'No';
    const partyAmtFormatted = isSales ? `-${grandTotal.toFixed(2)}` : `${grandTotal.toFixed(2)}`;

    const partyLedgerXML = `
    <LEDGERENTRIES.LIST>
        <LEDGERNAME>${escapeXml(invoice.partyLedger)}</LEDGERNAME>
        <ISDEEMEDPOSITIVE>${partyPositive}</ISDEEMEDPOSITIVE>
        <ISPARTYLEDGER>Yes</ISPARTYLEDGER>
        <AMOUNT>${partyAmtFormatted}</AMOUNT>
    </LEDGERENTRIES.LIST>`;

    return `<ENVELOPE>
    <HEADER>
        <TALLYREQUEST>Import Data</TALLYREQUEST>
    </HEADER>
    <BODY>
        <IMPORTDATA>
            <REQUESTDESC>
                <REPORTNAME>Vouchers</REPORTNAME>
                <STATICVARIABLES>
                    ${companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : ''}
                </STATICVARIABLES>
            </REQUESTDESC>
            <REQUESTDATA>
                <TALLYMESSAGE xmlns:UDF="TallyUDF">
                    <VOUCHER DATE="${dateStr}" VCHTYPE="${escapeXml(vchType)}" ACTION="Create" OBJVIEW="Invoice Voucher View">
                        <DATE>${dateStr}</DATE>
                        <EFFECTIVEDATE>${dateStr}</EFFECTIVEDATE>
                        <VOUCHERTYPENAME>${escapeXml(vchType)}</VOUCHERTYPENAME>
                        <PARTYLEDGERNAME>${escapeXml(invoice.partyLedger)}</PARTYLEDGERNAME>
                        <PARTYNAME>${escapeXml(invoice.partyLedger)}</PARTYNAME>
                        <BASICBASEPARTYNAME>${escapeXml(invoice.partyLedger)}</BASICBASEPARTYNAME>
                        <BASICBUYERNAME>${escapeXml(invoice.partyLedger)}</BASICBUYERNAME>
                        <ISINVOICE>Yes</ISINVOICE>
                        <PERSISTEDVIEW>Invoice Voucher View</PERSISTEDVIEW>
                        ${vchNo}
                        ${ref}
                        ${refDate}
                        ${narr}
                        ${partyLedgerXML}
                        ${additionalLedgersXML}
                        ${inventoryEntriesXML}
                    </VOUCHER>
                </TALLYMESSAGE>
            </REQUESTDATA>
        </IMPORTDATA>
    </BODY>
</ENVELOPE>`;
}

/**
 * Parse Tally's XML Import response.
 */
export function parseTallyImportResponse(xmlResponse) {
    if (!xmlResponse || xmlResponse.trim().length === 0) {
        return { success: false, error: 'Empty response received from Tally' };
    }

    // Extract all LINEERROR messages
    const lineErrors = [...xmlResponse.matchAll(/<LINEERROR[^>]*>([^<]+)<\/LINEERROR>/gi)]
        .map(m => decodeXmlEntities(m[1].trim()))
        .filter(Boolean);

    const createdMatch = xmlResponse.match(/<CREATED[^>]*>([^<]+)<\/CREATED>/i);
    const alteredMatch = xmlResponse.match(/<ALTERED[^>]*>([^<]+)<\/ALTERED>/i);
    const errorsMatch = xmlResponse.match(/<ERRORS[^>]*>([^<]+)<\/ERRORS>/i);

    const created = createdMatch ? parseInt(createdMatch[1], 10) : 0;
    const altered = alteredMatch ? parseInt(alteredMatch[1], 10) : 0;
    const errorCount = errorsMatch ? parseInt(errorsMatch[1], 10) : 0;

    if (lineErrors.length > 0 || (errorCount > 0 && created === 0 && altered === 0)) {
        let joinedError = lineErrors.join(' | ') || `Tally rejected the import (${errorCount} error(s)). Check ledger and balance details.`;

        // Check for specific date missing / educational mode / split error
        if (/voucher date is missing/i.test(joinedError) || /retry Split/i.test(joinedError)) {
            joinedError = `${joinedError}\n\n⚠️ Date Issue Detected:\n1. Tally Educational Mode: Agar Tally Educational version me chal raha hai, toh Tally sirf month ki 1st, 2nd ya 31st (jaise 01-04-2024 ya 01-10-2024) ki date hi accept karta hai. Mid-month date par Tally yeh misleading error deta hai.\n2. Financial Year: Check karein ki date aapki Tally company ke active Financial Year (e.g. 2024-25) ke andar aati ho.`;
        }

        return {
            success: false,
            created,
            altered,
            errors: errorCount || lineErrors.length,
            error: joinedError,
            raw: xmlResponse,
        };
    }

    if (created > 0 || altered > 0) {
        return {
            success: true,
            created,
            altered,
            errors: 0,
            message: `Successfully posted to TallyPrime (${created ? `${created} created` : ''}${altered ? `${altered} altered` : ''}).`,
            raw: xmlResponse,
        };
    }

    // Fallback: check if RESPONSE tag exists without error
    if (xmlResponse.includes('<RESPONSE>') && !xmlResponse.includes('<LINEERROR>')) {
        return { success: true, created: 1, altered: 0, errors: 0, message: 'Voucher posted successfully to TallyPrime.' };
    }

    return {
        success: false,
        error: lineErrors.length > 0 ? lineErrors.join(' | ') : 'Could not confirm voucher creation in TallyPrime response.',
        raw: xmlResponse,
    };
}

/**
 * Post an Accounting Voucher or Item Invoice to TallyPrime via XML-over-HTTP API.
 * @param {Object|string} voucherOrXml - Voucher definition object or pre-built XML string
 * @param {string} companyName - Target open company name in Tally
 * @param {string} tallyUrl - Tally/Proxy endpoint URL
 * @returns {Promise<{ success: boolean, message?: string, error?: string, created?: number }>}
 */
export async function postVoucherToTally(voucherOrXml, companyName, tallyUrl = DEFAULT_TALLY_URL) {
    if (!companyName) {
        throw new Error('Please select an active company in TallyPrime before posting.');
    }

    let xmlPayload = '';
    if (typeof voucherOrXml === 'string') {
        xmlPayload = voucherOrXml;
    } else if (voucherOrXml.mode === 'invoice') {
        xmlPayload = buildInvoiceVoucherXML(voucherOrXml, companyName);
    } else {
        xmlPayload = buildAccountingVoucherXML(voucherOrXml, companyName);
    }

    const responseText = await sendRawRequest(xmlPayload, tallyUrl);
    return parseTallyImportResponse(responseText);
}

