#!/bin/bash
#
# Create (or update) the Content Understanding analyzer used by AXA Project Framer.
# Reads the endpoint and key from .env.foundry (run ./src/get-keys.sh first).
#
# Usage: ./src/setup-content-understanding.sh

set -e

# Resolve paths relative to this script
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

ANALYZER_ID="needclarificationv1"
ANALYZER_FILE="$SCRIPT_DIR/analyzer/projectframer-analyzer.json"
ENV_FILE="$ROOT_DIR/.env.foundry"
API_VERSION="2025-11-01"

if [ ! -f "$ENV_FILE" ]; then
  echo "Error: .env.foundry not found. Run ./src/get-keys.sh first."
  exit 1
fi

# Load endpoint and key from .env.foundry
endpoint=$(grep '^AZURE_AI_FOUNDRY_ENDPOINT=' "$ENV_FILE" | cut -d= -f2- | tr -d '"')
key=$(grep '^AZURE_AI_FOUNDRY_KEY=' "$ENV_FILE" | cut -d= -f2- | tr -d '"')
endpoint="${endpoint%/}"

if [ -z "$endpoint" ] || [ -z "$key" ]; then
  echo "Error: AZURE_AI_FOUNDRY_ENDPOINT or AZURE_AI_FOUNDRY_KEY missing in .env.foundry."
  exit 1
fi

if [ ! -f "$ANALYZER_FILE" ]; then
  echo "Error: analyzer definition not found at $ANALYZER_FILE."
  exit 1
fi

echo "Creating/updating analyzer '$ANALYZER_ID'..."
curl -sS -X PUT \
  "$endpoint/contentunderstanding/analyzers/$ANALYZER_ID?api-version=$API_VERSION" \
  -H "Ocp-Apim-Subscription-Key: $key" \
  -H "Content-Type: application/json" \
  --data-binary "@$ANALYZER_FILE" > /dev/null

echo "Waiting for the analyzer to be ready..."
for i in $(seq 1 20); do
  status=$(curl -sS \
    "$endpoint/contentunderstanding/analyzers/$ANALYZER_ID?api-version=$API_VERSION" \
    -H "Ocp-Apim-Subscription-Key: $key" | grep -o '"status"[^,]*' | head -1)
  echo "  $status"
  if echo "$status" | grep -qi "ready\|succeeded"; then
    break
  fi
  sleep 3
done

echo ""
echo "Done. Analyzer '$ANALYZER_ID' is configured on $endpoint."
