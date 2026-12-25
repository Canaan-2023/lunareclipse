/**
 * ADR-53：代码生成文档防漂移测试（工具目录 / 入口图 / 状态机与代码真源逐字一致）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error mjs 脚本无 d.ts；generateRuntimeDocs 返回 Promise<Record<string, string>>
import { generateRuntimeDocs } from '../scripts/generate-runtime-docs.mjs'

describe('generated runtime docs 与代码真源同步', () => {
  it('docs/generated 下四个文档均等于当前代码真源生成结果', async () => {
    const expected = (await generateRuntimeDocs()) as Record<string, string>
    expect(Object.keys(expected).sort()).toEqual(['README.md', '入口图.md', '工具目录.md', '状态机.md'])
    const dir = join(__dirname, '..', 'docs', 'generated')
    for (const [name, content] of Object.entries(expected)) {
      expect(readFileSync(join(dir, name), 'utf8'), `${name} 已过期，请执行 npm run docs:generate`).toBe(content)
    }
  }, 60_000)
})
