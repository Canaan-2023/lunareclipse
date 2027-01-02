/**
 * ADR-53：代码生成文档防漂移测试（工具目录 / 入口图 / 状态机与代码真源逐字一致）。
 *
 * docs/ 是开发树内部文档，不进源码归档与分发产物（VERSIONING 第 5 节）：从源码包 / GitHub
 * 导出的干净树里没有 docs/generated，这里只跳过防漂移比对，不让整套单测无辜变红；
 * 开发树里 docs/generated 存在时照常逐字断言。
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error mjs 脚本无 d.ts；generateRuntimeDocs 返回 Promise<Record<string, string>>
import { generateRuntimeDocs } from '../scripts/generate-runtime-docs.mjs'

const GENERATED_DIR = join(__dirname, '..', 'docs', 'generated')
/** docs 不进源码包：归档/CI 干净树里没有该目录，只有开发树才做逐字比对 */
const hasGeneratedDocs = existsSync(GENERATED_DIR)

describe('generated runtime docs 与代码真源同步', () => {
  it.skipIf(!hasGeneratedDocs)('docs/generated 下四个文档均等于当前代码真源生成结果', async () => {
    const expected = (await generateRuntimeDocs()) as Record<string, string>
    expect(Object.keys(expected).sort()).toEqual(['README.md', '入口图.md', '工具目录.md', '状态机.md'])
    for (const [name, content] of Object.entries(expected)) {
      expect(readFileSync(join(GENERATED_DIR, name), 'utf8'), `${name} 已过期，请执行 npm run docs:generate`).toBe(content)
    }
  }, 60_000)
})
