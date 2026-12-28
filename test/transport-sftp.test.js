import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { startSftpFixture } from './fixtures/sftp.js'
import { SftpTransport } from '../src/transport/sftp.js'
import { createTransport } from '../src/transport/index.js'
import { runPlan } from '../src/uploader.js'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const python = process.platform === 'win32' ? 'python' : 'python3'
const extractor = fileURLToPath(new URL('../src/transport/extract.py', import.meta.url))

test('SFTP replaces existing files through POSIX rename for both upload paths', async () => {
  const server = await startSftpFixture()
  const transport = await createTransport(server.creds)
  try {
    const channel = transport.raw.client.sftp
    // Emulate OpenSSH v3: ordinary rename refuses to overwrite a file.
    const replace = channel.rename.bind(channel)
    channel.rename = (from, to, cb) => cb(Object.assign(new Error('Failure'), { code: 4 }))
    channel._extensions['posix-rename@openssh.com'] = '1'
    channel.ext_openssh_rename = replace
    const site = path.join(server.rootDir, 'site')
    fs.mkdirSync(site)
    const uploads = [25, 65536].map(bytes => {
      const rel = String(bytes), abs = path.join(server.rootDir, rel)
      fs.writeFileSync(abs, Buffer.alloc(bytes, 7))
      fs.writeFileSync(path.join(site, rel), 'original')
      return { abs, rel, bytes, remote: '/site/' + rel, dirs: ['/site'] }
    })
    const result = await runPlan({ uploads }, transport)
    assert.deepEqual(result.failed, [])
    for (const item of uploads) assert.ok(fs.readFileSync(path.join(site, item.rel)).equals(fs.readFileSync(item.abs)))
    channel.ext_openssh_rename = (from, to, cb) => cb(Object.assign(new Error('unsupported'), { code: 8 }))
    fs.writeFileSync(uploads[0].abs, 'next change')
    const refused = await runPlan({ uploads: [uploads[0]] }, transport)
    assert.match(refused.failed[0].error, /refused to replace/)
    assert.deepEqual(fs.readFileSync(path.join(site, '25')), Buffer.alloc(25, 7))
    assert.equal(fs.readdirSync(site).length, 2)
  } finally {
    await transport.close()
    await server.stop()
  }
})

test('an ambiguous SFTP rename failure never triggers a second rename or a live-file delete', async () => {
  const transport = new SftpTransport({})
  const calls = []
  transport.client = { sftp: {
    outgoing: { state: 'open' }, _extensions: { 'posix-rename@openssh.com': '1' },
    ext_openssh_rename(from, to, cb) { calls.push('posix'); cb(new Error('No response from server')) },
    rename() { calls.push('rename') }, unlink() { calls.push('unlink') }
  } }
  await assert.rejects(transport.rename('/tmp', '/live'), /connection lost/)
  assert.deepEqual(calls, ['posix'])
})

// Only launch the checked-in helper, never an arbitrary SSH command.
function extract(channel, command, root) {
  const [encoded, marker, count] = command.split(' ').slice(-3)
  assert.equal(Buffer.from(encoded, 'base64').toString(), '/site')
  assert.ok(command.includes(fs.readFileSync(extractor).toString('base64')))
  const target = Buffer.from(path.join(root, 'site')).toString('base64')
  const child = spawn(python, ['-I', extractor, target, marker, count], { windowsHide: true })
  channel.pipe(child.stdin)
  child.stdout.pipe(channel, { end: false })
  child.stderr.pipe(channel.stderr, { end: false })
  child.on('close', code => { channel.exit(code); channel.end() })
}

