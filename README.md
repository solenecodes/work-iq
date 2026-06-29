# AXA Project Framer ✦

> Transforme un besoin métier brut en cadrage de projet structuré, propulsé par **Azure AI Content Understanding** et **Azure OpenAI**.

Dépose un ou plusieurs documents (PDF, DOCX, PPTX, TXT, e-mails, comptes-rendus), l'application extrait les champs clés, évalue la complétude avec l'IA, propose des questions à approfondir, puis génère un cadrage exportable en Word.

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/solenecodes/didactic-adventure)
[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fsolenecodes%2Fdidactic-adventure%2Fmain%2Fsrc%2Finfra%2Fazuredeploy.json)

---

## ✨ Fonctionnalités

- **Extraction de champs** via Azure AI Content Understanding (analyzer `needclarificationv1`).
- **Score de complétude IA** : taux de remplissage moyen et par champ.
- **Questions à approfondir** générées automatiquement par champ.
- **Reformulation** assistée d'un champ avec une consigne libre.
- **Cadrage généré** structuré, exportable en `.doc`.

## 🚀 Démarrage

### 1. Déployer les ressources Azure

Clique sur **Deploy to Azure** ci-dessus, choisis un *Resource Group* et une région supportée (`westus`, `swedencentral`, `australiaeast`). Le template [src/infra/azuredeploy.json](src/infra/azuredeploy.json) provisionne un compte Azure AI Services et le déploiement de modèle `gpt-4.1`.

### 2. Récupérer les clés

Connecte-toi puis exécute `get-keys.sh` avec le nom de ton resource group :

```bash
az login --use-device-code
./src/get-keys.sh --resource-group YOUR_RESOURCE_GROUP_NAME
```

Le script génère le fichier `.env.foundry` à la racine avec les endpoints et clés.

### 3. Créer l'analyzer Content Understanding

```bash
./src/setup-content-understanding.sh
```

### 4. Lancer l'application

```bash
npm start
```

L'application est servie sur http://localhost:5173.

> Le plus simple : ouvrir dans **GitHub Codespaces** (bouton ci-dessus), tout l'outillage est préinstallé.

## ⚙️ Variables d'environnement

Générées automatiquement par `get-keys.sh` dans `.env.foundry` (voir [.env.foundry.sample](.env.foundry.sample)) :

| Variable | Description |
| --- | --- |
| `AZURE_AI_FOUNDRY_ENDPOINT` | Endpoint Content Understanding |
| `AZURE_AI_FOUNDRY_KEY` | Clé Content Understanding |
| `AZURE_OPENAI_ENDPOINT` | Endpoint Azure OpenAI (`/openai/v1`) |
| `AZURE_OPENAI_KEY` | Clé Azure OpenAI |
| `AZURE_OPENAI_DEPLOYMENT` | Nom du déploiement (ex. `gpt-4.1`) |

## 🗂️ Structure

```
README.md                           # Ce fichier
package.json                        # Scripts npm (start)
src/
  index.html                        # Interface (vanilla, thème AXA)
  server.mjs                        # Serveur Node + proxy API Azure
  projectframer-template.json       # Modèle de champs (UI)
  get-keys.sh                       # Récupère les clés Azure → .env.foundry
  setup-content-understanding.sh    # Crée l'analyzer Content Understanding
  infra/azuredeploy.json            # Template ARM (Deploy to Azure)
  analyzer/projectframer-analyzer.json  # Définition de l'analyzer
```

## 📋 Prérequis

- Node.js 20+
- Une souscription Azure avec droits de création de ressources
- Azure CLI (préinstallée dans Codespaces)

## 🔒 Sécurité

Les secrets restent dans `.env.foundry` (ignoré par git). Pour la production, privilégie l'authentification par identité managée plutôt que les clés.

