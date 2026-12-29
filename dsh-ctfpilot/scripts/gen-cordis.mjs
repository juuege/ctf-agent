#!/usr/bin/env node
// Regenerate cordis.patch.yml persona blocks from prompts/personas/<name>-vN.md.
// cordis.patch.yml is the DSH-declarative mount (personas are YAML-folded
// strings), so the yml stays generated; prompts/ is the source of truth.
// Usage: node scripts/gen-cordis.mjs   (run after editing prompts/personas/)
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const plug = join(here, '..')
const ymlPath = join(plug, 'cordis.patch.yml')
const promptsDir = join(plug, 'prompts', 'personas')

// block order as they appear in cordis.patch.yml
const ORDER = ['ctf-quick', 'ctf-deep', 'redrill', 'refine-gen', 'refine-eval', 'evolve-gen']

const lines = readFileSync(ymlPath, 'utf8').split('\n')
let changed = 0
let blockIdx = 0
for (let i = 0; i < lines.length; i++) {
  if (!/^(\s*)prefix:\s*>-?\s*$/.test(lines[i])) continue
  if (blockIdx >= ORDER.length) throw new Error('more prefix blocks than personas: line ' + (i + 1))
  const name = ORDER[blockIdx++]
  const file = join(promptsDir, `${name}-v1.md`)
  const text = readFileSync(file, 'utf8').trim()
  const curFirst = (lines[i + 1] || '').trim()
  const expectFirst = text.split('\n')[0].trim().slice(0, 40)
  if (!curFirst.startsWith(expectFirst.slice(0, 25))) {
    throw new Error(`persona block order mismatch at line ${i + 1}: expected ${name} (${expectFirst}) got ${curFirst.slice(0, 40)}`)
  }
  const indent = (lines[i + 1] || '').match(/^\s*/)[0].length
  lines[i + 1] = `${' '.repeat(indent)}${text}`
  changed++
}
if (blockIdx !== ORDER.length) throw new Error(`only ${blockIdx} persona blocks found, expected ${ORDER.length}`)
writeFileSync(ymlPath, lines.join('\n'), 'utf8')
console.log(`regenerated ${changed} persona blocks in cordis.patch.yml from prompts/personas/`)