test('unconfirmed ZIP never records success or starts competing SFTP uploads', async () => {
  const server = await startSftpFixture({ exec(channel) {
    channel.write('READY\n')
    channel.resume()
    channel.on('end', () => { channel.exit(1); channel.end() })
  } })
  try {
    const abs = path.join(server.rootDir, 'local')
    fs.writeFileSync(abs, 'abc')
    const uploads = Array.from({ length: 100 }, (_, i) => ({
      abs, bytes: 3, rel: String(i), remote: '/site/' + i, dirs: ['/site']
    }))
    const events = []
    await assert.rejects(runPlan({ remoteRoot: '/site', uploads }, null, {
      zip: true, createWorker: () => createTransport(server.creds),
      onFileResult: event => events.push(event)
    }), /not confirmed/)
    assert.deepEqual(events, [])
    assert.deepEqual(fs.readdirSync(path.join(server.rootDir, 'site')), [])
  } finally { await server.stop() }
})

for (const mode of ['zip', 'sftp-only']) {
  test('large SFTP deployment with ' + mode, async t => {
    if (mode === 'zip' && spawnSync(python, ['-I', '-V']).status !== 0) return t.skip('requires Python 3')
    const server = await startSftpFixture({ exec: mode === 'zip' ? extract : undefined })
    try {
      const count = Number(process.env.DEVSYNC_TEST_FILES || 100)
      const uploads = Array.from({ length: count + 1 }, (_, i) => {
        const rel = i === count ? 'large.bin' : "nested/it's-" + i + '-é.txt'
        const abs = path.join(server.rootDir, 'local' + i)
        const bytes = i === count ? 65536 : i ? 1536 : 0
        fs.writeFileSync(abs, Buffer.alloc(bytes, i % 251))
        return { rel, abs, remote: '/site/' + rel, dirs: i === count ? ['/site'] : ['/site', '/site/nested'], bytes }
      })
      const site = path.join(server.rootDir, 'site')
      fs.mkdirSync(path.join(site, uploads[7].rel), { recursive: true })
      fs.writeFileSync(path.join(site, 'keep'), 'existing')
      const events = [], messages = []
      const options = {
        zip: true, concurrency: 1, createWorker: () => createTransport(server.creds),
        onFileResult: event => events.push(event), onArchive: msg => messages.push(msg)
      }
      const plan = { remoteRoot: '/site', uploads }
      await runPlan(plan, null, { ...options, dryRun: true, createWorker: () => assert.fail('preview connected') })
      assert.equal(messages.length, 0)
      events.length = 0
      const start = performance.now()
      const result = await runPlan(plan, null, options)
      t.diagnostic(messages.join(' ') + ' ' + Math.round(performance.now() - start) + ' ms')
      assert.match(messages[0], mode === 'zip' ? /Streaming ZIP/ : /unavailable/)
      assert.equal(events.length, uploads.length)
      assert.equal(events.at(-1).index, count)
      assert.equal(events.at(-1).bytes, result.bytes)
      assert.equal(result.done.length, count)
      assert.deepEqual(result.failed.map(file => file.rel), [uploads[7].rel])
      assert.deepEqual(fs.readdirSync(site).sort(), ['keep', 'large.bin', 'nested'])
      for (const item of uploads) {
        if (item !== uploads[7]) assert.ok(fs.readFileSync(path.join(site, item.rel)).equals(fs.readFileSync(item.abs)))
      }
    } finally { await server.stop() }
  })
}

