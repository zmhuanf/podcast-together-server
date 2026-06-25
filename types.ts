/**
 * 与前端 /src/type/index.ts 对齐的类型定义
 * 命名风格保持和原 cloud-functions/src/room-operate.ts 一致
 */

// 客户端请求公共入参
export interface RequestParam {
  "x-pt-version": string
  "x-pt-client": string
  "x-pt-stamp": number
  "x-pt-language"?: string
  "x-pt-local-id"?: string
  [key: string]: unknown
}

// 统一响应包装
export interface RequestRes<T = Record<string, unknown>> {
  code: string
  data?: T
  errMsg?: string
  showMsg?: string
}

// 播放速度（前端会传字符串）
export type SpeedRate = "0.8" | "1" | "1.2" | "1.5" | "1.7"
export type PlayStatus = "PLAYING" | "PAUSED"
export type RoomOState = "OK" | "EXPIRED" | "DELETED"

// 解析后的播客信息
export interface ContentData {
  infoType: "podcast"
  audioUrl: string
  sourceType?: string
  title?: string
  description?: string
  imageUrl?: string
  linkUrl?: string
  seriesName?: string
  seriesUrl?: string
}

// 内部参与者（含服务端用字段）
export interface Participant {
  nickName: string
  enterStamp: number
  heartbeatStamp: number
  userAgent?: string
  guestId: string
  nonce: string
}

// 客户端可见的参与者（脱敏后）
export interface ParticipantClient {
  nickName: string
  guestId: string
  heartbeatStamp: number
  enterStamp: number
}

// 房间配置
export interface RoomConfig {
  everyoneCanOperatePlayer: "Y" | "N"
}

// 内部房间（带 ws 连接集合）
export interface Room {
  id: string
  title?: string
  content: ContentData
  oState: RoomOState
  playStatus: PlayStatus
  speedRate: SpeedRate
  contentStamp: number
  operateStamp: number
  operator: string
  createStamp: number
  owner: string
  participants: Map<string, Participant>
  config: RoomConfig
  sockets: Set<WebSocket>
}

// 房间对外的快照（HTTP 返回值 / WS 广播）
export interface RoRes {
  roomId: string
  content: ContentData
  playStatus: PlayStatus
  speedRate: SpeedRate
  operator: string
  contentStamp: number
  operateStamp: number
  participants: ParticipantClient[]
  guestId?: string
  iamOwner?: "Y" | "N"
  everyoneCanOperatePlayer: "Y" | "N"
}

// WS 房间状态（roomStatus 字段）
export interface RoomStatus {
  roomId: string
  playStatus: PlayStatus
  speedRate: SpeedRate
  operator: string
  contentStamp: number
  operateStamp: number
  everyoneCanOperatePlayer?: "Y" | "N"
}

// 业务错误码（与前端识别保持一致）
export const Code = {
  OK: "0000",
  BadRequest: "E4000",
  Forbidden: "E4003",
  NotFound: "E4004",
  MethodNotAllowed: "E4005",
  Expired: "E4006",
  RoomFull: "R0001",
} as const
