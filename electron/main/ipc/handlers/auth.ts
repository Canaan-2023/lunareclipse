/**
 * 认证 IPC：账号注册/登录与用户态管理的通道；用户名/密码按长度与
 * 类型严格校验后交给 multi-instance 的 authService（含主/伴生实例
 * 注册意图）处理，是登录态与多用户隔离的前端入口。
 */
import type { ipcMain as ipcMainType } from 'electron'
import { DEFAULT_AI_ID } from '@shared/types'
import type { BaseDataPaths } from '../../models/paths'
import type { UserStore } from '../../models/user-store'
import type { SessionStore } from '../../api/session-store'
import { safeHandle } from './safe-handle'
import { resolveScopePaths } from '../../models/paths'
import { purgeUserWorkspace } from '../../services/user-workspace-purge'
import { getAuthService } from '../../multi-instance/auth/registry'
import type { RegisterIntent } from '../../multi-instance/types'
import { getRoomLoopSupervisor } from '../../room/loop-supervisor'

const USERNAME_MIN_LENGTH = 1
const USERNAME_MAX_LENGTH = 50
const PASSWORD_MIN_LENGTH = 1
const PASSWORD_MAX_LENGTH = 200

function validateUsername(value: unknown): string | null {
  if (typeof value !== 'string') return '用户名必须为字符串'
  if (value.length < USERNAME_MIN_LENGTH) return `用户名不能为空`
  if (value.length > USERNAME_MAX_LENGTH) return `用户名不能超过 ${USERNAME_MAX_LENGTH} 字符`
  return null
}

function validatePassword(value: unknown): string | null {
  if (typeof value !== 'string') return '密码必须为字符串'
  if (value.length < PASSWORD_MIN_LENGTH) return '密码不能为空'
  if (value.length > PASSWORD_MAX_LENGTH) return `密码不能超过 ${PASSWORD_MAX_LENGTH} 字符`
  return null
}

function validateUid(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return 'uid 必须为整数'
  if (value <= 0) return 'uid 必须为正整数'
  return null
}

function normalizeIntent(value: unknown): RegisterIntent {
  if (value === 'createMaster' || value === 'joinSatellite') return value
  return 'local'
}

/**
 * 登录态收尾的逐步执行器：**每一步独立兜底**，返回失败摘要而不是抛出。
 *
 * 为什么需要：登出/切换账号是「必须离开当前账号」的操作。渲染层 await 到 reject
 * 就会停在已登录界面不动（用户报的「点退出退不出去」即此形态）；某一步（停房间循环、
 * 切会话目录）失败也不该吞掉「已清登录态」这个事实。
 */
async function runTeardownSteps(
  label: string,
  steps: Array<[string, () => unknown | Promise<unknown>]>
): Promise<string[]> {
  const problems: string[] = []
  for (const [name, fn] of steps) {
    try {
      await fn()
    } catch (err) {
      problems.push(`${name}: ${(err as Error)?.message ?? String(err)}`)
      console.error(`[${label}] ${name} 失败:`, err)
    }
  }
  return problems
}

