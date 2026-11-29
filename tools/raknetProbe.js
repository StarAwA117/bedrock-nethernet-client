'use strict'
/* RakNet connectivity probe: replays the exact open sequence a vanilla Bedrock client sends
 * when joining by IP:port, and prints whether each answer arrives.
 *
 *   node tools/raknetProbe.js
 *
 * Use it to separate "our server is not answering" from "the game never reached us":
 * if this passes locally but the game cannot join, the game's datagrams are not arriving
 * (wrong address, VPN/tun interface, other device), not a server bug. */
const dgram = require('node:dgram')
const crypto = require('node:crypto')

const HOST = '127.0.0.1' // the device running the relay; try the LAN IP too
const PORT = 19132
const MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex')

const log = (...parts) => console.log(`[${new Date().toISOString()}]`, ...parts)

const socket = dgram.createSocket('udp4')
const pending = new Map()
const frames = []

socket.on('message', message => {
  const id = message[0]
  if (id < 0x80) {
    const waiter = pending.get(id)
    if (waiter) { pending.delete(id); waiter(message) }
    return
  }
  // Encapsulated datagram: header, sequence number (3 bytes LE), then frames.
  let offset = 4
  while (offset < message.length) {
    const header = message[offset]
    const length = message.readUInt16BE(offset + 1) >> 3
    const reliability = (header & 0xe0) >> 5
    let body = offset + 3
    if (reliability >= 2) body += 3
    if (reliability === 3 || reliability === 4) body += 4
    const frame = message.slice(body, body + length)
    if (frame.length) {
      frames.push(frame[0])
      const waiter = pending.get(frame[0])
      if (waiter) { pending.delete(frame[0]); waiter(frame) }
    }
    offset = body + length
  }
})

const send = buffer => new Promise(resolve => socket.send(buffer, PORT, HOST, () => resolve()))
const waitFor = (id, ms = 2500) => new Promise(resolve => {
  pending.set(id, resolve)
  setTimeout(() => { pending.delete(id); resolve(null) }, ms)
})

/** Wrap one packet in the reliable-ordered frame a real client uses after OCR2. */
function encapsulated (body, sequence) {
  const header = Buffer.alloc(3 + 3 + 3 + 1)
  header[0] = 3 << 5 // reliable ordered
  header.writeUInt16BE(body.length << 3, 1)
  header.writeUIntLE(0, 3, 3)  // message index
  header.writeUIntLE(0, 6, 3)  // order index
  header[10] = 0               // order channel
  const datagram = Buffer.alloc(4)
  datagram[0] = 0x84
  datagram.writeUIntLE(sequence, 1, 3)
  return Buffer.concat([datagram, header, body])
}

;(async () => {
  const results = []
  const check = (name, ok, extra = '') => { results.push({ name, ok }); log(ok ? 'PASS' : 'FAIL', name, extra) }

  const ping = Buffer.alloc(33)
  ping[0] = 0x01
  ping.writeBigUInt64BE(BigInt(Date.now()), 1)
  MAGIC.copy(ping, 9)
  crypto.randomBytes(8).copy(ping, 25)
  let waiting = waitFor(0x1c)
  await send(ping)
  const pong = await waiting
  check('unconnected ping (0x01 -> 0x1c)', Boolean(pong))
  if (pong) {
    const length = pong.readUInt16BE(33)
    log('     advertisement:', pong.slice(35, 35 + length).toString('utf8').slice(0, 100))
  }

  const mtu = 1492
  const ocr1 = Buffer.alloc(mtu)
  ocr1[0] = 0x05
  MAGIC.copy(ocr1, 1)
  ocr1[17] = 11 // the RakNet protocol a vanilla client sends
  waiting = waitFor(0x06)
  await send(ocr1)
  check('open connection request 1 (0x05 -> 0x06)', Boolean(await waiting))

  const guid = BigInt('0x' + crypto.randomBytes(8).toString('hex'))
  const ocr2 = Buffer.alloc(34)
  ocr2[0] = 0x07
  MAGIC.copy(ocr2, 1)
  ocr2.writeUInt8(4, 17)              // address version
  ocr2.writeUInt32BE(0xffffffff, 18)  // unknown address, as a real client sends
  ocr2.writeUInt16BE(PORT, 22)
  ocr2.writeUInt16BE(mtu, 24)
  ocr2.writeBigUInt64BE(guid, 26)
  waiting = waitFor(0x08)
  await send(ocr2)
  check('open connection request 2 (0x07 -> 0x08)', Boolean(await waiting))

  const request = Buffer.alloc(18)
  request[0] = 0x09
  request.writeBigUInt64BE(guid, 1)
  request.writeBigUInt64BE(BigInt(Date.now()), 9)
  request[17] = 0 // no security
  waiting = waitFor(0x10, 4000)
  await send(encapsulated(request, 0))
  const accepted = await waiting
  check('connection request (0x09 -> 0x10 accepted)', Boolean(accepted),
    accepted ? '' : `frames seen: ${frames.map(id => '0x' + id.toString(16)).join(',') || 'none'}`)

  const failed = results.filter(r => !r.ok)
  log(failed.length ? `${failed.length}/${results.length} steps failed — the server did not answer` :
    'all steps passed: the server accepts a vanilla RakNet open')
  process.exit(failed.length ? 1 : 0)
})()
