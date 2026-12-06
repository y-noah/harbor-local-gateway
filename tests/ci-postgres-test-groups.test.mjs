import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {postgresTestGroups} from '../ci/run-postgres-tests.mjs';

test('PostgreSQL groups cover every current integration file once and isolate large fixtures',()=>{
 const names=readdirSync(new URL('./',import.meta.url));
 const groups=postgresTestGroups([...names,'postgres-new-fixture.test.mjs']);
 assert.deepEqual(groups.flat().sort(),[...names,'postgres-new-fixture.test.mjs'].filter(name=>/^postgres.*\.test\.mjs$/.test(name)).map(name=>'tests/'+name).sort());
 for(const name of ['postgres-session-price-lookup.test.mjs','postgres-session-state-read.test.mjs','postgres-session-usage-index.test.mjs','postgres-worker-progress-indexes.test.mjs']){
  const index=groups.findIndex(group=>group.includes('tests/'+name));assert.ok(index>0);assert.deepEqual(groups[index],['tests/'+name]);
 }
 assert.ok(groups[0].includes('tests/postgres-new-fixture.test.mjs'));
 assert.throws(()=>postgresTestGroups(names.filter(name=>name!=='postgres-session-state-read.test.mjs')),/inventory_invalid/);
 assert.throws(()=>postgresTestGroups([...names,'postgres-session-state-read.test.mjs']),/inventory_invalid/);
});
