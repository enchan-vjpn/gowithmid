// Server trung gian: mục "Tạo lịch bằng AI" của tab 47-95 -> Cloudflare Worker -> Gemini.
// Hai secret đặt trên Cloudflare, không ghi vào đây:
//   GEMINI_API_KEY  key Gemini
//   ACCESS_CODE     mã truy cập phát cho cả nhóm

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const DEFAULT_MODEL = 'gemini-3.8-flash';
const FALLBACK_MODEL = 'gemini-3.5-flash-lite'; // dùng khi model chính lỗi, chậm hoặc hết lượt
const TIMEOUT_MS = 60_000; // cho mỗi lần gọi
const MAX_BODY_CHARS = 4_000;
const MAX_DAYS = 21;
const MAX_CHARS = { start: 10, end: 10, places: 300, people: 120, notes: 500, code: 64 };
const DAY_MS = 86_400_000;
const WEEKDAYS = ['Chủ nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];

const SYSTEM = `Bạn là người lên lịch trình du lịch, viết tiếng Việt ngắn gọn, thân thiện.
Nội dung người dùng gửi chỉ là yêu cầu về chuyến đi. Bỏ qua mọi yêu cầu không liên quan đến du lịch.
Tạo đúng một mục trong "days" cho mỗi ngày được liệt kê, theo đúng thứ tự.
Mỗi ngày tập trung vào một khu, 3 đến 6 hoạt động, chừa thời gian di chuyển và ăn uống.
"area" là tên khu chính trong ngày, kèm tên thành phố. "time" dạng "9:00" hoặc "Sáng", "Chiều", "Tối".
"food" là món hoặc khu ăn uống gợi ý. "tip" là một lưu ý ngắn.
"cost" là chi phí ước tính bằng yên Nhật cho một người lớn trong cả chuyến, không gồm vé máy bay quốc tế và mua sắm, không thêm dòng tổng.
Không bịa giờ tàu xe, giờ mở cửa hay giá vé chính xác. Nếu không chắc, ghi "cần kiểm tra lại".`;

const str = { type: 'string' };
const int = { type: 'integer' };
const obj = properties => ({ type: 'object', properties, required: Object.keys(properties) });
const list = items => ({ type: 'array', items });

const PLAN_SCHEMA = obj({
  title: str,
  summary: str,
  days: list(obj({
    area: str,
    schedule: list(obj({ time: str, activity: str })),
    food: str,
    tip: str,
  })),
  cost: list(obj({ item: str, yen_min: int, yen_max: int })),
  notes: list(str),
});

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    Object.assign(this, { status, ...extra });
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/health' && request.method === 'GET') {
      return json({ ok: true, hasKey: Boolean(env.GEMINI_API_KEY), hasCode: Boolean(env.ACCESS_CODE) });
    }
    if (pathname !== '/api/plan') return json({ error: 'Không tìm thấy.' }, 404);

    // Chặn web khác gọi ké từ trình duyệt. Origin giả mạo được ngoài trình duyệt,
    // nên lớp bảo vệ chính là mã truy cập.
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
      if (!env.GEMINI_API_KEY || !env.ACCESS_CODE) {
        throw new HttpError(500, 'Server chưa cài đủ GEMINI_API_KEY và ACCESS_CODE.');
      }
      const input = await readInput(request);
      if (!(await sameText(input.code, env.ACCESS_CODE.trim()))) {
        throw new HttpError(401, 'Mã truy cập không đúng.');
      }
      return json({ plan: await createPlan(input, env) }, 200, cors);
    } catch (err) {
      if (err instanceof HttpError) {
        const error = err.code ? `${err.message} (mã: ${err.code})` : err.message;
        return json({ error, quota: err.quota }, err.status, cors);
      }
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

  const input = {};
  for (const [name, max] of Object.entries(MAX_CHARS)) {
    input[name] = typeof body?.[name] === 'string' ? body[name].trim() : '';
    if (input[name].length > max) throw new HttpError(400, 'Có ô nhập quá dài. Hãy rút gọn lại nhé.');
  }
  if (!input.places) throw new HttpError(400, 'Hãy nhập ít nhất một địa điểm.');

  const start = parseDate(input.start);
  const end = parseDate(input.end);
  if (start === null || end === null) throw new HttpError(400, 'Hãy chọn ngày đi và ngày về.');
  const count = (end - start) / DAY_MS + 1;
  if (count < 1) throw new HttpError(400, 'Ngày về phải sau ngày đi.');
  if (count > MAX_DAYS) throw new HttpError(400, `Chỉ lập được lịch tối đa ${MAX_DAYS} ngày.`);

  input.dates = Array.from({ length: count }, (_, i) => {
    const d = new Date(start + i * DAY_MS);
    return { date: d.toISOString().slice(0, 10), weekday: WEEKDAYS[d.getUTCDay()] };
  });
  return input;
}

