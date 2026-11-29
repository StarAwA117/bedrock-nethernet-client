'use strict'
/* TCP probe: shows what the game actually sends to an "external server" address.
 *
 *   node tools/httpSniff.js
 *
 * 1.26.60 pings an external server through `NetherNetServerLocator`, and NetherNet's direct
 * path is HTTP signalling (`{}/v1/join/{}`). That is TCP, not UDP — which is why a UDP
 * listener (and a RakNet server) sees nothing at all.
 *
 * Point the game's server at 127.0.0.1 port 19133 and watch: a request line here proves the
 * game speaks HTTP signalling, and its exact path tells us what to implement. */
const net = require('node:net')

const PORT = 19133
const log = (...parts) => console.log(`[${new Date().toISOString()}]`, ...parts)

const server = net.createServer(socket => {
  const peer = `${socket.remoteAddress}:${socket.remotePort}`
  log(`TCP connection from ${peer}`)
  let seen = ''
  socket.on('data', chunk => {
    seen += chunk.toString('latin1')
    if (seen.includes('\r\n\r\n') || seen.length > 4096) {
      const head = seen.split('\r\n\r\n')[0]
      log('request head:')
      for (const line of head.split('\r\n').slice(0, 12)) log('   ', line)
      const body = seen.slice(head.length + 4)
      if (body) log('body (first 200):', body.slice(0, 200))
      // No valid SDP answer: reply like a server that cannot, so the client gives up loudly.
      socket.end('HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
      seen = ''
    }
  })
  socket.on('error', () => {})
  socket.setTimeout(8000, () => socket.destroy())
})

server.on('error', error => {
  log('cannot listen:', error.message)
  process.exit(1)
})

server.listen(PORT, '0.0.0.0', () => {
  log(`listening TCP ${PORT}; point the game at 127.0.0.1 port ${PORT}`)
  log('waiting up to 3 minutes for a request')
})

setTimeout(() => process.exit(0), 180000)
