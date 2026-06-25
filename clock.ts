/**
 * 定时任务：替代原 cloud-functions/src/room-clock.ts
 * - 每 30s 扫一次所有 PLAYING 房间
 * - 踢心跳 > 50s 的人
 * - 无人时按最后心跳回算 contentStamp 并 pause
 * - 状态变更后广播 NEW_STATUS
 */

import { sweepPlayingRooms } from "./store.ts"

const PERIOD_MS = 30_000
let timer: NodeJS.Timeout | null = null

export function startClock(): void {
  if (timer) return
  timer = setInterval(() => {
    try {
      const updated = sweepPlayingRooms()
      if (updated > 0) console.log(`[clock] updated ${updated} rooms`)
    } catch (err) {
      console.error("[clock] sweep error:", err)
    }
  }, PERIOD_MS)
  // 让 Node 进程能优雅退出
  timer.unref?.()
}

export function stopClock(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
