'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { resolveResourceAware } = require('../cli')

test('CLI runs JSON cases and reruns only previously failed cases into a new attempt directory', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-agent-harness-cli-'))
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }))

  const markerPath = path.join(tempDir, 'first-attempt.txt')
  const runnerPath = path.join(tempDir, 'fake-runner.js')
  const configPath = path.join(tempDir, 'cases.json')
  const config = {
    runner: './fake-runner.js',
    outputDir: './out',
    limits: { headless: 2, rendered: 1 },
    cases: [{
      id: 'cli-case',
      identity: 'CLI Client',
      class: 'headless',
      input: { markerPath }
    }, {
      id: 'untouched',
      identity: 'Untouched Client',
      class: 'headless'
    }]
  }
  await fs.writeFile(runnerPath, [
    "const fs = require('node:fs')",
    'module.exports = async (spec, context) => {',
    "  context.log('info', 'fake runner')",
    "  if (spec.input && !fs.existsSync(spec.input.markerPath)) { fs.writeFileSync(spec.input.markerPath, 'seen'); throw new Error('first run fails') }",
    '  return { recovered: true, id: context.id }',
    '}',
    ''
  ].join('\n'))
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`)

  const cliPath = path.resolve(__dirname, '..', 'cli.js')
  const firstRun = spawnSync(process.execPath, [cliPath, '--config', configPath], { encoding: 'utf8' })
  assert.equal(firstRun.status, 1, firstRun.stderr)
  const resultsPath = path.join(tempDir, 'out', 'results.json')
  const firstBatch = JSON.parse(await fs.readFile(resultsPath, 'utf8'))
  assert.equal(firstBatch.results[0].state, 'failed')
  assert.equal(firstBatch.results[0].attempt, 1)
  assert.equal(firstBatch.results[1].state, 'passed')
  assert.equal(firstBatch.results[1].attempt, 1)

  const retryRun = spawnSync(process.execPath, [cliPath, '--config', configPath, '--failed'], { encoding: 'utf8' })
  assert.equal(retryRun.status, 0, retryRun.stderr)
  const retryBatch = JSON.parse(await fs.readFile(resultsPath, 'utf8'))
  assert.equal(retryBatch.results[0].state, 'passed')
  assert.equal(retryBatch.results[0].attempt, 2)
  assert.equal(retryBatch.results[1].attempt, 1)
  assert.ok(await fs.stat(path.join(tempDir, 'out', 'cli-case', 'attempt-1', 'result.json')))
  assert.ok(await fs.stat(path.join(tempDir, 'out', 'cli-case', 'attempt-2', 'result.json')))

  const singleRun = spawnSync(process.execPath, [cliPath, '--config', configPath, '--case', 'untouched'], { encoding: 'utf8' })
  assert.equal(singleRun.status, 0, singleRun.stderr)
  const singleSummary = JSON.parse(singleRun.stdout)
  assert.deepEqual(singleSummary.selected, ['untouched'])
  const singleBatch = JSON.parse(await fs.readFile(resultsPath, 'utf8'))
  assert.equal(singleBatch.results[0].attempt, 2)
  assert.equal(singleBatch.results[1].attempt, 2)
  assert.ok(await fs.stat(path.join(tempDir, 'out', 'untouched', 'attempt-2', 'result.json')))
})

test('CLI resourceAware config enables validated local admission and persists sanitized measurements', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-agent-harness-resource-cli-'))
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }))

  assert.throws(() => resolveResourceAware({ enabled: true, shell: 'arbitrary-code' }, path.join(tempDir, 'out')), /resourceAware contains unsupported options/)
  assert.throws(() => resolveResourceAware({ enabled: 'true' }, path.join(tempDir, 'out')), /enabled must be a boolean/)
  assert.equal(resolveResourceAware({ enabled: false }, path.join(tempDir, 'out')), null)

  const runnerPath = path.join(tempDir, 'runner.js')
  const configPath = path.join(tempDir, 'cases.json')
  await fs.writeFile(runnerPath, 'module.exports = async () => ({ okay: true })\n')
  await fs.writeFile(configPath, `${JSON.stringify({
    runner: './runner.js',
    outputDir: './out',
    limits: { headless: 1, rendered: 1 },
    resourceAware: { enabled: true, checkIntervalMs: 100, maxHeadless: 1, maxRendered: 1 },
    cases: [{ id: 'resource-case', identity: 'Resource Client', class: 'headless' }]
  }, null, 2)}\n`)

  const cliPath = path.resolve(__dirname, '..', 'cli.js')
  const run = spawnSync(process.execPath, [cliPath, '--config', configPath], { encoding: 'utf8', timeout: 15000 })
  assert.equal(run.status, 0, run.stderr)
  const batch = JSON.parse(await fs.readFile(path.join(tempDir, 'out', 'results.json'), 'utf8'))
  const result = batch.results[0]
  assert.equal(result.state, 'passed')
  assert.equal(result.resourceAdmissions.length, 1)
  assert.ok(result.resourceAdmissions[0].resourceSnapshot.cpu.logicalCores >= 1)
  assert.equal(result.resourceProviderFailures, 0)
  const summary = JSON.parse(run.stdout)
  assert.equal(summary.results[0].resourceAdmissionCount, 1)
})
