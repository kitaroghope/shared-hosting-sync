import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ZipFile } from 'yazl'

const script = fs.readFileSync(new URL('./extract.py', import.meta.url)).toString('base64')

// Only base64, a generated marker and an integer cross the shell boundary.
function command(root, marker, count) {
  const encoded = Buffer.from(root).toString('base64')
  return `python3 -I -c 'import base64;exec(base64.b64decode("${script}"))' ${encoded} ${marker} ${count}`
}

// A stream and compressor per tiny file is expensive. Read bounded groups
// concurrently and preserve plan order so the server can report by index.
async function pack(zip, items) {
  for (let i = 0; i < items.length; i += 32) {
    if (zip.outputStream.destroyed) return
    const group = items.slice(i, i + 32)
    const buffers = await Promise.all(group.map(async item => {
      const file = await fs.promises.open(item.abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try {
        const data = Buffer.alloc(item.bytes + 1)
        const { bytesRead } = await file.read(data)
        if (bytesRead !== item.bytes) throw new Error('File changed during ZIP upload: ' + item.rel)
        return data.subarray(0, bytesRead)
      } finally { await file.close() }
    }))
    group.forEach((item, index) => zip.addBuffer(buffers[index], item.rel, { compressionLevel: 1 }))
  }
  zip.end()
}

function transfer(ssh, cmd, items, notify) {
  return new Promise((resolve, reject) => {
    let channel, zip, started = false, settled = false, output = ''
    const finish = (error, failures) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) {
        zip?.outputStream.destroy()
        channel?.close()
        // After sending data the host may already have published files.
        // Never start a competing upload on an ambiguous disconnect.
        if (started) return reject(error)
      }
      resolve(failures)
    }
    let timer = setTimeout(() => finish(new Error('SSH ZIP probe timed out')), 10000)
    ssh.exec(cmd, (error, stream) => {
      if (error) return finish(error)
      if (settled) return stream.close()
      channel = stream
      stream.stderr.resume()
      stream.on('error', finish)
      stream.on('close', code => {
        if (settled) return
        if (!started) return finish(new Error('SSH ZIP unavailable'))
        try {
          const failed = JSON.parse(output)
          if (code !== 0 || !Array.isArray(failed) ||
              failed.some(i => !Number.isInteger(i) || i < 0 || i >= items.length)) throw new Error()
          finish(null, new Set(failed))
        } catch {
          finish(new Error('SSH ZIP deployment was not confirmed. Run Sync again to retry.'))
        }
      })
      stream.on('data', chunk => {
        if (settled) return
        output += chunk.toString()
        if (output.length > 200000) return finish(new Error('Unexpected SSH ZIP response'))
        if (started || !output.includes('\n')) return
        if (!/^READY\r?\n$/.test(output)) return finish(new Error('Unexpected SSH ZIP handshake'))
        output = ''
        started = true
        clearTimeout(timer)
        timer = setTimeout(() => finish(new Error('SSH ZIP deployment timed out. Check the destination before retrying.')), 15 * 60 * 1000)
        try {
          notify?.(`Streaming ZIP over SSH for ${items.length} files`)
          zip = new ZipFile()
          zip.on('error', finish)
          zip.outputStream.on('error', finish)
          zip.outputStream.pipe(stream)
          pack(zip, items).catch(finish)
        } catch (error) { finish(error) }
      })
    })
  })
}

export async function uploadArchive(transport, root, items, notify) {
  const marker = randomUUID() + '.devsync-uploading'
  const remote = path.posix.join(root, marker)
  const client = transport.client
  try {
    try {
      // SFTP chroots and SSH shells can expose different absolute paths.
      await transport.ensureDir(root)
      await client.put(Buffer.from('devsync'), remote)
    } catch { return undefined }
    return await transfer(client.client, command(root, marker, items.length), items, notify)
  } finally {
    await client.delete(remote, true).catch(() => notify?.('Could not remove ZIP probe ' + remote))
  }
}
