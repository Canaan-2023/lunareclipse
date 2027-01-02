/**
 * 为什么存在：消息输入承载模式切换/附件/语音/工具配置等多类入口，
 * 是聊天高频交互的核心控件，独立组件保证状态内聚与性能。
 * 作用：渲染输入区——文本输入（Ctrl+Enter 发送）、模式切换、文件附件、
 * 语音 ASR/TTS、前端 AI 工具配置弹层与发送/中止动作。
 */
import { useState, useRef, useCallback, useEffect, useMemo } from 'react'
import { Send, Square, Paperclip, X, Globe, Mic, MicOff, Volume2, VolumeX, Wrench, Repeat, Shield, MessageCircle, ClipboardList, MessageSquare, Plus, ChevronRight, ArrowLeft, Folder, Sparkles } from 'lucide-react'
import { useAppStore } from '../../stores/appStore'
import { useSkillStore } from '../../stores/skillStore'
import type { SkillMetadata } from '../../../electron/main/skills'
import type { Attachment } from '@shared/types'
import { ASRController, isASRSupported, isTTSSupported } from '../../services/voice'
import { ToolConfigPanel } from '../Chat/ToolConfigPanel'
import { useT } from '../../i18n/useT'
import { buildSkillInvocationPrefix } from '../../utils/skillInvocation'
import { nextViewModeForToggle } from './mode-selection'
import { sendRoomMessage } from './room-send'
import { ModeMenu } from './ModeMenu'
import { TokenMeter } from './TokenMeter'
import { StreamingTts } from './StreamingTts'

// 模式选项 / 「自主」条目 / 整块菜单已抽到 ./ModeMenu —— InputArea 在体量台账内（硬约束：行数不得增加），
// 故新增的模式菜单一律落在 ModeMenu.tsx，本文件只留一行 <ModeMenu />。

/** 输入区最高四行：行高×4 + 上下 padding，超出后由 overflow-y-auto 内部滚动，不再撑大胶囊 */
const getTwoLineMaxHeight = (el: HTMLTextAreaElement) => {
  const cs = getComputedStyle(el)
  const lh = parseFloat(cs.lineHeight) || 20
  const pt = parseFloat(cs.paddingTop) || 0
  const pb = parseFloat(cs.paddingBottom) || 0
  return lh * 4 + pt + pb
}

