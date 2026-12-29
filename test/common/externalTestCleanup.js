const { spawnSync } = require('child_process')

// minecraft-wrap's WrapServer.stopServer() kills only its direct Java child
// after 10 seconds. Fire this helper first so Windows taskkill /T can still
// see and terminate the entire descendant tree.
const WRAPPER_STOP_TIMEOUT = 10000
const DEFAULT_STOP_TIMEOUT = WRAPPER_STOP_TIMEOUT - 2000
const DEFAULT_EXIT_CONFIRMATION_TIMEOUT = 5000

function forceKillProcessTree (server) {
  if (!server) return
  const pid = Number(server.pid)
  if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
    } catch (err) {
      // The direct kill below is still useful if taskkill is unavailable.
    }
  }
  try {
    if (typeof server.kill === 'function' && !server.killed) server.kill('SIGKILL')
  } catch (err) {
    // The process may have exited between the taskkill and direct kill.
  }
}

function stopExternalServer (wrap, { timeout = DEFAULT_STOP_TIMEOUT, exitConfirmationTimeout = DEFAULT_EXIT_CONFIRMATION_TIMEOUT, kill = forceKillProcessTree } = {}) {
  const server = wrap?.mcServer
  if (!server) return Promise.resolve()

  return new Promise((resolve, reject) => {
    let settled = false
    let stopError = null
    let killError = null
    let childError = null
    let killRequested = false
    const timers = { stop: null, exitConfirmation: null }
    const finish = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timers.stop)
      clearTimeout(timers.exitConfirmation)
      server.removeListener('exit', onExit)
      server.removeListener('close', onExit)
      server.removeListener('error', onChildError)
      if (err) {
        err.processExitConfirmed = err.processExitConfirmed ?? processExited()
        reject(err)
      } else resolve()
    }
    const processExited = () => server.exitCode != null || server.signalCode != null
    const onExit = () => finish(stopError)
    const onChildError = (err) => { childError ??= err }
    const exitError = () => {
      const causes = [stopError, killError, childError].filter(Boolean)
      const cause = causes[0]
      const detail = cause?.message ? `: ${cause.message}` : ''
      const error = new Error(`Server process exit was not confirmed after ${exitConfirmationTimeout} ms${detail}`)
      error.code = 'ERR_EXTERNAL_SERVER_EXIT_UNCONFIRMED'
      error.processExitConfirmed = false
      if (cause) error.cause = cause
      return error
    }
    const confirmExitOrFail = () => {
      if (settled || timers.exitConfirmation) return
      if (processExited()) {
        finish(stopError)
        return
      }
      timers.exitConfirmation = setTimeout(() => finish(exitError()), exitConfirmationTimeout)
    }
    const requestKill = () => {
      if (settled || killRequested) return
      killRequested = true
      clearTimeout(timers.stop)
      try {
        kill(server)
      } catch (err) {
        killError = err
      }
      confirmExitOrFail()
    }

    server.once('exit', onExit)
    server.once('close', onExit)
    server.on('error', onChildError)
    if (processExited()) {
      finish(null)
      return
    }

    timers.stop = setTimeout(() => {
      requestKill()
    }, timeout)

    try {
      wrap.stopServer((err) => {
        if (err) {
          stopError = err
          requestKill()
        }
      })
    } catch (err) {
      stopError = err
      requestKill()
    }
  })
}

function deleteExternalServerData (wrap) {
  if (!wrap?.deleteServerData) return Promise.resolve()
  return new Promise((resolve, reject) => {
    try {
      wrap.deleteServerData(err => err ? reject(err) : resolve())
    } catch (err) {
      reject(err)
    }
  })
}

const cleanupPromises = new WeakMap()

function cleanupExternalTest ({ wrap, getBot = () => null, deleteServerData = true, stopTimeout = DEFAULT_STOP_TIMEOUT, exitConfirmationTimeout = DEFAULT_EXIT_CONFIRMATION_TIMEOUT }) {
  if (cleanupPromises.has(wrap)) return cleanupPromises.get(wrap)

  const cleanup = (async () => {
    let firstError
    const bot = getBot()
    try {
      if (bot?.quit) bot.quit()
      else if (bot?.end) bot.end()
    } catch (err) {
      firstError = err
    }

    let processExitConfirmed = !wrap?.mcServer
    try {
      await stopExternalServer(wrap, { timeout: stopTimeout, exitConfirmationTimeout })
      processExitConfirmed = true
    } catch (err) {
      firstError ??= err
      processExitConfirmed = err.processExitConfirmed === true
    }

    if (deleteServerData && processExitConfirmed) {
      try {
        await deleteExternalServerData(wrap)
      } catch (err) {
        firstError ??= err
      }
    } else if (deleteServerData) {
      firstError ??= new Error('Server data was preserved because process exit was not confirmed')
    }

    if (firstError) throw firstError
  })()
  cleanupPromises.set(wrap, cleanup)
  return cleanup
}

module.exports = {
  DEFAULT_STOP_TIMEOUT,
  WRAPPER_STOP_TIMEOUT,
  forceKillProcessTree,
  stopExternalServer,
  cleanupExternalTest
}
