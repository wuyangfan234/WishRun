// #359 Minimal ZIP writer on node:zlib (no third-party packages): directory entries, UTF-8 names, deflate or store.
// No ZIP64, so an archive stays below 65,535 entries and 4 GiB. Both are far above the artifact publish limits.
import { promisify } from 'node:util'
import { crc32, deflateRaw } from 'node:zlib'

const deflate = promisify(deflateRaw)
const UTF8_NAMES = 0x0800
const STORE = 0
const DEFLATE = 8
const VERSION_NEEDED = 20
const MADE_BY_UNIX = (3 << 8) | VERSION_NEEDED
const FILE_MODE = 0o100644
const DIR_MODE = 0o040755
// 0xffff entries or 0xffffffff bytes would announce a ZIP64 record.
const MAX_ENTRIES = 0xfffe
const MAX_BYTES = 0xfffffffe
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

// A ZIP time stamp carries no zone. Write Beijing time, like every other time WishRun shows.
function dosDateTime(ms) {
  const d = new Date(ms + BEIJING_OFFSET_MS)
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()))
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  }
}

/**
 * `write(buffer)` receives the archive bytes in order and may be async. Names are relative, `/`-separated paths.
 * Call `add` once per file, `addDirectory` once per directory, then `finish`, which returns the archive size.
 */
export function createZipWriter(write, { mtimeMs = Date.now() } = {}) {
  const { time, date } = dosDateTime(mtimeMs)
  const central = []
  let count = 0
  let offset = 0

  async function append(name, data, body, method, mode) {
    const nameBytes = Buffer.from(name, 'utf8')
    if (count >= MAX_ENTRIES || offset + body.length + nameBytes.length + 30 > MAX_BYTES) {
      throw new Error('ZIP 超出 65534 个条目或 4 GiB 上限')
    }
    const crc = data.length ? crc32(data) : 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(VERSION_NEEDED, 4)
    local.writeUInt16LE(UTF8_NAMES, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(MADE_BY_UNIX, 4)
    local.copy(entry, 6, 4, 28) // version, flags, method, time, date, crc, sizes and name length
    entry.writeUInt32LE((mode << 16 | (name.endsWith('/') ? 0x10 : 0)) >>> 0, 38)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, nameBytes)
    count += 1

    await write(Buffer.concat([local, nameBytes]))
    if (body.length) await write(body)
    offset += local.length + nameBytes.length + body.length
  }

  return {
    async add(name, data) {
      const packed = data.length ? await deflate(data) : data
      const smaller = packed.length < data.length
      await append(name, data, smaller ? packed : data, smaller ? DEFLATE : STORE, FILE_MODE)
    },
    addDirectory: name => append(`${name}/`, Buffer.alloc(0), Buffer.alloc(0), STORE, DIR_MODE),
    async finish() {
      const directory = Buffer.concat(central)
      const end = Buffer.alloc(22)
      end.writeUInt32LE(0x06054b50, 0)
      end.writeUInt16LE(count, 8)
      end.writeUInt16LE(count, 10)
      end.writeUInt32LE(directory.length, 12)
      end.writeUInt32LE(offset, 16)
      await write(Buffer.concat([directory, end]))
      return offset + directory.length + end.length
    },
  }
}
