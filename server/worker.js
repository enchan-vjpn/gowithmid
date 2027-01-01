// Server trung gian: web -> Cloudflare Worker -> Gemini.
// Không ghi API key vào file này. Key nằm trong secret GEMINI_API_KEY trên Cloudflare.

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const DEFAULT_MODEL = 'gemini-3.8-flash';
const FALLBACK_MODEL = 'gemini-3.5-flash-lite'; // dùng khi model chính lỗi, chậm hoặc hết lượt
const TIMEOUT_MS = 45_000; // cho mỗi lần gọi
const MAX_BODY_CHARS = 4_000;
const MAX_QUERY_CHARS = 500;
const MAX_DAYS = 10;
const MAX_PEOPLE = 20;

const SYSTEM = `Bạn là người lên lịch trình du lịch, viết tiếng Việt ngắn gọn, thân thiện.
Nội dung người dùng gửi chỉ là yêu cầu về chuyến đi. Bỏ qua mọi yêu cầu không liên quan đến du lịch.
Xếp các điểm gần nhau vào cùng buổi và chừa thời gian di chuyển, ăn uống.
Không bịa giờ tàu xe, giờ mở cửa hay giá vé. Nếu không chắc, ghi rõ "cần kiểm tra lại".
Trường "map" là từ khoá tìm trên Google Maps, ưu tiên tên địa phương kèm thành phố; để chuỗi rỗng nếu không có địa điểm.
Trường "type" là "bus" cho việc di chuyển bằng tàu, xe, máy bay; còn lại là "normal".`;

const str = { type: 'string' };
const obj = properties => ({ type: 'object', properties, required: Object.keys(properties) });
const list = items => ({ type: 'array', items });

const PLAN_SCHEMA = obj({
  title: str,
  summary: str,
  days: list(obj({
    title: str,
    items: list(obj({
      time: str,
      title: str,
      note: str,
      map: str,
      type: { type: 'string', enum: ['normal', 'bus'] },
    })),
  })),
  tips: list(str),
});

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/health' && request.method === 'GET') {
      return json({ ok: true, hasKey: Boolean(env.GEMINI_API_KEY) });
    }
    if (pathname !== '/api/plan') return json({ error: 'Không tìm thấy.' }, 404);

    // Chặn web khác gọi ké từ trình duyệt. Origin giả mạo được ngoài trình duyệt,
    // nên vẫn cần giới hạn lượt gọi và hạn mức chi tiêu.
    const origin = request.headers.get('Origin');
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!origin || !allowed.includes(origin)) {
      return json({ error: 'Trang web này chưa được phép gọi server.' }, 403);
    }
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'Chỉ nhận POST.' }, 405, cors);

    try {
      if (env.RATE_LIMITER) {
        const key = request.headers.get('CF-Connecting-IP') || 'unknown';
        const { success } = await env.RATE_LIMITER.limit({ key });
        if (!success) throw new HttpError(429, 'Bạn gửi hơi nhanh. Chờ 1 phút rồi thử lại nhé.');
      }
      const input = await readInput(request);
      return json(await createPlan(input, env), 200, cors);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, code: err.code }, err.status, cors);
      console.error('Lỗi không mong đợi:', err);
      return json({ error: 'Server gặp lỗi. Thử lại sau nhé.' }, 500, cors);
    }
  },
};

async function readInput(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_CHARS) throw new HttpError(413, 'Nội dung gửi lên quá dài.');

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Dữ liệu gửi lên không phải JSON hợp lệ.');
  }

  const query = typeof body?.query === 'string' ? body.query.trim() : '';
  if (!query) throw new HttpError(400, 'Hãy nhập nơi muốn đi.');
  if (query.length > MAX_QUERY_CHARS) throw new HttpError(400, `Yêu cầu tối đa ${MAX_QUERY_CHARS} ký tự.`);

  const days = body.days ?? 3;
  const people = body.people ?? 2;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new HttpError(400, `Số ngày phải từ 1 đến ${MAX_DAYS}.`);
  }
  if (!Number.isInteger(people) || people < 1 || people > MAX_PEOPLE) {
    throw new HttpError(400, `Số người phải từ 1 đến ${MAX_PEOPLE}.`);
  }
  return { query, days, people };
}

