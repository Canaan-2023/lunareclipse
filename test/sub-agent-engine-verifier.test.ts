/**
 * sub-agent-engine ApprovalManager 审批裁决单元测试
 * 覆盖：ApprovalManager.resolveByPolicy 策略裁决语义（allow/deny/ask fail-closed/ask create 复用）。
 */
import { describe, it, expect } from 'vitest'
import { ApprovalManager } from '../electron/main/tools/sub-agent-engine/engine'

describe('ApprovalManager.resolveByPolicy', () => {
  it('默认 ask 策略在自动化通道 fail-closed 拒绝', () => {
    const am = new ApprovalManager()
    am.defaultPolicy = 'ask'
    const v = am.resolveByPolicy('a1', 'agent1', 'run_command', { command: 'x' })
    expect(v.status).toBe('denied')
    expect(v.reason).toBe('ask_unavailable_fail_closed')
  })

  it('allow 策略自动放行并记 auto_approved', () => {
    const am = new ApprovalManager()
    am.setToolPolicy('run_command', 'allow')
    const v = am.resolveByPolicy('a1', 'agent1', 'run_command', { command: 'nmap -sV h' })
    expect(v.status).toBe('approved')
    expect(v.reason).toBe('auto_approved')
  })

  it('deny 策略自动拒绝', () => {
    const am = new ApprovalManager()
    am.setToolPolicy('run_command', 'deny')
    const v = am.resolveByPolicy('a1', 'agent1', 'run_command', {})
    expect(v.status).toBe('denied')
  })

  it('ask + create 建 pending 且同 agent 同工具复用，父级可 decide', () => {
    const am = new ApprovalManager()
    am.setToolPolicy('run_command', 'ask')
    const v1 = am.resolveByPolicy('a1', 'agent1', 'run_command', {}, { askMode: 'create' })
    expect(v1.status).toBe('pending')
    expect(v1.reqId).toBeTruthy()
    const v2 = am.resolveByPolicy('a1', 'agent1', 'run_command', {}, { askMode: 'create' })
    expect(v2.reqId).toBe(v1.reqId)
    expect(am.decide(v1.reqId!, true)).toBe(true)
    expect(am.get(v1.reqId!)?.status).toBe('approved')
  })
})
