import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

test('shared primitives do not load the controllers which use them',async()=>{
 const layers=[
  ['postgres-routing-lock',['postgres-routing','postgres-extra-runtime','postgres-platform-access','postgres-account-extra-usage']],
  ['postgres-department-schema',['postgres-departments','postgres-audit','postgres-query-departments','postgres-routing-departments']],
  ['recording-tool-output',['conversation-capture','recording-request-context','recording-shell-stream','recording-visible-tools']],
  ['postgres-periodic-base-receipts',['postgres-backup','postgres-periodic-base-verification']],
  ['postgres-backup-handoff-files',['postgres-backup-receiver','postgres-backup-restore','postgres-backup-handoff']],
 ];
 // Capture actual ESM edges, including re-exports. No request or backup is executed.
 const edges=new Map();
 const hooks=registerHooks({resolve(specifier,context,next){
  const resolved=next(specifier,context);
  if(!edges.has(context.parentURL))edges.set(context.parentURL,new Set());
  edges.get(context.parentURL).add(resolved.url);
  return resolved;
 }});
 const url=name=>new URL('../'+name+'.mjs',import.meta.url).href;
 try{
  for(const [name] of layers)await import(url(name));
  for(const [name,controllers] of layers){
   const seen=new Set([url(name)]);
   for(const file of seen)for(const child of edges.get(file)??[])seen.add(child);
   for(const controller of controllers)assert.ok(!seen.has(url(controller)),name+' must not depend on '+controller);
  }
 }finally{hooks.deregister();}
});

test('legacy exports use the same lock, verification and recording implementations',async()=>{
 for(const [controller,primitive,names] of [
  ['postgres-routing','postgres-routing-lock',['lockPostgresRouting']],
  ['postgres-extra-runtime','postgres-routing-lock',['noteExtraDispatchRoutingLock','readExtraDispatchSettings','registerExtraDispatchPreferenceReader','decorateExtraDispatchPackages']],
  ['postgres-departments','postgres-department-schema',['verifyDepartmentIsolationAvailability','assertDepartmentIsolationReadiness','migrateDepartmentIsolation']],
  ['conversation-capture','recording-tool-output',['safeToolOutput']],
  ['postgres-periodic-base-verification','postgres-periodic-base-receipts',['requirePeriodicBaseSource','periodicBaseVerificationSource']],
  ['postgres-backup-handoff','postgres-backup-handoff-files',['copyBackupCipher','handoffFiles','validHandoffPath']],
 ]){
  const facade=await import('../'+controller+'.mjs'),shared=await import('../'+primitive+'.mjs');
  for(const name of names){
   assert.equal(typeof shared[name],'function');
   assert.equal(facade[name],shared[name]);
  }
 }
});
