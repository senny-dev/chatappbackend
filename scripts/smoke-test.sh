#!/usr/bin/env bash
# 使い方: API_BASE=https://chatapp-api.example.workers.dev bash scripts/smoke-test.sh
set -euo pipefail
BASE="${API_BASE:?API_BASE を指定してください}"

echo "1) health"
curl -fsS "$BASE/health" && echo

echo "2) 認証なしで /v1/me は 401 になるか"
code=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/v1/me")
[ "$code" = "401" ] && echo "OK ($code)" || { echo "NG ($code)"; exit 1; }

echo "3) 不正なログインは 400 になるか"
code=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H 'content-type: application/json' -d '{}' "$BASE/v1/auth/login")
[ "$code" = "400" ] && echo "OK ($code)" || { echo "NG ($code)"; exit 1; }

echo "all checks passed"