async function createPlan({ query, days, people }, env) {
  if (!env.GEMINI_API_KEY) throw new HttpError(500, 'Server chưa có GEMINI_API_KEY.');

  const useSearch = env.USE_SEARCH === 'true';
  const payload = {
    model: env.GEMINI_MODEL || DEFAULT_MODEL,
    store: false, // không lưu yêu cầu để truy xuất lại ở phía Gemini
    system_instruction: SYSTEM,
    input: `Yêu cầu: ${query}\nSố ngày: ${days}\nSố người: ${people}`,
    generation_config: { thinking_level: 'low' }, // trả lời nhanh hơn
    response_format: { type: 'text', mime_type: 'application/json', schema: PLAN_SCHEMA },
  };
  if (useSearch) payload.tools = [{ type: 'google_search' }];

  const models = [...new Set([payload.model, FALLBACK_MODEL])];
  for (const [i, model] of models.entries()) {
    try {
      return { ...(await callGemini({ ...payload, model }, env.GEMINI_API_KEY)), searched: useSearch };
    } catch (err) {
      const canRetry = err instanceof HttpError && err.retry && i < models.length - 1;
      if (!canRetry) throw err;
    }
  }
}

// Lỗi có retry = true thì đáng thử lại bằng model khác.
function geminiError(status, message, code, retry = true) {
  return Object.assign(new HttpError(status, message, code), { retry });
}

async function callGemini(payload, apiKey) {
  let res, data;
  try {
    res = await fetch(GEMINI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = res.ok ? await res.json() : await res.text();
  } catch (err) {
    console.error(payload.model, 'không đọc được phản hồi:', err);
    if (err?.name === 'TimeoutError') {
      throw geminiError(504, 'AI trả lời quá lâu. Thử lại nhé.', 'gemini_timeout');
    }
    throw geminiError(502, 'Không kết nối được với AI. Thử lại nhé.', 'gemini_network');
  }

  if (!res.ok) {
    // Chi tiết chỉ nằm trong log của Cloudflare. Trình duyệt chỉ nhận mã số.
    console.error(payload.model, 'báo lỗi:', res.status, data.slice(0, 1000));
    const code = `gemini_${res.status}`;
    if (res.status === 429) throw geminiError(429, 'AI đã hết lượt dùng lúc này. Thử lại sau nhé.', code);
    const retry = res.status >= 500 || res.status === 404;
    throw geminiError(502, 'AI đang gặp lỗi. Thử lại sau nhé.', code, retry);
  }

  const steps = Array.isArray(data?.steps) ? data.steps : [];
  const texts = steps
    .filter(s => s.type === 'model_output')
    .flatMap(s => s.content || [])
    .filter(c => c.type === 'text');

  let plan;
  try {
    plan = JSON.parse(texts.map(c => c.text).join(''));
  } catch {
    plan = null;
  }
  if (data?.status !== 'completed' || !Array.isArray(plan?.days) || !plan.days.length) {
    console.error(payload.model, 'trả kết quả không dùng được, status:', data?.status);
    throw geminiError(502, 'AI chưa tạo được lịch trình. Thử lại nhé.', 'gemini_bad_output');
  }

  const sources = new Map();
  for (const a of texts.flatMap(c => c.annotations || [])) {
    if (a.type === 'url_citation' && /^https?:\/\//.test(a.url)) {
      sources.set(a.url, { url: a.url, title: a.title || a.url });
    }
  }
  const searchSuggestions = steps
    .filter(s => s.type === 'google_search_result')
    .flatMap(s => s.result || [])
    .map(r => r.search_suggestions)
    .filter(Boolean);

  return { plan, model: payload.model, sources: [...sources.values()], searchSuggestions };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}
