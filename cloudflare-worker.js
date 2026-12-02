// Прокси для C++ РЕШАТЕЛЯ (Cloudflare Workers).
//
// Откуда берётся ИИ (по порядку):
//   1. Workers AI: встроенный ИИ Cloudflare. Внешний ключ не нужен.
//      Подключается как привязка (Bindings) типа «Workers AI» с именем переменной AI.
//   2. Запасной провайдер с ключом (Groq или любой OpenAI-совместимый): секрет UPSTREAM_KEY.
//      Используется, если Workers AI не подключён, не ответил или закончился его дневной лимит.
//
// Переменные:
//   ALLOWED_ORIGIN  адрес сайта, например https://ТВОЙ_НИК.github.io (без пути и слэша; можно несколько через запятую)
//   AI_MODEL        необязательно: модель Workers AI (точное имя смотри в каталоге моделей Cloudflare)
//   UPSTREAM_KEY    необязательно, СЕКРЕТ: ключ запасного провайдера
//   UPSTREAM_URL    необязательно: адрес запасного провайдера (по умолчанию Groq)
//   MODEL           необязательно: модель запасного провайдера
//   PROVIDER        необязательно: "upstream", чтобы пропустить Workers AI
//   PER_MINUTE      необязательно: запросов в минуту с одного IP (по умолчанию 10)
//   RATE_LIMITER    необязательно: привязка Cloudflare Rate Limiting (настраивается через wrangler)

const DEFAULT_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const MAX_BODY = 20000;
const MAX_PROMPT = 12000;
const LIMIT_RE = /allocation|quota|limit|too many|4006|429/i;

// Системная инструкция живёт здесь, а не в браузере: через прокси нельзя гонять посторонние запросы.
// Это ограничение на уровне промпта: оно сильно сужает использование, но не является гарантией.
const SYSTEM =
  "Ты помощник сайта «C++ РЕШАТЕЛЬ». Отвечай только на запросы, связанные с программированием на C++ " +
  "и обучением ему (решение задач, проверка кода, учебные задачи и тесты). " +
  "На любые другие запросы отвечай ровно одной фразой: Условие задачи не известно. " +
  "Исключение: служебная проверка связи «Ответь одним словом: ок», на неё ответь: ок. " +
  "Строго соблюдай формат ответа, который задан в запросе.";

const hits = new Map();

function softLimit(ip, limit) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= limit) {
    hits.set(ip, recent);
    return false;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) prune(now);
  return true;
}

// Чистим устаревшие записи, а не сбрасываем всё разом: иначе лимит легко обнулить потоком чужих адресов
function prune(now) {
  for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 60000) hits.delete(k);
  while (hits.size > 5000) hits.delete(hits.keys().next().value);
}

async function viaWorkersAI(env, prompt) {
  const out = await env.AI.run(env.AI_MODEL || DEFAULT_AI_MODEL, {
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: prompt },
    ],
    max_tokens: 3000,
  });
  const text = typeof out === "string" ? out : out && (out.response ?? out.choices?.[0]?.message?.content);
  if (!text) throw new Error("пустой ответ Workers AI");
  return String(text);
}

async function viaUpstream(env, prompt) {
  const base = (env.UPSTREAM_URL || "https://api.groq.com/openai/v1").replace(/\/$/, "");
  const r = await fetch(base + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.UPSTREAM_KEY },
    body: JSON.stringify({
      model: env.MODEL || "llama-3.3-70b-versatile",
      max_completion_tokens: 3000,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: prompt },
      ],
    }),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const d = await r.json();
  const text = d.choices?.[0]?.message?.content;
  if (!text) throw new Error("пустой ответ провайдера");
  return String(text);
}

export default {
  async fetch(req, env) {
    const allowed = String(env.ALLOWED_ORIGIN || "")
      .split(",")
      .map((s) => s.trim().replace(/\/$/, ""))
      .filter(Boolean);
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0] || "null",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
      "Vary": "Origin",
    };
    const json = (o, s = 200) =>
      new Response(JSON.stringify(o), { status: s, headers: { ...cors, "content-type": "application/json" } });

    if (!allowed.length) return json({ error: "Сервер не настроен: задай ALLOWED_ORIGIN" }, 500);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return json({ error: "Только POST" }, 405);
    // Origin подделывается вне браузера, поэтому это только фильтр чужих сайтов, а не защита от атаки
    if (!allowed.includes(origin)) return json({ error: "Запрещённый источник" }, 403);

    // Лимиты: привязка Cloudflare Rate Limiting (если есть) и мягкий лимит в памяти экземпляра
    const ip = req.headers.get("CF-Connecting-IP") || "?";
    const tooMany = () => json({ error: "Слишком много запросов, подожди минуту" }, 429);
    if (env.RATE_LIMITER) {
      try {
        if (!(await env.RATE_LIMITER.limit({ key: ip })).success) return tooMany();
      } catch (e) {}
    }
    if (!softLimit(ip, +env.PER_MINUTE || 10)) return tooMany();

    let body;
    try {
      const raw = await req.text();
      if (raw.length > MAX_BODY) return json({ error: "Слишком большой запрос" }, 413);
      body = JSON.parse(raw);
    } catch {
      return json({ error: "Неверный JSON" }, 400);
    }
    const prompt = String((body && body.prompt) || "").slice(0, MAX_PROMPT);
    if (!prompt.trim()) return json({ error: "Пустой запрос" }, 400);

    const canAI = !!env.AI && env.PROVIDER !== "upstream";
    const canUp = !!env.UPSTREAM_KEY;
    if (!canAI && !canUp) return json({ error: "Сервер не настроен: подключи Workers AI или задай UPSTREAM_KEY" }, 500);

    let text = "";
    let limited = false;
    if (canAI) {
      try {
        text = await viaWorkersAI(env, prompt);
      } catch (e) {
        console.error("workers-ai:", e && e.message);
        limited = LIMIT_RE.test(String((e && e.message) || ""));
      }
    }
    if (!text && canUp) {
      try {
        text = await viaUpstream(env, prompt);
      } catch (e) {
        console.error("upstream:", e && e.message);
      }
    }
    if (!text) {
      return limited
        ? json({ error: "Общий лимит ИИ на сегодня исчерпан." }, 503)
        : json({ error: "ИИ сейчас недоступен, попробуй позже." }, 502);
    }
    return json({ text });
  },
};
