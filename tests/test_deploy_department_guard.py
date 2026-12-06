import importlib.util,unittest
from pathlib import Path
from unittest.mock import Mock,patch
spec=importlib.util.spec_from_file_location('department_upgrade_guard',Path(__file__).parents[1]/'ci/postgres-upgrade-deploy.py');upgrade=importlib.util.module_from_spec(spec);spec.loader.exec_module(upgrade)
class DepartmentGuardTests(unittest.TestCase):
 def proof(self,installed=False):return {'department_isolation_contract':upgrade.DEPARTMENT_CONTRACT,'department_isolation_installed':installed,'quota_subject_contract':upgrade.QUOTA_SUBJECT_CONTRACT,'quota_subject_installed':installed}
 def fixture(self,proof):
  original=Mock(return_value=proof);api={'source_image_preflight':original};pg=Mock();pg.SHUTDOWN_ENV={'drainMs':'HARBOR_DRAIN'};pg.container_shutdown.return_value={'drainMs':10};return pg,api,original
 def test_malformed_contracts_and_flags_reject_before_source_checks(self):
  for value in [{'department_isolation_contract':'unknown','department_isolation_installed':False},{'department_isolation_installed':True},{'department_isolation_contract':upgrade.DEPARTMENT_CONTRACT,'department_isolation_installed':1}]:
   pg,api,original=self.fixture({})
   with self.subTest(value=value),self.assertRaises(RuntimeError):upgrade.department_upgrade_guard(pg,api,{}, {},{},[],value)
   original.assert_not_called()
  pg,api,original=self.fixture({})
  with self.assertRaisesRegex(RuntimeError,'activation_flag'):upgrade.department_upgrade_guard(pg,api,{'activateDepartmentIsolation':'true'},{},{},[],self.proof())
  original.assert_not_called()
 def test_default_bridge_accepts_old_sources_and_returns_both_real_proofs(self):
  pg,api,original=self.fixture({});values=upgrade.department_upgrade_guard(pg,api,{}, {'Id':'a'},{'Id':'b'},['--env','HARBOR_DRAIN=20'],self.proof())
  self.assertEqual(values,[{},{}]);self.assertEqual(original.call_count,2);self.assertEqual(original.call_args.args[1],['--env','HARBOR_DRAIN=10'])
 def test_first_activation_requires_compatible_source_before_stopping(self):
  pg,api,original=self.fixture({})
  with self.assertRaisesRegex(RuntimeError,'bridge_release_required'):upgrade.department_upgrade_guard(pg,api,{'activateDepartmentIsolation':True},{},{},[],self.proof())
  pg.deploy.assert_not_called()
  pg,api,original=self.fixture(self.proof());self.assertEqual(len(upgrade.department_upgrade_guard(pg,api,{'activateDepartmentIsolation':True},{},{},[],self.proof())),2)
 def test_installed_source_rejects_old_target_even_without_activation(self):
  pg,api,original=self.fixture(self.proof(True));self.assertEqual(upgrade.department_upgrade_guard(pg,api,{}, {},{},[],{}),[])
  with self.assertRaisesRegex(RuntimeError,'installed_requires_compatible_target'):api['source_image_preflight']({},[])
 def test_compatible_source_retains_original_preflight_failures(self):
  pg,api,original=self.fixture(self.proof());original.side_effect=RuntimeError('synthetic source failure')
  with self.assertRaisesRegex(RuntimeError,'synthetic source failure'):upgrade.department_upgrade_guard(pg,api,{}, {},{},[],self.proof())

 def test_rotated_company_credentials_require_an_aware_target_before_shutdown(self):
  active={'company_management_contract':'v1','company_management_enabled':True,'company_management_legacy_compatible':False}
  source={**self.proof(True),**active}
  pg,api,_=self.fixture(source)
  with self.assertRaisesRegex(RuntimeError,'company_management_credentials_require_compatible_target'):
   upgrade.department_upgrade_guard(pg,api,{}, {},{},[],self.proof(True))
  pg,api,_=self.fixture(source)
  self.assertEqual(upgrade.department_upgrade_guard(pg,api,{}, {},{},[],source),[source,source])
  initial={**source,'company_management_legacy_compatible':True}
  pg,api,_=self.fixture(initial)
  self.assertEqual(upgrade.department_upgrade_guard(pg,api,{}, {},{},[],self.proof(True)),[initial,initial])

 def test_custody_activation_and_retained_restore_require_target_compatibility(self):
  marker={'company_custody_contract':'v1','company_custody_installed':False,'dedicated_api_key_contract':'v1','dedicated_api_key_installed':False}
  pg,api,_=self.fixture(self.proof(True))
  with self.assertRaisesRegex(RuntimeError,'custody_activation_target_unsupported'):upgrade.department_upgrade_guard(pg,api,{'companyAccountCustody':{}},{},{},[],self.proof(True))
  pg,api,_=self.fixture(self.proof(True))
  upgrade.department_upgrade_guard(pg,api,{'companyAccountCustody':{}},{},{},[],{**self.proof(True),**marker})
  installed={**self.proof(True),**marker,'company_custody_installed':True}
  for target in [self.proof(True),{**self.proof(True),**marker}]:
   pg,api,_=self.fixture(installed)
   with self.assertRaisesRegex(RuntimeError,'custody_installed_requires_compatible_target'):upgrade.department_upgrade_guard(pg,api,{}, {},{},[],target)
  pg,api,_=self.fixture(installed)
  self.assertEqual(upgrade.department_upgrade_guard(pg,api,{}, {},{},[],installed),[installed,installed])
 def test_native_conversion_receipt_matches_both_sources_and_the_approval(self):
  fields={'company_native_ownership_contract':'v1','company_native_ownership_legacy_runtime':False,
   'company_native_ownership_state':'converted','company_native_ownership_digest':'a'*64}
  target={**self.proof(True),**fields}
  pg,api,_=self.fixture(target)
  self.assertEqual(upgrade.department_upgrade_guard(pg,api,{'companyNativeOwnershipDigest':'a'*64},{},{},[],target),[target,target])
  pg,api,_=self.fixture(target)
  with self.assertRaisesRegex(RuntimeError,'custody_native_conversion_receipt_mismatch'):
   upgrade.department_upgrade_guard(pg,api,{'companyNativeOwnershipDigest':'b'*64},{},{},[],target)
  for older in [self.proof(True),{**target,'company_native_ownership_digest':'c'*64}]:
   pg,api,_=self.fixture(older)
   with self.assertRaisesRegex(RuntimeError,'custody_conversion_requires_compatible_source_and_target'):
    upgrade.department_upgrade_guard(pg,api,{}, {},{},[],target)
  pg,api,_=self.fixture(target)
  with self.assertRaisesRegex(RuntimeError,'custody_conversion_requires_compatible_source_and_target'):
   upgrade.department_upgrade_guard(pg,api,{}, {},{},[],self.proof(True))

 def test_unconverted_database_rejects_native_only_target_before_source_checks(self):
  target={**self.proof(True),'company_native_ownership_legacy_runtime':False,'company_native_ownership_contract':'v1',
   'company_native_ownership_state':'legacy','company_native_ownership_digest':None}
  pg,api,original=self.fixture(target)
  with self.assertRaisesRegex(RuntimeError,'custody_native_conversion_required'):
   upgrade.department_upgrade_guard(pg,api,{}, {},{},[],target)
  original.assert_not_called()

 def test_signed_conversion_requires_recovery_bridge_for_both_runtime_roles(self):
  target={**self.proof(True),'company_native_ownership_contract':'v1','company_native_ownership_legacy_runtime':False,
   'company_native_ownership_state':'legacy','company_native_ownership_digest':None}
  bridge={**target,'company_native_ownership_legacy_runtime':True,'company_custody_contract':'v1','company_custody_installed':True}
  legacy={**self.proof(True),'company_custody_contract':'v1','company_custody_installed':True}
  ticket={'companyNativeOwnershipDigest':'a'*64}
  pg,api,original=self.fixture(legacy)
  self.assertEqual(upgrade.department_upgrade_guard(pg,api,{}, {},{},[],bridge),[legacy,legacy])
  pg,api,original=self.fixture(bridge)
  self.assertEqual(upgrade.department_upgrade_guard(pg,api,ticket,{}, {},[],target),[bridge,bridge])
  pg,api,original=self.fixture(bridge);original.side_effect=[bridge,legacy]
  with self.assertRaisesRegex(RuntimeError,'custody_native_conversion_requires_bridge_source'):
   upgrade.department_upgrade_guard(pg,api,ticket,{}, {},[],target)

 def test_native_publication_receipt_is_bound_to_both_live_candidate_roles(self):
  gateway={'Id':'x'};worker={'Id':'y'};ticket={'companyNativeOwnershipDigest':'a'*64,'databaseDigest':'b'*64}
  proof={'database_digest':ticket['databaseDigest'],'company_native_ownership_state':'converted',
   'company_native_ownership_digest':ticket['companyNativeOwnershipDigest']}
  pg=Mock();pg.running_source_image_proof.side_effect=[proof,{**proof,'company_native_ownership_state':'legacy'}]
  record={}
  with patch.object(upgrade,'verify_target'):
   with self.assertRaisesRegex(RuntimeError,'custody_native_conversion_receipt_mismatch'):
    upgrade.require_native_ownership_receipt(pg,{},ticket,record,gateway,worker,[])
  self.assertNotIn('nativeOwnershipReceipt',record)
  pg.running_source_image_proof.side_effect=[proof,proof]
  with patch.object(upgrade,'verify_target'):
   upgrade.require_native_ownership_receipt(pg,{},ticket,record,gateway,worker,[])
  self.assertEqual(record['nativeOwnershipReceipt'],{'digest':ticket['companyNativeOwnershipDigest'],'gateway':'x','worker':'y'})

 def test_persisted_dedicated_key_blocks_old_custody_image_until_binding_is_undone(self):
  previous={**self.proof(True),'company_custody_contract':'v1','company_custody_installed':True}
  current={**previous,'dedicated_api_key_contract':'v1','dedicated_api_key_installed':True}
  for target in [previous,{**current,'dedicated_api_key_installed':False}]:
   pg,api,_=self.fixture(current)
   with self.assertRaisesRegex(RuntimeError,'dedicated_api_key_installed_requires_compatible_target'):
    upgrade.department_upgrade_guard(pg,api,{}, {},{},[],target)
   pg.deploy.assert_not_called()
  pg,api,_=self.fixture(current)
  self.assertEqual(upgrade.department_upgrade_guard(pg,api,{}, {},{},[],current),[current,current])
  restored={**current,'dedicated_api_key_installed':False}
  pg,api,_=self.fixture(restored)
  self.assertEqual(upgrade.department_upgrade_guard(pg,api,{}, {},{},[],previous),[restored,restored])
 def test_subject_contract_required_before_activation_and_after_install(self):
  old={'department_isolation_contract':upgrade.DEPARTMENT_CONTRACT,'department_isolation_installed':False}
  pg,api,original=self.fixture(self.proof())
  with self.assertRaisesRegex(RuntimeError,'quota_subject_activation_target_unsupported'):upgrade.department_upgrade_guard(pg,api,{'activateDepartmentIsolation':True},{},{},[],old)
  original.assert_not_called()
  pg,api,original=self.fixture(old)
  with self.assertRaisesRegex(RuntimeError,'quota_subject_bridge_release_required'):upgrade.department_upgrade_guard(pg,api,{'activateDepartmentIsolation':True},{},{},[],self.proof())
  pg,api,original=self.fixture(old)
  with self.assertRaisesRegex(RuntimeError,'quota_subject_bridge_release_required'):upgrade.department_upgrade_guard(pg,api,{}, {},{},[],self.proof(True))
 def test_unknown_subject_marker_contract_is_not_a_legacy_bridge(self):
  for fields in [{'quota_subject_installed':True},{'quota_subject_contract':'unknown','quota_subject_installed':False},{'quota_subject_contract':upgrade.QUOTA_SUBJECT_CONTRACT,'quota_subject_installed':1}]:
   pg,api,original=self.fixture({})
   with self.assertRaises(RuntimeError):upgrade.department_upgrade_guard(pg,api,{}, {},{},[],{**{'department_isolation_contract':upgrade.DEPARTMENT_CONTRACT,'department_isolation_installed':False},**fields})
   original.assert_not_called()

if __name__=='__main__':unittest.main()
