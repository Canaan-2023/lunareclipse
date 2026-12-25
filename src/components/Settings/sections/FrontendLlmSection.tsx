/**
 * 为什么存在：前端 AI（对话/流式）与后端 AI（记忆工作流处理）模型分开配置，
 * 各自独立 Tab、共用同一套精简表单（LlmConfigForm）与 provider 切换逻辑。
 * 作用：渲染前端 AI 设置 Tab——服务商/连接/模型选择/模型池/折叠高级参数。
 */
import type { AppConfig } from '@shared/types'
import { LlmConfigForm } from './LlmConfigForm'
import type { LlmConfigState } from './useLlmConfigState'

/** 前端 AI（浏览器侧主模型）配置 Tab */
export function FrontendLlmSection({
  local,
  setLocal,
  llm
}: {
  local: AppConfig
  setLocal: (updater: AppConfig | ((prev: AppConfig) => AppConfig)) => void
  llm: LlmConfigState
}) {
  return (
    <LlmConfigForm
      cfg={local.llm}
      onPatch={(patch) => setLocal({ ...local, llm: { ...local.llm, ...patch } })}
      onBaseURLChange={llm.editBaseURL}
      onSwitchProvider={llm.switchProvider}
      onDiscoverModels={llm.fetchModels}
      fetchingModels={llm.fetchingModels}
      onTestConnection={llm.handleTest}
      testing={llm.testing}
      testResult={llm.testResult}
      discoveredModels={llm.discoveredModels}
      availableModels={local.availableModels}
      onAddModel={llm.addAvailableModel}
      onRemoveModel={llm.removeModel}
      modelPlaceholder="gpt-4o-mini"
    />
  )
}
