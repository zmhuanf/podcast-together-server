/**
 * REST 路由：3 个端点对应前端 src/request/api.ts
 *  - POST /pt-service     时间校准
 *  - POST /parse-text     链接解析
 *  - POST /room-operate   房间操作（CREATE / ENTER / HEARTBEAT / LEAVE）
 */

import type { Express, Request, Response } from "express"
import type { ContentData, RequestRes, RoRes, RequestParam } from "./types.ts"
import { Code } from "./types.ts"
import { parseText } from "./parse.ts"
import {
  createRoom,
  enterRoom,
  getRoom,
  heartbeat as heartbeatRoom,
  kickStaleForEnter,
  kickStaleForHeartbeat,
  leaveRoom,
  roomToRoRes,
} from "./store.ts"

const COMMON_HEADERS = ["x-pt-version", "x-pt-client", "x-pt-stamp", "x-pt-language", "x-pt-local-id"]

/** 提取并校验通用入参 */
function readCommonParam(req: Request): { ok: true; param: RequestParam } | { ok: false; code: string } {
  if (req.method !== "POST") return { ok: false, code: Code.MethodNotAllowed }
  const body = (req.body ?? {}) as RequestParam
  const localId = body["x-pt-local-id"]
  if (typeof localId !== "string" || !localId) return { ok: false, code: Code.BadRequest }
  return { ok: true, param: body }
}

function send(res: Response, body: RequestRes, status = 200): void {
  res.status(status).json(body)
}

function getUaIp(req: Request): { ua?: string; ip?: string } {
  const ua = (req.headers["user-agent"] as string | undefined) ?? undefined
  const ipRaw = req.headers["x-real-ip"]
  const ip = Array.isArray(ipRaw) ? ipRaw[0] : ipRaw
  return { ua, ip }
}

/** 注册所有路由 */
export function registerHttpRoutes(app: Express): void {
  app.post("/pt-service", handlePtService)
  app.post("/parse-text", handleParseText)
  app.post("/room-operate", handleRoomOperate)
  // 健康检查
  app.get("/healthz", (_req, res) => res.json({ ok: true }))
}

/** 1) 时间校准：响应服务端时间戳，前端用来校准本地时钟 */
async function handlePtService(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") {
    return send(res, { code: Code.MethodNotAllowed })
  }
  return send(res, { code: Code.OK, data: { stamp: Date.now() } })
}

/** 2) 链接解析 */
async function handleParseText(req: Request, res: Response): Promise<void> {
  const c = readCommonParam(req)
  if (!c.ok) return send(res, { code: c.code })
  const link = (c.param as { link?: string }).link
  if (typeof link !== "string" || !link.startsWith("http")) {
    return send(res, { code: Code.BadRequest, errMsg: "link invalid" })
  }
  const result = await parseText(link)
  return send(res, result)
}

/** 3) 房间操作：靠 body.operateType 分发 */
async function handleRoomOperate(req: Request, res: Response): Promise<void> {
  const c = readCommonParam(req)
  if (!c.ok) return send(res, { code: c.code })
  const body = c.param as Record<string, unknown>
  const t = String(body.operateType ?? "")
  const { ua, ip: _ip } = getUaIp(req)

  switch (t) {
    case "CREATE":
      return send(res, opCreate(c.param, ua))
    case "ENTER":
      return send(res, opEnter(c.param, ua))
    case "HEARTBEAT":
      return send(res, opHeartbeat(c.param))
    case "LEAVE":
      return send(res, opLeave(c.param))
    default:
      return send(res, { code: Code.BadRequest, errMsg: "unknown operateType" })
  }
}

/** CREATE：房主建房间 */
function opCreate(param: RequestParam, ua?: string): RequestRes<RoRes> {
  const owner = param["x-pt-local-id"] as string
  const roomData = (param as { roomData?: ContentData }).roomData
  if (!roomData || roomData.infoType !== "podcast" || !roomData.audioUrl) {
    return { code: Code.BadRequest, errMsg: "roomData.audioUrl is required" }
  }
  const room = createRoom(owner, roomData)
  const roRes: RoRes = roomToRoRes(room, {
    iamOwner: "Y",
  })
  // 注意：房主此时还未 ENTER，所以 guestId 留空，与原 cloud-functions 行为一致
  return { code: Code.OK, data: roRes }
}

/** ENTER：参与者加入 */
function opEnter(param: RequestParam, ua?: string): RequestRes<RoRes> {
  const nonce = param["x-pt-local-id"] as string
  const { roomId, nickName } = param as { roomId?: string; nickName?: string }
  if (!roomId || !nickName) return { code: Code.BadRequest }
  const room = getRoom(roomId)
  if (!room) return { code: Code.NotFound }

  const r = enterRoom(room, nonce, nickName, ua)
  if (!r.ok) {
    if (r.reason === "FULL") return { code: Code.RoomFull }
    if (r.reason === "EXPIRED") return { code: Code.Expired }
    return { code: Code.NotFound }
  }
  // ENTER 用 60s 阈值踢人
  kickStaleForEnter(room)
  return {
    code: Code.OK,
    data: roomToRoRes(room, { guestId: r.guestId, iamOwner: r.iamOwner }),
  }
}

/** HEARTBEAT：心跳上报 */
function opHeartbeat(param: RequestParam): RequestRes<RoRes> {
  const nonce = param["x-pt-local-id"] as string
  const { roomId, nickName } = param as { roomId?: string; nickName?: string }
  if (!roomId || !nickName) return { code: Code.BadRequest }
  const room = getRoom(roomId)
  if (!room) return { code: Code.NotFound }
  if (room.oState === "EXPIRED") return { code: Code.Expired }
  if (room.oState === "DELETED") return { code: Code.NotFound }
  if (!heartbeatRoom(room, nonce, nickName)) return { code: Code.Forbidden }
  // HEARTBEAT 用 50s 阈值踢人
  kickStaleForHeartbeat(room)
  return { code: Code.OK, data: roomToRoRes(room) }
}

/** LEAVE：主动离开 */
function opLeave(param: RequestParam): RequestRes {
  const nonce = param["x-pt-local-id"] as string
  const { roomId } = param as { roomId?: string }
  if (!roomId) return { code: Code.BadRequest }
  const room = getRoom(roomId)
  if (!room) return { code: Code.NotFound }
  if (room.oState === "EXPIRED") return { code: Code.Expired }
  if (room.oState === "DELETED") return { code: Code.NotFound }
  leaveRoom(room, nonce)
  return { code: Code.OK }
}

// 让 TS 别抱怨未使用导入（COMMON_HEADERS 当前用于未来扩展校验）
export const __meta = { COMMON_HEADERS }
