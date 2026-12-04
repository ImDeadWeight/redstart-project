// The APK versionCode formula (version-code.mjs): alphas in order, every alpha
// below its release, the release below the next version's first alpha.
// Run: node scripts/test-version-code.mjs
import assert from 'node:assert/strict'
import { versionCode } from './version-code.mjs'

assert.equal(versionCode('1.0.0-alpha.34'), 10000034)
assert.equal(versionCode('1.0.0'), 10000999)
assert.equal(versionCode('1.2.3-alpha.0'), 10203000)

const ordered = ['1.0.0-alpha.9', '1.0.0-alpha.10', '1.0.0-alpha.998', '1.0.0', '1.0.1-alpha.1', '1.1.0-alpha.1', '2.0.0-alpha.1']
for (let i = 1; i < ordered.length; i++) {
  assert.ok(versionCode(ordered[i]) > versionCode(ordered[i - 1]), `${ordered[i]} must sort above ${ordered[i - 1]}`)
}

for (const bad of ['1.0', '1.0.0-beta.1', '1.0.0-alpha.999', '1.100.0', 'v1.0.0', '1.0.0-alpha.']) {
  assert.throws(() => versionCode(bad), undefined, bad)
}
assert.ok(versionCode('209.99.99') <= 2100000000, "Android's versionCode ceiling")

console.log('version-code: all passed')
