import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  discoverIntegrationSpecFiles,
  filterIntegrationSpecsForModules,
  parseIntegrationModuleList,
} from '../../packages/cli/src/lib/testing/integration-discovery.ts'

export const FULL_SUITE_SHARD_COUNT = 15

export type ShardPlan = {
  selected: number
  total: number
  specsPerShard: number
  matrix: string[]
}

export function shardMatrix(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${index + 1}/${count}`)
}

export function planShardCount(selected: number, total: number, maxShards: number = FULL_SUITE_SHARD_COUNT): number {
  if (selected <= 0 || total <= 0) return 1
  const specsPerShard = Math.ceil(total / maxShards)
  return Math.min(maxShards, Math.max(1, Math.ceil(selected / specsPerShard)))
}

export function assignIntegrationSpecs(specPaths: string[], count: number, durationsMs: Record<string, number>) {
  if (!durationsMs || typeof durationsMs !== 'object' || Array.isArray(durationsMs)) {
    throw new Error('Invalid integration shard duration table')
  }
  const weights = Object.values(durationsMs).sort((left, right) => left - right)
  if (weights.length === 0 || weights.some((weight) => !Number.isSafeInteger(weight) || weight <= 0)) {
    throw new Error('Invalid integration shard duration table')
  }
  if (!Number.isInteger(count) || count < 1 || count > specPaths.length || new Set(specPaths).size !== specPaths.length ||
    specPaths.some((specPath) => !specPath || /[,\r\n]/.test(specPath))) {
    throw new Error('Cannot partition the selected integration specs')
  }
  const middle = Math.floor(weights.length / 2)
  const median = weights.length % 2 === 0 ? (weights[middle - 1] + weights[middle]) / 2 : weights[middle]
  const weightedSpecs = [...specPaths].sort()
    .map((specPath) => ({ specPath, weight: Object.hasOwn(durationsMs, specPath) ? durationsMs[specPath] : median }))
    .sort((left, right) => right.weight - left.weight)
  const shards = shardMatrix(count).map((shard) => ({ shard, specs: [] as string[], weight: 0 }))
  for (const { specPath, weight } of weightedSpecs) {
    const lightest = shards.reduce((left, right) => left.weight <= right.weight ? left : right)
    lightest.specs.push(specPath)
    lightest.weight += weight
  }
  return { include: shards.map(({ shard, specs }) => ({ shard, specs: specs.join(',') })) }
}

export function planIntegrationShards(projectRoot: string, modulesValue: string | undefined, assignmentsFile?: string): ShardPlan {
  const modules = parseIntegrationModuleList(modulesValue)
  const discovered = discoverIntegrationSpecFiles(projectRoot, path.join(projectRoot, '.ai', 'qa', 'tests', '__legacy_disabled__'))
  const total = discovered.length
  const selected = filterIntegrationSpecsForModules(discovered, modules)
  const count = modules.size === 0 ? FULL_SUITE_SHARD_COUNT : planShardCount(selected.length, total)
  if (assignmentsFile) {
    try {
      const { durationsMs } = JSON.parse(readFileSync(path.join(projectRoot, 'scripts', 'ci', 'integration-shard-weights.json'), 'utf8'))
      const assignments = assignIntegrationSpecs(selected.map((spec) => spec.path), count, durationsMs)
      writeFileSync(assignmentsFile, JSON.stringify(assignments))
    } catch (error) {
      console.warn('Weighted integration sharding unavailable. Using Playwright --shard.', error)
    }
  }
  return { selected: selected.length, total, specsPerShard: Math.ceil(total / FULL_SUITE_SHARD_COUNT), matrix: shardMatrix(count) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  process.stdout.write(`${JSON.stringify(planIntegrationShards(projectRoot, process.argv[2], process.argv[3]))}\n`)
}
