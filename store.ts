/**
 * 内存房间存储
 * - 全局 rooms Map<roomId, Room> 提供共享状态（替代原 Laf + MongoDB）
 * - 同一房主最多一个 oState=OK 房间（ownerIndex 索引）
 * - 所有参与者 / 进度 / ws 连接都直接挂在 Room 上
 */

import { randomUUID } from "node:crypto"
import type {
  ContentData,
  Participant,
  ParticipantClient,
  PlayStatus,
  RoRes,
  Room,
  RoomConfig,
  SpeedRate,
} from "./types.ts"

// 心跳阈值（与原 cloud-functions 保持一致：HEARTBEAT/clock 用 50s，ENTER 用 60s）
const STALE_MS_HEARTBEAT = 50_000
const STALE_MS_ENTER = 60_000
const MAX_ROOM_NUM = 15
// 同一个人连续操作的最小间隔（防抖）
const MIN_DURATION_FOR_A_PERSON = 250
// guestId 字符集
const GUEST_ID_ALPHABET = "abcdefghijkmnopqrstuvwyz123456789"

const rooms = new Map<string, Room>()
// owner 的 nonce → 活跃房间 id，保证每个房主最多一个 OK 房间
const ownerIndex = new Map<string, string>()

/** 生成 11 位的 guestId，撞库则重试 */
function generateGuestId(taken: readonly string[]): string {
  for (let i = 0; i < 15; i++) {
    let s = ""
    for (let j = 0; j < 11; j++) {
      s += GUEST_ID_ALPHABET[Math.floor(Math.random() * GUEST_ID_ALPHABET.length)]
    }
    if (!taken.includes(s)) return s
  }
  return randomUUID().replace(/-/g, "").slice(0, 11)
}

/** 取得有效的播放倍速数值（限 0.5~1.7） */
function safeSpeedRate(rate: SpeedRate | string): number {
  const n = Number(rate)
  if (Number.isNaN(n) || n < 0.5 || n > 1.71) return 1
  return n
}

/** 房主已存在 OK 房间时，标 DELETED 并清空参与者 */
function markOwnerOldRoomDeleted(ownerNonce: string): void {
  const oldId = ownerIndex.get(ownerNonce)
  if (!oldId) return
  const old = rooms.get(oldId)
  if (old && old.oState === "OK") {
    old.oState = "DELETED"
    old.participants.clear()
    // 通知旧房间内残留 ws（业务可忽略；前端会因 5s 无消息进入异常态）
    broadcast(old, { responseType: "NEW_STATUS", roomStatus: snapshotStatus(old) })
  }
}

/** 房主创建房间 */
export function createRoom(ownerNonce: string, content: ContentData): Room {
  markOwnerOldRoomDeleted(ownerNonce)
  const id = randomUUID()
  const now = Date.now()
  const room: Room = {
    id,
    content,
    oState: "OK",
    playStatus: "PAUSED",
    speedRate: "1",
    contentStamp: 0,
    operateStamp: now,
    operator: "",
    createStamp: now,
    owner: ownerNonce,
    participants: new Map(),
    config: { everyoneCanOperatePlayer: "Y" },
    sockets: new Set(),
  }
  rooms.set(id, room)
  ownerIndex.set(ownerNonce, id)
  return room
}

/** 查询房间 */
export function getRoom(roomId: string): Room | undefined {
  return rooms.get(roomId)
}

/** 全部房间（仅 clock 使用） */
export function getAllRooms(): Iterable<Room> {
  return rooms.values()
}

/** 把内部参与者列表转成客户端可见形态（脱敏） */
function toClientParticipants(list: Iterable<Participant>): ParticipantClient[] {
  const out: ParticipantClient[] = []
  for (const { nickName, guestId, heartbeatStamp, enterStamp } of list) {
    out.push({ nickName, guestId, heartbeatStamp, enterStamp })
  }
  return out
}

/** 把 Room 转成 RoRes（HTTP 返回 / WS 广播） */
export function roomToRoRes(
  room: Room,
  opt: { guestId?: string; iamOwner?: "Y" | "N" } = {},
): RoRes {
  return {
    roomId: room.id,
    content: room.content,
    playStatus: room.playStatus,
    speedRate: room.speedRate,
    operator: room.operator,
    contentStamp: room.contentStamp,
    operateStamp: room.operateStamp,
    participants: toClientParticipants(room.participants.values()),
    guestId: opt.guestId,
    iamOwner: opt.iamOwner,
    everyoneCanOperatePlayer: room.config.everyoneCanOperatePlayer,
  }
}

/** 房间的 RoomStatus 快照（用于 WS 广播） */
export function snapshotStatus(room: Room): {
  responseType: "NEW_STATUS"
  roomStatus: RoRes & { roomId: string }
} {
  return {
    responseType: "NEW_STATUS",
    roomStatus: {
      roomId: room.id,
      playStatus: room.playStatus,
      speedRate: room.speedRate,
      operator: room.operator,
      contentStamp: room.contentStamp,
      operateStamp: room.operateStamp,
      everyoneCanOperatePlayer: room.config.everyoneCanOperatePlayer,
    },
  }
}

/** 给同房间所有 ws 推消息 */
export function broadcast(room: Room, msg: unknown): void {
  const payload = JSON.stringify(msg)
  for (const ws of room.sockets) {
    if (ws.readyState === 1 /* OPEN */) {
      try {
        ws.send(payload)
      } catch {
        // 静默忽略：close 事件会负责清理
      }
    }
  }
}

/** 踢掉心跳超时的参与者，返回是否发生了变化 */
function kickStale(room: Room, thresholdMs: number): boolean {
  const before = room.participants.size
  const cutoff = Date.now() - thresholdMs
  for (const [nonce, p] of room.participants) {
    if (p.heartbeatStamp < cutoff) room.participants.delete(nonce)
  }
  return room.participants.size !== before
}

