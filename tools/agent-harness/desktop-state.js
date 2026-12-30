'use strict'

const { execFile } = require('node:child_process')

const DEFAULT_DESKTOP_STATE_TIMEOUT_MS = 3000
const MAX_DESKTOP_STATE_TIMEOUT_MS = 15000
const MAX_CURSOR_COORDINATE = 10000000

function positiveInteger (value, name, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new TypeError(`${name} must be an integer from 1 to ${max}`)
  }
  return value
}

function parseDesktopState (output) {
  const match = /^DESKTOP_STATE:([0-9]+):([0-9]+):(-?[0-9]+):(-?[0-9]+)\s*$/.exec(String(output))
  if (!match) throw new Error('Windows returned an invalid desktop-state snapshot')

  let handle
  try {
    handle = BigInt(match[1])
  } catch {
    throw new Error('Windows returned an invalid foreground window handle')
  }
  const processId = Number(match[2])
  const x = Number(match[3])
  const y = Number(match[4])
  if (handle < 1n || handle > 0xffffffffffffffffn) throw new Error('Windows returned an invalid foreground window handle')
  if (!Number.isSafeInteger(processId) || processId < 1 || processId > 0xffffffff) throw new Error('Windows returned an invalid foreground process ID')
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || Math.abs(x) > MAX_CURSOR_COORDINATE || Math.abs(y) > MAX_CURSOR_COORDINATE) {
    throw new Error('Windows returned invalid cursor coordinates')
  }
  return {
    foregroundWindowHandle: match[1],
    foregroundProcessId: processId,
    cursor: { x, y }
  }
}

function buildDesktopStateCommand () {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Globalization;
using System.Runtime.InteropServices;
public static class MineflayerDesktopState {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool GetCursorPos(out Point point);
  public static string Read() {
    IntPtr foregroundWindow = GetForegroundWindow();
    if (foregroundWindow == IntPtr.Zero) throw new InvalidOperationException("foreground-window-unavailable");
    uint processId;
    if (GetWindowThreadProcessId(foregroundWindow, out processId) == 0 || processId == 0) throw new InvalidOperationException("foreground-process-unavailable");
    Point point;
    if (!GetCursorPos(out point)) throw new InvalidOperationException("cursor-position-unavailable");
    ulong handle = unchecked((ulong)foregroundWindow.ToInt64());
    return String.Format(CultureInfo.InvariantCulture, "DESKTOP_STATE:{0}:{1}:{2}:{3}", handle, processId, point.X, point.Y);
  }
}
'@
[Console]::Out.WriteLine([MineflayerDesktopState]::Read())
`
}

function readDesktopState ({ platform = process.platform, timeoutMs = DEFAULT_DESKTOP_STATE_TIMEOUT_MS, execFileImpl = execFile } = {}) {
  positiveInteger(timeoutMs, 'timeoutMs', MAX_DESKTOP_STATE_TIMEOUT_MS)
  if (platform !== 'win32') throw new Error('desktop-state snapshots are supported on Windows only')
  if (typeof execFileImpl !== 'function') throw new TypeError('execFileImpl must be a function')

  const command = buildDesktopStateCommand()
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, stdout = '') => {
      if (settled) return
      settled = true
      if (error) {
        reject(new Error(`could not read the Windows desktop state (${error.killed ? 'timeout' : error.code || 'desktop-state-error'})`))
        return
      }
      try {
        resolve(parseDesktopState(stdout))
      } catch (parseError) {
        reject(parseError)
      }
    }

    try {
      execFileImpl('powershell.exe', [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        command
      ], {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024,
        encoding: 'utf8'
      }, (error, stdout) => finish(error, stdout))
    } catch (error) {
      finish(error)
    }
  })
}

module.exports = {
  DEFAULT_DESKTOP_STATE_TIMEOUT_MS,
  MAX_DESKTOP_STATE_TIMEOUT_MS,
  parseDesktopState,
  buildDesktopStateCommand,
  readDesktopState
}
