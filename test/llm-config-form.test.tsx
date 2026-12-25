/**
 * 模型选择表单（LlmConfigForm / FrontendLlmSection）精简结构回归：
 * 单一模型输入（带 datalist）+ 模型池芯片 + 高级参数默认折叠 + 服务商标签不重复。
 */
import { describe, it, expect } from 'vitest'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AppConfig } from '@shared/types'
import { FrontendLlmSection } from '../src/components/Settings/sections/FrontendLlmSection'
import type { LlmConfigState } from '../src/components/Settings/sections/useLlmConfigState'

function makeLocal(): AppConfig {
  return {
    llm: {
      provider: 'local',
      baseURL: 'http://localhost:8080/v1',
      apiKey: '',
      model: 'qwen4-35b-a3b-gsq-rco-iq3_xxs',
      temperature: undefined,
      maxTokens: null,
      streamingSpeed: 1,
      reasoningEffort: 'low'
    },
    availableModels: ['qwen4-35b-a3b-gsq-rco-iq3_xxs', 'gpt-4o-mini']
  } as unknown as AppConfig
}

const llmStub = {
  editBaseURL: () => {},
  switchProvider: () => {},
  fetchModels: () => {},
  fetchingModels: false,
  handleTest: () => {},
  testing: false,
  testResult: null,
  discoveredModels: [],
  addAvailableModel: () => {},
  removeModel: () => {}
} as unknown as LlmConfigState

describe('LlmConfigForm · 精简模型选择 UI', () => {
  it('单一模型输入（datalist）+ 模型池芯片 + 高级参数默认折叠', () => {
    const html = renderToStaticMarkup(
      React.createElement(FrontendLlmSection, {
        local: makeLocal(),
        setLocal: () => {},
        llm: llmStub
      })
    )
    expect(html).toContain('list="')
    expect(html).toContain('qwen4-35b-a3b-gsq-rco-iq3_xxs')
    expect(html).toContain('模型池')
    // 高级参数折叠：默认不渲染 Temperature / Max Tokens 输入
    expect(html).not.toContain('Temperature')
    expect(html).not.toContain('Max Tokens')
    // 两个「自定义」重名已消除
    expect(html).toContain('OpenCode Go')
    expect(html.match(/>自定义</g)?.length ?? 0).toBe(1)
  })
})
