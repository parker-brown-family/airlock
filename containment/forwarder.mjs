// Runs as the first process inside a command's container. The container has no network but its own
// loopback, plus one bound Unix socket: its egress socket. This listens on 127.0.0.1:3128 and pipes
// every connection to that socket, then runs the command with HTTP(S)_PROXY pointing here.
// Usage: node forwarder.mjs <egress.sock> -- <argv…>
import net from 'node:net'
import { spawn } from 'node:child_process'

const [sock, dashes, ...argv] = process.argv.slice(2)
if (!sock || dashes !== '--' || argv.length === 0) { console.error('usage: forwarder.mjs <sock> -- <argv…>'); process.exit(2) }
const server = net.createServer((c) => {
  const u = net.connect(sock)
  c.pipe(u); u.pipe(c)
  c.on('error', () => u.destroy()); u.on('error', () => c.destroy())
})
server.listen(3128, '127.0.0.1', () => {
  const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit' })
  child.on('error', (e) => { console.error(`${argv[0]}: ${e.message}`); process.exit(127) })
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 + 9 : 1)))
})
