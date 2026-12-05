/**
 * Where the proxy keeps its files.
 *
 *  - Dev (`node server.js`)            → this folder (tally-proxy/)
 *  - Single exe (JBTTallyConnector.exe) → the folder the exe lives in
 *    (installed copy: %LOCALAPPDATA%\JBTTallyConnector)
 */
import path from 'path';
import { fileURLToPath } from 'url';
import sea from 'node:sea';

export const IS_SEA = (() => {
    try { return sea.isSea(); } catch { return false; }
})();

export const APP_DIR = IS_SEA
    ? path.dirname(process.execPath)
    : path.dirname(fileURLToPath(import.meta.url));

export const APP_NAME = 'JBT Tally Connector';
export const EXE_NAME = 'JBTTallyConnector.exe';
export const CONNECTOR_VERSION = '1.0.0';
export const INSTALL_DIR = path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || 'C:\\', 'AppData', 'Local'), 'JBTTallyConnector');
