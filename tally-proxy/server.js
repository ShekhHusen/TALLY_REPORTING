/**
 * Dev entry: `node server.js` (or `npm start`) runs the Tally proxy from source.
 * The packaged JBTTallyConnector.exe uses connector.js instead.
 */
import { startProxy } from './proxy.js';

startProxy();
