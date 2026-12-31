/**
 * 为什么存在：账号管理是登录态内的高风险面——改密码、清空工作域、注销账号都会动到本机
 * 账号凭据、工作域数据或账号记录，必须集中成"危险区"并就地二次确认，与普通设置隔离防误触。
 * 作用：渲染账号管理区域——当前账号资料、改密码（旧密码校验）、清空本机工作域、
 * 注销确认流程（可选同时清空本机工作域；默认保留记忆数据、解放用户名、UID 不回收）。
 * 约束：数据清理的唯一入口在这里（登出/切换账号一律不询问、不清理）。
 */
import { useState } from 'react'
import { UserX, AlertTriangle, Trash2, KeyRound, FolderX } from 'lucide-react'
import { useAppStore } from '../../../stores/appStore'
import { useT } from '../../../i18n/useT'

/**
 * 账号管理区域：
 * - 改密码 = 校验原密码后重哈希（只动 users.json 的哈希与盐）
 * - 清空工作域 = 删掉该 uid 在本机的记忆/会话/技能/配置/备份，账号与密码保留（不可恢复）
 * - 注销账号 = 删除 users.json 中的账号记录（用户名 + 密码哈希）
 *   · 默认保留所有记忆数据（raw_memory / memory / NNG / cache / 记忆工作流数据目录均不动）
 *   · 可选「同时清空本机工作域」，避免删完账号留下一堆孤儿数据
 * - 解放用户名，可被重新注册；UID 不回收（next_uid 保持递增），避免新旧数据混乱
 */
