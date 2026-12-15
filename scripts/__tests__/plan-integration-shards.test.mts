import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'
import { assignIntegrationSpecs, planIntegrationShards } from '../ci/plan-integration-shards.mts'
import { discoverIntegrationSpecFiles } from '../../packages/cli/src/lib/testing/integration-discovery.ts'

test('weighted shards greedily balance expensive specs and use the historical median for new specs', () => {
  const weights = { 'slow.spec.ts': 20, 'medium.spec.ts': 10, 'fast.spec.ts': 3 }
  const specs = ['new.spec.ts', 'medium.spec.ts', 'slow.spec.ts', 'fast.spec.ts']
  const result = assignIntegrationSpecs(specs, 2, weights)
  assert.deepEqual(result.include, [
    { shard: '1/2', specs: 'slow.spec.ts,fast.spec.ts' },
    { shard: '2/2', specs: 'medium.spec.ts,new.spec.ts' },
  ])
  assert.deepEqual(assignIntegrationSpecs(specs.reverse(), 2, weights), result)
})

test('the full-suite manifest partitions every discovered spec exactly once', (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ci-weighted-shards-'))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'assignments.json')
  const root = process.cwd()
  const plan = planIntegrationShards(root, undefined, file)
  const { include } = JSON.parse(readFileSync(file, 'utf8')) as ReturnType<typeof assignIntegrationSpecs>
  const assigned = include.flatMap(({ specs }) => specs.split(','))
  const expected = discoverIntegrationSpecFiles(root, path.join(root, '.ai/qa/tests/__legacy_disabled__'))
    .map(({ path: specPath }) => specPath)
  assert.deepEqual(include.map(({ shard }) => shard), plan.matrix)
  assert.equal(assigned.length, new Set(assigned).size)
  assert.deepEqual(assigned.sort(), expected.sort())
})

test('invalid inputs cannot emit a partial assignment', () => {
  assert.throws(() => assignIntegrationSpecs(['test.spec.ts', 'test.spec.ts'], 2, { 'test.spec.ts': 1 }))
  assert.throws(() => assignIntegrationSpecs(['test.spec.ts'], 2, { 'test.spec.ts': 1 }))
  assert.throws(() => assignIntegrationSpecs(['test.spec.ts'], 1, { 'test.spec.ts': 0 }))
  assert.throws(() => assignIntegrationSpecs(['comma,path.spec.ts'], 1, { 'comma,path.spec.ts': 1 }))
})

const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'))
const verifyManifest = workflow.jobs['integration-assignments'].steps.find((step: { id?: string }) => step.id === 'manifest')
const fallbackMatrix = ['1/2', '2/2']
const goodManifest = JSON.stringify(assignIntegrationSpecs(['a.spec.ts', 'b.spec.ts'], 2, { 'a.spec.ts': 1 }))

test('the workflow uses one verified matrix or falls back for all shards', (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ci-shard-manifest-'))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const manifest = path.join(directory, 'shard-assignments.json')
  const output = path.join(directory, 'output')
  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
  for (const [data, expectedSha, shouldLoad] of [
    [undefined, sha256(goodManifest), false],
    [goodManifest, sha256(goodManifest), true],
    [goodManifest, sha256('wrong content'), false],
    ['invalid json', sha256('invalid json'), false],
    ['{"include":[{"shard":"1/2","specs":"a.spec.ts"}]}', undefined, false],
  ] as const) {
    if (data !== undefined) writeFileSync(manifest, data)
    writeFileSync(output, '')
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', verifyManifest.run], {
      cwd: directory,
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        EXPECTED_SHA: expectedSha ?? sha256(data ?? ''),
        FALLBACK_MATRIX: JSON.stringify(fallbackMatrix),
      },
      encoding: 'utf8',
      timeout: 10000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(output, 'utf8'), shouldLoad ? `matrix=${goodManifest}\n` : '')
    if (!shouldLoad) assert.match(result.stdout, /falling back to Playwright --shard/)
  }
  assert.match(workflow.jobs['ephemeral-integration'].strategy.matrix, /outputs\.matrix \|\|.*outputs\.shard_matrix/)
  assert.equal(workflow.jobs['ephemeral-integration'].name, 'ephemeral-integration (${{ matrix.shard }})')
})