export function InputArea() {
  const [text, setText] = useState('')
  /** 输入框上方引用区：已选技能（领域调用只记领域 label，发送时展开为真实技能名列表） */
  const [pendingSkills, setPendingSkills] = useState<Array<{ label: string; names: string[] }>>([])
  const [toolConfigOpen, setToolConfigOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [skillPickOpen, setSkillPickOpen] = useState(false)
  const [expandedDomain, setExpandedDomain] = useState<string | null>(null)
  /**
   * 引用区设计（输入框上方 chips）：技能/附件的引用信息不进入输入框文本（输入框保持纯文字），
   * 而是以引用条（chip）展示在输入框上方区域；发送时技能引用展开成技能名列表 → buildSkillInvocationPrefix
   * 合并成一条连续前缀（与 MessageBubble 渲染协议一致），附件实体仍经 pendingAttachments 提交。
   * 领域调用只在 UI 显示领域名（直说领域），发送时自动展开为领域内全部真实技能名。
   */
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const toolConfigRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)

  const sendMessage = useAppStore((s) => s.sendMessage)
  const abortStream = useAppStore((s) => s.abortStream)
  const stopAll = useAppStore((s) => s.stopAll)
  const bgStatus = useAppStore((s) => s.bgStatus)
  const editAndResend = useAppStore((s) => s.editAndResend)
  const editingMessageId = useAppStore((s) => s.editingMessageId)
  const setEditingMessageId = useAppStore((s) => s.setEditingMessageId)
  const inputPrefill = useAppStore((s) => s.inputPrefill)
  const setInputPrefill = useAppStore((s) => s.setInputPrefill)

  useEffect(() => {
    if (inputPrefill !== null) {
      setText(inputPrefill)
      setInputPrefill(null)
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto'
        textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, getTwoLineMaxHeight(textareaRef.current)) + 'px'
      }
    }
  }, [inputPrefill, setInputPrefill])

  const status = useAppStore((s) => s.status)
  const config = useAppStore((s) => s.config)
  const saveConfig = useAppStore((s) => s.saveConfig)
  const pendingAttachments = useAppStore((s) => s.pendingAttachments)
  const addAttachment = useAppStore((s) => s.addAttachment)
  const removeAttachment = useAppStore((s) => s.removeAttachment)
  const workflowAskPrompt = useAppStore((s) => s.workflowAskPrompt)
  const answerWorkflowQuestion = useAppStore((s) => s.answerWorkflowQuestion)
  const currentSessionId = useAppStore((s) => s.currentSessionId)
  const codeReview = useAppStore((s) => s.currentSessionCodeReview)
  const toggleCodeReview = useAppStore((s) => s.toggleCodeReview)
  const chatViewMode = useAppStore((s) => s.chatViewMode)
  const setChatViewMode = useAppStore((s) => s.setChatViewMode)
  const planModeActive = useAppStore((s) => s.planModeActive)
  const setPlanModeActive = useAppStore((s) => s.setPlanModeActive)

  const isStreaming = status === 'streaming'

  // 后台任务/子 AI 计数：订阅式，不再定时轮询。
  // 切会话时把旧会话的计数清掉，并向主进程发一次 bg_status 声明“我在看这个会话”；
  // 之后主进程只在数量变化（后台任务注册/落定/停止、子 AI 起落）时主动推送 bg_status。
  // 连上/重连后的首次订阅由 systemSlice 的 ws.onopen 补发（这里发时可能还没连上）。
  useEffect(() => {
    useAppStore.setState({ bgStatus: null })
    if (!currentSessionId) return
    const s = useAppStore.getState()
    if (s.ws && s.ws.readyState === WebSocket.OPEN) {
      s.ws.send(JSON.stringify({ type: 'bg_status', sessionId: currentSessionId }))
    }
  }, [currentSessionId])

  const [workflowAnswer, setWorkflowAnswer] = useState('')
  const [asrActive, setAsrActive] = useState(false)
  const [ttsEnabled, setTtsEnabled] = useState(false)
  const [asrSupported] = useState(isASRSupported())
  const [ttsSupported] = useState(isTTSSupported())
  const asrRef = useRef<ASRController | null>(null)

  // 流式 token 估算与 TTS 都拆到了独立子组件：它们订阅流式消息，但重渲染只发生在
  // 子组件内部，输入框主体不再随每条 token 重渲染。
  useEffect(() => {
    return () => {
      asrRef.current?.abort()
    }
  }, [])

