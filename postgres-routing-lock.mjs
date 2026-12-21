import {AsyncLocalStorage} from 'node:async_hooks';
import {AppError} from './store.mjs';

const lockedRoutingScopes=new WeakSet();
const routingLockSql="SELECT pg_advisory_xact_lock(hashtextextended('harbor-routing-state',0))";
// Every routing writer uses this transaction-scoped lock. It covers allocation
// credits and binding changes, never body upload or the upstream model call.
export async function lockPostgresRouting(store){
  const scope=store.context.getStore();
  if(!scope)throw new AppError(503,'路由必须在请求受理事务内执行','database_transaction_required');
  const observeLock=scope.routingTiming?.firstLock();
  // Locks held by an ancestor survive rollback to the current savepoint.
  // Never promote a child acquisition: rolling that savepoint back releases it.
  let owner=scope;
  while(owner&&!lockedRoutingScopes.has(owner))owner=owner.parent;
  if(owner&&scope.open&&typeof store.enqueue==='function'){
    // Preserve the connection error check and ordering of preceding statements.
    await store.enqueue(scope,()=>{
      // ErrorResponse can reject the previous query before ReadyForQuery
      // changes the driver's transaction status. Queue the usual SQL in that gap.
      if(scope.client.readyForQuery===false||scope.client.getTransactionStatus?.()!=='T')return scope.client.query(routingLockSql);
    });
  }else{
    await store.query(routingLockSql);
    if(scope.open)lockedRoutingScopes.add(scope);
  }
  observeLock?.();noteExtraDispatchRoutingLock(store);
}

const dispatchReads=new AsyncLocalStorage();
const dispatchPreferenceReaders=new WeakSet();
export function registerExtraDispatchPreferenceReader(reader){
  dispatchPreferenceReaders.add(reader);
  return reader;
}
export const registeredDispatchReader=reader=>dispatchPreferenceReaders.has(reader);
export function withDispatchReads(store,reader,operation){
  return dispatchReads.run({store,reuse:registeredDispatchReader(reader),transaction:null,settings:null,selections:new Map()},operation);
}

// Only the current final-dispatch transaction may reuse routing-protected inputs.
// Account rows, balances, permissions and time-dependent decisions never enter it.
function readScope(store){
  const scope=dispatchReads.getStore(),transaction=store.context?.getStore();
  return scope?.reuse===true&&scope.store===store&&transaction?.open===true&&scope.transaction===transaction?scope:null;
}
export function canReuseDispatchReads(store,reader){
  return Boolean(readScope(store))&&registeredDispatchReader(reader);
}
export function invalidateDispatchReads(){
  const scope=dispatchReads.getStore();
  if(scope){
    scope.settings=new Map();
    scope.selections=new Map();
  }
}
export function noteExtraDispatchRoutingLock(store){
  const scope=dispatchReads.getStore();
  if(scope?.store===store){
    scope.transaction=store.context.getStore();
    invalidateDispatchReads();
  }
}
export async function readExtraDispatchSettings(store,load,identity='legacy-global'){
  const scope=readScope(store);
  if(!scope)return load();
  if(!(scope.settings instanceof Map))scope.settings=new Map();
  if(!scope.settings.has(identity))scope.settings.set(identity,await load());
  return new Map([...scope.settings.get(identity)].map(([key,value])=>[key,structuredClone(value)]));
}
export async function decorateExtraDispatchPackages(store,packages,accounts){
  const scope=readScope(store);
  if(!scope)return packages.decorate(accounts);
  const key=JSON.stringify(accounts.map(account=>account.id));
  if(!scope.selections.has(key)){
    const decorated=await packages.decorate(accounts);
    scope.selections.set(key,new Map(decorated.map(account=>[account.id,structuredClone(account.package_selection)])));
  }
  const selections=scope.selections.get(key);
  return accounts.map(account=>({...account,package_selection:structuredClone(selections.get(account.id))}));
}
