// Fresh isolated databases start with API access off. Tests using a live Key
// must opt in to the specific pools they exercise, including after a restore.
export async function enableFixtureApiPool(store,...departmentIds){
 const value=JSON.stringify({enabled:true,version:1,weights:{}});
 if(!departmentIds.length)
  return store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('api_key_allocation',$1)",value);
 for(const id of departmentIds)
  await store.run("INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,'api_key_allocation',$2::jsonb,1)",id,value);
}
