// HVAC Precios Florida – servidor intermedio (Cloudflare Worker)
// Recibe la consulta de la app y pregunta a Perplexity, ChatGPT (OpenAI), Gemini y Grok (todos o uno con "only").
// Las claves NUNCA van en la app: se guardan como "Secrets" en Cloudflare.
//
// Secrets necesarios (Settings > Variables and Secrets):
//   PERPLEXITY_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, XAI_API_KEY, APP_PIN
// Variables normales (texto):
//   ALLOWED_ORIGIN  -> por ejemplo https://TU-USUARIO.github.io
// Variables opcionales para cambiar de modelo sin tocar el código:
//   PPLX_MODEL (perplexity/sonar), OPENAI_MODEL (gpt-5.5), OPENAI_EFFORT (low), GEMINI_MODEL (gemini-3.6-flash), XAI_MODEL (grok-4.7)

const TOTAL_RULE =
  "\n\nAl final de tu respuesta escribe UNA línea exactamente con este formato (solo números, en dólares):\nTOTAL: $MINIMO - $MAXIMO";

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
    const okOrigin = allowed.includes(origin);
    const cors = {
      "Access-Control-Allow-Origin": okOrigin ? origin : allowed[0] || "null",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-App-Pin",
      "Vary": "Origin",
    };
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "Usa POST" }, 405);
    if (!okOrigin) return json({ error: "Origen no permitido: " + origin }, 403);
    if (!env.APP_PIN || request.headers.get("X-App-Pin") !== env.APP_PIN) return json({ error: "PIN incorrecto" }, 401);

    let body;
    try { body = await request.json(); } catch { return json({ error: "JSON inválido" }, 400); }
    const prompt = String(body.prompt || "").slice(0, 4000);
    if (prompt.length < 10) return json({ error: "Consulta vacía" }, 400);
    const q = prompt + TOTAL_RULE;

    const all = [
      ["Perplexity", env.PERPLEXITY_API_KEY, () => perplexity(q, env)],
      ["ChatGPT", env.OPENAI_API_KEY, () => openai(q, env)],
      ["Gemini", env.GEMINI_API_KEY, () => gemini(q, env)],
      ["Grok", env.XAI_API_KEY, () => grok(q, env)],
    ];
    // "only": la app pide un buscador por llamada para mostrar cada resultado en cuanto llega
    const only = String(body.only || "");
    const jobs = only ? all.filter((j) => j[0] === only) : all;
    if (!jobs.length) return json({ error: "Buscador desconocido: " + only }, 400);

    const results = await Promise.all(
      jobs.map(async ([ai, key, fn]) => {
        if (!key) return { ai, ok: false, error: "Falta la clave de API en Cloudflare" };
        try {
          const text = await withTimeout(fn(), 150000);
          return { ai, ok: true, text };
        } catch (e) {
          return { ai, ok: false, error: String(e.message || e).slice(0, 300) };
        }
      })
    );
    return json({ results, at: new Date().toISOString() });
  },
};

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("Tiempo agotado")), ms))]);
}

async function post(url, headers, payload) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload) });
  const t = await r.text();
  if (!r.ok) throw new Error("HTTP " + r.status + ": " + t.slice(0, 200));
  return JSON.parse(t);
}

// Formato "Responses" (OpenAI, xAI y Perplexity Agent API): texto en output[].content[].text
function responsesText(d) {
  if (typeof d.output_text === "string" && d.output_text) return d.output_text;
  const out = [];
  for (const item of d.output || []) {
    if (item.type !== "message") continue;
    for (const c of item.content || []) if (c.type === "output_text" && c.text) out.push(c.text);
  }
  if (!out.length) throw new Error("Respuesta sin texto");
  return out.join("\n");
}

async function perplexity(q, env) {
  const d = await post("https://api.perplexity.ai/v1/agent", { Authorization: "Bearer " + env.PERPLEXITY_API_KEY }, {
    model: env.PPLX_MODEL || "perplexity/sonar",
    input: q,
    tools: [{ type: "web_search" }],
  });
  return responsesText(d);
}

async function openai(q, env) {
  const d = await post("https://api.openai.com/v1/responses", { Authorization: "Bearer " + env.OPENAI_API_KEY }, {
    model: env.OPENAI_MODEL || "gpt-5.5",
    input: q,
    tools: [{ type: "web_search" }],
    // "low" = responde más rápido. Cambia con la variable OPENAI_EFFORT (none, low, medium, high).
    ...(env.OPENAI_EFFORT === "none" ? {} : { reasoning: { effort: env.OPENAI_EFFORT || "low" } }),
  });
  return responsesText(d);
}

async function grok(q, env) {
  const d = await post("https://api.x.ai/v1/responses", { Authorization: "Bearer " + env.XAI_API_KEY }, {
    model: env.XAI_MODEL || "grok-4.7",
    input: [{ role: "user", content: q }],
    tools: [{ type: "web_search" }],
  });
  return responsesText(d);
}

async function gemini(q, env) {
  const model = env.GEMINI_MODEL || "gemini-3.6-flash";
  const d = await post(
    "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
    { "x-goog-api-key": env.GEMINI_API_KEY },
    { contents: [{ parts: [{ text: q }] }], tools: [{ google_search: {} }] }
  );
  const parts = (d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || [];
  const text = parts.map((p) => p.text || "").join("");
  if (!text) throw new Error("Respuesta sin texto");
  return text;
}
