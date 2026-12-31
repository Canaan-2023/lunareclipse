/**
 * 任务 6「看原文」设置页：体积阈值填入 0 能保存（不再被 || 默认值吞掉），空输入才回退默认。
 */
import { describe, expect, it } from 'vitest'
import { parseDistillMinChars } from '../src/components/Settings/sections/CharacterSection'
import { DEFAULT_TOOL_RESULT_DISTILL } from '@shared/types'

describe('CharacterSection 体积阈值输入解析', () => {
  it('0 可以保存（表示全量过滤）', () => {
    expect(parseDistillMinChars('0', 30000)).toBe(0)
  })
  it('空输入回退默认（30000）', () => {
    expect(parseDistillMinChars('', 30000)).toBe(30000)
    expect(parseDistillMinChars('   ', 30000)).toBe(30000)
  })
  it('非法输入回退默认，正数按整数保存', () => {
    expect(parseDistillMinChars('abc', 30000)).toBe(30000)
    expect(parseDistillMinChars('20000', 30000)).toBe(20000)
    expect(parseDistillMinChars('-5', 30000)).toBe(0)
  })
  it('单源默认：minChars 30000 / maxInputChars 200000', () => {
    expect(DEFAULT_TOOL_RESULT_DISTILL.minChars).toBe(30000)
    expect(DEFAULT_TOOL_RESULT_DISTILL.maxInputChars).toBe(200000)
  })
})
