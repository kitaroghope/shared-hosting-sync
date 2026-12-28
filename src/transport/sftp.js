import fs from 'node:fs'
import { promisify } from 'node:util'
import SftpClient from 'ssh2-sftp-client'
import { hashSink } from '../checksum.js'
import { finished } from 'node:stream/promises'

/** SFTP adapter with a bounded window for single-chunk uploads. */
export class SftpTransport {
  constructor(creds) {
    this.creds = creds
    this.preparedDirs = new Set()
    this.client = null
  }

  async connect() {
    const c = new SftpClient()
    const opts = {
      host: this.creds.host,
      port: this.creds.port || 22,
      username: this.creds.username,
      readyTimeout: this.creds.timeoutMs
    }
    if (this.creds.privateKeyPath && fs.existsSync(this.creds.privateKeyPath)) {
      opts.privateKey = fs.readFileSync(this.creds.privateKeyPath)
      if (this.creds.password) opts.passphrase = this.creds.password
    } else {
      opts.password = this.creds.password
    }
    try {
      await c.connect(opts)
    } catch (err) {
      await c.end().catch(() => {})
      throw err
    }
    this.preparedDirs.clear()
    this.client = c
    return this
  }

  async list(remotePath) {
    const raw = await this.client.list(remotePath)
    return raw
      .filter((e) => e.name !== '.' && e.name !== '..')
      .map((e) => ({
        name: e.name,
        type: e.type === 'd' ? 'dir' : e.type === '-' ? 'file' : 'other',
        size: e.size ?? 0,
        mtime: e.modifyTime ? new Date(e.modifyTime) : null
      }))
  }

  async ensureDir(remotePath) {
    if (!remotePath || this.preparedDirs.has(remotePath)) return
    const type = await this.client.exists(remotePath)
    if (type && type !== 'd') throw new Error(`Remote directory path is occupied by a file: ${remotePath}`)
    if (!type) {
      try { await this.client.mkdir(remotePath, true) }
      catch (error) {
        // Another upload worker may have created the same directory meanwhile.
        if (await this.client.exists(remotePath) !== 'd') throw error
      }
    }
    this.preparedDirs.add(remotePath)
  }

  async exists(remotePath) {
    return this.client.exists(remotePath)
  }

  /** Returns a stats object when present, else null. */
  async stat(remotePath) {
    try {
      const s = await this.client.stat(remotePath)
      return { size: s.size, isDir: s.isDirectory }
    } catch (err) {
      if (err.code === 2 || err.code === 'ENOENT') return null
      throw err
    }
  }

  async checksum(remotePath) {
    const sink = hashSink()
    await this.client.get(remotePath, sink.stream)
    await finished(sink.stream)
    return sink.digest()
  }

  async put(localPath, remotePath) {
    // Keep up to 2 MiB in flight per connection without increasing packet size.
    await this.client.fastPut(localPath, remotePath, {
      concurrency: 64,
      chunkSize: 32 * 1024
    })
  }

  async uploadArchive(root, items, notify) {
    const { uploadArchive } = await import('./archive.js')
    return uploadArchive(this, root, items, notify)
  }

  uploadWindow(item) {
    // Let the first file prepare the folder before sharing the channel.
    const parent = item.dirs.at(-1)
    return item.bytes <= 32768 && (!parent || this.preparedDirs.has(parent)) ? 16 : 1
  }

  async request(method, ...args) {
    // ssh2 multiplexes requests by ID. The high-level client attaches shared
    // error listeners for each call, which can mix up concurrent failures.
    const channel = this.client?.sftp
    if (!channel || channel.outgoing.state !== 'open') throw new Error('SFTP connection closed')
    try {
      return await promisify(channel[method]).call(channel, ...args)
    } catch (error) {
      if (error.message === 'No response from server') throw new Error('SFTP connection lost', { cause: error })
      throw error
    }
  }

  async uploadSmall(local, tmp, destination) {
    try {
      await this.request('fastPut', local, tmp, { concurrency: 1, chunkSize: 32768 })
      await this.rename(tmp, destination)
    } catch (error) {
      await this.request('unlink', tmp).catch(() => {})
      throw error
    }
  }

  async rename(from, to) {
    // Standard SFTP v3 rename can refuse existing destinations. Never unlink
    // the live file to make room, even if the server refuses replacement.
    const channel = this.client?.sftp
    try {
      if (channel?._extensions?.['posix-rename@openssh.com'] === '1') {
        try { return await this.request('ext_openssh_rename', from, to) }
        catch (error) {
          if (error.code !== 8) throw error // SSH_FX_OP_UNSUPPORTED only
        }
      }
      await this.request('rename', from, to)
    } catch (error) {
      if (error.code !== 4 && error.code !== 3) throw error
      const target = await this.request('lstat', to).catch(() => null)
      const message = target?.isDirectory() ? 'The destination is a directory.'
        : error.code === 3 ? 'Permission denied while renaming the uploaded file.'
        : target ? 'The server refused to replace the existing file. Check ownership and overwrite permissions.'
        : 'The server refused the final rename. Check folder permissions and storage limits.'
      throw Object.assign(new Error(message, { cause: error }), { code: error.code })
    }
  }

  async delete(remotePath) {
    await this.client.delete(remotePath, true)
  }

  async close() {
    if (this.client) {
      await this.client.end().catch(() => {})
      this.client = null
    }
  }
}
