// CI failure diagnosis only. Never forward native output, error messages or connection settings.
const { spawnSync } = require('node:child_process')
const { randomBytes, randomUUID } = require('node:crypto')
const { readFileSync, statfsSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { connect } = require('node:tls')

const [app, state] = process.argv.slice(2)
const bucket = 'elearning-videos'
const prefix = 'elearning-media/diagnosis-' + randomUUID()
const bytes = randomBytes(32)
const endpoint = 'https://127.0.0.1:19443'
const reasons = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EACCES', 'ENOENT', 'EPERM', 'MODULE_NOT_FOUND',
  'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'InvalidAccessKeyId', 'SignatureDoesNotMatch',
  'AccessDenied', 'XMinioStorageFull', 'NoSuchBucket', 'NoSuchKey', 'NotFound', 'CredentialsProviderError', 'TimeoutError', 'TypeError', 'SyntaxError']
function reason(err) {
  const code = reasons.find(candidate => [err?.code, err?.Code, err?.name].includes(candidate))
  if (code) return code
  const status = err?.$metadata?.httpStatusCode
  return [400, 401, 403, 404, 429, 500, 503, 507].includes(status) ? 'HTTP_' + status : 'OTHER'
}
function report(stage, result) { console.log('QA storage ' + stage + ' ' + result) }

async function diagnose() {
  const disk = statfsSync(join(state, 'data'), { bigint: true })
  const freeBytes = disk.bavail * disk.bsize
  if (disk.blocks > 0n) console.log('QA storage space freeBytes=' + freeBytes + ' totalBytes=' + (disk.blocks * disk.bsize) + ' percent=' + (100n * disk.bavail / disk.blocks))
  const keys = JSON.parse(readFileSync(join(state, 'client.json'), 'utf8'))
  if (!/^app[a-f0-9]{16}$/.test(keys.access) || !/^[a-f0-9]{64}$/.test(keys.secret)) throw Error()
  const caFile = join(state, 'app-ca.pem')
  const ca = readFileSync(caFile)
  await new Promise(done => {
    const socket = connect({ host: '127.0.0.1', port: 19443, ca, rejectUnauthorized: true })
    socket.once('connect', () => report('TCP', 'OK'))
    socket.setTimeout(5000, () => socket.destroy(Object.assign(new Error(), { code: 'ETIMEDOUT' })))
    socket.once('secureConnect', () => { report('TLS', 'OK'); socket.destroy() })
    socket.once('error', err => report('TLS', reason(err)))
    socket.once('close', done)
  })
  const config = { ELEARNING_MEDIA_S3_BUCKET: bucket, ELEARNING_MEDIA_S3_REGION: 'us-east-1',
    ELEARNING_MEDIA_S3_ENDPOINT: endpoint, ELEARNING_MEDIA_S3_FORCE_PATH_STYLE: 'true', ELEARNING_MEDIA_S3_CA_FILE: caFile,
    ELEARNING_MEDIA_S3_ACCESS_KEY_ID: keys.access, ELEARNING_MEDIA_S3_SECRET_ACCESS_KEY: keys.secret }
  const alias = new URL(endpoint)
  alias.username = keys.access
  alias.password = keys.secret
  const mcliKey = 'diagnosis/' + bucket + '/' + prefix + '-cli.mp4'
  function mcli(stage, args, input) {
    const command = spawnSync(join(state, 'bin', 'mcli.exe'), ['--config-dir', join(state, 'mcli'), '--json', ...args], {
      input, env: { ...process.env, MC_HOST_diagnosis: alias.href, MC_INSECURE: 'false' }, timeout: 12000, windowsHide: true,
    })
    const raw = String(command.stdout ?? '') + String(command.stderr ?? '')
    const result = command.status === 0 ? 'OK' : reasons.find(candidate => raw.includes(candidate)) ?? reason(command.error)
    report(stage, result)
    return command.status === 0
  }
  try { if (mcli('MCLI_PUT', ['pipe', mcliKey], bytes)) mcli('MCLI_STAT', ['stat', mcliKey]) }
  finally { mcli('MCLI_DELETE', ['rm', '--force', mcliKey]) }

  const { createElearningMediaS3Provider } = require(join(resolve(app), 'packages/core-backend/dist/src/services/elearning-media-s3.js'))
  const store = createElearningMediaS3Provider(config)
  // Preserve the native SDK cause when the provider deliberately hides service errors from callers.
  let serviceError
  store.client.middlewareStack.add(next => async args => {
    serviceError = undefined
    try { return await next(args) } catch (err) { serviceError = err; throw err }
  }, { step: 'initialize', name: 'captureLocalDiagnosis', priority: 'high' })
  const key = prefix + '-sdk.mp4'
  let stage = 'SDK_PUT'
  try {
    await store.uploadByKey(key, bytes, 'video/mp4'); report(stage, 'OK')
    stage = 'SDK_LIST'; await store.listMediaBlobsPage(undefined, 1); report(stage, 'OK')
    stage = 'SDK_HEAD'; if (!(await store.hasMediaBlob(key))) throw Error(); report(stage, 'OK')
    stage = 'SDK_RANGE'; if (!(await store.downloadRangeByKey(key, 0, bytes.length - 1)).equals(bytes)) throw Error(); report(stage, 'OK')
  } catch (err) { report(stage, reason(serviceError ?? err)) }
  try {
    stage = 'SDK_DELETE'; await store.deleteByKey(key); report(stage, 'OK')
    stage = 'SDK_HEAD_AFTER_DELETE'; if (await store.hasMediaBlob(key)) throw Error(); report(stage, 'OK')
  } catch (err) { report(stage, reason(serviceError ?? err)) }
}
diagnose().catch(err => report('SETUP', reason(err)))
