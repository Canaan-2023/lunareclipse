/**
 * @category 多实例
 * @summary 局域网流收端回调链组装（sync / backup / 实时 / 中继 / 外部观察者）
 */
import type { LanStreamBeginMeta, LanStreamCallbacks } from './lan-stream'

interface StreamSink {
  onBegin(peerUid: number, streamId: number, meta: LanStreamBeginMeta, peerDeviceId?: string): void
  onData(peerUid: number, streamId: number, offset: number, data: Buffer, peerDeviceId?: string): void
  onEnd(peerUid: number, streamId: number, meta: { name: string; size: number }, error: string | undefined, peerDeviceId?: string): void
  onAbort(peerUid: number, streamId: number, reason: string, peerDeviceId?: string): void
}

interface OptionalStreamSink {
  onBegin?(peerUid: number, streamId: number, meta: LanStreamBeginMeta): void
  onData?(peerUid: number, streamId: number, offset: number, data: Buffer): void
  onEnd?(peerUid: number, streamId: number, meta: { name: string; size: number }, error: string | undefined): void
  onAbort?(peerUid: number, streamId: number, reason: string): void
}

export function composeLanStreamCallbacks(args: {
  outer: LanStreamCallbacks | null
  sink: StreamSink | null
  syncSink: OptionalStreamSink | null
  backupSink: OptionalStreamSink | null
  relayCbs: OptionalStreamSink | null
}): LanStreamCallbacks {
  const { outer, sink, syncSink, backupSink, relayCbs } = args
  return {
    onBegin: (peerUid, streamId, meta, peerDeviceId) => {
      syncSink?.onBegin?.(peerUid, streamId, meta)
      backupSink?.onBegin?.(peerUid, streamId, meta)
      sink?.onBegin(peerUid, streamId, meta, peerDeviceId)
      relayCbs?.onBegin?.(peerUid, streamId, meta)
      outer?.onBegin?.(peerUid, streamId, meta, peerDeviceId)
    },
    onData: (peerUid, streamId, offset, data, peerDeviceId) => {
      syncSink?.onData?.(peerUid, streamId, offset, data)
      backupSink?.onData?.(peerUid, streamId, offset, data)
      sink?.onData(peerUid, streamId, offset, data, peerDeviceId)
      relayCbs?.onData?.(peerUid, streamId, offset, data)
      outer?.onData?.(peerUid, streamId, offset, data, peerDeviceId)
    },
    onEnd: (peerUid, streamId, meta, error, peerDeviceId) => {
      syncSink?.onEnd?.(peerUid, streamId, meta, error)
      backupSink?.onEnd?.(peerUid, streamId, meta, error)
      sink?.onEnd(peerUid, streamId, meta, error, peerDeviceId)
      relayCbs?.onEnd?.(peerUid, streamId, meta, error)
      outer?.onEnd?.(peerUid, streamId, meta, error, peerDeviceId)
    },
    onAbort: (peerUid, streamId, reason, peerDeviceId) => {
      syncSink?.onAbort?.(peerUid, streamId, reason)
      backupSink?.onAbort?.(peerUid, streamId, reason)
      sink?.onAbort(peerUid, streamId, reason, peerDeviceId)
      relayCbs?.onAbort?.(peerUid, streamId, reason)
      outer?.onAbort?.(peerUid, streamId, reason, peerDeviceId)
    },
    onProgress: outer?.onProgress
      ? (peerUid, streamId, received, total, peerDeviceId) =>
          outer.onProgress!(peerUid, streamId, received, total, peerDeviceId)
      : undefined
  }
}