/** HEARTBEAT/clock 用 50s 阈值 */
export function kickStaleForHeartbeat(room: Room): boolean {
  return kickStale(room, STALE_MS_HEARTBEAT)
}

/** ENTER 用 60s 阈值 */
export function kickStaleForEnter(room: Room): boolean {
  return kickStale(room, STALE_MS_ENTER)
}

/** 把正在播放的房间按最后心跳回算并暂停（清空 progress offset） */
function pauseByLastHeartbeat(room: Room): void {
  if (room.playStatus === "PAUSED") return
  room.playStatus = "PAUSED"
  let lastHeartbeat = room.operateStamp
  for (const p of room.participants.values()) {
    if (p.heartbeatStamp > lastHeartbeat) lastHeartbeat = p.heartbeatStamp
  }
  const speed = safeSpeedRate(room.speedRate)
  room.contentStamp += (lastHeartbeat - room.operateStamp) * speed
  room.operateStamp = Date.now()
  room.operator = ""
}

/** 进入房间：复用或新增；返回结果包含 guestId、是否房主 */
export type EnterResult =
  | { ok: true; guestId: string; iamOwner: "Y" | "N" }
  | { ok: false; reason: "FULL" | "EXPIRED" | "DELETED" }

export function enterRoom(
  room: Room,
  nonce: string,
  nickName: string,
  ua?: string,
): EnterResult {
  if (room.oState === "EXPIRED") return { ok: false, reason: "EXPIRED" }
  if (room.oState === "DELETED") return { ok: false, reason: "DELETED" }
  const now = Date.now()
  const existing = room.participants.get(nonce)
  if (existing) {
    existing.nickName = nickName
    existing.enterStamp = now
    existing.heartbeatStamp = now
    if (ua) existing.userAgent = ua
    return {
      ok: true,
      guestId: existing.guestId,
      iamOwner: room.owner === nonce ? "Y" : "N",
    }
  }
  if (room.participants.size >= MAX_ROOM_NUM) {
    return { ok: false, reason: "FULL" }
  }
  const taken = [...room.participants.values()].map(p => p.guestId)
  const guestId = generateGuestId(taken)
  room.participants.set(nonce, {
    nickName,
    enterStamp: now,
    heartbeatStamp: now,
    userAgent: ua,
    guestId,
    nonce,
  })
  return {
    ok: true,
    guestId,
    iamOwner: room.owner === nonce ? "Y" : "N",
  }
}

/** 离开房间：最后一人离开则把 room pause 并清空 participants */
export function leaveRoom(room: Room, nonce: string): void {
  if (!room.participants.has(nonce)) return
  if (room.participants.size === 1) {
    pauseByLastHeartbeat(room)
    room.participants.clear()
    return
  }
  room.participants.delete(nonce)
}

/** 心跳上报 */
export function heartbeat(room: Room, nonce: string, nickName: string): boolean {
  const p = room.participants.get(nonce)
  if (!p) return false
  p.heartbeatStamp = Date.now()
  p.nickName = nickName
  return true
}

/** WS 操作播放器（SET_PLAYER） */
export type SetPlayerParams = {
  playStatus: PlayStatus
  speedRate: SpeedRate
  contentStamp: number
  stamp: number
  everyoneCanOperatePlayer?: "Y" | "N"
}

export type SetPlayerResult =
  | { ok: true; applied: boolean }    // applied=false 时表示 250ms 防抖忽略
  | { ok: false; reason: "FORBIDDEN" | "NOT_IN_ROOM" }

export function setPlayer(
  room: Room,
  nonce: string,
  params: SetPlayerParams,
): SetPlayerResult {
  if (room.oState !== "OK") return { ok: false, reason: "FORBIDDEN" }
  const me = room.participants.get(nonce)
  if (!me) return { ok: false, reason: "NOT_IN_ROOM" }
  // 权限判断：非房主 且 配置为 N 时拒绝
  const isOwner = room.owner === nonce
  if (!isOwner && room.config.everyoneCanOperatePlayer === "N") {
    return { ok: false, reason: "FORBIDDEN" }
  }
  // 同人 250ms 内重复操作丢弃
  if (me.guestId === room.operator) {
    if (params.stamp - room.operateStamp < MIN_DURATION_FOR_A_PERSON) {
      return { ok: true, applied: false }
    }
  }
  room.playStatus = params.playStatus
  room.speedRate = params.speedRate
  room.contentStamp = params.contentStamp
  room.operateStamp = params.stamp
  room.operator = me.guestId
  // 房主可改房间配置
  if (params.everyoneCanOperatePlayer && isOwner) {
    room.config.everyoneCanOperatePlayer = params.everyoneCanOperatePlayer
  }
  return { ok: true, applied: true }
}

/** 取 ws 上当前用户的 guestId（用于 FIRST_SEND 校验） */
export function getGuestIdByNonce(room: Room, nonce: string): string | undefined {
  return room.participants.get(nonce)?.guestId
}

/** 定时任务：扫描所有 PLAYING 房间，踢超时、必要时暂停 */
export function sweepPlayingRooms(now: number = Date.now()): number {
  let updated = 0
  for (const room of rooms.values()) {
    if (room.oState !== "OK" || room.playStatus !== "PLAYING") continue
    const changed = kickStale(room, STALE_MS_HEARTBEAT)
    if (!changed) continue
    if (room.participants.size === 0) {
      pauseByLastHeartbeat(room)
    }
    broadcast(room, snapshotStatus(room))
    updated++
  }
  return updated
}

/** 取当前 room 数量（用于健康检查） */
export function roomCount(): number {
  return rooms.size
}
