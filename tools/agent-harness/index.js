'use strict'

const { AgentHarnessManager, createLocalResourceLimitProvider, recommendConcurrency } = require('./manager')
const { createRenderedClientSession } = require('./rendered-client-session')
const { compareRenderedImages } = require('./rendered-image-compare')

module.exports = {
  AgentHarnessManager,
  compareRenderedImages,
  createLocalResourceLimitProvider,
  createRenderedClientSession,
  recommendConcurrency
}