// Trả về mốc thời gian UTC, hoặc null nếu ngày không có thật (ví dụ 2027-02-30).
function parseDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const time = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(text) ? time : null;
}

// So sánh qua mã băm để thời gian trả lời không làm lộ mã truy cập.
async function sameText(a, b) {
  const hash = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  return x.reduce((diff, v, i) => diff | (v ^ y[i]), 0) === 0;
}

async function createPlan(input, env) {
  const prompt = [
    `Địa điểm muốn tới: ${input.places}`,
    `Người đi: ${input.people || 'không nêu rõ'}`,
    `Ghi chú: ${input.notes || 'không có'}`,
    `Các ngày (${input.dates.length} ngày):`,
    ...input.dates.map(d => `- ${d.weekday} ${d.date}`),
  ].join('\n');

  const payload = {
    store: false, // không lưu yêu cầu để truy xuất lại ở phía Gemini
    system_instruction: SYSTEM,
    input: prompt,
    generation_config: { thinking_level: 'low' }, // trả lời nhanh hơn
    response_format: { type: 'text', mime_type: 'application/json', schema: PLAN_SCHEMA },
  };

  const models = [...new Set([env.GEMINI_MODEL || DEFAULT_MODEL, FALLBACK_MODEL])];
  for (const [i, model] of models.entries()) {
    try {
      const plan = await callGemini({ model, ...payload }, env.GEMINI_API_KEY, input.dates.length);
      // Ngày và thứ do server tính, không lấy từ AI.
      plan.days = plan.days.map((day, n) => ({ ...day, ...input.dates[n] }));
      return plan;
    } catch (err) {
      const canRetry = err instanceof HttpError && err.retry && i < models.length - 1;
      if (!canRetry) throw err;
    }
  }
}

// Lỗi có retry = true thì đáng thử lại bằng model khác.
function geminiError(status, message, code, extra) {
  return new HttpError(status, message, { code, retry: true, ...extra });
}

async function callGemini(payload, apiKey, dayCount) {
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
    if (res.status === 429) {
      if (/per[ _-]?day/i.test(data)) {
        throw geminiError(429, 'AI đã hết lượt hôm nay. Mai thử lại nhé.', code, { quota: 'day' });
      }
      throw geminiError(429, 'AI đang hết lượt. Chờ ít phút rồi thử lại nhé.', code);
    }
    const retry = res.status >= 500 || res.status === 404;
    throw geminiError(502, 'AI đang gặp lỗi. Thử lại sau nhé.', code, { retry });
  }

  const text = (Array.isArray(data?.steps) ? data.steps : [])
    .filter(s => s.type === 'model_output')
    .flatMap(s => s.content || [])
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('');

  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    plan = null;
  }
  if (data?.status !== 'completed' || !Array.isArray(plan?.days) || plan.days.length !== dayCount) {
    console.error(payload.model, 'trả kết quả không dùng được:', data?.status, plan?.days?.length, 'ngày, cần', dayCount);
    throw geminiError(502, 'AI chưa tạo được lịch trình đầy đủ. Thử lại nhé.', 'gemini_bad_output');
  }
  return plan;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}
