/**
 * @category API/LLM
 * @summary 本地模型启动闸门：LLM 客户端与「本地模型守护」之间的解耦点
 *
 * 为什么存在：应用启动时会自行拉起本机模型服务（services/local-model-supervisor.ts），
 * 冷加载要 30~120s。这段时间里用户发的第一句话必然撞成 `Connection error.`——
 * 表现就是「明明打开了应用，模型还是调不起来」。LLM 侧需要知道「有启动流程在跑、别急着报错」，
 * 但它不能直接 import supervisor：那条链会拉进 electron 运行时（app/paths/logs），
 * 单元测试环境加载不了，也会让这个纯协议客户端多出一份启动期依赖。
 *
 * 什么作用：进程内注册一个取值器——「正在拉起则返回等待 Promise，否则返回 null」。
 * 未注册（测试/子系统）或没有启动流程时一律 null，调用方零成本跳过。
 *
 * 设计约束：本文件只持有函数引用，不引入任何 electron / fs / 子进程依赖；闸门只影响
 * **等待**，不改变请求的成败语义——等待结束（就绪或超时）后照原逻辑发请求。
 */
type GateProvider = () => Promise<boolean> | null

let provider: GateProvider | null = null

/** 注册取值器（由 local-model-supervisor 在模块加载时调用一次） */
export function setLocalModelStartupGate(next: GateProvider | null): void {
  provider = next
}

/** 取当前启动等待 Promise：无启动流程 / 未注册 / 取值异常一律返回 null */
export function getLocalModelStartupGate(): Promise<boolean> | null {
  try {
    return provider ? provider() : null
  } catch {
    return null
  }
}
