import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let workiqBin = "";
try {
  workiqBin = require.resolve("@microsoft/workiq/bin/workiq.js");
} catch {
  workiqBin = "";
}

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

// Lance le CLI WorkIQ via node (binaire .NET) — aucun shell, donc pas d'injection.
function runWorkIQ(args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    if (!workiqBin) {
      reject(new Error("WorkIQ introuvable. Lance: npm install @microsoft/workiq"));
      return;
    }
    const child = spawn(process.execPath, [workiqBin, ...args], {
      windowsHide: true,
      shell: false,
      // WorkIQ exige un stdin interactif (TTY) pour l'auth broker ; on hérite le
      // stdin du serveur (lancé dans un terminal) et on capture stdout/stderr.
      stdio: ["inherit", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("WorkIQ: délai dépassé."));
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

// Retourne le compte WorkIQ actuellement connecté (defaultAccount du cache local), ou null.
async function workiqStatus() {
  try {
    const { out } = await runWorkIQ(["config", "show"], 20000);
    const m = out.match(/defaultAccount=(.+)/);
    const account = m ? m[1].trim() : "";
    return { account: account || null };
  } catch {
    return { account: null };
  }
}

// Déclenche le login interactif WorkIQ (page de connexion Microsoft : broker WAM ou navigateur).
async function workiqLogin(account) {
  const args = ["auth", "login"];
  if (account) args.push("--account", account);
  const { code, err } = await runWorkIQ(args, 300000);
  if (code !== 0) throw new Error("Échec de la connexion WorkIQ. " + (err || ""));
  return workiqStatus();
}

async function workiqLogout() {
  await runWorkIQ(["auth", "logout"], 30000);
  return workiqStatus();
}

// Interroge WorkIQ (Microsoft 365) au nom du compte connecté (ou d'un compte précis).
async function queryWorkIQ(question, account, timeoutMs = 90000) {
  const args = ["ask", "-q", String(question || ""), "--json"];
  if (account) args.push("--account", account);
  const { out, err } = await runWorkIQ(args, timeoutMs);
  const line = out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .reverse()
    .find((s) => s.startsWith("{"));
  if (!line) throw new Error("WorkIQ: réponse vide. ERR:" + (err || "").slice(0, 300) + " OUT:" + out.slice(0, 300));
  let data;
  try {
    data = JSON.parse(line);
  } catch (e) {
    throw new Error("WorkIQ: JSON invalide (" + e.message + "). LINE:" + line.slice(0, 300));
  }
  if (data.isError) throw new Error("WorkIQ a renvoyé une erreur: " + String(data.response || "").slice(0, 300));
  return { response: data.response || "", references: data.references || [] };
}

// Demande à WorkIQ de rassembler tout le contexte M365 pertinent pour un use-case,
// organisé par type de source et avec citations.
async function workiqScrape(usecase, refine) {
  const { account } = await workiqStatus();
  const refineTxt = String(refine || "").trim();
  const q =
    "Je prépare le cadrage du projet suivant : \"" +
    String(usecase || "").trim() +
    "\". Cherche dans mon environnement Microsoft 365 (emails, réunions, documents " +
    "SharePoint/OneDrive, messages Teams, personnes) TOUT ce qui est pertinent pour ce projet. " +
    (refineTxt
      ? "CONSIGNE DE RAFFINAGE PRIORITAIRE de l'utilisateur (à respecter strictement) : \"" +
        refineTxt +
        "\". Ajuste ta recherche en conséquence. "
      : "") +
    "Commence ta réponse par une section « ### 🧭 Résumé » de 2 à 3 phrases : reformule le besoin tel que tu l'as compris " +
    "et dis sur quoi tu t'es concentré. Puis organise le reste en sections claires par type de source, avec ces titres exacts : " +
    "### 📧 Emails\n### 📅 Réunions\n### 📄 Documents\n### 💬 Teams\n### 👥 Personnes. " +
    "Pour chaque élément pertinent : un titre court et lisible, sa date si connue, et une phrase de résumé. " +
    "Cite systématiquement la source sous forme de lien Markdown [titre lisible](url) — jamais une URL brute. " +
    "Si une section n'a aucun élément, écris « (rien trouvé) ».";
  return queryWorkIQ(q, account || undefined, 180000);
}

// Structure le contexte M365 récupéré en champs de cadrage, avec une source par champ.
async function structureFields(usecase, context, labels) {
  const list = (labels || []).map((l) => "- " + l).join("\n");
  const system =
    "Tu structures des informations issues de Microsoft 365 en champs de cadrage de projet, en français. " +
    "Pour chaque champ demandé, déduis la valeur à partir du contexte fourni et indique la SOURCE précise " +
    "(titre de l'email / réunion / document / message Teams d'où vient l'info). " +
    "N'invente rien : si l'info est absente du contexte, mets value et source vides. " +
    "Réponds UNIQUEMENT en JSON valide : un objet où chaque clé est le label exact du champ et la valeur " +
    'un objet { "value": "...", "source": "...", "link": "..." } où "link" est l\'URL de la source ' +
    "si elle apparaît dans le contexte (sinon chaîne vide). Pas de texte autour.";
  const user =
    "Use-case décrit par l'utilisateur :\n" +
    String(usecase || "") +
    "\n\nContexte Microsoft 365 récupéré via WorkIQ :\n" +
    String(context || "(aucun)") +
    "\n\nChamps à remplir :\n" +
    (list || "(aucun)");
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

async function frameProject(fields, workiqContext) {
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
    (workiqContext
      ? "\n\nContexte interne Microsoft 365 (via WorkIQ, accès délégué de l'utilisateur — emails, réunions, documents, messages Teams pertinents). Utilise-le pour enrichir et préciser le cadrage, en citant les éléments utiles :\n" +
        workiqContext
      : "") +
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
      let workiqContext = "";
      if (payload.workiqQuery && String(payload.workiqQuery).trim()) {
        try {
          const wq = await queryWorkIQ(payload.workiqQuery);
          workiqContext = wq.response || "";
        } catch (e) {
          console.warn("WorkIQ indisponible, cadrage sans contexte M365:", e?.message || e);
        }
      }
      const framing = await frameProject(payload.fields || {}, workiqContext);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ framing, workiqUsed: Boolean(workiqContext) }));
      return;
    }

    if (req.method === "GET" && req.url.split("?")[0] === "/api/workiq/status") {
      const status = await workiqStatus();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(status));
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/workiq/login") {
      const body = await readBody(req);
      let payload = {};
      try {
        payload = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        payload = {};
      }
      try {
        const status = await workiqLogin(payload.account || "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(status));
      } catch (e) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e?.message || e) }));
      }
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/workiq/logout") {
      try {
        const status = await workiqLogout();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(status));
      } catch (e) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e?.message || e) }));
      }
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/workiq") {
      const body = await readBody(req);
      let payload = {};
      try {
        payload = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Corps JSON invalide." }));
        return;
      }
      if (!payload.question || !String(payload.question).trim()) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Champ 'question' requis." }));
        return;
      }
      try {
        const result = await queryWorkIQ(payload.question);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e?.message || e) }));
      }
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/workiq/scrape") {
      const body = await readBody(req);
      let payload = {};
      try {
        payload = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Corps JSON invalide." }));
        return;
      }
      if (!payload.usecase || !String(payload.usecase).trim()) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Champ 'usecase' requis." }));
        return;
      }
      try {
        const result = await workiqScrape(payload.usecase, payload.refine);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e?.message || e) }));
      }
      return;
    }

    if (req.method === "POST" && req.url.split("?")[0] === "/api/workiq/structure") {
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
      try {
        const fields = await structureFields(
          payload.usecase,
          payload.context,
          Array.isArray(payload.labels) ? payload.labels : []
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ fields }));
      } catch (e) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e?.message || e) }));
      }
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
