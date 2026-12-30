/* eslint-env mocha */

const assert = require('node:assert/strict')
const { allowedServerVersions, selectServerTestVersions } = require('./common/serverVersionGuard')

describe('external server version allowlist', function () {
  it('lists only the approved Vanilla server versions', function () {
    assert.deepStrictEqual(allowedServerVersions, ['1.8.8', '26.3', '26.4', '26.4.1'])
  })

  it('requires an explicit selection', function () {
    assert.throws(() => selectServerTestVersions(allowedServerVersions, ''), /MC_TEST_VERSIONS is required/)
  })

  it('selects exact approved versions and trims surrounding whitespace', function () {
    assert.deepStrictEqual(selectServerTestVersions(allowedServerVersions, ' 26.4.1, 26.3 '), ['26.4.1', '26.3'])
  })

  it('refuses unsupported, unavailable, duplicate, and empty entries', function () {
    assert.throws(() => selectServerTestVersions(allowedServerVersions, '1.7.10'), /outside allowlist/)
    assert.throws(() => selectServerTestVersions(['26.3'], '26.4.1'), /not available in this checkout/)
    assert.throws(() => selectServerTestVersions(allowedServerVersions, '26.3,26.3'), /duplicate versions/)
    assert.throws(() => selectServerTestVersions(allowedServerVersions, '26.3,,26.4'), /empty version/)
  })
})
