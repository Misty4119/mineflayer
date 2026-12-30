'use strict'

const { execFile } = require('node:child_process')

const DEFAULT_FOCUS_TIMEOUT_MS = 5000
const MAX_FOCUS_TIMEOUT_MS = 15000

function positiveInteger (value, name, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new TypeError(`${name} must be an integer from 1 to ${max}`)
  return value
}

function buildFocusCommand (processId, timeoutMs) {
  const windowWaitMs = Math.max(250, Math.min(5000, timeoutMs - 500))
  const foregroundWaitMs = Math.max(200, Math.min(2000, timeoutMs - windowWaitMs - 100))
  return `
$ErrorActionPreference = 'Stop'
$targetPid = ${processId}
$process = Get-Process -Id $targetPid -ErrorAction Stop
$windowDeadline = [DateTime]::UtcNow.AddMilliseconds(${windowWaitMs})
$windowHandle = [IntPtr]::Zero
do {
  $process.Refresh()
  $windowHandle = [IntPtr]$process.MainWindowHandle
  if ($windowHandle -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 50
} while ([DateTime]::UtcNow -lt $windowDeadline)
if ($windowHandle -eq [IntPtr]::Zero) {
  [Console]::Error.WriteLine('client-window-not-found')
  exit 2
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MineflayerWindowFocus {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool attachInput);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
'@
[uint32]$ownerPid = 0
$targetThread = [MineflayerWindowFocus]::GetWindowThreadProcessId($windowHandle, [ref]$ownerPid)
if ($ownerPid -ne $targetPid) {
  [Console]::Error.WriteLine('client-window-owner-mismatch')
  exit 3
}
$foregroundHandle = [MineflayerWindowFocus]::GetForegroundWindow()
[uint32]$foregroundOwnerPid = 0
$foregroundThread = [uint32]0
if ($foregroundHandle -ne [IntPtr]::Zero) {
  $foregroundThread = [MineflayerWindowFocus]::GetWindowThreadProcessId($foregroundHandle, [ref]$foregroundOwnerPid)
}
$currentThread = [MineflayerWindowFocus]::GetCurrentThreadId()
$attachedForeground = $false
$attachedTarget = $false
$activeHandle = [IntPtr]::Zero
try {
  if ($foregroundThread -ne 0 -and $foregroundThread -ne $currentThread) {
    $attachedForeground = [MineflayerWindowFocus]::AttachThreadInput($currentThread, $foregroundThread, $true)
  }
  if ($targetThread -ne 0 -and $targetThread -ne $currentThread) {
    $attachedTarget = [MineflayerWindowFocus]::AttachThreadInput($currentThread, $targetThread, $true)
  }
  [void][MineflayerWindowFocus]::ShowWindowAsync($windowHandle, 9)
  [void][MineflayerWindowFocus]::BringWindowToTop($windowHandle)
  [void][MineflayerWindowFocus]::SetForegroundWindow($windowHandle)
  $foregroundDeadline = [DateTime]::UtcNow.AddMilliseconds(${foregroundWaitMs})
  do {
    $activeHandle = [MineflayerWindowFocus]::GetForegroundWindow()
    if ($activeHandle -eq $windowHandle) { break }
    Start-Sleep -Milliseconds 50
  } while ([DateTime]::UtcNow -lt $foregroundDeadline)
} finally {
  if ($attachedTarget) { [void][MineflayerWindowFocus]::AttachThreadInput($currentThread, $targetThread, $false) }
  if ($attachedForeground) { [void][MineflayerWindowFocus]::AttachThreadInput($currentThread, $foregroundThread, $false) }
}
if ($activeHandle -ne $windowHandle) {
  [Console]::Error.WriteLine('foreground-window-verification-failed')
  exit 4
}
[Console]::Out.WriteLine(('FOCUS_OK:{0}:{1}' -f $targetPid, $windowHandle.ToInt64()))
`
}

function focusProcessWindow (processId, { platform = process.platform, timeoutMs = DEFAULT_FOCUS_TIMEOUT_MS, execFileImpl = execFile } = {}) {
  positiveInteger(processId, 'processId', 0x7fffffff)
  positiveInteger(timeoutMs, 'timeoutMs', MAX_FOCUS_TIMEOUT_MS)
  if (timeoutMs < 1000) throw new TypeError('timeoutMs must be at least 1000 ms')
  if (platform !== 'win32') throw new Error('rendered client window focus is supported on Windows only')
  if (typeof execFileImpl !== 'function') throw new TypeError('execFileImpl must be a function')

  const command = buildFocusCommand(processId, timeoutMs)
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, stdout = '') => {
      if (settled) return
      settled = true
      if (error) {
        reject(new Error(`could not focus and verify the rendered Minecraft window (${error.killed ? 'timeout' : error.code || 'foreground-focus-error'})`))
        return
      }
      const match = /^FOCUS_OK:(\d+):(\d+)\s*$/.exec(String(stdout))
      if (!match || Number(match[1]) !== processId || Number(match[2]) < 1) {
        reject(new Error('Windows did not verify the rendered Minecraft window as foreground'))
        return
      }
      resolve({ focused: true, pid: processId, windowHandle: Number(match[2]) })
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
  DEFAULT_FOCUS_TIMEOUT_MS,
  MAX_FOCUS_TIMEOUT_MS,
  buildFocusCommand,
  focusProcessWindow
}
