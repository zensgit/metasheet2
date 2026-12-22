import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const build = readFileSync(new URL('./multitable-onprem-package-build.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash'
const policy = build.slice(build.indexOf('PACKAGE_RUN_LABEL='), build.indexOf('REQUIRED_PATHS=('))

for (const [tag, manages] of [['prep2-local-1', false], ['PREP2-test', false], ['R88-test', false],
  ['R89-ordinary', true], ['20261221-ordinary', true]]) {
  test('Windows package policy and both operator guides agree for ' + tag, () => {
    for (const mode of ['full', 'short']) {
      const result = execFileSync(bash, ['--noprofile', '--norc', '-c',
        'set -eu\n' + policy + '\necho "$windows_yida_push"\nwindows_yida_guide ' + mode], {
        env: { ...process.env, PACKAGE_TAG: tag }, encoding: 'utf8', windowsHide: true,
      })
      assert.equal(result.split(/\r?\n/)[0], String(manages))
      assert.equal(result.includes('preserves existing settings'), !manages)
      assert.equal(result.includes('by default'), manages)
    }
    assert.equal(build.split('"windowsYidaPush": ${windows_yida_push}').length, 3)
    assert.ok(build.includes('$(windows_yida_guide full)') && build.includes('$(windows_yida_guide short)'))
  })
}
