import fs from 'node:fs'
import path from 'node:path'

// Application sources and the exact migration delta from the published R88 v15 package.
export const FROZEN_COMMIT = '24295c9a0e2873dfe37945b833eeda8ac1c1b050'
export const V15_COMMIT = 'b4e7855108d9dbdb431c9992d7c4c944d2da9d92'
export const V15_ZIP_SHA256 = '3dbff22c21c50cdb8f11d6489b895f42a7db77f01d0d465ab87ad93e1c955b40'
export const MIGRATIONS_NOT_RUN = Object.freeze([
  '109_add_stock_prep_bom_review_receipts',
  'zzzz20261207090000_create_attendance_session_org_shadow_v2',
  'zzzz20261208120000_create_org_profile_logos',
  'zzzz20261211093000_manual_row_parent_identities',
  'zzzz20261211120000_sheet_business_assistant_policy',
  'zzzz20261211120100_org_directory_sources',
  'zzzz20261211120500_business_assistant_empty_table_drafts',
  'zzzz20261211121500_business_assistant_follow_up',
  'zzzz20261211122500_business_assistant_shared_view_drafts',
  'zzzz20261211123500_create_stock_prep_row_handoffs',
  'zzzz20261211144500_seal_stock_prep_handoffs_at_project_delete',
  'zzzz20261212160000_stock_prep_handoff_flows',
  'zzzz20261212160100_stock_prep_handoff_flow_recipients',
  'zzzz20261213070000_multitable_batch_push',
  'zzzz20261213080000_multitable_batch_results',
  'zzzz20261213090000_business_assistant_follow_up_due_date',
  'zzzz20261213090000_multitable_batch_workflow_config',
  'zzzz20261213100000_multitable_batch_handler_results',
  'zzzz20261213110000_multitable_batch_config_proposals',
  'zzzz20261215110000_create_integration_yida_target_settings',
  'zzzz20261215120000_create_integration_yida_send_retry_events',
  'zzzz20261215154000_create_elearning_private_grade_tables',
  'zzzz20261216150000_create_elearning_grade_table_members',
])

// Keep the build and the installed 4c check aligned with the published batch release.
export function checkBatchAuthorization(marker, contains) {
  const batchWeb = [
    'sp-batch-review', 'sp-batch-final', 'sp-batch-confirm', 'sp-batch-send-list', 'sp-target-send-approved',
  ].every(marker)
  const batchBackend = [
    ['routes/integration-yida-owner.js', "Object.hasOwn(input, 'rowPayloadDigest')"],
    ['integration/yida-send-approval-service.js', 'assertPreviewAvailable'],
    ['integration/yida-send-approval-service.js', 'row_payload_digest'],
    ['integration/yida-send-approval-service.js', 'business_key_digest'],
    ['integration/yida-target-settings.js', 'requireManaged'],
  ].every(([file, key]) => contains('packages/core-backend/dist/src/' + file, key))
  return { batchWeb, batchBackend }
}

// The previous files are authenticated independently of the new manifest. In
// particular, an interrupted install or a later hotfix must not become a backup.
export const V15_MANIFEST_SHA256 = '2b50fc81399c7d92631fa400d77c84b0c95d4ed431302b95a6f31ca960c2f77e'

export function checkUpgradeState({ mode, previous, files, snapshot, id, current }) {
  const touched = Object.keys(files).filter(name => !name.startsWith('apps/web/dist/assets/'))
  if (snapshot && (snapshot.id !== id || Object.keys(snapshot.files).length !== touched.length ||
      touched.some(name => !Object.hasOwn(snapshot.files, name) || snapshot.files[name] !== (previous[name] ?? null)))) {
    throw new Error('Backup does not match the verified v15 baseline')
  }
  if (mode === 'rollback' && !snapshot) throw new Error('Missing v15 backup')
  let original = true
  let installed = Boolean(snapshot)
  for (const name of touched) {
    const hash = current(name)
    const before = previous[name] ?? null
    if (hash !== before && hash !== files[name]) throw new Error('Unrecognized installation file: ' + name)
    original &&= hash === before
    installed &&= hash === files[name]
  }
  // Rollback also recovers partially written installs. Never silently adopt
  // a mixture of versions, or restore an earlier backup over an active release.
  if (mode !== 'rollback' && !original && !installed) throw new Error('Expected a complete v15 install or a backed-up upgrade')
  for (const [name, hash] of Object.entries(previous)) {
    if (name.startsWith('apps/web/dist/assets/') && current(name) !== hash) {
      throw new Error('Cannot guarantee v15 rollback, missing or changed asset: ' + name)
    }
  }
  for (const [name, hash] of Object.entries(files)) {
    if (!name.startsWith('apps/web/dist/assets/')) continue
    const live = current(name)
    if ((live !== null || installed) && live !== hash) throw new Error('Missing or changed web asset: ' + name)
  }
  return { installed }
}

export function verifyBaseline({ mode, root, bundle, backup, files, id, hashFile, readBackup }) {
  const file = path.join(bundle, 'v15-manifest.json')
  if (hashFile(file) !== V15_MANIFEST_SHA256) throw new Error('Expected the original v15 manifest')
  const previous = JSON.parse(fs.readFileSync(file, 'utf8')).files
  const snapshot = fs.existsSync(backup) ? readBackup(backup, files) : null
  const key = p => process.platform === 'win32' ? p.toLowerCase() : p
  function current(name) {
    const live = path.join(root, name)
    let parent = path.dirname(live)
    while (!fs.existsSync(parent)) parent = path.dirname(parent)
    if (key(fs.realpathSync.native(parent)) !== key(parent)) throw new Error('Linked install path')
    return fs.existsSync(live) ? hashFile(live) : null
  }
  return checkUpgradeState({ mode, previous, files, snapshot, id, current })
}
