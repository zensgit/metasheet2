'use strict'

const { validateConnectorManifest } = require('./manifest-schema.cjs')

const entries = [
  { file: 'sample-rest.json', load: () => require('./manifests/sample-rest.json') },
]

function listConnectorManifests({ includeSamples = false } = {}) {
  const manifests = []
  const ids = new Set()
  for (const entry of entries) {
    try {
      const manifest = validateConnectorManifest(entry.load())
      if (ids.has(manifest.id)) continue
      ids.add(manifest.id)
      if (includeSamples || manifest.sample !== true) manifests.push(manifest)
    } catch {
      // One malformed or invalid manifest must not disable the rest of the catalog.
    }
  }
  return manifests
}

module.exports = {
  CONNECTOR_MANIFEST_FILES: Object.freeze(entries.map((entry) => entry.file)),
  listConnectorManifests,
}
