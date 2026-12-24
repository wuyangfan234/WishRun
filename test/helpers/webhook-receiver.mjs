// A loopback stand-in for the endpoints the notifier pushes to.
import { createServer } from 'node:http'

/**
 * Listens on a free port of its own. A push is a POST of a JSON object to `path`: it lands in `hits`, and `respond(res,
 * number of hits)` answers it. Ports are reused, so a request meant for somebody else can arrive as well (#395: a poll
 * of a Chromium that used to have the port). That one gets a 4xx, is noted in `strays` and never counts as a push.
 */
export async function startWebhookReceiver({ path, respond }) {
  const hits = []
  const strays = []
  const server = createServer(async (req, res) => {
    const refuse = status => {
      strays.push({ method: req.method, url: req.url, status })
      res.writeHead(status).end()
    }
    let text = ''
    let body
    try {
      for await (const part of req.setEncoding('utf8')) text += part
    } catch {
      return // the client hung up halfway
    }
    if (req.method !== 'POST' || req.url.split('?')[0] !== path) return refuse(404)
    try { body = JSON.parse(text) } catch {}
    if (!body || typeof body !== 'object') return refuse(400)
    hits.push({ method: req.method, headers: req.headers, body, url: req.url })
    respond(res, hits.length)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return {
    hits,
    strays,
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}