export function AccountManagementSection() {
  const t = useT()
  const currentUser = useAppStore((s) => s.currentUser)
  const deleteAccount = useAppStore((s) => s.deleteAccount)
  const changePassword = useAppStore((s) => s.changePassword)
  const closeSettings = useAppStore((s) => s.closeSettings)
  const loadSessions = useAppStore((s) => s.loadSessions)
  const [confirming, setConfirming] = useState(false)
  const [purgeWorkspace, setPurgeWorkspace] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // ===== 清空本机工作域（登出不再询问，清理只在这里做） =====
  const [purgeConfirming, setPurgeConfirming] = useState(false)
  const [purgeBusy, setPurgeBusy] = useState(false)
  const [purgeError, setPurgeError] = useState<string | null>(null)
  const [purged, setPurged] = useState<{ dirs: number; files: number } | null>(null)

  // ===== 改密码 =====
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [pwBusy, setPwBusy] = useState(false)
  const [pwError, setPwError] = useState<string | null>(null)
  const [pwDone, setPwDone] = useState(false)

  if (!currentUser) return null

  const handleDelete = async () => {
    setError(null)
    setBusy(true)
    try {
      await deleteAccount(purgeWorkspace)
      setConfirming(false)
      closeSettings()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /** 提交改密码：两次输入一致 + 原密码非空先在前端挡一次（真正的校验在主进程） */
  const handleChangePassword = async () => {
    setPwError(null)
    setPwDone(false)
    if (!oldPassword) {
      setPwError(t('settings.oldPasswordRequired'))
      return
    }
    if (newPassword !== confirmPassword) {
      setPwError(t('settings.passwordMismatch'))
      return
    }
    setPwBusy(true)
    try {
      const res = await changePassword(oldPassword, newPassword)
      if (!res.ok) {
        setPwError(res.error || t('settings.passwordChangeFail'))
        return
      }
      setPwDone(true)
      setOldPassword('')
      setNewPassword('')
      setConfirmPassword('')
    } finally {
      setPwBusy(false)
    }
  }

  /**
   * 清空本机工作域：主进程按当前登录态定位 uid 删数据，随后会话目录已切回全局，
   * 所以这里顺手重载会话列表——否则界面还挂着已被删掉的会话条目。
   */
  const handlePurge = async () => {
    setPurgeError(null)
    setPurged(null)
    setPurgeBusy(true)
    try {
      const res = await window.lunareclipse.authPurgeWorkspace()
      if (!res.ok) {
        setPurgeError(res.error || t('settings.purgeWorkspaceFail'))
        return
      }
      setPurged({ dirs: res.removedDirs ?? 0, files: res.removedFiles ?? 0 })
      // 部分项删不掉（Windows 上被正在写的会话/记忆文件占用很常见）：清理已尽力，
      // 但必须把残留原因摆出来，而不是假装全清干净了
      setPurgeError(res.failed ? (res.error ?? t('settings.purgeWorkspaceFail')) : null)
      setPurgeConfirming(false)
      await loadSessions()
    } catch (err) {
      setPurgeError(err instanceof Error ? err.message : String(err))
    } finally {
      setPurgeBusy(false)
    }
  }

  return (
    <div className="space-y-5">
      {/* ===== 改密码（本机账号凭据） ===== */}
      <section>
        <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
          <KeyRound size={12} />
          <span>{t('settings.changePassword')}</span>
        </div>
        <div className="rounded-btn border border-border-subtle bg-bg-elevated p-4 space-y-2.5">
          <div className="text-caption text-fg-muted leading-relaxed">
            {t('settings.changePasswordDesc', { name: currentUser.用户名 })}
          </div>
          <input
            type="password"
            value={oldPassword}
            onChange={(e) => {
              setOldPassword(e.target.value)
              setPwError(null)
              setPwDone(false)
            }}
            autoComplete="current-password"
            placeholder={t('settings.oldPassword')}
            aria-label={t('settings.oldPassword')}
            className="w-full rounded-btn border border-border bg-bg-base px-3 py-2 text-body text-fg-primary placeholder:text-fg-muted focus:border-accent focus:outline-none"
          />
          <input
            type="password"
            value={newPassword}
            onChange={(e) => {
              setNewPassword(e.target.value)
              setPwError(null)
              setPwDone(false)
            }}
            autoComplete="new-password"
            placeholder={t('settings.newPassword')}
            aria-label={t('settings.newPassword')}
            className="w-full rounded-btn border border-border bg-bg-base px-3 py-2 text-body text-fg-primary placeholder:text-fg-muted focus:border-accent focus:outline-none"
          />
          <input
            type="password"
            value={confirmPassword}
            onChange={(e) => {
              setConfirmPassword(e.target.value)
              setPwError(null)
              setPwDone(false)
            }}
            autoComplete="new-password"
            placeholder={t('settings.confirmPassword')}
            aria-label={t('settings.confirmPassword')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !pwBusy) void handleChangePassword()
            }}
            className="w-full rounded-btn border border-border bg-bg-base px-3 py-2 text-body text-fg-primary placeholder:text-fg-muted focus:border-accent focus:outline-none"
          />
          {pwError && <div className="text-caption text-danger">{pwError}</div>}
          {pwDone && <div className="text-caption text-success">{t('settings.passwordChanged')}</div>}
          <div className="flex items-center gap-2">
            <button
              onClick={() => void handleChangePassword()}
              disabled={pwBusy}
              className="rounded-btn bg-accent px-3 py-1.5 text-caption text-accent-fg transition-all duration-150 active:scale-95 disabled:opacity-50"
            >
              {pwBusy ? t('common.processing') : t('settings.savePassword')}
            </button>
          </div>
        </div>
      </section>

      {/* ===== 清空本机工作域（数据清理的唯一入口；登出/切换账号不再问） ===== */}
      <section>
        <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
          <FolderX size={12} />
          <span>{t('settings.purgeWorkspace')}</span>
        </div>
        <div className="rounded-btn border border-danger/20 bg-danger/5 p-4 space-y-3">
          <div className="text-caption text-fg-muted leading-relaxed">
            {t('settings.purgeWorkspaceDesc', { name: currentUser.用户名, uid: currentUser.UID })}
          </div>

          {purgeError && (
            <div className="rounded-btn border border-danger/30 bg-danger/10 px-3 py-2 text-caption text-danger">
              {purgeError}
            </div>
          )}
          {purged && (
            <div className="text-caption text-success">
              {t('settings.purgeWorkspaceDone', { dirs: purged.dirs, files: purged.files })}
            </div>
          )}

          {!purgeConfirming ? (
            <button
              onClick={() => {
                setPurgeConfirming(true)
                setPurgeError(null)
                setPurged(null)
              }}
              className="flex items-center gap-1.5 rounded-btn border border-danger/30 bg-danger/10 px-3 py-1.5 text-caption text-danger transition-all duration-150 hover:bg-danger/20 active:scale-95"
            >
              <FolderX size={12} />
              {t('settings.purgeWorkspaceBtn')}
            </button>
          ) : (
            <div className="space-y-2 rounded-btn border border-danger/30 bg-bg-base/40 p-3">
              <div className="flex items-start gap-2 text-caption text-danger">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                <span>{t('settings.purgeWorkspaceConfirm', { name: currentUser.用户名 })}</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void handlePurge()}
                  disabled={purgeBusy}
                  className="flex items-center gap-1.5 rounded-btn bg-danger px-3 py-1.5 text-caption text-white transition-all duration-150 active:scale-95 disabled:opacity-50"
                >
                  {purgeBusy ? (
                    <>
                      <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                      {t('common.processing')}
                    </>
                  ) : (
                    <>
                      <Trash2 size={12} />
                      {t('settings.purgeWorkspaceBtn')}
                    </>
                  )}
                </button>
                <button
                  onClick={() => {
                    setPurgeConfirming(false)
                    setPurgeError(null)
                  }}
                  disabled={purgeBusy}
                  className="rounded-btn border border-border-subtle px-3 py-1.5 text-caption text-fg-secondary transition-all duration-150 hover:bg-bg-muted active:scale-95"
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* ===== 注销账号（危险区） ===== */}
      <section>
        <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
          <UserX size={12} />
          <span>{t('settings.accountMgmt')}</span>
        </div>
        <div className="rounded-btn border border-danger/20 bg-danger/5 p-4 space-y-3">
          <div>
            <div className="text-body text-fg-primary">{t('settings.deleteAccount')}</div>
            <div className="mt-1 text-caption text-fg-muted leading-relaxed">
              {t('settings.deleteAccountDesc', { name: currentUser.用户名, uid: currentUser.UID })}
            </div>
          </div>

          {error && (
            <div className="rounded-btn border border-danger/30 bg-danger/10 px-3 py-2 text-caption text-danger">
              {error}
            </div>
          )}

          {!confirming ? (
            <button
              onClick={() => {
                setConfirming(true)
                setError(null)
              }}
              className="flex items-center gap-1.5 rounded-btn border border-danger/30 bg-danger/10 px-3 py-1.5 text-caption text-danger transition-all duration-150 hover:bg-danger/20 active:scale-95"
            >
              <UserX size={12} />
              {t('settings.deleteAccountBtn')}
            </button>
          ) : (
            <div className="space-y-2 rounded-btn border border-danger/30 bg-bg-base/40 p-3">
              <div className="flex items-start gap-2 text-caption text-danger">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                <span>{t('settings.deleteConfirm', { name: currentUser.用户名 })}</span>
              </div>
              {/* 注销时可选一并清理：数据清理的入口与上方卡片同一语义，不勾选则只删账号记录 */}
              <label className="flex cursor-pointer items-start gap-2 text-caption text-fg-secondary">
                <input
                  type="checkbox"
                  checked={purgeWorkspace}
                  onChange={(e) => setPurgeWorkspace(e.target.checked)}
                  className="mt-0.5 shrink-0 accent-danger"
                />
                <span>
                  {t('settings.purgeOnDelete')}
                  <span className="mt-0.5 block text-[10px] text-fg-muted">{t('settings.purgeOnDeleteHint')}</span>
                </span>
              </label>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void handleDelete()}
                  disabled={busy}
                  className="flex items-center gap-1.5 rounded-btn bg-danger px-3 py-1.5 text-caption text-white transition-all duration-150 hover:bg-danger active:scale-95 disabled:opacity-50"
                >
                  {busy ? (
                    <>
                      <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                      {t('common.processing')}
                    </>
                  ) : (
                    <>
                      <Trash2 size={12} />
                      {t('settings.confirmDelete')}
                    </>
                  )}
                </button>
                <button
                  onClick={() => {
                    setConfirming(false)
                    setPurgeWorkspace(false)
                    setError(null)
                  }}
                  disabled={busy}
                  className="rounded-btn border border-border-subtle px-3 py-1.5 text-caption text-fg-secondary transition-all duration-150 hover:bg-bg-muted active:scale-95"
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
