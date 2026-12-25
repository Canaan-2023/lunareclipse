/**
 * 为什么存在：未登录时的进场入口需要承载账号列表、登录/注册切换与无边框窗口控制，
 * 独立于已登录界面的所有面板。
 * 作用：渲染登录界面——账号列表选择、登录/注册表单切换、
 * 新账号注册（用户名/密码）与窗口最小化/最大化/关闭控制。
 */
import { useState, useEffect } from 'react'
import { useAppStore } from '../../stores/appStore'
import { useT } from '../../i18n/useT'
import { ArrowLeft, Plus, Minus, Square, Copy, X } from 'lucide-react'
import brandIconUrl from '../../../assets/brand/lunar-eclipse-mark.png'
import chibiUrl from '../../../assets/brand/lunar-eclipse-chibi.png'

type Mode = 'list' | 'login' | 'register'

interface UserItem {
  UID: number
  用户名: string
  创建时间: string
}

export function LoginScreen() {
  const t = useT()
  const [mode, setMode] = useState<Mode>('list')
  const [users, setUsers] = useState<UserItem[]>([])
  const [selectedUser, setSelectedUser] = useState<UserItem | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 窗口最大化状态（右上角三键）
  const [maximized, setMaximized] = useState(false)

  // 登录窗口无系统边框（frame:false），右上角补齐最小化/最大化/关闭
  useEffect(() => {
    window.lunareclipse.getWindowMaximized().then(setMaximized)
    const unsubscribe = window.lunareclipse.onWindowStateChange(setMaximized)
    return () => {
      unsubscribe()
    }
  }, [])

  // 注册模型：填主系统接入链接 = 注册为分系统；留空 = 注册主系统账号（本机成为主系统）
  const [deviceId, setDeviceId] = useState('')

  const login = useAppStore((s) => s.login)
  const register = useAppStore((s) => s.register)

  // 加载用户列表 + 当前实例角色
  useEffect(() => {
    const load = async () => {
      try {
        const list = await window.lunareclipse.authListUsers()
        setUsers(list)
        if (list.length === 0) {
          // 没有用户，直接进入注册模式
          setMode('register')
        }
      } catch (err) {
        console.error('[LoginScreen] 加载用户列表失败:', err)
        setMode('login')
      }
      try {
        // 0.56：本机账号即设备身份，不再展示主/分系统角色
        const d = await window.lunareclipse.lanGetDevice?.()
        if (d?.ok) setDeviceId(d.deviceId)
      } catch (err) {
        console.error('[LoginScreen] 读取设备身份失败:', err)
      }
    }
    load()
  }, [])

  const switchMode = (next: Mode) => {
    if (next === mode) return
    setMode(next)
    setError(null)
    setPassword('')
  }

  // 点击用户头像 → 进入密码输入
  const selectUser = (u: UserItem) => {
    setSelectedUser(u)
    setUsername(u.用户名)
    setPassword('')
    setError(null)
    setMode('login')
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy || !username.trim() || !password) return
    if (mode === 'login') {
      setError(null)
      setBusy(true)
      try {
        await login(username.trim(), password)
        setBusy(false)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        setBusy(false)
      }
      return
    }
    // 0.56：注册只创建本机账号（无主从，不再需要接入链接）
    setError(null)
    setBusy(true)
    try {
      await register(username.trim(), password, 'createMaster')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const canSubmit =
    mode === 'login' ? !!username.trim() && !!password : !!username.trim() && !!password

  const submitLabel =
    mode === 'login'
      ? t('authui.action.login')
      : t('authui.action.createLocalAccount')

  return (
    <div className="relative flex h-screen w-screen items-center justify-center overflow-hidden bg-bg-base paper-texture">
      {/* 顶部透明拖拽条：frame:false 窗口需自绘拖拽区域，三键所在行亦可拖动窗口 */}
      <div
        className="absolute inset-x-0 top-0 z-10 h-9"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      />
      {/* 窗口控制三键：登录界面无系统边框，右上角需自绘最小化/最大化/关闭 */}
      <div
        className="absolute right-3 top-3 z-20 flex items-center gap-1"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <button
          onClick={() => window.lunareclipse.windowMinimize()}
          className="flex h-7 w-7 items-center justify-center rounded-btn text-fg-muted transition-colors hover:bg-bg-muted hover:text-fg-primary"
          title={t('authui.window.minimize')}
          aria-label={t('authui.window.minimize')}
        >
          <Minus size={14} />
        </button>
        <button
          onClick={() => window.lunareclipse.windowMaximize()}
          className="flex h-7 w-7 items-center justify-center rounded-btn text-fg-muted transition-colors hover:bg-bg-muted hover:text-fg-primary"
          title={maximized ? t('authui.window.restore') : t('authui.window.maximize')}
          aria-label={maximized ? t('authui.window.restore') : t('authui.window.maximize')}
        >
          {maximized ? <Copy size={12} /> : <Square size={12} />}
        </button>
        <button
          onClick={() => window.lunareclipse.windowClose()}
          className="flex h-7 w-7 items-center justify-center rounded-btn text-fg-muted transition-colors hover:bg-danger/80 hover:text-white"
          title={t('authui.window.close')}
          aria-label={t('authui.window.close')}
        >
          <X size={14} />
        </button>
      </div>
      <div
        className="auth-glow pointer-events-none absolute h-[480px] w-[480px] rounded-full blur-3xl"
        style={{ background: 'radial-gradient(circle, var(--color-accent-glow) 0%, transparent 70%)' }}
      />

      <div className="relative z-10 w-[380px] rounded-card border border-border-subtle bg-bg-surface/95 p-7 shadow-2xl backdrop-blur-sm">
        <div className="auth-enter-1 mb-2 flex items-center gap-2">
          <img src={brandIconUrl} alt="" className="h-4 w-4 rounded-full" />
          <span className="text-[10px] uppercase tracking-[0.3em] text-fg-muted">LunarEclipse</span>
          {deviceId && (
            <span className="ml-auto rounded-full border border-border-subtle px-2 py-0.5 font-mono text-[10px] text-fg-muted">
              {deviceId.slice(0, 8)}
            </span>
          )}
        </div>

        <div className="auth-enter-2 mb-1 flex items-center gap-2.5">
          <img
            src={chibiUrl}
            alt=""
            className="h-11 w-11 shrink-0 rounded-full border border-accent/25 object-cover"
          />
          <div className="text-heading font-medium text-fg-primary">月蚀</div>
        </div>

        <div className="auth-enter-2 mb-6 overflow-hidden">
          <div className="text-xs text-fg-muted">
            {mode === 'list'
              ? t('authui.mode.chooseAccount')
              : mode === 'login'
                ? (selectedUser ? t('authui.mode.welcomeBack', { name: selectedUser.用户名 }) : t('authui.mode.loginToContinue'))
                : t('authui.mode.registerNew')}
          </div>
          <div className="auth-line mt-3 h-px bg-gradient-to-r from-accent/60 via-border to-transparent" />
        </div>

        {/* 用户列表模式 */}
        {mode === 'list' && (
          <div className="space-y-2">
            {users.length === 0 ? (
              <div className="py-6 text-center text-xs text-fg-muted">{t('authui.loading')}</div>
            ) : (
              users.map((u) => (
                <button
                  key={u.UID}
                  onClick={() => selectUser(u)}
                  className="auth-enter-3 group flex w-full items-center gap-3 rounded-btn border border-border-subtle bg-bg-base/40 px-3 py-2.5 text-left transition-all duration-200 hover:border-accent/40 hover:bg-bg-base"
                >
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent/15 text-sm font-medium text-accent">
                    {u.用户名.charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-fg-primary">{u.用户名}</div>
                    <div className="truncate text-[10px] text-fg-muted">
                      {t('authui.createdAt', { date: new Date(u.创建时间).toLocaleDateString('zh-CN') })}
                    </div>
                  </div>
                </button>
              ))
            )}

            <button
              onClick={() => switchMode('register')}
              className="auth-enter-4 mt-3 flex w-full items-center justify-center gap-1.5 rounded-btn border border-dashed border-border-subtle px-3 py-2 text-xs text-fg-muted transition-all duration-200 hover:border-accent/40 hover:text-accent"
            >
              <Plus size={12} />
              {t('authui.mode.registerNew')}
            </button>

            <button
              onClick={() => switchMode('login')}
              className="mt-1 w-full text-center text-[11px] text-fg-muted/70 transition-opacity hover:opacity-80"
            >
              {t('authui.useOtherUser')}
            </button>
          </div>
        )}

        {/* 登录/注册表单 */}
        {(mode === 'login' || mode === 'register') && (
          <form onSubmit={handleSubmit} className="space-y-3">
            {/* 返回用户列表的按钮（仅在有用户列表且当前是登录模式时显示） */}
            {mode === 'login' && users.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  switchMode('list')
                  setSelectedUser(null)
                  setUsername('')
                }}
                className="flex items-center gap-1 text-[11px] text-fg-muted transition-opacity hover:opacity-80"
              >
                <ArrowLeft size={11} />
                {t('authui.backToList')}
              </button>
            )}

            <div className="auth-enter-3">
              <label className="mb-1.5 block text-[10px] uppercase tracking-wider text-fg-muted">
                {t('authui.username')}
              </label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoFocus
                disabled={!!selectedUser && mode === 'login'}
                autoComplete="username"
                className="w-full rounded-btn border border-border-subtle bg-bg-base/60 px-3 py-2 text-sm text-fg-primary placeholder:text-fg-muted/60 transition-all duration-200 focus:border-accent focus:bg-bg-base focus:outline-none focus:ring-1 focus:ring-accent/30 disabled:opacity-60"
                placeholder={t('authui.usernamePlaceholder')}
              />
            </div>

            <div className="auth-enter-4">
              <label className="mb-1.5 block text-[10px] uppercase tracking-wider text-fg-muted">
                {t('authui.password')}
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus={!!selectedUser}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                className="w-full rounded-btn border border-border-subtle bg-bg-base/60 px-3 py-2 text-sm text-fg-primary placeholder:text-fg-muted/60 transition-all duration-200 focus:border-accent focus:bg-bg-base focus:outline-none focus:ring-1 focus:ring-accent/30"
                placeholder={t('authui.passwordPlaceholder')}
              />
            </div>

            {error && (
              <div className="auth-enter-5 rounded-btn border border-danger/20 bg-danger/5 px-3 py-2 text-xs text-danger">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={busy || !canSubmit}
              className="auth-enter-5 group relative w-full overflow-hidden rounded-btn bg-accent px-3 py-2 text-sm font-medium text-accent-fg transition-all duration-200 hover:shadow-lg hover:shadow-accent/20 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:shadow-none"
            >
              <span className="relative z-10">
                {busy ? (
                  <span className="flex items-center justify-center gap-2">
                    <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                    {t('authui.processing')}
                  </span>
                ) : (
                  submitLabel
                )}
              </span>
            </button>
          </form>
        )}

        {/* 底部切换 */}
        <div className="auth-enter-5 mt-5 text-center text-xs text-fg-muted">
          {mode === 'login' ? (
            <span>
              {t('authui.noAccount')}
              <button
                onClick={() => switchMode('register')}
                className="ml-1 text-accent transition-opacity hover:opacity-80"
              >
                {t('authui.register')}
              </button>
            </span>
          ) : mode === 'register' ? (
            <span>
              {t('authui.haveAccount')}
              <button
                onClick={() => {
                  switchMode('login')
                  setSelectedUser(null)
                  setUsername('')
                }}
                className="ml-1 text-accent transition-opacity hover:opacity-80"
              >
                {t('authui.login')}
              </button>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/** 从接入链接提取探测用 baseUrl；格式不符或非 http/https 返回 null */