// 点击外部关闭模式下拉 / 工具配置浮层 / 更多菜单
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (toolConfigRef.current && !toolConfigRef.current.contains(e.target as Node)) setToolConfigOpen(false)
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false)
        setSkillPickOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  // 主动调用技能：动态扫描技能目录，用户级在上、领域级在下、组内按首字母排序
  const allSkills = useSkillStore((s) => s.skills)
  const skillGroups = useMemo(() => {
    const userSkills = allSkills
      .filter((s) => s.source === 'user')
      .sort((a, b) => a.name.localeCompare(b.name))
    const domainSkills = allSkills.filter((s) => s.source === 'domain')
    const domainMap = new Map<string, SkillMetadata[]>()
    for (const s of domainSkills) {
      const d = s.domain ?? '__ungrouped__'
      if (!domainMap.has(d)) domainMap.set(d, [])
      domainMap.get(d)!.push(s)
    }
    const orderedDomains = Array.from(domainMap.entries())
      .map(([domain, list]) => [domain, [...list].sort((a, b) => a.name.localeCompare(b.name))] as const)
      .sort((a, b) => a[0].localeCompare(b[0]))
    return { userSkills, orderedDomains }
  }, [allSkills])

  // 打开技能选择时刷新列表（动态扫描磁盘，避免列表过期）
  useEffect(() => {
    if (skillPickOpen) {
      void useSkillStore.getState().refresh()
    }
  }, [skillPickOpen])

  const closeMore = () => {
    setMoreOpen(false)
    setSkillPickOpen(false)
    setExpandedDomain(null)
  }

  // textarea 自适应高度（最高四行，超出内部滚动）
  const autoResize = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    // 最高四行：行高×4 + 上下 padding；超出固定在上限不动，由 overflow-y-auto 内部滚动
    el.style.height = Math.min(el.scrollHeight, getTwoLineMaxHeight(el)) + 'px'
  }, [])

  // 主动调用技能：不再把整段指令文本注入输入框（那会让输入胶囊被撑大、聊天里出现一大段话），
  // 也不再往输入框文本里插入 [@技能:名] 标记（那会让用户在输入栏里看到杂乱的"小方块"）。
  // 设计（引用区）：选中的技能以引用 chip 形式挂在输入框上方区域，人看到的只是干净的引用条；
  // 发送时把引用 chip 内的真实技能名展开成 buildSkillInvocationPrefix 单条前缀（领域显示一个 chip，
  // 发送时展开为领域内全部真实技能名），AI 端仍按真实技能名 work。重复选择同一技能/领域时去重。
  const invokeSkill = (names: string[], label?: string) => {
    const uniqNames = Array.from(new Set(names))
    if (uniqNames.length === 0) return
    const refLabel = label ?? (uniqNames.length === 1 ? uniqNames[0] : uniqNames.join('、'))
    setPendingSkills((prev) => {
      if (prev.some((p) => p.label === refLabel)) return prev
      return [...prev, { label: refLabel, names: uniqNames }]
    })
    closeMore()
  }

  const toggleASR = () => {
    if (!asrSupported) return
    if (asrActive) {
      asrRef.current?.stop()
      setAsrActive(false)
      return
    }
    const ctrl = new ASRController({
      onInterim: (interim) => {
        if (textareaRef.current) {
          textareaRef.current.placeholder = t('input.asrListening', { text: interim })
        }
      },
      onFinal: (finalText) => {
        setText((prev) => (prev ? prev + ' ' + finalText : finalText))
        if (textareaRef.current) {
          textareaRef.current.placeholder = t('input.placeholder')
          textareaRef.current.style.height = 'auto'
          textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, getTwoLineMaxHeight(textareaRef.current)) + 'px'
        }
      },
      onError: (err) => {
        console.error('[asr]', err)
        setAsrActive(false)
        if (textareaRef.current) {
          textareaRef.current.placeholder = t('input.placeholder')
        }
      },
      onEnd: () => {
        setAsrActive(false)
        if (textareaRef.current) {
          textareaRef.current.placeholder = t('input.placeholder')
        }
      }
    })
    asrRef.current = ctrl
    if (ctrl.start('zh-CN')) {
      setAsrActive(true)
    }
  }

  const handleSend = async () => {
    // 技能调用：从引用区（pendingSkills）收集全部技能名，合并成一条连续前缀
    const skillNames = pendingSkills.flatMap((p) => p.names)
    const skillPrefix = buildSkillInvocationPrefix(skillNames)
    // 附件实体仍走 pendingAttachments（输入框内不再插入 [@附件:名] 标记，附件引用条在输入框上方展示）
    const content = editingMessageId || !skillPrefix ? text : skillPrefix + text
    if (!content.trim() && pendingAttachments.length === 0) return
    if (editingMessageId) {
      const editId = editingMessageId
      setEditingMessageId(null)
      await editAndResend(editId, content)
    } else if (chatViewMode === 'room' && pendingAttachments.length === 0) {
      await sendRoomMessage(content, () => sendMessage(content))
    } else {
      await sendMessage(content)
    }
    setText('')
    setPendingSkills([])
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto'
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  const fileToAttachment = async (file: File): Promise<Attachment> => {
    const base: Attachment = {
      name: file.name,
      path: window.lunareclipse?.getPathForFile?.(file) ?? '',
      size: file.size,
      type: file.type
    }
    if (!file.type.startsWith('image/')) return base
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const r = new FileReader()
        r.onload = () => resolve(r.result as string)
        r.onerror = () => reject(r.error)
        r.readAsDataURL(file)
      })
      return { ...base, dataUrl }
    } catch {
      return base
    }
  }

  const MAX_ATTACHMENT_SIZE = 8 * 1024 * 1024 // 8MB

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    const files = Array.from(e.dataTransfer.files)
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_SIZE) {
        console.warn(`[drop] 文件 ${file.name} 超过 8MB 限制 (${(file.size / 1024 / 1024).toFixed(1)}MB)`)
        continue
      }
      addAttachment(await fileToAttachment(file))
    }
  }

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files) return
    const picked = Array.from(files)
    // 选择器路径（区别于拖拽/粘贴）：实体进 pendingAttachments，引用条展示在输入框上方区域
    for (const file of picked) {
      addAttachment(await fileToAttachment(file))
    }
    e.target.value = ''
  }

  const handlePaste = async (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items
    if (!items) return
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        e.preventDefault()
        const file = item.getAsFile()
        if (!file) continue
        if (file.size > MAX_ATTACHMENT_SIZE) {
          console.warn(`[paste] 图片超过 8MB 限制 (${(file.size / 1024 / 1024).toFixed(1)}MB)`)
          break
        }
        const att = await fileToAttachment(file)
        if (att.dataUrl) {
          const saved = await window.lunareclipse?.saveClipboardImage?.(att.dataUrl)
          if (saved?.ok && saved.path) {
            addAttachment({ ...att, path: saved.path })
          } else {
            console.error('[paste] 图片落盘失败:', saved?.error)
          }
        }
        break
      }
    }
  }

  const toggleWebSearch = () => {
    saveConfig({ ...config, webSearchEnabled: !config.webSearchEnabled })
  }

  const handleWorkflowAnswer = async () => {
    if (!workflowAskPrompt) return
    await answerWorkflowQuestion(workflowAskPrompt.workflowId, workflowAnswer.trim() || null)
    setWorkflowAnswer('')
  }

  const t = useT()

  return (
    <div className="border-t border-border-subtle bg-bg-surface px-6 py-3">
      <div className="mx-auto max-w-3xl">
        <StreamingTts enabled={ttsEnabled} supported={ttsSupported} />
        {workflowAskPrompt && (
          <div className="mb-2 rounded-card border border-accent/30 bg-accent/5 px-4 py-3">
            <div className="mb-1 text-caption text-accent">
              {t('chatui.memoryWorkflowId', { id: workflowAskPrompt.workflowId })}
            </div>
            <div className="mb-2 text-body text-fg-primary">{workflowAskPrompt.question}</div>
            {workflowAskPrompt.context && (
              <div className="mb-2 text-caption text-fg-muted">{workflowAskPrompt.context}</div>
            )}
            <div className="flex items-end gap-2">
              <textarea
                value={workflowAnswer}
                onChange={(e) => setWorkflowAnswer(e.target.value)}
                placeholder={t('input.answerPlaceholder')}
                rows={1}
                className="max-h-[100px] flex-1 resize-none rounded-btn border border-border bg-bg-elevated px-2 py-1 text-body text-fg-primary placeholder:text-fg-muted focus:outline-none"
              />
              <button
                onClick={handleWorkflowAnswer}
                className="flex h-8 shrink-0 items-center rounded-btn bg-accent px-3 text-caption text-accent-fg transition-all duration-150 hover:bg-accent/80 active:scale-95"
              >
                {t('input.answer')}
              </button>
            </div>
          </div>
        )}

        {/* 编辑模式指示器 */}
        {editingMessageId && (
          <div className="mb-2 flex items-center gap-2 rounded-full border border-accent/30 bg-accent/8 px-3 py-1.5">
            <Repeat size={11} className="text-accent" />
            <span className="text-caption text-accent">{t('mode.indicator')}</span>
            <button
              onClick={() => {
                setEditingMessageId(null)
                setText('')
              }}
              className="ml-auto flex h-5 w-5 items-center justify-center rounded-full text-fg-muted hover:bg-bg-muted hover:text-fg-secondary"
              title={t('input.cancelEdit')}
            >
              <X size={11} />
            </button>
          </div>
        )}

        {/* 计划模式激活提示条：只读探索中；点 × 直接退出（等同切回原模式） */}
        {planModeActive && (
          <div className="mb-2 flex items-center gap-2 rounded-full border border-accent/30 bg-accent/8 px-3 py-1.5">
            <ClipboardList size={11} className="text-accent" />
            <span className="text-caption text-accent">{t('mode.plan.banner')}</span>
            <button
              onClick={() => void setPlanModeActive(false)}
              className="ml-auto flex h-5 w-5 items-center justify-center rounded-full text-fg-muted hover:bg-bg-muted hover:text-fg-secondary"
              title={t('mode.plan.exit')}
            >
              <X size={11} />
            </button>
          </div>
        )}

        {/* 功能工具条：模式 + 网络搜索 + 工具配置 + 代码审查 + 权限绿通 —— 紧凑单行 */}
        <div className="relative mb-1.5 flex items-center gap-1">

          <ModeMenu />

          {/* 网络搜索 */}
          <button
            onClick={toggleWebSearch}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-btn transition-all duration-150 active:scale-95 ${
              config.webSearchEnabled
                ? 'text-accent ring-1 ring-accent/25'
                : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
            }`}
            title={config.webSearchEnabled ? t('input.webSearch.on') : t('input.webSearch.off')}
            aria-label={config.webSearchEnabled ? t('input.webSearch.on') : t('input.webSearch.off')}
          >
            <Globe size={13} />
          </button>

          {/* 工具配置 */}
          <div className="relative shrink-0">
            <button
              onClick={() => setToolConfigOpen((v) => !v)}
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-btn transition-all duration-150 active:scale-95 ${
                toolConfigOpen
                  ? 'bg-accent/15 text-accent'
                  : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
              }`}
              title={t('input.toolConfig')}
            >
              <Wrench size={13} />
            </button>
            {/* 工具配置浮层：绝对定位锚定工具图标正上方弹出（脱离文档流，不占位不顶起输入框） */}
            {toolConfigOpen && (
              <div
                ref={toolConfigRef}
                className="absolute bottom-full left-1/2 z-30 mb-1.5 w-[22rem] -translate-x-1/2 rounded-card border border-border bg-bg-elevated shadow-xl"
              >
                <ToolConfigPanel onClose={() => setToolConfigOpen(false)} />
              </div>
            )}
          </div>

          {/* 代码审查 */}
          <button
            onClick={() => toggleCodeReview(!codeReview)}
            disabled={!currentSessionId}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-btn transition-all duration-150 active:scale-95 disabled:opacity-30 ${
              codeReview
                ? 'bg-accent/15 text-accent'
                : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
            }`}
            title={codeReview ? t('input.codeReview.on') : t('input.codeReview.off')}
          >
            <Repeat size={13} />
          </button>

          {/* 视图切换：普通 ↔ 会话树。**房间不再是循环里的第三态**——入口收窄到模式菜单的「自主」
              （任务 §一.6 入口去重：同一个地方不要有两个语义不同的入口） */}
          <button
            onClick={() => setChatViewMode(nextViewModeForToggle(chatViewMode))}
            disabled={!currentSessionId}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-btn transition-all duration-150 active:scale-95 disabled:opacity-30 ${
              chatViewMode === 'tree'
                ? 'bg-accent/15 text-accent'
                : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
            }`}
            title={chatViewMode === 'tree' ? t('view.chat') : t('view.tree')}
          >
            {chatViewMode === 'tree' ? <MessageSquare size={13} /> : <MessageCircle size={13} />}
          </button>

          {/* 上下文计数 pill：独立组件自己订阅 token 相关字段，输入框不随流式重渲染 */}
          <TokenMeter />
        </div>

        {/* 组合框：输入栏内 chips（附件+技能，按添加顺序可移除）+ 输入框 + 语音 + 发送 —— 宽敞的输入空间 */}
        <div
          className="rounded-full border border-border bg-bg-elevated px-4 py-2"
          onDrop={handleDrop}
          onDragOver={(e) => e.preventDefault()}
        >
          {/* 引用区：技能 + 附件统一展示在输入框上方，输入框保持纯文字 */}
          {(pendingSkills.length > 0 || pendingAttachments.length > 0) && (
            <div className="mb-1.5 flex w-full flex-wrap items-center gap-1.5">
              {pendingSkills.map((s) => (
                <div
                  key={`skill-${s.label}`}
                  className="flex items-center gap-1.5 rounded-btn bg-bg-muted px-2 py-1 text-caption"
                >
                  <Sparkles size={10} className="shrink-0 text-accent" />
                  <span className="max-w-32 truncate">{s.label}</span>
                  <button
                    onClick={() => setPendingSkills((prev) => prev.filter((p) => p.label !== s.label))}
                    className="text-fg-muted hover:text-danger"
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
              {pendingAttachments.map((a, i) => (
                <div
                  key={`att-${i}`}
                  className="flex items-center gap-1.5 rounded-btn bg-bg-muted px-2 py-1 text-caption"
                >
                  {a.dataUrl && a.type.startsWith('image/') ? (
                    <img src={a.dataUrl} alt={a.name} className="h-8 w-8 rounded object-cover" />
                  ) : (
                    <Paperclip size={10} className="text-fg-muted" />
                  )}
                  <span className="max-w-32 truncate">{a.name}</span>
                  <button
                    onClick={() => removeAttachment(i)}
                    className="text-fg-muted hover:text-danger"
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-end gap-2">
          <div ref={moreRef} className="relative shrink-0">
            <button
              onClick={() => {
                setMoreOpen((v) => !v)
                if (!moreOpen) setSkillPickOpen(false)
              }}
              className={`flex h-8 w-8 items-center justify-center rounded-btn transition-all duration-150 active:scale-95 ${
                moreOpen ? 'bg-accent/20 text-accent' : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
              }`}
              title={t('input.more')}
            >
              <Plus size={16} />
            </button>
            {moreOpen && (
              <div className="absolute bottom-full left-0 z-40 mb-2 w-64 overflow-hidden rounded-btn border border-border bg-bg-elevated py-1 shadow-xl">
                {!skillPickOpen ? (
                  <>
                    <button
                      onClick={() => {
                        closeMore()
                        fileInputRef.current?.click()
                      }}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-caption text-fg-secondary transition-colors hover:bg-bg-muted"
                    >
                      <Paperclip size={13} className="text-fg-muted" />
                      <span>{t('input.menu.upload')}</span>
                    </button>
                    <button
                      onClick={() => {
                        setSkillPickOpen(true)
                        void useSkillStore.getState().refresh()
                      }}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-caption text-fg-secondary transition-colors hover:bg-bg-muted"
                    >
                      <Sparkles size={13} className="text-fg-muted" />
                      <span>{t('input.menu.invokeSkill')}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <div className="flex items-center gap-1 border-b border-border-subtle px-2 py-1.5">
                      <button
                        onClick={() => setSkillPickOpen(false)}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-btn text-fg-muted transition-colors hover:bg-bg-muted hover:text-fg-secondary"
                        title={t('input.invokeSkill.back')}
                      >
                        <ArrowLeft size={13} />
                      </button>
                      <span className="flex-1 truncate text-caption font-medium text-fg-primary">
                        {t('input.invokeSkill.title')}
                      </span>
                      <span className="shrink-0 text-[10px] text-fg-muted">
                        {t('chatui.skillCount', { n: skillGroups.userSkills.length + skillGroups.orderedDomains.reduce((n, [, l]) => n + l.length, 0) })}
                      </span>
                    </div>
                    <div className="max-h-72 overflow-y-auto">
                      {skillGroups.userSkills.length === 0 && skillGroups.orderedDomains.length === 0 && (
                        <div className="px-3 py-4 text-center text-caption text-fg-muted">
                          {t('input.invokeSkill.empty')}
                        </div>
                      )}
                      {skillGroups.userSkills.length > 0 && (
                        <div className="py-1">
                          <div className="px-3 pb-1 pt-1.5 text-[10px] font-medium uppercase tracking-wider text-fg-muted">
                            {t('input.invokeSkill.user')}
                          </div>
                          {skillGroups.userSkills.map((s) => (
                            <button
                              key={s.name}
                              onClick={() => invokeSkill([s.name])}
                              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-caption text-fg-secondary transition-colors hover:bg-bg-muted"
                            >
                              <Shield size={11} className="shrink-0 text-fg-muted" />
                              <span className="min-w-0 flex-1 truncate">{s.name}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {skillGroups.orderedDomains.map(([domain, list]) => (
                        <div key={domain} className="py-1">
                          <div className="px-3 pb-1 pt-1.5 text-[10px] font-medium uppercase tracking-wider text-fg-muted">
                            {t('input.invokeSkill.domain')} · {domain === '__ungrouped__' ? t('chatui.ungrouped') : domain}{t('chatui.countInParens', { n: list.length })}
                          </div>
                          <button
                            onClick={() => invokeSkill(list.map((s) => s.name), domain)}
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-caption text-accent transition-colors hover:bg-bg-muted"
                          >
                            <Folder size={11} className="shrink-0" />
                            <span className="min-w-0 flex-1 truncate">{t('input.invokeSkill.domainAll')}</span>
                            <ChevronRight
                              size={11}
                              className={`shrink-0 transition-transform ${expandedDomain === domain ? 'rotate-90' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                setExpandedDomain(expandedDomain === domain ? null : domain)
                              }}
                            />
                            <span className="sr-only">{t('input.invokeSkill.expand')}</span>
                          </button>
                          {expandedDomain === domain &&
                            list.map((s) => (
                              <button
                                key={s.name}
                                onClick={() => invokeSkill([s.name])}
                                className="flex w-full items-center gap-2 py-1.5 pl-7 pr-3 text-left text-caption text-fg-secondary transition-colors hover:bg-bg-muted"
                              >
                                <span className="min-w-0 flex-1 truncate">{s.name}</span>
                                <span className="shrink-0 text-fg-muted">{t('input.invokeSkill.invoke')}</span>
                              </button>
                            ))}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={handleFileSelect}
            className="hidden"
          />
          <textarea
            ref={textareaRef}
            id="chat-input-area"
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              autoResize()
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={t('input.placeholder')}
            rows={1}
            className="max-h-[100px] min-h-[40px] flex-1 resize-none overflow-y-auto bg-transparent py-2 leading-relaxed text-body text-fg-primary placeholder:text-fg-muted focus:outline-none"
            style={{ caret: 'text' }}
          />
          {/* 语音工具 */}
          <div className="flex shrink-0 items-center gap-1">
            {asrSupported && (
              <button
                onClick={toggleASR}
                className={`flex h-8 w-8 items-center justify-center rounded-btn transition-all duration-150 active:scale-95 ${
                  asrActive ? 'bg-accent/20 text-accent' : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
                }`}
                title={asrActive ? t('input.asr.stop') : t('input.asr.start')}
                aria-label={asrActive ? t('input.asr.stop') : t('input.asr.start')}
              >
                {asrActive ? <Mic size={14} /> : <MicOff size={14} />}
              </button>
            )}
            {ttsSupported && (
              <button
                onClick={() => setTtsEnabled((v) => !v)}
                className={`flex h-8 w-8 items-center justify-center rounded-btn transition-all duration-150 active:scale-95 ${
                  ttsEnabled ? 'bg-accent/20 text-accent' : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
                }`}
                title={ttsEnabled ? t('input.tts.on') : t('input.tts.off')}
              >
                {ttsEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
              </button>
            )}
          </div>
          {bgStatus && bgStatus.total > 0 && (
            <div className="flex h-8 shrink-0 items-center gap-1.5 rounded-btn border border-warning/40 bg-warning/10 px-2 text-caption text-warning">
              <span title={t('input.bgStatusTitle', { managed: bgStatus.managed, subAgents: bgStatus.subAgents })}>
                {t('input.bgStatus', { managed: bgStatus.managed, subAgents: bgStatus.subAgents })}
              </span>
              <button
                onClick={stopAll}
                className="rounded-btn bg-danger/15 px-2 py-0.5 text-danger transition-colors hover:bg-danger/25"
                title={t('input.stopAllTitle')}
              >
                {t('input.stopAll')}
              </button>
            </div>
          )}
          {isStreaming ? (
            <>
              <button
                onClick={abortStream}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-btn bg-danger/15 px-3 text-caption text-danger transition-all duration-150 hover:bg-danger/25 active:scale-95"
                title={t('input.abort')}
              >
                <Square size={12} />
                <span>{t('input.stop')}</span>
              </button>
              <button
                onClick={handleSend}
                disabled={!text.trim() && pendingAttachments.length === 0}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-btn bg-accent px-3 text-caption text-accent-fg transition-all duration-150 hover:bg-accent/80 active:scale-95 disabled:opacity-30"
                title={t('input.interruptTitle')}
              >
                <Send size={12} />
                <span>{t('input.interrupt')}</span>
              </button>
            </>
          ) : (
            <button
              onClick={handleSend}
              disabled={!text.trim() && pendingAttachments.length === 0}
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-btn bg-accent px-3 text-caption text-accent-fg transition-all duration-150 hover:bg-accent/80 active:scale-95 disabled:opacity-30"
              title={t('input.sendTitle')}
            >
              <Send size={12} />
              <span>{t('input.send')}</span>
            </button>
          )}
        </div>
        </div>
      </div>
    </div>
  )
}
