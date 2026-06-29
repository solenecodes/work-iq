#!/bin/bash
#
# Retrieve the keys and endpoints from the Azure resources deployed with the
# "Deploy to Azure" button (src/infra/azuredeploy.json) and store them in a
# ".env.foundry" file in the repository root.
#
# Usage: ./src/get-keys.sh --resource-group <RESOURCE_GROUP_NAME>

set -e

# Resolve the repository root (parent of this script's directory)
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Login to Azure
if [ -z "$(az account show 2>/dev/null)" ]; then
  echo "User not signed in Azure. Signing in using 'az login --use-device-code'."
  az login --use-device-code
fi

# Parse named parameters
resourceGroupName=""
while [[ "$#" -gt 0 ]]; do
  case $1 in
    --resource-group) resourceGroupName="$2"; shift ;;
    *) echo "Unknown parameter passed: $1"; exit 1 ;;
  esac
  shift
done

# Prompt if not provided
if [ -z "$resourceGroupName" ]; then
  echo "Enter the resource group name where the resources are deployed:"
  read resourceGroupName
fi

# Find the most recent template deployment in the resource group
echo "Getting the deployments in '$resourceGroupName'..."
deploymentName=$(az deployment group list --resource-group "$resourceGroupName" \
  --query "[?contains(name, 'Microsoft.Template') || contains(name, 'azuredeploy')].{name:name}[0].name" \
  --output tsv)

# Read resource names from the deployment outputs
echo "Reading the deployment outputs from '$deploymentName'..."
aiServicesName=$(az deployment group show --resource-group "$resourceGroupName" --name "$deploymentName" \
  --query "properties.outputs.aiServicesName.value" -o tsv 2>/dev/null || echo "")
modelDeploymentName=$(az deployment group show --resource-group "$resourceGroupName" --name "$deploymentName" \
  --query "properties.outputs.modelDeploymentName.value" -o tsv 2>/dev/null || echo "gpt-4.1")

# Fall back to discovery if the output is missing
if [ -z "$aiServicesName" ]; then
  echo "Deployment output not found, discovering the AI Services account by type..."
  aiServicesName=$(az cognitiveservices account list --resource-group "$resourceGroupName" \
    --query "[?kind=='AIServices'].name | [0]" -o tsv 2>/dev/null || echo "")
fi

if [ -z "$aiServicesName" ]; then
  echo "Error: no Azure AI Services account found in '$resourceGroupName'."
  exit 1
fi

# Retrieve endpoint and key
echo "Getting the endpoint and key for '$aiServicesName'..."
aiServicesEndpoint=$(az cognitiveservices account show --name "$aiServicesName" \
  --resource-group "$resourceGroupName" --query properties.endpoint -o tsv)
aiServicesKey=$(az cognitiveservices account keys list --name "$aiServicesName" \
  --resource-group "$resourceGroupName" --query key1 -o tsv)
openAiEndpoint="https://${aiServicesName}.openai.azure.com/openai/v1"

# Write the .env.foundry file
echo "Storing the keys and endpoints in '.env.foundry'..."
cat > "$ROOT_DIR/.env.foundry" <<EOF
# Azure AI Foundry — Content Understanding (extraction de champs)
AZURE_AI_FOUNDRY_ENDPOINT="${aiServicesEndpoint%/}"
AZURE_AI_FOUNDRY_KEY="$aiServicesKey"
AZURE_AI_FOUNDRY_RESOURCE_NAME="$aiServicesName"
AZURE_RESOURCE_GROUP="$resourceGroupName"

# Azure OpenAI — cadrage, questions, reformulation, scoring
AZURE_OPENAI_ENDPOINT="$openAiEndpoint"
AZURE_OPENAI_KEY="$aiServicesKey"
AZURE_OPENAI_DEPLOYMENT="$modelDeploymentName"
EOF

echo ""
echo "=== Configuration Summary ==="
echo "Resource Group:   $resourceGroupName"
echo "AI Services:      $aiServicesName"
echo "Endpoint:         $aiServicesEndpoint"
echo "Model deployment: $modelDeploymentName"
echo "Environment file created: $ROOT_DIR/.env.foundry"
echo ""
echo "Next: create the Content Understanding analyzer with ./src/setup-content-understanding.sh"
