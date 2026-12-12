// Run after npm run build:all. Each sample uses temporary SQLite data and a loopback SDK fixture.
import {measureGateway, measureLists} from '../apps/control-plane/test/plugin-list-fixture.js';
console.table(await measureLists());
console.table([await measureGateway(1), await measureGateway(4)]);
