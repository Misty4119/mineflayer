'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const {
  buildDesktopStateCommand,
  parseDesktopState,
  readDesktopState
} = require('../desktop-state')

test('desktop-state parser returns only the foreground identity and cursor position', () => {
  assert.deepEqual(parseDesktopState('DESKTOP_STATE:123456789:4242:-1920:1080\n'), {
    foregroundWindowHandle: '123456789',
    foregroundProcessId: 4242,
    cursor: { x: -1920, y: 1080 }
  })
})

test('desktop-state parser rejects malformed, empty, and out-of-range snapshots', () => {
  for (const output of [
    '',
    'DESKTOP_STATE:0:4242:0:0',
    'DESKTOP_STATE:123:0:0:0',
    'DESKTOP_STATE:123:4294967296:0:0',
    'DESKTOP_STATE:123:4242:10000001:0',
    'DESKTOP_STATE:123:4242:0:0\nextra'
  ]) {
    assert.throws(() => parseDesktopState(output), /invalid|Windows returned/)
  }
})

test('desktop-state PowerShell command uses read-only foreground and cursor APIs only', () => {
  const command = buildDesktopStateCommand()
  assert.match(command, /GetForegroundWindow/)
  assert.match(command, /GetWindowThreadProcessId/)
  assert.match(command, /GetCursorPos/)
  assert.doesNotMatch(command, /SetForegroundWindow|BringWindowToTop|ShowWindow|SetCursorPos|SendInput|mouse_event|keybd_event/)
})

test('desktop-state helper invokes hidden PowerShell and returns its parsed snapshot', async () => {
  let invocation
  const result = await readDesktopState({
    platform: 'win32',
    timeoutMs: 2500,
    execFileImpl (file, args, options, callback) {
      invocation = { file, args, options }
      callback(null, 'DESKTOP_STATE:938475:424242:1280:720\n', '')
      return new EventEmitter()
    }
  })

  assert.deepEqual(result, {
    foregroundWindowHandle: '938475',
    foregroundProcessId: 424242,
    cursor: { x: 1280, y: 720 }
  })
  assert.equal(invocation.file, 'powershell.exe')
  assert.deepEqual(invocation.args.slice(0, 3), ['-NoLogo', '-NoProfile', '-NonInteractive'])
  assert.equal(invocation.options.windowsHide, true)
  assert.equal(invocation.options.timeout, 2500)
  assert.match(invocation.args[4], /GetForegroundWindow/)
  assert.doesNotMatch(invocation.args[4], /SetForegroundWindow|BringWindowToTop|ShowWindow|SetCursorPos|SendInput|mouse_event|keybd_event/)
})

test('desktop-state helper refuses unsupported platforms without invoking PowerShell', async () => {
  let called = false
  assert.throws(() => readDesktopState({
    platform: 'linux',
    execFileImpl () { called = true }
  }), /Windows only/)
  assert.equal(called, false)
})

test('desktop-state helper sanitizes PowerShell errors and malformed output', async () => {
  await assert.rejects(readDesktopState({
    platform: 'win32',
    execFileImpl (_file, _args, _options, callback) {
      callback(Object.assign(new Error('private raw output'), { code: 'EIO' }), '', 'private raw output')
      return new EventEmitter()
    }
  }), /EIO/)
  await assert.rejects(readDesktopState({
    platform: 'win32',
    execFileImpl (_file, _args, _options, callback) {
      callback(null, 'not-json', '')
      return new EventEmitter()
    }
  }), /invalid desktop-state snapshot/)
})
