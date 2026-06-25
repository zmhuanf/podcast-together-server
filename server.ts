/**
 * 入口：组装 express + ws + clock
 * 运行：npm run dev （tsx watch） 或  npm start
 *
 * 前端 .env.local 配置：
 *   VITE_API_URL=http://localhost:3000
 *   VITE_WEBSOCKET_URL=ws://localhost:3000/ws
 *
 * 后端配置在 server/.env：
 *   PORT=3000
 *   HOST=0.0.0.0
 *   WS_PATH=/ws
 */

import { createServer } from "node:http"
import "dotenv/config"
import express from "express"
import { WebSocketServer } from "ws"
import { registerHttpRoutes } from "./http.ts"
import { registerWsHandlers } from "./ws.ts"
import { startClock } from "./clock.ts"
import { roomCount } from "./store.ts"

const PORT = Number(process.env.PORT ?? 3000)
const HOST = process.env.HOST ?? "0.0.0.0"
const WS_PATH = process.env.WS_PATH ?? "/ws"

const app = express()
app.use(express.json({ limit: "1mb" }))

// 简单 CORS：方便本地前端 dev server 跨域调试
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*")
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
  res.setHeader("Access-Control-Allow-Headers", "Content-Type")
  if (req.method === "OPTIONS") {
    res.status(204).end()
    return
  }
  next()
})

registerHttpRoutes(app)

const server = createServer(app)
const wss = new WebSocketServer({ server, path: WS_PATH })
registerWsHandlers(wss)

startClock()

server.listen(PORT, HOST, () => {
  console.log(`▶ HTTP   : http://${HOST}:${PORT}`)
  console.log(`▶ WS     : ws://${HOST}:${PORT}${WS_PATH}`)
  console.log(`▶ Health : http://${HOST}:${PORT}/healthz`)
  console.log(`▶ Rooms  : ${roomCount()} (in-memory)`)
})

// 优雅退出
const shutdown = (sig: string) => {
  console.log(`\n${sig} received, shutting down…`)
  wss.clients.forEach(ws => ws.close())
  server.close(() => process.exit(0))
}
process.on("SIGINT", () => shutdown("SIGINT"))
process.on("SIGTERM", () => shutdown("SIGTERM"))
