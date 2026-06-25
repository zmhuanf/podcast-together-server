/**
 * WebSocket：替代原 cloud-functions/src/web-socket.ts
 * - 路径：/ws（前端用 new WebSocket(WEBSOCKET_URL) 直接连）
 * - 客户端消息：FIRST_SEND / SET_PLAYER / HEARTBEAT
 * - 服务端消息：CONNECTED / NEW_STATUS / HEARTBEAT
 */

import type { IncomingMessage } from "node:http"
import type { WebSocket, WebSocketServer } from "ws"
import {
  broadcast,
  getGuestIdByNonce,
  getRoom,
  setPlayer,
  snapshotStatus,
} from "./store.ts"
import type { PlayStatus, Room, SpeedRate } from "./types.ts"

// 给 ws 实例挂一个 nonce + roomId（替代原 Laf ctx.socket.* 字段）
type TaggedSocket = WebSocket & { roomId?: string; nonce?: string }

interface ReqBase {
  operateType: "FIRST_SEND" | "SET_PLAYER" | "HEARTBEAT"
  roomId: string
  "x-pt-local-id": string
  "x-pt-stamp": number
}

interface ReqSetPlayer extends ReqBase {
  operateType: "SET_PLAYER"
  playStatus: PlayStatus
  speedRate: SpeedRate
  contentStamp: number
  everyoneCanOperatePlayer?: "Y" | "N"
}

type ClientMsg = ReqBase | ReqSetPlayer

/** 注册 WS 路由到 wss */
export function registerWsHandlers(wss: WebSocketServer): void {
  wss.on("connection", (rawWs, req) => onConnection(rawWs as TaggedSocket, req))
}

function onConnection(ws: TaggedSocket, _req: IncomingMessage): void {
  console.log("[ws] connection")
  // 连接成功立即推 CONNECTED
  safeSend(ws, { responseType: "CONNECTED" })

  ws.on("message", (data) => {
    let msg: ClientMsg | undefined
    try {
      msg = JSON.parse(data.toString()) as ClientMsg
    } catch {
      return
    }
    if (!checkReq(msg)) {
      ws.close()
      return
    }
    switch (msg.operateType) {
      case "FIRST_SEND":
        handleFirstSend(ws, msg)
        break
      case "SET_PLAYER":
        handleSetPlayer(ws, msg)
        break
      case "HEARTBEAT":
        safeSend(ws, { responseType: "HEARTBEAT" })
        break
    }
  })

  ws.on("close", () => onClose(ws))
  ws.on("error", () => onClose(ws))
}

function onClose(ws: TaggedSocket): void {
  const { roomId, nonce } = ws
  if (!roomId || !nonce) return
  const room = getRoom(roomId)
  if (!room) return
  room.sockets.delete(ws)
  // 关闭连接并不立即踢人，由 50s 心跳超时清理（与原 Laf 行为一致）
}

function checkReq(msg: ClientMsg | undefined): msg is ClientMsg {
  if (!msg) return false
  const { operateType, roomId } = msg
  const clientId = msg["x-pt-local-id"]
  const stamp = msg["x-pt-stamp"]
  if (!operateType || !roomId || !clientId || typeof stamp !== "number") return false
  if (operateType === "SET_PLAYER") {
    const { playStatus, speedRate, contentStamp } = msg
    if (!playStatus || !speedRate) return false
    if (typeof contentStamp !== "number") return false
  }
  return true
}

function safeSend(ws: WebSocket, obj: unknown): void {
  if (ws.readyState !== 1 /* OPEN */) return
  try {
    ws.send(JSON.stringify(obj))
  } catch (err) {
    console.error("[ws] send error:", err)
  }
}

/** FIRST_SEND：把当前 ws 绑定到房间并返回最新状态 */
function handleFirstSend(ws: TaggedSocket, msg: ReqBase): void {
  const room = getRoom(msg.roomId)
  if (!room) {
    ws.close()
    return
  }
  const guestId = getGuestIdByNonce(room, msg["x-pt-local-id"])
  if (!guestId) {
    ws.close()
    return
  }
  ws.roomId = msg.roomId
  ws.nonce = msg["x-pt-local-id"]
  room.sockets.add(ws)
  safeSend(ws, snapshotStatus(room))
}

/** SET_PLAYER：更新房间状态后广播 */
function handleSetPlayer(ws: TaggedSocket, msg: ReqSetPlayer): void {
  // 必须先经过 FIRST_SEND 绑定
  if (ws.roomId !== msg.roomId || ws.nonce !== msg["x-pt-local-id"]) {
    console.log("[ws] SET_PLAYER 缺少 socket 绑定")
    ws.close()
    return
  }
  const room = getRoom(msg.roomId)
  if (!room) return
  const r = setPlayer(room, ws.nonce, {
    playStatus: msg.playStatus,
    speedRate: msg.speedRate,
    contentStamp: msg.contentStamp,
    stamp: msg["x-pt-stamp"],
    everyoneCanOperatePlayer: msg.everyoneCanOperatePlayer,
  })
  if (!r.ok) return
  // 广播给同房间所有人
  broadcast(room, snapshotStatus(room))
}
