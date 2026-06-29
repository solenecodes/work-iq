import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 5173;
const API_VERSION = "2025-11-01";
const ANALYZER_ID = "needclarificationv1";

function loadEnv() {
  const envPath = join(__dirname, "..", ".env.foundry");
  const env = {};
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return env;
}

const env = loadEnv();
const endpoint = (env.AZURE_AI_FOUNDRY_ENDPOINT || "").replace(/\/+$/, "");
const key = env.AZURE_AI_FOUNDRY_KEY || "";

const openaiEndpoint = (env.AZURE_OPENAI_ENDPOINT || "").replace(/\/+$/, "");
const openaiKey = env.AZURE_OPENAI_KEY || "";
const deployment = env.AZURE_OPENAI_DEPLOYMENT || "gpt-5";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function analyze(buffer, contentType) {
  const submit = await fetch(
    `${endpoint}/contentunderstanding/analyzers/${ANALYZER_ID}:analyzeBinary?api-version=${API_VERSION}`,
    {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": key,
        "Content-Type": contentType || "application/octet-stream"
      },
      body: buffer
    }
  );
  if (!submit.ok) {
    const detail = await submit.text();
    throw new Error(`Content Understanding a refusé le fichier (${submit.status}): ${detail}`);
  }
  const opLoc = submit.headers.get("operation-location");
  if (!opLoc) throw new Error("Aucun en-tête Operation-Location retourné par Content Understanding.");

  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const res = await fetch(opLoc, { headers: { "Ocp-Apim-Subscription-Key": key } });
    const data = await res.json();
    const status = (data.status || "").toLowerCase();
    if (status === "succeeded") return data.result;
    if (status === "failed") {
      throw new Error("Analyse échouée: " + JSON.stringify(data.error || data));
    }
  }
  throw new Error("Délai d'analyse dépassé.");
}