test('one SFTP connection overlaps small uploads and isolates a failed rename', async () => {
  const server = await startSftpFixture()
  const transport = await createTransport(server.creds)
  try {
    const uploads = Array.from({ length: 40 }, (_, i) => {
      const rel = String(i).padStart(2, '0')
      const abs = path.join(server.rootDir, rel)
      const bytes = i === 3 ? 0 : 1536
      fs.writeFileSync(abs, Buffer.alloc(bytes, i))
      return { rel, abs, remote: '/site/' + rel, dirs: ['/site'], bytes }
    })
    fs.mkdirSync(path.join(server.rootDir, 'site', '07'), { recursive: true })
    let active = 0, peak = 0
    const result = await runPlan({ uploads }, transport, {
      concurrency: 1, createWorker: async () => assert.fail('unexpected new connection'),
      onProgress: () => { peak = Math.max(peak, ++active) },
      onFileResult: () => { active-- }
    })
    assert.equal(peak, 16)
    assert.equal(active, 0)
    assert.deepEqual(result.failed.map(item => item.rel), ['07'])
    assert.equal(result.done.length, 39)
    assert.equal(fs.readdirSync(path.join(server.rootDir, 'site')).length, 40)
    for (const { rel, abs } of uploads) {
      if (rel !== '07') assert.deepEqual(fs.readFileSync(path.join(server.rootDir, 'site', rel)), fs.readFileSync(abs))
    }
  } finally {
    await transport.close()
    await server.stop()
  }
})

test('SFTP pipelines writes across multiple windows and preserves the final partial chunk', async () => {
  const server = await startSftpFixture()
  const transport = new SftpTransport(server.creds)
  try {
    await transport.connect()
    const source = path.join(server.rootDir, 'source.bin')
    const payload = randomBytes(4 * 1024 * 1024 + 17)
    fs.writeFileSync(source, payload)
    const client = transport.client
    const fastPut = client.fastPut.bind(client)
    client.fastPut = (local, remote, options) => {
      assert.equal(options.concurrency, 64)
      assert.equal(options.chunkSize, 32768)
      return fastPut(local, remote, options)
    }
    await transport.put(source, '/uploaded.bin')
    assert.ok(fs.readFileSync(path.join(server.rootDir, 'uploaded.bin')).equals(payload))
  } finally {
    await transport.close()
    await server.stop()
  }
})

test('SFTP adapter uses library stat booleans, missing-file codes and stream downloads', async () => {
  const transport = new SftpTransport({})
  transport.client = {
    stat: async () => ({ size: 4, isDirectory: false }),
    get: async (remote, stream) => { stream.end('same') }
  }
  assert.deepEqual(await transport.stat('/site/index.html'), { size: 4, isDir: false })
  assert.equal(await transport.checksum('/site/index.html'), createHash('sha256').update('same').digest('hex'))
  transport.client.stat = async () => { throw Object.assign(new Error('missing'), { code: 2 }) }
  assert.equal(await transport.stat('/missing'), null)
  transport.client.stat = async () => { throw Object.assign(new Error('denied'), { code: 3 }) }
  await assert.rejects(transport.stat('/denied'), /denied/)
})

test('SFTP adapter checks directory existence and uses file delete', async () => {
  const transport = new SftpTransport({})
  const calls = []
  transport.client = {
    exists: async () => false,
    mkdir: async (...args) => calls.push(['mkdir', ...args]),
    delete: async (...args) => calls.push(['delete', ...args])
  }
  await transport.ensureDir('/site')
  await transport.delete('/site/temp')
  assert.deepEqual(calls, [['mkdir', '/site', true], ['delete', '/site/temp', true]])
  transport.client.exists = async () => '-'
  await assert.rejects(transport.ensureDir('/file'), /occupied/)
})

test('SFTP concurrent directory creation accepts an existing directory but surfaces real failures', async () => {
  const transport = new SftpTransport({})
  let checks = 0
  transport.client = {
    exists: async () => ++checks === 1 ? false : 'd',
    mkdir: async () => { throw new Error('already exists') }
  }
  await transport.ensureDir('/shared')
  transport.client.exists = async () => false
  await assert.rejects(transport.ensureDir('/denied'), /already exists/)
})

test('SFTP worker checks a directory once and does not cache failed checks', async () => {
  const transport = new SftpTransport({})
  let checks = 0
  transport.client = { exists: async () => ++checks === 1 ? '-' : 'd' }
  await assert.rejects(transport.ensureDir('/site'), /occupied/)
  await transport.ensureDir('/site')
  await transport.ensureDir('/site')
  assert.equal(checks, 2)
})
