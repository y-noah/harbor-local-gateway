import test from 'node:test';
import assert from 'node:assert/strict';
import {candidateChildPipeline} from '../ci/postgres-candidate-pipeline.mjs';
import {infrastructureChild} from '../ci/postgres-infra-pipeline.mjs';

const business={repository:'registry.test/project/gateway',digest:'sha256:'+'a'.repeat(64),parent:'none'};
const service={repository:'registry.test/project/postgres',digest:'sha256:'+'b'.repeat(64),parent:business.digest};
for(const [name,generate] of [['candidate',candidateChildPipeline],['infrastructure',infrastructureChild]]){
  test(`${name}: generated child uses the compatible Docker pool and preserves explicit fallback`,()=>{
    for(const [configured,expected] of [[undefined,'dashboard-docker'],['dashboard-docker','dashboard-docker'],['harbor-local-gateway-docker','harbor-local-gateway-docker'],['building-runner','building-runner'],['aistrong','aistrong']]){
      const pipeline=JSON.parse(JSON.stringify(generate({},business,service,configured)));
      assert.deepEqual(pipeline.default.tags,[expected]);
      const job=pipeline.verify_postgres_candidate??pipeline.smoke_postgres_infrastructure;
      assert.equal(job.image.name,business.repository+'@'+business.digest);
      assert.equal(job.services[0].name,service.repository+'@'+service.digest);
    }
    for(const invalid of ['compute-runner','',null,'unknown',[]])assert.throws(()=>generate({},business,service,invalid),/harbor_docker_runner_invalid/);
  });
}
