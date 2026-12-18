// 通用工具
const pad = (n) => (n < 10 ? "0" + n : "" + n);

function fmtDate(d) {
  const x = new Date(d);
  return x.getFullYear() + "-" + pad(x.getMonth() + 1) + "-" + pad(x.getDate());
}

function today() {
  return fmtDate(new Date());
}

function addDays(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return fmtDate(d);
}

function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return pad(d.getHours()) + ":" + pad(d.getMinutes());
}

// "MM-DD HH:mm"；当天则只返回 "HH:mm"
function fmtDateTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (isNaN(d.getTime())) return "";
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  if (fmtDate(d) === today()) return hm;
  return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + hm;
}

// 半小时时段列表（从 start 到 end）
function halfHourSlots(start, end) {
  const out = [];
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  let cur = sh * 60 + sm;
  const stop = eh * 60 + em;
  while (cur < stop) {
    out.push(pad(Math.floor(cur / 60)) + ":" + pad(cur % 60));
    cur += 30;
  }
  return out;
}

// 场次状态文案
function slotStatusText(s) {
  if (s === "active") return "进行中";
  if (s === "upcoming") return "未开始";
  return "已结束";
}

const PAY_METHODS = ["立即缴费", "使用场次卡", "团购券核销", "现场缴费"];
const BOOKING_PAY_METHODS = ["立即缴费", "使用包场卡", "团购券核销", "现场缴费"];

const PERIOD_LABELS = { am: "上午", pm: "下午", eve: "晚上" };

const DEFAULT_CARD_PRICES = {
  mixed: { am: 12, pm: 14, eve: 16 },
  booking: { am: 30, pm: 35, eve: 45 },
};

// 6 种卡券定义
const CARD_DEFS = [
  { key: "mixed_am", kind: "mixed", period: "am", name: "拼场·上午场次卡", short: "上午场次卡", price: 12, priceLabel: "¥12" },
  { key: "mixed_pm", kind: "mixed", period: "pm", name: "拼场·下午场次卡", short: "下午场次卡", price: 14, priceLabel: "¥14" },
  { key: "mixed_eve", kind: "mixed", period: "eve", name: "拼场·晚上场次卡", short: "晚上场次卡", price: 16, priceLabel: "¥16" },
  { key: "booking_am", kind: "booking", period: "am", name: "包场·上午包场卡", short: "上午包场卡", price: 30, priceLabel: "¥30" },
  { key: "booking_pm", kind: "booking", period: "pm", name: "包场·下午包场卡", short: "下午包场卡", price: 35, priceLabel: "¥35" },
  { key: "booking_eve", kind: "booking", period: "eve", name: "包场·晚上包场卡", short: "晚上包场卡", price: 45, priceLabel: "¥45" },
];

function parseHHMM(s, fallback) {
  const str = typeof s === "string" && /^\d{1,2}:\d{1,2}$/.test(s) ? s : fallback;
  const parts = str.split(":").map(Number);
  return parts[0] * 60 + parts[1];
}

// 时段结束时间（分钟）：按 config.slots 名称匹配，缺省 上午 12:00、下午 18:00
function slotEndMinutes(config, name, fallback) {
  const slots = config && Array.isArray(config.slots) ? config.slots : [];
  const found = slots.find((s) => s && s.name === name);
  return parseHHMM(found && found.end, fallback);
}

// HH:MM 落入营业时段：am / pm / eve
function periodOfHHMM(hh, config) {
  const t = parseHHMM(hh, "00:00");
  const amEnd = slotEndMinutes(config, "上午", "12:00");
  if (t < amEnd) return "am";
  const pmEnd = slotEndMinutes(config, "下午", "18:00");
  if (t < pmEnd) return "pm";
  return "eve";
}

function cardDef(key) {
  return CARD_DEFS.find((c) => c.key === key) || null;
}

function cardName(key) {
  const def = cardDef(key);
  return def ? def.name : key;
}

function defaultCardPrice(key) {
  const def = cardDef(key);
  return def ? def.price : 0;
}

// 取卡价：config.prices.cardPrices[kind][period]，缺省回退默认价
function cardPrice(config, key) {
  const def = cardDef(key);
  const kind = def ? def.kind : String(key || "").split("_")[0];
  const period = def ? def.period : String(key || "").split("_")[1];
  const prices = config && config.prices && config.prices.cardPrices;
  const v = prices && prices[kind] ? Number(prices[kind][period]) : NaN;
  if (!isNaN(v) && v > 0) return v;
  const d = DEFAULT_CARD_PRICES[kind];
  return d && d[period] ? d[period] : 0;
}

module.exports = {
  today,
  addDays,
  fmtDate,
  fmtTime,
  fmtDateTime,
  halfHourSlots,
  slotStatusText,
  PAY_METHODS,
  BOOKING_PAY_METHODS,
  PERIOD_LABELS,
  CARD_DEFS,
  periodOfHHMM,
  cardPrice,
  cardName,
  cardDef,
  defaultCardPrice,
};
