#!/usr/bin/env node
// Check the minimum runtime before loading application dependencies.
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 20 || (major === 20 && minor < 19)) {
  console.error('shared-hosting-sync requires Node.js 20.19 or newer. Upgrade Node.js and run the command again.')
  process.exitCode = 1
} else {
  await import('./cli.js')
}
