import { assert, test } from 'orca/testing'
// @ts-ignore The Orca test SDK omits Node's negative regexp assertion.
import { doesNotMatch } from 'node:assert/strict'
// @ts-ignore Tests run in Node. The plugin SDK does not bundle Node types.
import { execFileSync } from 'node:child_process'
// @ts-ignore Node test APIs
import { lstatSync, readFileSync } from 'node:fs'
// @ts-ignore Node test APIs
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const privatePatterns = [
  /(?:\/(?:Users|home)\/|[a-z]:\\Users\\)[^/\\\s]+/i,
  /[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}\b/i,
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{16,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\bBearer\s+[\w.-]{16,}/i,
  /\b(?:password|api[_-]?key|secret|token)["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[a-f\d]{2}[:-]){5}[a-f\d]{2}\b/i,
  // Retired fixture names. Keep the identifiers out of the source text.
  /\b(?:\x44\x54|\x53elf Dev|\x4dL) Bot\b|\b(?:dt|sd|ml)-1\b/i,
  /\u5b9e\u9a8c\u65b9\u6848\u62cd\u677f|\u6a21\u578b\u8bc4\u4f30|\u8bad\u7ec3\u65e5\u5fd7\u5de1\u68c0/
]

test('Tracked files contain no private fixtures, credentials, host identifiers or forbidden artifacts', () => {
  const index: string = execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: root, encoding: 'utf8' })
  const tracked = new Set<string>()
  for (const entry of index.split('\0').filter(Boolean)) {
    const name = entry.slice(entry.indexOf('\t') + 1)
    tracked.add(name)
    assert.ok(entry.startsWith('100644 ') && lstatSync(root + name).isFile(), name)
    doesNotMatch(name, /\.(?:node|exe|dll|dylib|so|zip|tar(?:\.gz)?|tgz|ttf|otf|woff2?)$/i)
    const bytes = readFileSync(root + name)
    const magic = bytes.subarray(0, 4).toString('hex')
    doesNotMatch(magic, /^(?:4d5a|7f454c46|cafebabe|feedfa(?:ce|cf)|(?:ce|cf)faedfe|504b0304|1f8b|4f54544f|00010000)/, name)
    const text = name + '\n' + bytes.toString('utf8')
    for (const pattern of privatePatterns) assert.ok(!pattern.test(text), name + ' failed ' + pattern)
    if (/^media\/.*\.png$/i.test(name)) {
      const icon = name === 'media/icon.png'
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', name)
      assert.equal(bytes.toString('ascii', 12, 16), 'IHDR', name)
      assert.equal(bytes.readUInt32BE(16), icon ? 256 : 1600, name)
      assert.equal(bytes.readUInt32BE(20), icon ? 256 : 1000, name)
      assert.ok(icon ? bytes.length <= 256 * 1024 : bytes.length < 500000, name)
    }
  }
  const manifest = JSON.parse(readFileSync(root + 'orca-plugin.json', 'utf8'))
  assert.equal(manifest.id, 'task-hub')
  assert.equal(manifest.contributes.panels[0].id, manifest.id)
  assert.ok(!('publisher' in manifest), 'Orca derives the publisher from the repository owner')
  assert.equal(manifest.license, 'MIT')
  const media = [
    manifest.icon,
    manifest.cover.path,
    ...manifest.screenshots.map((s: { path: string }) => s.path)
  ]
  assert.deepEqual(media, [
    'media/icon.png',
    'media/cover.png',
    'media/feature-01-sessions.png',
    'media/feature-02-decisions-reply.png',
    'media/feature-03-tasks.png',
    'media/feature-04-sync-themes.png'
  ])
  for (const file of media) assert.ok(tracked.has(file), 'Missing tracked media: ' + file)
})
