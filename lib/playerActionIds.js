// IDs of ServerboundPlayerActionPacket's action enum (`block_dig` status). 26.3 inserted
// CHANGE_DESTROY_DIRECTION at id 1; 26.4 added CANCEL_USE_ITEM at id 7.
module.exports = { getPlayerActionIds }

function getPlayerActionIds (bot) {
  const shifted = bot.protocolVersion >= 777
  const ids = {
    start: 0,
    abort: shifted ? 2 : 1,
    finish: shifted ? 3 : 2,
    releaseUseItem: shifted ? 6 : 5
  }
  if (bot.protocolVersion >= 778) ids.cancelUseItem = 7
  return ids
}
