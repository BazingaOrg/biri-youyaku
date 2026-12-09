import {useEffect, useRef} from 'react'
import type {Job, JobStatus} from '../lib/api'
import {openJobStream, type JobStreamMessage} from '../lib/sse'
import {createSummaryThrottler} from '../lib/summaryThrottle'

// summary_chunk 由 LLM 流式推送，可能每秒几十次；summaryThrottle 以 150ms
// 合批并保留最后一次快照，避免 ReactMarkdown 按屏幕刷新率反复解析。
// 其它事件（status / progress）保持立即派发。

interface StatusPayload {
  status: JobStatus
  summary?: string
  message?: string
  stage?: string
  error_code?: string
  email_error?: string | null
  /** TRANSCRIPT_READY 时后端会带前 3 行字幕预览，让 UI 立刻能渲染 */
  transcript_preview?: Job['transcript']
  subtitle_source?: string
  /** 排队等并发槽位（_io_semaphore / _summary_semaphore）的提示 */
  queued?: boolean
  /** COMPLETED 时带的主题标签 */
  tags?: string[]
  /** COMPLETED 时带的文档 ID，免去前端再拉一次全量 /v1/jobs/:id */
  document_id?: string | null
}

interface UseJobStreamOptions {
  /** SSE 重新建立连接（不是首次连接）后触发；调 refresh 拉一次 snapshot 修正漂移 */
  onReconnected?: () => void
  /**
   * 强制重连标记。改变这个值（任意类型，浅比较）会触发完全断开 + 重建 SSE。
   *
   * 场景：任务从 FAILED 进入 RUNNING（用户点 retry）。FAILED 期间后端 stream 路由
   * 立刻 return，前端 terminalRef 锁死再也不重连——所以 retry 之后 caller 必须显式
   * bump 一下 reconnectKey，把死连接踢起来。
   */
  reconnectKey?: unknown
}

export function useJobStream(
  jobId: string | null,
  onPatch: (patch: Partial<Job>) => void,
  options: UseJobStreamOptions = {},
) {
  const terminalRef = useRef(false)
  const onReconnectedRef = useRef(options.onReconnected)
  // 把回调放进 ref 避免 useEffect 因 options 引用变化反复重建 SSE
  useEffect(() => {
    onReconnectedRef.current = options.onReconnected
  }, [options.onReconnected])

  useEffect(() => {
    if (!jobId) {
      return undefined
    }

    let closed = false
    let subscription: {close: () => void} | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let attempts = 0
    let isReconnect = false
    terminalRef.current = false
    const throttler = createSummaryThrottler((summary) => onPatch({summary}))
    const pushSummary = throttler.push

    const parseJson = <T,>(raw: string): T | null => {
      try {
        return JSON.parse(raw) as T
      } catch {
        return null
      }
    }

    const handleMessage = (message: JobStreamMessage) => {
      if (message.event === 'status') {
        const payload = parseJson<StatusPayload>(message.data)
        if (!payload) return
        const terminal = ['COMPLETED', 'FAILED', 'CANCELED'].includes(payload.status)
        terminalRef.current = terminal
        if (terminal) {
          throttler.cancel()
        }
        const patch: Partial<Job> = {
          status: payload.status,
        }
        if (payload.summary !== undefined) {
          patch.summary = payload.summary
        }
        if (payload.message !== undefined) {
          patch.error_message = payload.message
        }
        if (payload.stage !== undefined) {
          patch.error_stage = payload.stage
        }
        if (payload.error_code !== undefined) {
          patch.error_code = payload.error_code
        }
        if (payload.email_error !== undefined) {
          patch.email_error = payload.email_error
        }
        // TRANSCRIPT_READY 带的 preview：只在前端当前 transcript 为空时填，
        // 避免覆盖 refresh() 拿到的完整 transcript。
        if (payload.transcript_preview && payload.transcript_preview.length > 0) {
          patch.transcript = payload.transcript_preview
        }
        if (payload.subtitle_source !== undefined) {
          patch.subtitle_source = payload.subtitle_source
        }
        if (payload.queued !== undefined) {
          patch.queued = payload.queued
        }
        if (payload.tags !== undefined) {
          patch.tags = payload.tags
        }
        if (payload.document_id !== undefined) {
          patch.document_id = payload.document_id
        }
        onPatch(patch)
        return
      }
      if (message.event === 'meta') {
        const payload = parseJson<Partial<Job>>(message.data)
        if (payload) onPatch(payload)
        return
      }
      if (message.event === 'summary_chunk') {
        const payload = parseJson<{text?: string}>(message.data)
        if (payload && typeof payload.text === 'string') {
          // 时间合批，避免高频 setState 拖慢 ReactMarkdown
          pushSummary(payload.text)
        }
        return
      }
      if (message.event === 'summary_segment') {
        const payload = parseJson<Job['summary_segment']>(message.data)
        if (payload) onPatch({summary_segment: payload})
        return
      }
      if (message.event === 'download_progress') {
        const payload = parseJson<Job['download_progress']>(message.data)
        if (payload) onPatch({download_progress: payload})
        return
      }
      if (message.event === 'transcribe_progress') {
        const payload = parseJson<Job['transcribe_progress']>(message.data)
        if (payload) onPatch({transcribe_progress: payload})
        return
      }
      if (message.event === 'error') {
        const payload = parseJson<{stage?: string; message?: string}>(message.data)
        terminalRef.current = true
        throttler.cancel()
        if (payload) {
          onPatch({status: 'FAILED', error_stage: payload.stage, error_message: payload.message})
        }
      }
    }

    const connect = () => {
      subscription = openJobStream(
        jobId,
        (message) => {
          attempts = 0
          handleMessage(message)
        },
        (error) => {
          // 瞬时连接错误不写进 job.error_message：那会被 UI 当成「任务失败」渲染红卡。
          // 重连逻辑（onClose 回调）会自动恢复；这里只留一条调试日志。
          if (!terminalRef.current) {
            console.debug('[useJobStream] transient SSE error, will reconnect:', error.message)
          }
        },
        () => {
          if (closed || terminalRef.current) {
            return
          }
          const delays = [1000, 2000, 5000]
          const delay = delays[Math.min(attempts, delays.length - 1)]
          attempts += 1
          isReconnect = true  // 下一次 connect 是重连，连接建立时通知上层
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null
            if (!closed) {
              connect()
            }
          }, delay)
        },
        () => {
          attempts = 0
          if (isReconnect) {
            isReconnect = false
            onReconnectedRef.current?.()
          }
        },
      )
    }

    connect()
    return () => {
      closed = true
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      subscription?.close()
      // 取消未 flush 的 timer，避免对 unmounted / 切换后的 jobId 派发
      throttler.cancel()
    }
    // reconnectKey 变化 → effect 重跑 → SSE 完全重建
  }, [jobId, onPatch, options.reconnectKey])
}
