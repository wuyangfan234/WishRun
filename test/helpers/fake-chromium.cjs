#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
// Record the switches launchChromium passed, for tests that assert on them.
if (process.env.IC_FAKE_CHROMIUM_ARGV) fs.writeFileSync(process.env.IC_FAKE_CHROMIUM_ARGV, JSON.stringify(args))
const portArg = args.find(arg => arg.startsWith('--remote-debugging-port='))
if (!portArg) process.exit(2)
const port = Number(portArg.slice(portArg.indexOf('=') + 1))
const profileArg = args.find(arg => arg.startsWith('--user-data-dir='))
const profile = profileArg && profileArg.slice(profileArg.indexOf('=') + 1)
// Like Chromium: with port 0 the profile says which port it became, once the server listens.
const listen = server => server.listen(port, '127.0.0.1', () => {
  if (port !== 0) return
  fs.mkdirSync(profile, { recursive: true })
  fs.writeFileSync(path.join(profile, 'DevToolsActivePort'), `${server.address().port}\n/devtools/browser/fake`)
})
const marker = process.env.IC_FAKE_CHROMIUM_MARKER
const singleton = process.env.IC_FAKE_CHROMIUM_SINGLETON
if (singleton) {
  // #150: like Chromium, keep the process-singleton dir outside the profile, linked from <profile>/SingletonSocket —
  // and, like a Chromium that was killed, never remove it.
  fs.mkdirSync(profile, { recursive: true })
  fs.mkdirSync(singleton, { recursive: true })
  fs.writeFileSync(path.join(singleton, 'SingletonSocket'), '')
  fs.symlinkSync(path.join(singleton, 'SingletonSocket'), path.join(profile, 'SingletonSocket'))
}
if (process.env.IC_FAKE_CHROMIUM_MODE === 'failure') {
  const http = require('node:http')
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end('[]')
  })
  listen(server)
  process.on('SIGTERM', () => {
    fs.appendFileSync(marker, 'SIGTERM\n')
    server.close(() => process.exit(1))
  })
  setInterval(() => {}, 1000)
} else {
  const http = require('node:http')
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify([{ type: 'page', id: 'fake-page' }]))
      return
    }
    res.statusCode = 404
    res.end()
  })
  listen(server)
  process.on('SIGTERM', () => {
    if (process.env.IC_FAKE_CHROMIUM_IGNORE_SIGTERM === '1') {
      if (marker) fs.appendFileSync(marker, 'SIGTERM\n')
      return
    }
    if (marker) fs.writeFileSync(marker, 'SIGTERM')
    server.close(() => process.exit(0))
  })
  setInterval(() => {}, 1000)
}
