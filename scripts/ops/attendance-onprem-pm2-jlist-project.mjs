#!/usr/bin/env node

// Project `pm2 jlist` down to the fields the Windows start script reads.
// Windows PowerShell 5.1 ConvertFrom-Json rejects an otherwise valid payload when
// the process env contains keys that differ only by case (SYSTEMDRIVE / SystemDrive,
// Path / PATH). Node's JSON.parse keeps those keys. This helper emits a case-safe
// object and never writes the input, env values, or the parser's own message.

const retiredKeys = [
  'METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED',
  'INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON',
]

function hasKey(bag, name) {
  if (!bag || typeof bag !== 'object') return false
  const target = name.toUpperCase()
  return Object.keys(bag).some(key => key.toUpperCase() === target)
}

let raw = ''
for await (const chunk of process.stdin) raw += chunk

try {
  const processes = JSON.parse(String(raw).replace(/^\uFEFF/, ''))
  if (!Array.isArray(processes)) throw new Error('shape')
  const projected = processes.map(entry => {
    const env = entry?.pm2_env && typeof entry.pm2_env === 'object' ? entry.pm2_env : {}
    const nested = env.env && typeof env.env === 'object' ? env.env : {}
    const pm2Env = {}
    if (typeof env.pm_exec_path === 'string') pm2Env.pm_exec_path = env.pm_exec_path
    if (typeof env.pm_cwd === 'string') pm2Env.pm_cwd = env.pm_cwd
    if (typeof env.status === 'string') pm2Env.status = env.status
    else if (typeof entry?.status === 'string') pm2Env.status = entry.status
    for (const key of retiredKeys) {
      if (hasKey(env, key) || hasKey(nested, key)) pm2Env[key] = '1'
    }
    return {
      name: typeof entry?.name === 'string' ? entry.name : '',
      pm_id: Number.isInteger(entry?.pm_id) ? entry.pm_id : null,
      pid: Number.isInteger(entry?.pid) ? entry.pid : null,
      pm2_env: pm2Env,
    }
  })
  process.stdout.write(JSON.stringify(projected))
} catch {
  process.stderr.write('PM2_JLIST_PARSE_FAILED\n')
  process.exitCode = 1
}
