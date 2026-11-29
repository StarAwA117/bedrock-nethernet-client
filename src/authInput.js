'use strict'
const debug = require('debug')('nethernet-client:authinput')

/** Real clients send player_auth_input about 20 times per second. */
const TICK_MS = 50

/**
 * Keep sending `player_auth_input` after we are in the world.
 *
 * A client that never sends it is not an ordinary player: the host never advances the
 * simulation of our entity, so other players cannot hit us at all (their local raycast
 * finds no live entity) and many hosts treat us as idle. Real clients send this ~20x/s.
 *
 * The position is *echoed* from what the host told us (`start_game`, `move_player`,
 * `player_location`, `respawn`) rather than simulated locally, so we never fight the
 * host's own physics for our player.
 *
 * @param {object} client NetherNetClient
 */
function attachAuthInput (client) {
  const state = {
    position: null,
    pitch: 0,
    yaw: 0,
    tick: 0n,
    timer: null
  }

  client.on('packet', ({ data }) => {
    const params = data?.params
    if (!params) return
    switch (data.name) {
      case 'start_game':
        if (params.player_position) state.position = { ...params.player_position }
        if (params.rotation) {
          state.pitch = params.rotation.x
          state.yaw = params.rotation.z
        }
        break
      case 'move_player':
        if (params.position) state.position = { ...params.position }
        if (typeof params.pitch === 'number') state.pitch = params.pitch
        if (typeof params.yaw === 'number') state.yaw = params.yaw
        break
      case 'player_location':
      case 'respawn':
        if (params.position) state.position = { ...params.position }
        break
    }
  })

  const payload = () => ({
    pitch: state.pitch,
    yaw: state.yaw,
    head_yaw: state.yaw,
    position: state.position,
    move_vector: { x: 0, z: 0 },
    input_data: [],
    input_mode: 'mouse',
    play_mode: 'normal',
    interaction_model: 'classic',
    interact_rotation: { x: 0, z: 0 },
    tick: state.tick++,
    delta: { x: 0, y: 0, z: 0 },
    analogue_move_vector: { x: 0, z: 0 },
    camera_orientation: { x: 0, y: 0, z: 0 },
    raw_move_vector: { x: 0, z: 0 }
  })

  client.once('spawn', () => {
    if (!state.position) {
      // Happens when player_spawn races start_game; the position arrives right after.
      debug('warning: no position yet, player_auth_input is not being sent')
      return
    }
    state.timer = setInterval(() => {
      if (client._closed) {
        clearInterval(state.timer)
        return
      }
      try {
        client.write('player_auth_input', payload())
      } catch (error) {
        debug('player_auth_input failed: %s', error.message)
      }
    }, TICK_MS)
    // Never hold the process open just for the tick.
    state.timer.unref?.()
    client.once('close', () => clearInterval(state.timer))
    debug('player_auth_input tick started at %o', state.position)
  })
}

module.exports = { attachAuthInput, TICK_MS }
