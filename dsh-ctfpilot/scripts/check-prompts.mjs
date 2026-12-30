import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

// Property test: EVERY prompt rel referenced by lib/index.js must resolve under
// the plugin-root prompts/ dir (the production loadPrompt path). This is the
// regression test for the pluginDir-vs-lib path bug (2026-12-30).
function check(rootDir, label) {
  const src = readFileSync(join(rootDir, 'lib', 'index.js'), 'utf8')
  const rels = new Set()
  for (const m of src.matchAll(/renderPrompt\('([^']+)'/g)) rels.add(m[1])
  for (const m of src.matchAll(/'(solve\/route-[a-z0-9-]+-v1\.md)'/g)) rels.add(m[1])
  const missing = []
  for (const rel of rels) {
    if (!existsSync(join(rootDir, 'prompts', rel))) missing.push(rel)
  }
  console.log(`[${label}] prompt rels referenced: ${rels.size}, missing: ${missing.length}`)
  if (missing.length) {
    console.log('MISSING:', missing)
    process.exit(1)
  }
  console.log(`[${label}] all prompt templates resolve under prompts/`)
}

check('D:/teleclaw/ctf-agent/ctfpilot/dsh-plugin', 'dev')
check('C:/Users/Dell/.dsh/profiles/desktop/node_modules/dsh-ctfpilot', 'prod')
console.log('PROPERTY OK')