#!/usr/bin/env bash
# 一把梭哈跑完所有检查：C++ 自检，Go 单测 (-race)，编服务，
# JS 单测，连真服务的端到端，最后是展厅
set -e
cd "$(dirname "$0")"
echo "== C++ FramePace 自检"; g++ -std=c++20 -O2 -pthread -DFPS_SINGLE_MAIN native/framepace.cpp -o /tmp/fps_selftest 2>/dev/null && /tmp/fps_selftest
echo "== Go 单测 (-race)"; (cd server && go vet ./... && go test -race -count=1 ./... && go build -o /tmp/nano-server ./cmd/server)
echo "== JS 依赖"; (cd web && [ -d node_modules/jsdom ] || npm i --no-audit --no-fund >/dev/null)
cd web
echo "== JS 纯逻辑：调速/流送、打包校验、碰撞(与 Go 共享向量)"; node pace.test.js; node pack.test.js; node collide.test.js
/tmp/nano-server -addr 127.0.0.1:18090 >/tmp/nano-server.log 2>&1 & PID=$!; trap "kill $PID 2>/dev/null" EXIT; sleep 1
echo "== 与服务端互通 / Studio 集成 / 反作弊 / 权威同步"
node interop.test.js ws://127.0.0.1:18090/ws; node studio.integration.test.js ws://127.0.0.1:18090/ws
node abuse.test.js ws://127.0.0.1:18090/ws; node sync.test.js ws://127.0.0.1:18090/ws
echo "== 基础设施端到端(账号/重连/碰撞预测/kill -9 恢复/匿名令牌/双节点路由)"; node infra.test.js /tmp/nano-server
echo "== 资源加载 + 发布构建"; node assets.test.js /tmp/nano-server; node publish.test.js /tmp/nano-server
echo "== 展厅示例：数据/关卡可玩性/模型法线/收藏冲突 → 构建 → 多访客+作弊+篡改端到端"
node ../exhibit/tools/gen-solids.js ../exhibit/hall.json --check; node ../exhibit/web/exhibit-core.test.js; node ../exhibit/web/exhibit.e2e.test.js /tmp/nano-server
echo "ALL OK"