export function registerAuthHandlers(
  ipc: typeof ipcMainType,
  getUserStore: () => UserStore | null,
  getSessionStore?: () => SessionStore | null,
  getDataPaths?: () => BaseDataPaths | null,
  onAuthSuccess?: () => void
): void {
  /** 登录/切换用户后：SessionStore 切到该用户目录（看到退前状态），并确保用户目录骨架存在 */
  const switchSessionToUser = async (uid: number): Promise<void> => {
    const sessionStore = getSessionStore?.()
    const dataPaths = getDataPaths?.()
    if (!sessionStore || !dataPaths) return
    const scoped = resolveScopePaths(dataPaths, { uid, aiId: DEFAULT_AI_ID })
    await sessionStore.switchUser(scoped.sessions)
  }

  /**
   * 认证入口统一走多实例门面注入的 AuthService（standalone/master=本机、satellite=主系统 API）。
   * 未注入（测试/降级）回退为直接操作 UserStore 的现状行为。
   */
  safeHandle(
    ipc, 'auth:login',
    async (_event, username: unknown, password: unknown) => {
      const usernameErr = validateUsername(username)
      if (usernameErr) return { ok: false, error: usernameErr }
      const passwordErr = validatePassword(password)
      if (passwordErr) return { ok: false, error: passwordErr }
      const auth = getAuthService()
      if (auth) {
        const result = await auth.login(username as string, password as string)
        if (result.ok && result.user) {
          // 登录/切换账号：旧账号的房间循环一律停掉（避免旧 uid 的 runtime 继续跑）
          getRoomLoopSupervisor()?.stopAll()
          await switchSessionToUser(result.user.UID)
          onAuthSuccess?.()
        }
        return result
      }
      const userStore = getUserStore()
      if (!userStore) return { ok: false, error: 'userStore not ready' }
      const result = userStore.login(username as string, password as string)
      if (result.ok && result.user) {
        getRoomLoopSupervisor()?.stopAll()
        await switchSessionToUser(result.user.UID)
        // 与 AuthService 分支一致：登录成功必须触发成功回调（后续装配依赖它）
        onAuthSuccess?.()
      }
      return result
    },
    { ok: false, error: '登录失败，请查看日志' }
  )

  safeHandle(
    ipc, 'auth:register',
    async (_event, username: unknown, password: unknown, intent: unknown) => {
      const usernameErr = validateUsername(username)
      if (usernameErr) return { ok: false, error: usernameErr }
      const passwordErr = validatePassword(password)
      if (passwordErr) return { ok: false, error: passwordErr }
      const auth = getAuthService()
      if (auth) {
        const result = await auth.register(username as string, password as string, normalizeIntent(intent))
        if (result.ok && result.user) {
          await switchSessionToUser(result.user.UID)
          onAuthSuccess?.()
        }
        return result
      }
      const userStore = getUserStore()
      if (!userStore) return { ok: false, error: 'userStore not ready' }
      const result = userStore.register(username as string, password as string)
      if (result.ok && result.user) {
        await switchSessionToUser(result.user.UID)
        // 与 AuthService 分支一致：注册成功同样触发成功回调
        onAuthSuccess?.()
      }
      return result
    },
    { ok: false, error: '注册失败，请查看日志' }
  )

  safeHandle(
    ipc, 'auth:getCurrentUser',
    () => {
      const auth = getAuthService()
      if (auth) return auth.getCurrentUser()
      const userStore = getUserStore()
      if (!userStore) return null
      return userStore.getCurrentUser()
    },
    null
  )

  // 清理当前登录账号的本机工作域（注销询问确认后调用，仅清数据不动账号记录）
  safeHandle(
    ipc, 'auth:purgeWorkspace',
    async () => {
      const dataPaths = getDataPaths?.()
      if (!dataPaths) return { ok: false, error: '数据目录未就绪' }
      const auth = getAuthService()
      const current = auth ? auth.getCurrentUser() : getUserStore()?.getCurrentUser()
      if (!current) return { ok: false, error: '未登录' }
      const result = purgeUserWorkspace(dataPaths.root, current.UID)
      // 清理后切回全局会话目录（前端随后自会刷新登录态）；
      // 等待在飞写盘完成，避免被清用户残留的异步写盘把数据写回已删目录
      await getSessionStore?.()?.switchUser(dataPaths.sessions)
      return {
        ok: true,
        removedDirs: result.removedDirs.length,
        removedFiles: result.removedFiles.length,
        // 被占用/权限不足的项：清理已尽可能完成，但必须让用户知道有残留（可重启后再清一次）
        failed: result.failed.length,
        ...(result.failed.length > 0
          ? { error: `${result.failed.length} 项未能删除（文件被占用或权限不足），重启月蚀后可再试：${result.failed[0].path}` }
          : {})
      }
    },
    { ok: false, error: '清理失败，请查看日志' }
  )

  safeHandle(
    ipc, 'auth:logout',
    async () => {
      // 顺序即语义：先清登录态（必须必达），再停房间循环、切会话目录；
      // 任一步失败只上报不抛——渲染层不能被 reject 卡在已登录界面。
      const problems = await runTeardownSteps('auth:logout', [
        ['清登录态', () => {
          const auth = getAuthService()
          if (auth) {
            auth.logout()
          } else {
            getUserStore()?.logout()
          }
        }],
        // 登出 = 该用户的房间全部失去归属：先停循环再切会话目录（否则旧 uid 的 runtime 仍 running）
        ['停房间循环', () => getRoomLoopSupervisor()?.stopAll()],
        // 分层：登出后切回全局会话目录（前端会清空会话列表）
        ['切会话目录', async () => {
          const sessionStore = getSessionStore?.()
          const dataPaths = getDataPaths?.()
          if (sessionStore && dataPaths) {
            await sessionStore.switchUser(dataPaths.sessions)
          }
        }]
      ])
      if (problems.length > 0) {
        return { ok: false, error: `登录态已清除，收尾未全部完成（${problems.join('；')}）` }
      }
      return { ok: true }
    },
    { ok: false }
  )

  // 切换账号：回到登录页但保留「上次登录」记忆。必须落到主进程——
  // 只清渲染层状态会让主进程继续持着旧账号登录态（重启直接回旧账号，purge/注销按旧 uid 执行）
  safeHandle(
    ipc, 'auth:switchUser',
    async () => {
      // 与 logout 同一兜底：清登录态优先且必达，后续收尾失败只上报不 reject
      const problems = await runTeardownSteps('auth:switchUser', [
        ['清登录态', () => {
          const auth = getAuthService()
          if (auth) auth.switchUser()
          else getUserStore()?.setCurrentUser(null)
        }],
        // 与 logout 一致：旧 uid 的房间循环必须停掉，否则其 runtime 仍在跑
        ['停房间循环', () => getRoomLoopSupervisor()?.stopAll()],
        ['切会话目录', async () => {
          const sessionStore = getSessionStore?.()
          const dataPaths = getDataPaths?.()
          if (sessionStore && dataPaths) {
            await sessionStore.switchUser(dataPaths.sessions)
          }
        }]
      ])
      if (problems.length > 0) {
        return { ok: false, error: `登录态已清除，收尾未全部完成（${problems.join('；')}）` }
      }
      return { ok: true }
    },
    { ok: false }
  )

  // 注销账号：master/standalone 删除账号记录但保留记忆数据；satellite 不持账号、拒绝并提供指引
  safeHandle(
    ipc, 'auth:deleteAccount',
    (_event, uid: unknown) => {
      const auth = getAuthService()
      const current = auth ? auth.getCurrentUser() : getUserStore()?.getCurrentUser()
      if (!current) return { ok: false, error: '请先登录后再注销账号' }
      const uidErr = validateUid(uid)
      if (uidErr) return { ok: false, error: uidErr }
      // 只允许注销**当前登录账号**：否则任何已登录用户都能删掉本机其他账号记录
      if ((uid as number) !== current.UID) return { ok: false, error: '只能注销当前登录的账号' }
      if (auth) return auth.deleteUser(uid as number)
      const userStore = getUserStore()
      if (!userStore) return { ok: false, error: 'userStore not ready' }
      return userStore.deleteUser(uid as number)
    },
    { ok: false, error: '注销失败，请查看日志' }
  )

  // 改密码：只作用于**当前登录账号**（uid 不从前端取，避免改到别人）。
  // 旧密码必须正确——仅凭登录态就能改密，等于任何拿到已登录窗口的人都能把密码改走。
  safeHandle(
    ipc, 'auth:changePassword',
    (_event, oldPassword: unknown, newPassword: unknown) => {
      const oldErr = validatePassword(oldPassword)
      if (oldErr) return { ok: false, error: '请输入原密码' }
      const nextErr = validatePassword(newPassword)
      if (nextErr) return { ok: false, error: nextErr }
      const auth = getAuthService()
      const current = auth ? auth.getCurrentUser() : getUserStore()?.getCurrentUser()
      if (!current) return { ok: false, error: '请先登录后再修改密码' }
      if (auth) return auth.changePassword(current.UID, oldPassword as string, newPassword as string)
      const userStore = getUserStore()
      if (!userStore) return { ok: false, error: 'userStore not ready' }
      return userStore.changePassword(current.UID, oldPassword as string, newPassword as string)
    },
    { ok: false, error: '修改密码失败，请查看日志' }
  )

  // 返回所有用户列表（不含密码），用于前端切换用户
  safeHandle<unknown[]>(
    ipc, 'auth:listUsers',
    () => {
      const auth = getAuthService()
      if (auth) return auth.listUsers()
      const userStore = getUserStore()
      if (!userStore) return []
      return userStore.listUsers()
    },
    []
  )
}