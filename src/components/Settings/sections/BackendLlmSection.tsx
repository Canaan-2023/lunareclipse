/**
 * 为什么存在：后端 AI（记忆工作流处理模型）与前端对话模型分开配置，
 * 避免记忆工作流输出的模型切换影响聊天体验，独立 Tab + 共享精简表单（LlmConfigForm）。
 * 作用：渲染后端 AI 设置 Tab——跟随前端 AI 开关 + 服务商/连接/模型选择/模型池/折叠高级参数。
 */
import { Activity } from 'lucide-react'
import type { AppConfig } from '@shared/types'
import { PROVIDER_PRESETS } from '@shared/types'
import { useT } from '../../../i18n/useT'
import { LlmConfigForm } from './LlmConfigForm'
import type { LlmConfigState } from './useLlmConfigState'

/** 后端 AI（记忆工作流处理模型）配置 Tab */
export function BackendLlmSection({
  local,
  setLocal,
  llm
}: {
  local: AppConfig
  setLocal: (updater: AppConfig | ((prev: AppConfig) => AppConfig)) => void
  llm: LlmConfigState
}) {
  const t = useT()
  const followMain = Boolean(local.workflowLlm?.followMain)

  return (
    <div className="space-y-5">
      {/* 记忆工作流后端 AI 说明 + 跟随前端 AI 配置 */}
      <div className="border-b border-border-subtle pb-4">
        <div className="mb-1 flex items-center gap-2">
          <Activity size={14} className="text-accent" />
          <span className="text-body font-medium text-fg-primary">{t('settings.backendAi')}</span>
        </div>
        <div className="mt-3 flex items-center justify-between rounded-btn border border-border-subtle bg-bg-base px-3 py-2">
          <div className="min-w-0">
            <div className="text-body text-fg-primary">{t('settings.followMain')}</div>
          </div>
          <button
            type="button"
            onClick={() =>
              setLocal({
                ...local,
                workflowLlm: { ...local.workflowLlm, followMain: !followMain }
              })
            }
            className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
              followMain ? 'bg-accent' : 'bg-bg-muted'
            }`}
            title={followMain ? t('common.close') : t('settings.followMain')}
          >
            <span
              className={`absolute left-[2px] top-1/2 h-4 w-4 -translate-y-1/2 rounded-full bg-white shadow-sm transition-transform duration-200 ${
                followMain ? 'translate-x-4' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
        {followMain && (
          <div className="mt-2 rounded-btn border border-accent/30 bg-accent/5 px-3 py-2 text-caption text-accent">
            {t('settings.followingMain', {
              model: local.llm.model || t('settings.notSet'),
              provider: PROVIDER_PRESETS[local.llm.provider]?.label ?? local.llm.provider
            })}
          </div>
        )}
      </div>

      <div hidden={followMain}>
        <LlmConfigForm
          cfg={local.workflowLlm}
          onPatch={(patch) => setLocal({ ...local, workflowLlm: { ...local.workflowLlm, ...patch } })}
          onBaseURLChange={llm.editWorkflowBaseUrl}
          onSwitchProvider={llm.switchWorkflowProvider}
          onDiscoverModels={llm.fetchWorkflowModels}
          fetchingModels={llm.workflowFetchingModels}
          onTestConnection={llm.handleWorkflowTest}
          testing={llm.workflowTesting}
          testResult={llm.workflowTestResult}
          discoveredModels={llm.workflowDiscoveredModels}
          availableModels={local.workflowAvailableModels}
          onAddModel={llm.addWorkflowAvailableModel}
          onRemoveModel={llm.removeWorkflowModel}
          modelPlaceholder="qwen2.5:3b"
        />
      </div>
    </div>
  )
}
