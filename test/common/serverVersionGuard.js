const allowedServerVersions = Object.freeze(['1.8.8', '26.3', '26.4', '26.4.1'])
const allowedServerVersionSet = new Set(allowedServerVersions)

function selectServerTestVersions (availableVersions, requested = process.env.MC_TEST_VERSIONS) {
  if (!Array.isArray(availableVersions)) throw new TypeError('availableVersions must be an array')
  if (typeof requested !== 'string' || requested.trim() === '') {
    throw new Error(`MC_TEST_VERSIONS is required. Allowed versions: ${allowedServerVersions.join(', ')}`)
  }

  const selected = requested.split(',').map(version => version.trim())
  if (selected.some(version => version === '')) throw new Error('MC_TEST_VERSIONS contains an empty version')
  if (new Set(selected).size !== selected.length) throw new Error('MC_TEST_VERSIONS contains duplicate versions')

  const unsupported = selected.filter(version => !allowedServerVersionSet.has(version))
  if (unsupported.length > 0) {
    throw new Error(`Refusing server test version outside allowlist: ${unsupported.join(', ')}. Allowed versions: ${allowedServerVersions.join(', ')}`)
  }

  const unavailable = selected.filter(version => !availableVersions.includes(version))
  if (unavailable.length > 0) throw new Error(`Selected server test version is not available in this checkout: ${unavailable.join(', ')}`)
  return selected
}

module.exports = { allowedServerVersions, selectServerTestVersions }
