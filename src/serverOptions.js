'use strict'
// Small pure helpers shared by Server, minimalWorld and Xbox world properties.

const GAMEMODE_IDS = Object.freeze({
  survival: 0,
  creative: 1,
  adventure: 2,
  spectator: 6
})

const DIFFICULTY_IDS = Object.freeze({
  peaceful: 0,
  easy: 1,
  normal: 2,
  hard: 3
})

const PERMISSION_LEVELS = new Set(['visitor', 'member', 'operator', 'custom'])

function normalizeGamemode (value, fallback = 'survival') {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const found = Object.keys(GAMEMODE_IDS).find(key => GAMEMODE_IDS[key] === value)
    return found ?? fallback
  }
  const text = String(value ?? '').trim().toLowerCase()
  if (text in GAMEMODE_IDS) return text
  const aliases = { creative_spectator: 'spectator', survival_spectator: 'spectator' }
  if (aliases[text]) return aliases[text]
  return fallback
}

function gamemodeId (value, fallback = 0) {
  const mode = normalizeGamemode(value, null)
  return mode == null ? fallback : GAMEMODE_IDS[mode]
}

function difficultyId (value, fallback = 1) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.min(3, Math.floor(value)))
  const text = String(value ?? '').trim().toLowerCase()
  return text in DIFFICULTY_IDS ? DIFFICULTY_IDS[text] : fallback
}

function normalizePermissionLevel (value, fallback = 'member') {
  const text = String(value ?? '').trim().toLowerCase()
  return PERMISSION_LEVELS.has(text) ? text : fallback
}

module.exports = {
  GAMEMODE_IDS,
  DIFFICULTY_IDS,
  normalizeGamemode,
  gamemodeId,
  difficultyId,
  normalizePermissionLevel
}