async function frameProject(fields) {
  const known = Object.entries(fields || {})
    .filter(([, v]) => v)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
  const missing = Object.entries(fields || {})
    .filter(([, v]) => !v)
    .map(([k]) => `- ${k}`)
    .join("\n");

  const system =
    "Tu es un consultant senior en cadrage de projet. " +
    "À partir d'informations extraites de documents, tu produis un cadrage clair, structuré et actionnable, en français. " +
    "Sois concis et concret. N'invente pas de faits non fournis : si une information manque, signale-la comme à clarifier.";

  const user =
    "Informations extraites des documents :\n" +
    (known || "(aucune)") +
    "\n\nInformations manquantes à clarifier :\n" +
    (missing || "(aucune)") +
    "\n\nRédige un cadrage de projet structuré avec ces sections en Markdown :\n" +
    "## Synthèse\n## Objectifs\n## Périmètre\n## Parties prenantes\n## Risques & points de vigilance\n## Questions à clarifier\n## Prochaines étapes";

  const resp = await fetch(`${openaiEndpoint}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-key": openaiKey
    },
    body: JSON.stringify({
      model: deployment,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ]
    })
  });
  if (!resp.ok) {
    const detail = await resp.text();
    throw new Error(`Le modèle a refusé la requête (${resp.status}): ${detail}`);
  }
  const data = await resp.json();
  return data?.choices?.[0]?.message?.content || "";
}

async function suggestQuestions(fields) {
  const list = (fields || [])
    .map((f) => `- [${f.label}] (rempli: ${f.value ? "partiel" : "vide"}) valeur actuelle: ${f.value || "(rien)"}`)
    .join("\n");
  const system =
    "Tu es un consultant en cadrage de projet. Pour chaque champ incomplet, propose 1 à 2 questions précises, courtes et concrètes à poser pour le compléter. " +
    "Réponds UNIQUEMENT en JSON valide: un objet où chaque clé est le label du champ et la valeur un tableau de questions (string). Pas de texte autour.";
  const user = "Champs à compléter:\n" + (list || "(aucun)");
  const resp = await fetch(`${openaiEndpoint}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": openaiKey },
    body: JSON.stringify({
      model: deployment,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ]
    })
  });
  if (!resp.ok) {
    const detail = await resp.text();
    throw new Error(`Le modèle a refusé la requête (${resp.status}): ${detail}`);
  }
  const data = await resp.json();
  const raw = (data?.choices?.[0]?.message?.content || "{}").replace(/```json|```/g, "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function reformulate(text, instruction) {
  const system =
    "Tu reformules un texte en français selon la consigne fournie. " +
    "Réponds uniquement avec le texte reformulé, sans guillemets ni commentaire.";
  const user =
    "Texte : " + (text || "") + "\nConsigne : " + (instruction || "Reformule de façon claire et professionnelle.");
  const resp = await fetch(`${openaiEndpoint}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": openaiKey },
    body: JSON.stringify({
      model: deployment,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ]
    })
  });
  if (!resp.ok) {
    const detail = await resp.text();
    throw new Error(`Le modèle a refusé la requête (${resp.status}): ${detail}`);
  }
  const data = await resp.json();
  return (data?.choices?.[0]?.message?.content || "").trim();
}

async function scoreFields(fields) {
  const list = (fields || [])
    .map((f) => `- [${f.label}] valeur: ${f.value || "(vide)"}`)
    .join("\n");
  const system =
    "Tu évalues la complétude de chaque champ d'un cadrage de projet sur 0 à 100. " +
    "0 = vide, 100 = information claire, précise et suffisante pour cadrer. Pénalise le vague ou le trop court. " +
    "Réponds UNIQUEMENT en JSON valide: un objet où chaque clé est le label du champ et la valeur un entier 0-100. Pas de texte autour.";
  const user = "Champs à évaluer:\n" + (list || "(aucun)");
  const resp = await fetch(`${openaiEndpoint}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": openaiKey },
    body: JSON.stringify({
      model: deployment,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ]
    })
  });
  if (!resp.ok) {
    const detail = await resp.text();
    throw new Error(`Le modèle a refusé la requête (${resp.status}): ${detail}`);
  }
  const data = await resp.json();
  const raw = (data?.choices?.[0]?.message?.content || "{}").replace(/```json|```/g, "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url.split("?")[0] === "/api/analyze") {
      if (!endpoint || !key) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Endpoint ou clé manquant dans .env.foundry." }));
        return;
      }
      const body = await readBody(req);
      const result = await analyze(body, req.headers["content-type"]);
      const fields = result?.contents?.[0]?.fields || {};
      const simplified = {};
      for (const [k, v] of Object.entries(fields)) {
        simplified[k] = v.valueString ?? v.value ?? null;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ fields: simplified }));
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/frame") {
      if (!openaiEndpoint || !openaiKey) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Endpoint ou clé OpenAI manquant dans .env.foundry." }));
        return;
      }
      const body = await readBody(req);
      let payload = {};
      try {
        payload = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Corps JSON invalide." }));
        return;
      }
      const framing = await frameProject(payload.fields || {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ framing }));
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/questions") {
      if (!openaiEndpoint || !openaiKey) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Endpoint ou clé OpenAI manquant dans .env.foundry." }));
        return;
      }
      const body = await readBody(req);
      let payload = {};
      try {
        payload = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Corps JSON invalide." }));
        return;
      }
      const questions = await suggestQuestions(payload.fields || []);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ questions }));
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/reformulate") {
      if (!openaiEndpoint || !openaiKey) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Endpoint ou clé OpenAI manquant dans .env.foundry." }));
        return;
      }
      const body = await readBody(req);
      let payload = {};
      try {
        payload = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Corps JSON invalide." }));
        return;
      }
      const text = await reformulate(payload.text || "", payload.instruction || "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text }));
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/score") {
      if (!openaiEndpoint || !openaiKey) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Endpoint ou clé OpenAI manquant dans .env.foundry." }));
        return;
      }
      const body = await readBody(req);
      let payload = {};
      try {
        payload = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Corps JSON invalide." }));
        return;
      }
      const scores = await scoreFields(payload.fields || []);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ scores }));
      return;
    }

    // Static files
    let urlPath = decodeURIComponent(req.url.split("?")[0]);
    if (urlPath === "/") urlPath = "/index.html";
    const filePath = normalize(join(__dirname, urlPath));
    if (!filePath.startsWith(__dirname)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    if (!existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const data = await readFile(filePath);
    res.writeHead(200, { "content-type": MIME[extname(filePath)] || "application/octet-stream" });
    res.end(data);
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
});

server.listen(PORT, () => {
  console.log(`Server: http://localhost:${PORT}`);
  if (!endpoint || !key) {
    console.warn("ATTENTION: .env.foundry introuvable ou incomplet — /api/analyze renverra une erreur.");
  } else {
    console.log(`Content Understanding endpoint: ${endpoint} (analyzer: ${ANALYZER_ID})`);
  }
  if (openaiEndpoint && openaiKey) {
    console.log(`OpenAI endpoint: ${openaiEndpoint} (déploiement: ${deployment})`);
  } else {
    console.warn("ATTENTION: config OpenAI absente — /api/frame renverra une erreur.");
  }
});
