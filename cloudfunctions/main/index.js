// 云函数 main —— 羽毛球俱乐部拼场/包场预约与实时人数统计
const cloud = require("wx-server-sdk");
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const TZ = 8 * 3600 * 1000; // 北京时间 UTC+8
const ACTIVE_RES = ["有效", "已到场", "已离场"]; // 视为"有效预约"的状态
const COLLECTIONS = ["users", "config", "courts", "sessions", "reservations", "bookings", "attendances", "bills", "billRuns", "rechargeOrders"];
let collectionsEnsured = false;

// 时段与卡种
const PERIOD_KEYS = ["am", "pm", "eve"];
const CARD_KEYS = ["mixed_am", "mixed_pm", "mixed_eve", "booking_am", "booking_pm", "booking_eve"];
const SLOT_PERIOD = { "上午": "am", "下午": "pm", "晚上": "eve" };
const RESERVE_PAY_METHODS = ["立即缴费", "使用场次卡", "团购券核销", "现场缴费"];
const BOOKING_PAY_METHODS = ["立即缴费", "使用包场卡", "团购券核销", "现场缴费"];
const GROUP_BUY_MSG = "团购券核销功能尚在开发中，请选择其他付款方式";

// ---------- 时间工具 ----------
function bj(ts) { return new Date((ts || Date.now()) + TZ); }
function dateStr(ts) { return bj(ts).toISOString().slice(0, 10); }
function hhmm(ts) { return bj(ts).toISOString().slice(11, 16); }
function nowMs() { return Date.now(); }
function bjMs(date, hhmmStr) { return new Date(`${date}T${hhmmStr}:00+08:00`).getTime(); }
function toMin(hh) {
  const [h, m] = hh.split(":").map(Number);
  return h * 60 + m;
}

// ---------- 默认配置 ----------
const DEFAULT_CONFIG = {
  type: "config",
  ownerOpenid: "",
  courtsMixed: 2,     // 拼场区场地数 n
  courtsBooking: 1,   // 包场区场地数 m
  capacityPerCourt: 8,
  lightEvery: 4,
  graceMin: 15,       // 缺席/挤占宽限分钟
  slots: [
    { name: "上午", start: "09:00", end: "12:00" },
    { name: "下午", start: "14:00", end: "18:00" },
    { name: "晚上", start: "19:00", end: "22:00" },
  ],
  prices: {
    mixed: 20,          // 拼场费
    ballTotal: 80,      // 晚上场总球费（均摊）
    ballFemaleDiscount: 3,
    cardPrices: {
      mixed: { am: 12, pm: 14, eve: 16 },
      booking: { am: 30, pm: 35, eve: 45 },
    },
  },
};

function cloneDefaultConfig() { return JSON.parse(JSON.stringify(DEFAULT_CONFIG)); }

function numOr(v, d) {
  if (v === undefined || v === null || v === "") return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

// 合并默认配置（老配置缺 cardPrices 时补齐；忽略旧 prices.booking）
function mergeConfig(raw) {
  const cfg = raw || {};
  const dp = DEFAULT_CONFIG.prices;
  const rp = (cfg.prices && typeof cfg.prices === "object") ? cfg.prices : {};
  const rcp = (rp.cardPrices && typeof rp.cardPrices === "object") ? rp.cardPrices : {};
  const rm = (rcp.mixed && typeof rcp.mixed === "object") ? rcp.mixed : {};
  const rb = (rcp.booking && typeof rcp.booking === "object") ? rcp.booking : {};
  const prices = {
    mixed: numOr(rp.mixed, dp.mixed),
    ballTotal: numOr(rp.ballTotal, dp.ballTotal),
    ballFemaleDiscount: numOr(rp.ballFemaleDiscount, dp.ballFemaleDiscount),
    cardPrices: {
      mixed: {
        am: numOr(rm.am, dp.cardPrices.mixed.am),
        pm: numOr(rm.pm, dp.cardPrices.mixed.pm),
        eve: numOr(rm.eve, dp.cardPrices.mixed.eve),
      },
      booking: {
        am: numOr(rb.am, dp.cardPrices.booking.am),
        pm: numOr(rb.pm, dp.cardPrices.booking.pm),
        eve: numOr(rb.eve, dp.cardPrices.booking.eve),
      },
    },
  };
  const slots = Array.isArray(cfg.slots) && cfg.slots.length ? cfg.slots : DEFAULT_CONFIG.slots;
  return { ...DEFAULT_CONFIG, ...cfg, slots, prices, type: "config" };
}

// 首次调用时并行校验全部集合，缺失则自动创建（已存在则忽略），避免手动建表
async function ensureCollections() {
  if (collectionsEnsured) return;
  let allOk = true;
  await Promise.all(COLLECTIONS.map(async (name) => {
    try {
      await db.collection(name).limit(1).get();
    } catch (e) {
      try {
        await db.createCollection(name);
      } catch (e2) {
        const msg = (e2 && e2.message) || String(e2);
        if (!/exist|已存在/i.test(msg)) allOk = false;
      }
    }
  }));
  collectionsEnsured = allOk;
}

const DEFAULT_CONFIG_ID = "main_config";

async function getConfig() {
  const r = await db.collection("config").where({ type: "config" }).get();
  if (r.data.length) {
    const c = r.data[0];
    // 旧配置缺 ownerOpenid 字段时先补为空串，保证 initData 的 CAS 可匹配
    if (typeof c.ownerOpenid !== "string") {
      await db.collection("config").doc(c._id).update({ data: { ownerOpenid: "" } });
      c.ownerOpenid = "";
    }
    return mergeConfig(c);
  }
  // 无配置时用固定 _id 创建，避免并发首调产生两份默认配置
  const def = cloneDefaultConfig();
  def._id = DEFAULT_CONFIG_ID;
  let createdDoc = def;
  try {
    await db.collection("config").add({ data: def });
  } catch (e) {
    const back = await db.collection("config").doc(DEFAULT_CONFIG_ID).get().catch(() => null);
    if (back && back.data) {
      createdDoc = back.data;
      if (typeof createdDoc.ownerOpenid !== "string") {
        await db.collection("config").doc(DEFAULT_CONFIG_ID).update({ data: { ownerOpenid: "" } }).catch(() => null);
        createdDoc.ownerOpenid = "";
      }
    } else {
      const r2 = await db.collection("config").where({ type: "config" }).get();
      if (r2.data.length) {
        const c2 = r2.data[0];
        if (typeof c2.ownerOpenid !== "string") {
          await db.collection("config").doc(c2._id).update({ data: { ownerOpenid: "" } });
          c2.ownerOpenid = "";
        }
        return mergeConfig(c2);
      }
      throw e;
    }
  }
  return mergeConfig(createdDoc);
}

// ---------- 时段 / 卡券工具 ----------
function periodOfSlot(slotName) {
  return SLOT_PERIOD[slotName] || "pm";
}
function periodOfHHMM(hhmmStr, config) {
  const slots = (config && Array.isArray(config.slots) && config.slots.length) ? config.slots : DEFAULT_CONFIG.slots;
  const am = slots.find((s) => s.name === "上午");
  const pm = slots.find((s) => s.name === "下午");
  const amEnd = am ? toMin(am.end) : 12 * 60;
  const pmEnd = pm ? toMin(pm.end) : 18 * 60;
  const t = typeof hhmmStr === "string" ? toMin(hhmmStr) : 12 * 60;
  if (t < amEnd) return "am";
  if (t < pmEnd) return "pm";
  return "eve";
}
function periodOfArrive(arriveSlot, config) {
  return periodOfHHMM(arriveSlot, config);
}
function periodOfNow(config) {
  return periodOfHHMM(hhmm(), config);
}

function zeroCards() {
  const o = {};
  for (const k of CARD_KEYS) o[k] = 0;
  return o;
}
function normalizeCards(c) {
  const out = {};
  const src = (c && typeof c === "object") ? c : {};
  for (const k of CARD_KEYS) {
    const n = Number(src[k]);
    out[k] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  return out;
}
function cardCount(user, cardKey) {
  const cards = normalizeCards(user && user.cards);
  return cards[cardKey] || 0;
}

// 老用户 cards 字段缺失/不完整时先补零对象，保证后续 _.inc 生效
async function ensureUserCardsField(user) {
  if (!user) return zeroCards();
  const src = user.cards;
  let missing = !src || typeof src !== "object";
  if (!missing) {
    for (const k of CARD_KEYS) {
      if (src[k] === undefined || src[k] === null || !Number.isFinite(Number(src[k]))) { missing = true; break; }
    }
  }
  const norm = normalizeCards(src);
  if (missing) {
    await db.collection("users").doc(user._id).update({ data: { cards: norm } });
    user.cards = norm;
  }
  return user.cards;
}

async function incCard(userId, cardKey, delta) {
  await db.collection("users").doc(userId).update({ data: { ["cards." + cardKey]: _.inc(delta) } });
}
// 原子扣余额：仅当 balance >= amount 时扣减，返回是否成功
async function deductBalance(userId, amount) {
  const amt = Number(amount) || 0;
  if (amt <= 0) return true;
  const r = await db.collection("users")
    .where({ _id: userId, balance: _.gte(amt) })
    .update({ data: { balance: _.inc(-amt) } });
  return !!(r && r.stats && r.stats.updated === 1);
}
// 原子扣卡：仅当对应卡种 >= 1 时扣减，返回是否成功
async function deductCard(userId, cardKey) {
  const r = await db.collection("users")
    .where({ _id: userId, ["cards." + cardKey]: _.gte(1) })
    .update({ data: { ["cards." + cardKey]: _.inc(-1) } });
  return !!(r && r.stats && r.stats.updated === 1);
}
function requireBalance(user, amount, msg) {
  if ((Number(user && user.balance) || 0) < amount) throw new Error(msg || "余额不足，请先充值");
}
function requireCard(user, cardKey, msg) {
  if (cardCount(user, cardKey) < 1) throw new Error(msg);
}
function isBallFeeBill(b) {
  return !b || !b.type || b.type === "球费";
}
// 晚间场到场统计（按 userId 去重，无 userId 跳过；性别取考勤记录，缺省男）
function computeEveningStats(attList) {
  const seen = {};
  let male = 0, female = 0;
  for (const a of (attList || [])) {
    if (!a || !a.userId || seen[a.userId]) continue;
    seen[a.userId] = true;
    const g = a.gender || "男";
    if (g === "女") female++; else male++;
  }
  return { male, female, total: male + female };
}

// ---------- 账单工具 ----------
function billAmount(b) {
  if (!b) return 0;
  return Number(b.amount !== undefined ? b.amount : b.ballFee) || 0;
}
function normalizeBill(b) {
  return { ...b, type: b.type || "球费", amount: billAmount(b), status: b.status || "待付" };
}
function newBillDoc(fields) {
  const createdAt = fields.createdAt !== undefined ? fields.createdAt : nowMs();
  return {
    userId: fields.userId,
    nickname: fields.nickname || "",
    type: fields.type,
    refId: fields.refId || "",
    date: fields.date || "",
    slot: fields.slot || "",
    period: fields.period || "",
    amount: Number(fields.amount) || 0,
    cardKey: fields.cardKey || "",
    payMethod: fields.payMethod || "现场缴费",
    status: fields.status || "待付",
    dueAt: fields.dueAt !== undefined ? fields.dueAt : createdAt,
    createdAt,
    paidAt: fields.paidAt !== undefined ? fields.paidAt : null,
    paidBy: fields.paidBy || "",
    cancelledAt: fields.cancelledAt !== undefined ? fields.cancelledAt : null,
  };
}

function mapReservePayMethod(m) {
  if (m === "余额支付" || m === "立即缴费") return "立即缴费";
  if (m === "卡券抵扣" || m === "使用场次卡") return "使用场次卡";
  return m || "现场缴费";
}
function mapBookingPayMethod(m) {
  if (m === "余额支付" || m === "立即缴费") return "立即缴费";
  if (m === "卡券抵扣" || m === "使用包场卡") return "使用包场卡";
  return m || "现场缴费";
}

// 账单已付后的关联同步（预约/包场/考勤）
async function syncPaidRefs(bill, pm) {
  const type = bill.type || "球费";
  const jobs = [];
  if (bill.refId) {
    if (type === "拼场预约" || type === "拼场散客") {
      jobs.push(db.collection("reservations").doc(bill.refId)
        .update({ data: { paid: true, payMethod: mapReservePayMethod(pm) } }).catch(() => null));
    } else if (type === "包场预约") {
      jobs.push(db.collection("bookings").doc(bill.refId)
        .update({ data: { paid: true, payMethod: mapBookingPayMethod(pm) } }).catch(() => null));
    }
  }
  jobs.push(db.collection("attendances")
    .where({ billId: bill._id })
    .update({ data: { paid: true, payMethod: pm } }).catch(() => null));
  await Promise.all(jobs);
}

// CAS 抢占账单：仅待付可置为已付
async function claimBillPaid(billId, patch) {
  const res = await db.collection("bills")
    .where({ _id: billId, status: "待付" })
    .update({ data: patch });
  return !!(res && res.stats && res.stats.updated === 1);
}

async function clearUnpaidIfNone(userId) {
  if (!userId) return;
  try {
    const unpaid = await db.collection("bills").where({ userId, status: "待付" }).count();
    if (unpaid.total === 0) {
      await db.collection("users").doc(userId).update({ data: { hasUnpaidBill: false } }).catch(() => null);
    }
  } catch (e) { /* ignore */ }
}

// 批量清除欠费标记（每组 10 个并发）
async function clearUnpaidMany(uids) {
  const list = [];
  const seen = {};
  for (const uid of (uids || [])) {
    if (uid && !seen[uid]) { seen[uid] = true; list.push(uid); }
  }
  for (const group of chunkArray(list, 10)) {
    await Promise.all(group.map((uid) => clearUnpaidIfNone(uid)));
  }
}

// 原路退款（不修改账单状态）
async function refundBillUser(bill) {
  if (!bill) return;
  const type = bill.type || "球费";
  const pm = bill.payMethod || "";
  const uid = bill.userId;
  if (!uid) return;
  if (pm === "立即缴费" || pm === "余额支付") {
    const amt = billAmount(bill);
    if (amt > 0) {
      await db.collection("users").doc(uid).update({ data: { balance: _.inc(amt) } }).catch(() => null);
    }
  } else if (pm === "使用场次卡" || pm === "使用包场卡" || pm === "卡券抵扣") {
    let cardKey = bill.cardKey || "";
    if (!cardKey) {
      if (type === "拼场预约" || type === "拼场散客") cardKey = "mixed_" + (bill.period || periodOfSlot(bill.slot));
      else if (type === "包场预约" || type === "包场续费") cardKey = "booking_" + (bill.period || "");
    }
    if (cardKey && CARD_KEYS.indexOf(cardKey) >= 0) {
      const u = await db.collection("users").doc(uid).get().then((r) => r.data).catch(() => null);
      if (u) {
        await ensureUserCardsField(u).catch(() => null);
        await incCard(uid, cardKey, 1).catch(() => null);
      }
    }
  }
}

// 取消账单：两步 CAS 抢占（先已付后退款，再待付），置已取消
async function cancelBillWithRefund(bill) {
  if (!bill || !bill._id) return false;
  const now = nowMs();
  const paidRes = await db.collection("bills")
    .where({ _id: bill._id, status: "已付" })
    .update({ data: { status: "已取消", cancelledAt: now } });
  if (paidRes && paidRes.stats && paidRes.stats.updated === 1) {
    await refundBillUser(bill);
    return true;
  }
  const pendingRes = await db.collection("bills")
    .where({ _id: bill._id, status: "待付" })
    .update({ data: { status: "已取消", cancelledAt: now } });
  return !!(pendingRes && pendingRes.stats && pendingRes.stats.updated === 1);
}

// ---------- 用户 ----------
function sanitizeUser(u) {
  if (!u) return null;
  const out = { ...u, cards: normalizeCards(u.cards) };
  delete out.coupons;
  return out;
}

async function getUserByOpenid(openid) {
  const r = await db.collection("users").where({ openid }).get();
  return r.data[0] || null;
}

async function ensureUser(openid) {
  let u = await getUserByOpenid(openid);
  if (!u) {
    const doc = {
      openid,
      nickname: "",
      gender: "男",
      role: "user",
      balance: 0,
      cards: zeroCards(),
      hasUnpaidBill: false,
      code: String(Math.floor(100000 + Math.random() * 900000)),
      createdAt: nowMs(),
    };
    const res = await db.collection("users").add({ data: doc });
    doc._id = res._id;
    u = doc;
  }
  return u;
}

async function fetchFreshUser(userId, fallback) {
  const r = await db.collection("users").doc(userId).get().catch(() => null);
  const u = r && r.data;
  if (u) {
    if (!u._id) u._id = userId;
    return u;
  }
  return fallback;
}

function requireRole(user, roles) {
  if (!user || roles.indexOf(user.role) < 0) throw new Error("无权限");
}

// 判断场次状态（今天）
function slotStatus(slot, curHhmm) {
  if (curHhmm < slot.start) return "upcoming";
  if (curHhmm >= slot.end) return "ended";
  return "active";
}

// 计算球费：男生 x 元、女生 x-discount 元，整数四舍五入，金额非负
function ballFees(maleCount, femaleCount, total, discount) {
  const n = maleCount + femaleCount;
  if (n === 0) return { male: 0, female: 0 };
  const x = Math.round((total + discount * femaleCount) / n);
  const male = Math.max(0, x);
  const female = Math.max(0, male - discount);
  return { male, female };
}

// 会话计数文档 id
function sessionId(date, slot) { return `${date}_${slot}`; }

async function ensureSession(date, slot, capacity) {
  const id = sessionId(date, slot);
  try {
    const r = await db.collection("sessions").doc(id).get();
    return r.data;
  } catch (e) {
    const doc = { date, slot, capacity, reservedCount: 0 };
    await db.collection("sessions").doc(id).set({ data: doc });
    return doc;
  }
}

async function countReservations(date, slot, paid) {
  const r = await db.collection("reservations")
    .where({ date, slot, paid, status: _.in(ACTIVE_RES) }).count();
  return r.total;
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ---------- 看板 ----------
async function computeBoard(openid) {
  const config = await getConfig();
  const date = dateStr();
  const curHhmm = hhmm();
  const cap = config.courtsMixed * config.capacityPerCourt;

  const [slotData, inProgress, meUser] = await Promise.all([
    Promise.all(config.slots.map(async (s) => {
      const [att, hard, soft] = await Promise.all([
        db.collection("attendances").where({ date, slot: s.name, active: true }).count(),
        countReservations(date, s.name, true),
        countReservations(date, s.name, false),
      ]);
      return { s, attendance: att.total, hard, soft };
    })),
    db.collection("bookings").where({ date, status: "进行中" }).count(),
    openid ? getUserByOpenid(openid) : Promise.resolve(null),
  ]);

  const slots = slotData.map(({ s, attendance, hard, soft }) => {
    const light = Math.min(Math.floor(attendance / config.lightEvery), config.courtsMixed);
    const isFull = attendance >= cap;
    return {
      name: s.name,
      start: s.start,
      end: s.end,
      attendance,
      light,
      capacity: cap,
      isFull,
      reserved: { hard, soft },
      status: slotStatus(s, curHhmm),
    };
  });

  const bookingFree = Math.max(0, config.courtsBooking - inProgress.total);
  const me = meUser ? sanitizeUser(meUser) : null;

  return {
    date,
    config: { ...config, capacity: cap },
    slots,
    bookingFree,
    bookingInProgress: inProgress.total,
    me,
  };
}

// ---------- 拼场预约 ----------
async function reserve(openid, payload) {
  const p = payload || {};
  const { date, slot, payMethod, arriveSlot } = p;
  if (!date || !slot) throw new Error("缺少日期或场次");
  const [config, user] = await Promise.all([getConfig(), ensureUser(openid)]);
  if (user.hasUnpaidBill) throw new Error("有未结清账单，请先结清后再预约");

  const s = config.slots.find((x) => x.name === slot);
  if (!s) throw new Error("无效场次");
  if (date < dateStr() || (date === dateStr() && hhmm() >= s.end)) throw new Error("该场次已结束");
  if (RESERVE_PAY_METHODS.indexOf(payMethod) < 0) throw new Error("无效的付款方式");
  if (payMethod === "团购券核销") throw new Error(GROUP_BUY_MSG);
  if (payMethod === "现场缴费" && !arriveSlot) throw new Error("未付费预约需选择预计到场时段");

  const exist = await db.collection("reservations")
    .where({ openid, date, slot, status: _.in(ACTIVE_RES) }).get();
  if (exist.data.length) throw new Error("已预约该场次，请勿重复预约");

  const period = periodOfSlot(slot);
  const cardKey = "mixed_" + period;
  const amount = Number(config.prices.mixed) || 0;
  const paid = payMethod !== "现场缴费";
  if (payMethod === "立即缴费") requireBalance(user, amount);
  else if (payMethod === "使用场次卡") requireCard(user, cardKey, "没有对应的场次卡");

  const cap = config.courtsMixed * config.capacityPerCourt;
  await ensureSession(date, slot, cap);
  const sid = sessionId(date, slot);
  // 乐观锁：仅当 reservedCount < capacity 时原子 +1，否则预约已满
  const up = await db.collection("sessions")
    .where({ _id: sid, reservedCount: _.lt(cap) })
    .update({ data: { reservedCount: _.inc(1) } });
  if (!up.stats || up.stats.updated === 0) throw new Error("预约已满");

  const now = nowMs();
  const nickname = user.nickname || ("球友" + user.code);
  let reservationId = null;
  let billId = null;
  let balanceDeducted = false;
  let cardDeducted = false;
  let bizErr = "";
  try {
    const add = await db.collection("reservations").add({
      data: {
        openid, userId: user._id, nickname,
        date, slot, period, payMethod, paid,
        arriveSlot: paid ? (arriveSlot || null) : arriveSlot,
        billId: "",
        status: "有效",
        createdAt: now,
      },
    });
    reservationId = add._id;

    if (payMethod === "立即缴费") {
      const ok = await deductBalance(user._id, amount);
      if (!ok) { bizErr = "余额不足，请先充值"; throw new Error(bizErr); }
      balanceDeducted = true;
    } else if (payMethod === "使用场次卡") {
      await ensureUserCardsField(user);
      const ok = await deductCard(user._id, cardKey);
      if (!ok) { bizErr = "没有对应的场次卡"; throw new Error(bizErr); }
      cardDeducted = true;
    }

    const bAdd = await db.collection("bills").add({
      data: newBillDoc({
        userId: user._id, nickname, type: "拼场预约", refId: reservationId,
        date, slot, period, amount, cardKey, payMethod,
        status: paid ? "已付" : "待付",
        dueAt: bjMs(date, s.end),
        createdAt: now,
        paidAt: paid ? now : null,
        paidBy: paid ? "用户线上" : "",
      }),
    });
    billId = bAdd._id;
    await db.collection("reservations").doc(reservationId).update({ data: { billId } });
  } catch (e) {
    const rb = [];
    if (billId) rb.push(db.collection("bills").doc(billId).remove().catch(() => null));
    if (reservationId) rb.push(db.collection("reservations").doc(reservationId).remove().catch(() => null));
    rb.push(db.collection("sessions")
      .where({ _id: sid, reservedCount: _.gt(0) })
      .update({ data: { reservedCount: _.inc(-1) } }).catch(() => null));
    if (balanceDeducted) rb.push(db.collection("users").doc(user._id).update({ data: { balance: _.inc(amount) } }).catch(() => null));
    if (cardDeducted) rb.push(db.collection("users").doc(user._id).update({ data: { ["cards." + cardKey]: _.inc(1) } }).catch(() => null));
    await Promise.all(rb);
    throw new Error(bizErr || "预约失败，请重试");
  }
  return { success: true, reservationId, billId };
}

async function cancelReserve(openid, payload) {
  const { reservationId } = payload || {};
  const user = await ensureUser(openid);
  const r = await db.collection("reservations").doc(reservationId).get().catch(() => null);
  if (!r || !r.data) throw new Error("预约不存在");
  if (r.data.userId !== user._id) throw new Error("只能取消自己的预约");
  if (r.data.status !== "有效") throw new Error("该预约已不可取消");

  const config = await getConfig();
  const s = config.slots.find((x) => x.name === r.data.slot);
  const today = dateStr();
  if (r.data.date < today || (r.data.date === today && s && hhmm() >= s.start)) {
    throw new Error("场次已开始，无法取消");
  }

  const now = nowMs();
  // CAS 抢占主记录：仅有效预约可取消
  const cas = await db.collection("reservations")
    .where({ _id: reservationId, status: "有效" })
    .update({ data: { status: "取消", cancelledAt: now } });
  if (!cas || !cas.stats || cas.stats.updated !== 1) {
    const fresh = await db.collection("reservations").doc(reservationId).get().catch(() => null);
    if (!fresh || !fresh.data) throw new Error("预约不存在");
    if (fresh.data.userId !== user._id) throw new Error("只能取消自己的预约");
    throw new Error("该预约已不可取消");
  }

  const billRes = await db.collection("bills")
    .where({ refId: reservationId, type: "拼场预约" }).limit(1).get();
  const bill = billRes.data[0] || null;

  const jobs = [
    db.collection("sessions")
      .where({ _id: sessionId(r.data.date, r.data.slot), reservedCount: _.gt(0) })
      .update({ data: { reservedCount: _.inc(-1) } }),
  ];
  if (bill) jobs.push(cancelBillWithRefund(bill));
  await Promise.all(jobs);
  await clearUnpaidIfNone(user._id);
  return { success: true };
}

// ---------- 签到 / 签退 ----------
function currentSlotName(config) {
  const cur = hhmm();
  const s = config.slots.find((x) => cur >= x.start && cur < x.end);
  if (s) return s.name;
  const upcoming = config.slots.find((x) => cur < x.start);
  return upcoming ? upcoming.name : config.slots[config.slots.length - 1].name;
}

async function checkin(openid, payload) {
  const p = payload || {};
  const [config, user] = await Promise.all([getConfig(), ensureUser(openid)]);
  if (user.hasUnpaidBill) throw new Error("有未结清账单，请先结清后再入场");

  const today = dateStr();
  const now = nowMs();
  const nickname = user.nickname || ("球友" + user.code);

  // 1) 包场签到优先：该用户今天有「预约/进行中」包场
  const bkRes = await db.collection("bookings")
    .where({ userId: user._id, date: today, status: _.in(["预约", "进行中"]) }).limit(1).get();
  const booking = bkRes.data[0] || null;
  if (booking) {
    const activeBk = await db.collection("attendances")
      .where({ userId: user._id, active: true, kind: "包场" }).get();
    if (activeBk.data.length) throw new Error("当前已签到在场，请勿重复签到");
    const att = await db.collection("attendances").add({
      data: {
        openid, userId: user._id, date: today, slot: "包场", kind: "包场",
        checkInAt: now, checkInBy: "扫码", checkOutAt: null, active: true,
        payMethod: booking.payMethod || "现场缴费", paid: !!booking.paid,
        gender: user.gender, nickname,
        bookingId: booking._id, billId: booking.billId || "",
      },
    });
    await db.collection("bookings").doc(booking._id).update({
      data: { status: "进行中", checkInAt: booking.checkInAt || now, checkedInAt: now },
    });
    return { success: true, kind: "包场", attendanceId: att._id, user: sanitizeUser(user) };
  }

  // 2) 拼场
  const slot = p.slot || currentSlotName(config);
  const s = config.slots.find((x) => x.name === slot);
  if (!s) throw new Error("无效场次");

  const [existed, res] = await Promise.all([
    db.collection("attendances").where({ userId: user._id, date: today, slot, active: true }).get(),
    db.collection("reservations")
      .where({ openid, date: today, slot, status: _.in(["有效", "被挤占释放", "已到场", "已离场"]) })
      .orderBy("createdAt", "desc").limit(1).get(),
  ]);
  if (existed.data.length) throw new Error("当前已签到在场，请勿重复签到");

  const amount = Number(config.prices.mixed) || 0;
  const period = periodOfSlot(slot);
  const cardKey = "mixed_" + period;
  const dueAt = bjMs(today, s.end);

  const resv = res.data[0] || null;
  let pm, paid, billId;
  let resvPatch = null;
  let sessionInc = false;
  const undo = [];

  try {
    if (resv && resv.status === "被挤占释放") {
      // 复签：视为一次新消费，旧账单已被取消不复用
      const pmOpt = p.payMethod || "现场缴费";
      if (RESERVE_PAY_METHODS.indexOf(pmOpt) < 0) throw new Error("无效的付款方式");
      if (pmOpt === "团购券核销") throw new Error(GROUP_BUY_MSG);
      pm = pmOpt;
      paid = pmOpt !== "现场缴费";
      if (pmOpt === "立即缴费") {
        const ok = await deductBalance(user._id, amount);
        if (!ok) throw new Error("余额不足，请先充值");
        undo.push(() => db.collection("users").doc(user._id).update({ data: { balance: _.inc(amount) } }));
      } else if (pmOpt === "使用场次卡") {
        await ensureUserCardsField(user);
        const ok = await deductCard(user._id, cardKey);
        if (!ok) throw new Error("没有对应的场次卡");
        undo.push(() => db.collection("users").doc(user._id).update({ data: { ["cards." + cardKey]: _.inc(1) } }));
      }
      const bAdd = await db.collection("bills").add({
        data: newBillDoc({
          userId: user._id, nickname, type: "拼场预约", refId: resv._id,
          date: today, slot, period, amount, cardKey, payMethod: pmOpt,
          status: paid ? "已付" : "待付",
          dueAt, createdAt: now,
          paidAt: paid ? now : null,
          paidBy: paid ? "用户线上" : "",
        }),
      });
      billId = bAdd._id;
      const createdId = billId;
      undo.push(() => db.collection("bills").doc(createdId).remove());
      resvPatch = { status: "已到场", checkedInAt: now, payMethod: pm, paid, billId };
    } else if (resv) {
      // 有效 / 已到场 / 已离场：复用预约与账单，不新建账单
      if (resv.paid === true) {
        pm = resv.payMethod || "立即缴费";
        paid = true;
      } else {
        pm = "现场缴费";
        paid = false;
      }
      billId = resv.billId || "";
      resvPatch = { status: "已到场", checkedInAt: now };
      if (resv.paid !== true) { resvPatch.payMethod = pm; resvPatch.paid = paid; }
    } else {
      // 真散客：优先复用本人当天同场次已有的拼场散客账单
      const bRes = await db.collection("bills")
        .where({ userId: user._id, date: today, slot, type: "拼场散客" }).limit(1).get();
      const existBill = bRes.data[0] || null;
      if (existBill) {
        billId = existBill._id;
        if (existBill.status === "已付") {
          paid = true;
          pm = existBill.payMethod || "立即缴费";
        } else {
          paid = false;
          pm = existBill.payMethod || "现场缴费";
        }
      } else {
        pm = "现场缴费";
        paid = false;
        const addBill = await db.collection("bills").add({
          data: newBillDoc({
            userId: user._id, nickname, type: "拼场散客", refId: "",
            date: today, slot, period, amount, cardKey,
            payMethod: "现场缴费", status: "待付",
            dueAt, createdAt: now,
          }),
        });
        billId = addBill._id;
        const createdId = billId;
        undo.push(() => db.collection("bills").doc(createdId).remove());
      }
    }

    const att = await db.collection("attendances").add({
      data: {
        openid, userId: user._id, date: today, slot, kind: "拼场",
        checkInAt: now, checkInBy: "扫码", checkOutAt: null, active: true,
        payMethod: pm, paid, billId,
        gender: user.gender, nickname,
      },
    });
    const attId = att._id;
    undo.push(() => db.collection("attendances").doc(attId).remove());

    if (resv && resvPatch) {
      await db.collection("reservations").doc(resv._id).update({ data: resvPatch });
      undo.push(() => db.collection("reservations").doc(resv._id).update({
        data: {
          status: resv.status,
          checkedInAt: resv.checkedInAt !== undefined ? resv.checkedInAt : null,
          payMethod: resv.payMethod !== undefined ? resv.payMethod : "",
          paid: !!resv.paid,
          billId: resv.billId !== undefined ? resv.billId : "",
        },
      }));
      if (resv.status === "被挤占释放") {
        const sres = await db.collection("sessions").doc(sessionId(today, slot))
          .update({ data: { reservedCount: _.inc(1) } }).catch(() => null);
        if (sres && sres.stats && sres.stats.updated === 1) sessionInc = true;
      }
    }

    return { success: true, kind: "拼场", attendanceId: attId, user: sanitizeUser(user) };
  } catch (e) {
    for (const fn of undo.reverse()) await fn().catch(() => null);
    if (sessionInc) {
      await db.collection("sessions")
        .where({ _id: sessionId(today, slot), reservedCount: _.gt(0) })
        .update({ data: { reservedCount: _.inc(-1) } }).catch(() => null);
    }
    throw e;
  }
}

async function checkout(openid, payload) {
  const date = (payload && payload.date) || dateStr();
  const att = await db.collection("attendances")
    .where({ openid, active: true }).orderBy("checkInAt", "desc").limit(1).get();
  if (!att.data.length) throw new Error("当前没有签到记录");
  const a = att.data[0];
  await db.collection("attendances").doc(a._id)
    .update({ data: { active: false, checkOutAt: nowMs(), checkOutBy: "扫码" } });
  // 预约 → 已离场
  await db.collection("reservations")
    .where({ openid, date: a.date, slot: a.slot, status: "已到场" })
    .update({ data: { status: "已离场", checkedOutAt: nowMs() } });
  return { success: true };
}

// ---------- 包场 ----------
async function bookCourt(openid, payload) {
  const p = payload || {};
  const { date, arriveSlot, payMethod } = p;
  if (!date || !arriveSlot) throw new Error("缺少日期或到场时段");
  if (!TIME_RE.test(arriveSlot)) throw new Error("到场时间格式错误，应为 HH:MM");
  const [config, user] = await Promise.all([getConfig(), ensureUser(openid)]);
  if (user.hasUnpaidBill) throw new Error("有未结清账单，请先结清后再预约");
  if (BOOKING_PAY_METHODS.indexOf(payMethod) < 0) throw new Error("无效的付款方式");
  if (payMethod === "团购券核销") throw new Error(GROUP_BUY_MSG);

  const exist = await db.collection("bookings")
    .where({ openid, date, status: _.in(["预约", "进行中"]) }).get();
  if (exist.data.length) throw new Error("已有未完成的包场预约");

  const period = periodOfArrive(arriveSlot, config);
  const amount = Number(config.prices.cardPrices.booking[period]) || 0;
  const cardKey = "booking_" + period;
  const paid = payMethod !== "现场缴费";
  if (payMethod === "立即缴费") requireBalance(user, amount);
  else if (payMethod === "使用包场卡") requireCard(user, cardKey, "没有对应的包场卡");

  const now = nowMs();
  const nickname = user.nickname || ("球友" + user.code);
  let bookingId = null;
  let billId = null;
  let balanceDeducted = false;
  let cardDeducted = false;
  let bizErr = "";
  try {
    const add = await db.collection("bookings").add({
      data: {
        openid, userId: user._id, nickname,
        date, arriveSlot, period, amount, payMethod, paid, billId: "",
        courtId: "", checkInAt: null, durationMin: 60, renewCount: 0,
        status: "预约", createdAt: now,
      },
    });
    bookingId = add._id;

    if (payMethod === "立即缴费") {
      const ok = await deductBalance(user._id, amount);
      if (!ok) { bizErr = "余额不足，请先充值"; throw new Error(bizErr); }
      balanceDeducted = true;
    } else if (payMethod === "使用包场卡") {
      await ensureUserCardsField(user);
      const ok = await deductCard(user._id, cardKey);
      if (!ok) { bizErr = "没有对应的包场卡"; throw new Error(bizErr); }
      cardDeducted = true;
    }

    const bAdd = await db.collection("bills").add({
      data: newBillDoc({
        userId: user._id, nickname, type: "包场预约", refId: bookingId,
        date, slot: arriveSlot, period, amount, cardKey, payMethod,
        status: paid ? "已付" : "待付",
        dueAt: bjMs(date, arriveSlot) + 3600000,
        createdAt: now,
        paidAt: paid ? now : null,
        paidBy: paid ? "用户线上" : "",
      }),
    });
    billId = bAdd._id;
    await db.collection("bookings").doc(bookingId).update({ data: { billId } });
  } catch (e) {
    const rb = [];
    if (billId) rb.push(db.collection("bills").doc(billId).remove().catch(() => null));
    if (bookingId) rb.push(db.collection("bookings").doc(bookingId).remove().catch(() => null));
    if (balanceDeducted) rb.push(db.collection("users").doc(user._id).update({ data: { balance: _.inc(amount) } }).catch(() => null));
    if (cardDeducted) rb.push(db.collection("users").doc(user._id).update({ data: { ["cards." + cardKey]: _.inc(1) } }).catch(() => null));
    await Promise.all(rb);
    throw new Error(bizErr || "包场预约失败，请重试");
  }
  return { success: true, bookingId, billId, amount, period };
}

async function cancelBooking(openid, payload) {
  const { bookingId } = payload || {};
  const b = await db.collection("bookings").doc(bookingId).get().catch(() => null);
  if (!b || !b.data) throw new Error("包场预约不存在");
  const user = await ensureUser(openid);
  if (b.data.userId !== user._id && user.role === "user") throw new Error("只能取消自己的预约");
  if (b.data.status !== "预约") throw new Error("已开始，无法取消");

  const today = dateStr();
  if (b.data.date < today || (b.data.date === today && hhmm() >= b.data.arriveSlot)) {
    throw new Error("已到预约时间，无法取消");
  }

  const now = nowMs();
  // CAS 抢占主记录：仅「预约」状态可取消
  const cas = await db.collection("bookings")
    .where({ _id: bookingId, status: "预约" })
    .update({ data: { status: "取消", cancelledAt: now } });
  if (!cas || !cas.stats || cas.stats.updated !== 1) {
    const fresh = await db.collection("bookings").doc(bookingId).get().catch(() => null);
    if (!fresh || !fresh.data) throw new Error("包场预约不存在");
    if (fresh.data.userId !== user._id && user.role === "user") throw new Error("只能取消自己的预约");
    throw new Error("已开始，无法取消");
  }

  const billRes = await db.collection("bills")
    .where({ refId: bookingId, type: "包场预约" }).limit(1).get();
  const bill = billRes.data[0] || null;
  if (bill) await cancelBillWithRefund(bill);
  await clearUnpaidIfNone(b.data.userId);
  return { success: true };
}

async function listBookings(openid) {
  const date = dateStr();
  const r = await db.collection("bookings").where({ date }).orderBy("createdAt", "asc").limit(1000).get();
  return r.data.map((b) => ({
    _id: b._id,
    date: b.date,
    arriveSlot: b.arriveSlot,
    courtId: b.courtId,
    status: b.status,
    nickname: b.nickname,
    mine: b.openid === openid,
    payMethod: b.payMethod || "",
    paid: !!b.paid,
    period: b.period || "",
    checkInAt: b.checkInAt || null,
    renewCount: b.renewCount || 0,
    amount: Number(b.amount) || 0,
  }));
}

// ---------- 前台：查询会员 ----------
async function staffLookup(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const key = String((payload && payload.key) || "").trim();
  if (!key) throw new Error("请输入会员码或姓名");
  let r;
  if (/^\d{5,8}$/.test(key)) {
    r = await db.collection("users").where({ code: key }).limit(10).get();
  } else {
    r = await db.collection("users").where({ nickname: key }).limit(20).get();
  }
  const list = r.data || [];
  if (!list.length) return { success: true, users: [] };

  const ids = list.map((u) => u._id);
  const today = dateStr();
  const [resRes, bkRes, attRes] = await Promise.all([
    db.collection("reservations").where({ userId: _.in(ids), date: today }).limit(1000).get(),
    db.collection("bookings").where({ userId: _.in(ids), date: today }).limit(1000).get(),
    db.collection("attendances").where({ userId: _.in(ids), active: true }).limit(1000).get(),
  ]);

  const users = list.map((u) => {
    const todayReservations = resRes.data.filter((x) => x.userId === u._id).map((x) => ({
      _id: x._id, slot: x.slot, payMethod: x.payMethod || "", paid: !!x.paid,
      status: x.status, arriveSlot: x.arriveSlot || "", billId: x.billId || "",
    }));
    const todayBookings = bkRes.data.filter((x) => x.userId === u._id).map((x) => ({
      _id: x._id, arriveSlot: x.arriveSlot, status: x.status, courtId: x.courtId || "",
      checkInAt: x.checkInAt || null, renewCount: x.renewCount || 0,
      paid: !!x.paid, payMethod: x.payMethod || "", period: x.period || "",
      amount: Number(x.amount) || 0, billId: x.billId || "",
    }));
    const att = attRes.data.find((x) => x.userId === u._id) || null;
    const activeAttendance = att ? {
      slot: att.slot, kind: att.kind || "", checkInAt: att.checkInAt, billId: att.billId || "",
    } : null;
    return {
      _id: u._id,
      nickname: u.nickname,
      code: u.code,
      gender: u.gender,
      balance: Number(u.balance) || 0,
      cards: normalizeCards(u.cards),
      role: u.role,
      hasUnpaidBill: !!u.hasUnpaidBill,
      todayReservations,
      todayBookings,
      activeAttendance,
    };
  });
  return { success: true, users };
}

// ---------- 前台：签到/签退/挤占 ----------
async function staffCheckin(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const p = payload || {};
  const { userId, date, slot, payMethod, gender } = p;
  if (!userId) throw new Error("未找到用户");
  const [config, userDoc] = await Promise.all([
    getConfig(),
    db.collection("users").doc(userId).get().catch(() => null),
  ]);
  let user = userDoc && userDoc.data;
  if (!user) throw new Error("未找到用户");
  if (!user._id) user._id = userId;

  const d = date || dateStr();
  const now = nowMs();
  const nickname = user.nickname || ("球友" + user.code);

  const bkRes = await db.collection("bookings")
    .where({ userId: user._id, date: d, status: _.in(["预约", "进行中"]) }).limit(1).get();
  const booking = bkRes.data[0] || null;
  if (booking) {
    return await staffCheckinBooking({ staff, user, booking, config, d, now, payMethod, gender, nickname });
  }
  return await staffCheckinMixed({ staff, user, config, d, now, slot, payMethod, gender, nickname });
}

async function staffCheckinBooking(ctx) {
  const { user, booking, config, d, now, payMethod, gender, nickname } = ctx;
  const activeBk = await db.collection("attendances")
    .where({ userId: user._id, active: true, kind: "包场" }).get();
  if (activeBk.data.length) throw new Error("该用户已签到在场");

  const period = booking.period || periodOfArrive(booking.arriveSlot, config);
  const amount = Number(booking.amount) > 0 ? Number(booking.amount) : (Number(config.prices.cardPrices.booking[period]) || 0);
  const cardKey = "booking_" + period;
  const date = booking.date || d;
  const arriveSlot = booking.arriveSlot;
  const dueAt = bjMs(date, arriveSlot) + 3600000;

  let pm, paid, billId;
  const bookingPatch = { status: "进行中", checkInAt: booking.checkInAt || now, checkedInAt: now };
  const undo = [];
  const restoreBillUndo = (bill) => {
    const bid = bill._id;
    undo.push(() => db.collection("bills").doc(bid).update({
      data: {
        status: "待付",
        paidAt: bill.paidAt !== undefined ? bill.paidAt : null,
        paidBy: bill.paidBy || "",
        payMethod: bill.payMethod !== undefined ? bill.payMethod : "",
        cardKey: bill.cardKey !== undefined ? bill.cardKey : "",
      },
    }).catch(() => null));
  };

  if (booking.paid === true) {
    pm = booking.payMethod || "立即缴费";
    paid = true;
    billId = booking.billId || "";
    if (!billId) {
      const bRes = await db.collection("bills")
        .where({ refId: booking._id, type: "包场预约" }).limit(1).get();
      if (bRes.data.length) {
        billId = bRes.data[0]._id;
      } else {
        try {
          const add = await db.collection("bills").add({
            data: newBillDoc({
              userId: user._id, nickname, type: "包场预约", refId: booking._id,
              date, slot: arriveSlot, period, amount, cardKey,
              payMethod: mapBookingPayMethod(pm), status: "已付", dueAt,
              createdAt: now, paidAt: now, paidBy: "前台",
            }),
          });
          billId = add._id;
          const createdId = billId;
          undo.push(() => db.collection("bills").doc(createdId).remove());
        } catch (e) { /* 遗漏可接受 */ }
      }
      if (billId) bookingPatch.billId = billId;
    }
  } else {
    const pmOpt = payMethod || "现场缴费";
    if (BOOKING_PAY_METHODS.indexOf(pmOpt) < 0) throw new Error("无效的付款方式");
    if (pmOpt === "团购券核销") throw new Error(GROUP_BUY_MSG);
    pm = pmOpt;

    const bRes = await db.collection("bills").where({ refId: booking._id, type: "包场预约" }).limit(10).get();
    const existing = bRes.data.find((x) => x.status === "待付") || null;

    try {
      if (pmOpt === "现场缴费") {
        paid = false;
        if (existing) {
          billId = existing._id;
          if (existing.payMethod !== "现场缴费") {
            await db.collection("bills").doc(billId).update({ data: { payMethod: "现场缴费" } });
            restoreBillUndo(existing);
          }
        } else {
          const add = await db.collection("bills").add({
            data: newBillDoc({
              userId: user._id, nickname, type: "包场预约", refId: booking._id,
              date, slot: arriveSlot, period, amount, cardKey,
              payMethod: "现场缴费", status: "待付", dueAt, createdAt: now,
            }),
          });
          billId = add._id;
          const createdId = billId;
          undo.push(() => db.collection("bills").doc(createdId).remove());
        }
        bookingPatch.billId = billId;
        bookingPatch.paid = false;
        bookingPatch.payMethod = "现场缴费";
      } else if (pmOpt === "立即缴费") {
        requireBalance(user, amount);
        const ok = await deductBalance(user._id, amount);
        if (!ok) throw new Error("余额不足，请先充值");
        undo.push(() => db.collection("users").doc(user._id).update({ data: { balance: _.inc(amount) } }));
        if (existing) {
          billId = existing._id;
          const cas = await db.collection("bills").where({ _id: billId, status: "待付" }).update({
            data: { status: "已付", payMethod: "立即缴费", paidBy: "前台", paidAt: now },
          });
          if (!cas || !cas.stats || cas.stats.updated !== 1) throw new Error("账单状态异常，请重试");
          restoreBillUndo(existing);
        } else {
          const add = await db.collection("bills").add({
            data: newBillDoc({
              userId: user._id, nickname, type: "包场预约", refId: booking._id,
              date, slot: arriveSlot, period, amount, cardKey,
              payMethod: "立即缴费", status: "已付", dueAt, createdAt: now, paidAt: now, paidBy: "前台",
            }),
          });
          billId = add._id;
          const createdId = billId;
          undo.push(() => db.collection("bills").doc(createdId).remove());
        }
        paid = true;
        bookingPatch.billId = billId;
        bookingPatch.paid = true;
        bookingPatch.payMethod = "立即缴费";
      } else if (pmOpt === "使用包场卡") {
        requireCard(user, cardKey, "没有对应的包场卡");
        await ensureUserCardsField(user);
        const ok = await deductCard(user._id, cardKey);
        if (!ok) throw new Error("没有对应的包场卡");
        undo.push(() => db.collection("users").doc(user._id).update({ data: { ["cards." + cardKey]: _.inc(1) } }));
        if (existing) {
          billId = existing._id;
          const cas = await db.collection("bills").where({ _id: billId, status: "待付" }).update({
            data: { status: "已付", payMethod: "使用包场卡", cardKey, paidBy: "前台", paidAt: now },
          });
          if (!cas || !cas.stats || cas.stats.updated !== 1) throw new Error("账单状态异常，请重试");
          restoreBillUndo(existing);
        } else {
          const add = await db.collection("bills").add({
            data: newBillDoc({
              userId: user._id, nickname, type: "包场预约", refId: booking._id,
              date, slot: arriveSlot, period, amount, cardKey,
              payMethod: "使用包场卡", status: "已付", dueAt, createdAt: now, paidAt: now, paidBy: "前台",
            }),
          });
          billId = add._id;
          const createdId = billId;
          undo.push(() => db.collection("bills").doc(createdId).remove());
        }
        paid = true;
        bookingPatch.billId = billId;
        bookingPatch.paid = true;
        bookingPatch.payMethod = "使用包场卡";
      }
    } catch (e) {
      for (const fn of undo.reverse()) await fn().catch(() => null);
      throw e;
    }
  }

  // 先写考勤，再更新 booking；任一失败回滚本次扣费与账单
  let attId = null;
  try {
    const att = await db.collection("attendances").add({
      data: {
        openid: user.openid || "", userId: user._id, date: d, slot: "包场", kind: "包场",
        checkInAt: now, checkInBy: "前台", checkOutAt: null, active: true,
        payMethod: pm, paid,
        gender: gender || user.gender || "男",
        nickname,
        bookingId: booking._id, billId: billId || "",
      },
    });
    attId = att._id;
    await db.collection("bookings").doc(booking._id).update({ data: bookingPatch });
  } catch (e) {
    if (attId) await db.collection("attendances").doc(attId).remove().catch(() => null);
    for (const fn of undo.reverse()) await fn().catch(() => null);
    throw e;
  }
  const fresh = await fetchFreshUser(user._id, user);
  return { success: true, kind: "包场", attendanceId: attId, user: sanitizeUser(fresh) };
}

async function staffCheckinMixed(ctx) {
  const { user, config, d, now, slot, payMethod, gender, nickname } = ctx;
  const sl = slot || currentSlotName(config);
  const s = config.slots.find((x) => x.name === sl);
  if (!s) throw new Error("无效场次");

  const already = await db.collection("attendances")
    .where({ userId: user._id, date: d, slot: sl, active: true }).get();
  if (already.data.length) throw new Error("该用户已签到在场");

  const resvRes = await db.collection("reservations")
    .where({ userId: user._id, date: d, slot: sl, status: _.in(["有效", "被挤占释放", "已到场", "已离场"]) })
    .orderBy("createdAt", "desc").limit(1).get();
  const resv = resvRes.data[0] || null;

  const amount = Number(config.prices.mixed) || 0;
  const period = periodOfSlot(sl);
  const cardKey = "mixed_" + period;
  const dueAt = bjMs(d, s.end);

  const undo = [];
  const restoreBillUndo = (bill) => {
    const bid = bill._id;
    undo.push(() => db.collection("bills").doc(bid).update({
      data: {
        status: "待付",
        paidAt: bill.paidAt !== undefined ? bill.paidAt : null,
        paidBy: bill.paidBy || "",
        payMethod: bill.payMethod !== undefined ? bill.payMethod : "",
        cardKey: bill.cardKey !== undefined ? bill.cardKey : "",
      },
    }).catch(() => null));
  };

  // 按 pmOpt 结算账单：existingBill 为已付则直接复用；待付则复用并结算；null 则新建
  const settleBill = async (opts) => {
    const pmOpt = opts.pmOpt;
    const existingBill = opts.existingBill || null;
    if (existingBill && existingBill.status === "已付") {
      return { billId: existingBill._id, paid: true, pm: existingBill.payMethod || pmOpt || "立即缴费" };
    }
    if (pmOpt === "现场缴费") {
      if (existingBill) {
        return { billId: existingBill._id, paid: false, pm: "现场缴费" };
      }
      const add = await db.collection("bills").add({
        data: newBillDoc({
          userId: user._id, nickname, type: opts.billType, refId: opts.refId || "",
          date: d, slot: sl, period, amount, cardKey,
          payMethod: "现场缴费", status: "待付", dueAt, createdAt: now,
        }),
      });
      const id = add._id;
      undo.push(() => db.collection("bills").doc(id).remove());
      return { billId: id, paid: false, pm: "现场缴费" };
    }
    if (pmOpt === "立即缴费") {
      requireBalance(user, amount);
      const ok = await deductBalance(user._id, amount);
      if (!ok) throw new Error("余额不足，请先充值");
      undo.push(() => db.collection("users").doc(user._id).update({ data: { balance: _.inc(amount) } }));
    } else if (pmOpt === "使用场次卡") {
      requireCard(user, cardKey, "没有对应的场次卡");
      await ensureUserCardsField(user);
      const ok = await deductCard(user._id, cardKey);
      if (!ok) throw new Error("没有对应的场次卡");
      undo.push(() => db.collection("users").doc(user._id).update({ data: { ["cards." + cardKey]: _.inc(1) } }));
    } else {
      throw new Error("无效的付款方式");
    }
    if (existingBill) {
      const patch = { status: "已付", payMethod: pmOpt, paidBy: "前台", paidAt: now };
      if (pmOpt === "使用场次卡") patch.cardKey = cardKey;
      const cas = await db.collection("bills").where({ _id: existingBill._id, status: "待付" }).update({ data: patch });
      if (!cas || !cas.stats || cas.stats.updated !== 1) throw new Error("账单状态异常，请重试");
      restoreBillUndo(existingBill);
      return { billId: existingBill._id, paid: true, pm: pmOpt };
    }
    const add = await db.collection("bills").add({
      data: newBillDoc({
        userId: user._id, nickname, type: opts.billType, refId: opts.refId || "",
        date: d, slot: sl, period, amount, cardKey,
        payMethod: pmOpt, status: "已付", dueAt, createdAt: now, paidAt: now, paidBy: "前台",
      }),
    });
    const id = add._id;
    undo.push(() => db.collection("bills").doc(id).remove());
    return { billId: id, paid: true, pm: pmOpt };
  };

  let pm, paid, billId;
  let resvPatch = null;
  try {
    if (resv && resv.paid === true && resv.status !== "被挤占释放") {
      // 已付费（有效/已到场/已离场）：保持原 paid/payMethod，不新建收费账单
      pm = resv.payMethod || "立即缴费";
      paid = true;
      billId = resv.billId || "";
      if (!billId) {
        const bRes = await db.collection("bills")
          .where({ refId: resv._id, type: "拼场预约" }).limit(1).get();
        if (bRes.data.length) {
          billId = bRes.data[0]._id;
        } else {
          try {
            const add = await db.collection("bills").add({
              data: newBillDoc({
                userId: user._id, nickname, type: "拼场预约", refId: resv._id,
                date: d, slot: sl, period, amount, cardKey,
                payMethod: mapReservePayMethod(pm), status: "已付", dueAt,
                createdAt: now, paidAt: now, paidBy: "前台",
              }),
            });
            billId = add._id;
            const createdId = billId;
            undo.push(() => db.collection("bills").doc(createdId).remove());
          } catch (e) { /* 遗漏可接受 */ }
        }
      }
      resvPatch = { status: "已到场", checkedInAt: now };
      if (billId && billId !== resv.billId) resvPatch.billId = billId;
    } else if (resv) {
      // 被挤占释放 或 未付费的有效/已到场/已离场
      const pmOpt = payMethod || "现场缴费";
      if (RESERVE_PAY_METHODS.indexOf(pmOpt) < 0) throw new Error("无效的付款方式");
      if (pmOpt === "团购券核销") throw new Error(GROUP_BUY_MSG);

      let existingBill = null;
      if (resv.billId) {
        const bDoc = await db.collection("bills").doc(resv.billId).get().catch(() => null);
        const b = bDoc && bDoc.data;
        if (b && (b.status === "待付" || b.status === "已付")) existingBill = b;
      }
      const result = await settleBill({
        pmOpt,
        billType: "拼场预约",
        refId: resv._id,
        existingBill,
      });
      billId = result.billId;
      paid = result.paid;
      pm = result.pm;
      resvPatch = { status: "已到场", checkedInAt: now, payMethod: pm, paid, billId };
      if (resv.status === "被挤占释放") {
        const sid = sessionId(d, sl);
        const sres = await db.collection("sessions").doc(sid)
          .update({ data: { reservedCount: _.inc(1) } }).catch(() => null);
        if (sres && sres.stats && sres.stats.updated === 1) {
          undo.push(() => db.collection("sessions")
            .where({ _id: sid, reservedCount: _.gt(0) })
            .update({ data: { reservedCount: _.inc(-1) } }).catch(() => null));
        }
      }
    } else {
      // 无预约散客：优先复用同 {userId, date, slot, type:'拼场散客'} 的账单
      const bRes = await db.collection("bills")
        .where({ userId: user._id, date: d, slot: sl, type: "拼场散客" }).limit(10).get();
      const existingBill = (bRes.data || []).find((b) => b.status === "待付")
        || (bRes.data || []).find((b) => b.status === "已付") || null;
      const pmOpt = payMethod || "现场缴费";
      if (RESERVE_PAY_METHODS.indexOf(pmOpt) < 0) throw new Error("无效的付款方式");
      if (pmOpt === "团购券核销") throw new Error(GROUP_BUY_MSG);
      const result = await settleBill({
        pmOpt,
        billType: "拼场散客",
        refId: "",
        existingBill,
      });
      billId = result.billId;
      paid = result.paid;
      pm = result.pm;
    }
  } catch (e) {
    for (const fn of undo.reverse()) await fn().catch(() => null);
    throw e;
  }

  // 先写入场考勤，再更新预约；任一失败回滚本次扣费/账单/预约
  let attId = null;
  try {
    const att = await db.collection("attendances").add({
      data: {
        openid: user.openid || "", userId: user._id, date: d, slot: sl, kind: "拼场",
        checkInAt: now, checkInBy: "前台", checkOutAt: null, active: true,
        payMethod: pm, paid,
        gender: gender || user.gender || "男",
        nickname,
        billId: billId || "",
      },
    });
    attId = att._id;
    if (resv && resvPatch) {
      await db.collection("reservations").doc(resv._id).update({ data: resvPatch });
      undo.push(() => db.collection("reservations").doc(resv._id).update({
        data: {
          status: resv.status,
          checkedInAt: resv.checkedInAt !== undefined ? resv.checkedInAt : null,
          payMethod: resv.payMethod !== undefined ? resv.payMethod : "",
          paid: !!resv.paid,
          billId: resv.billId !== undefined ? resv.billId : "",
        },
      }).catch(() => null));
    }
  } catch (e) {
    if (attId) await db.collection("attendances").doc(attId).remove().catch(() => null);
    for (const fn of undo.reverse()) await fn().catch(() => null);
    throw e;
  }
  const fresh = await fetchFreshUser(user._id, user);
  return { success: true, kind: "拼场", attendanceId: attId, user: sanitizeUser(fresh) };
}

async function staffCheckout(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const { userId, openid } = payload || {};
  if (!userId && !openid) throw new Error("缺少用户");
  const cond = userId ? { userId } : { openid };
  const att = await db.collection("attendances")
    .where({ ...cond, active: true }).orderBy("checkInAt", "desc").limit(1).get();
  if (!att.data.length) throw new Error("该用户没有在场记录");
  const a = att.data[0];
  await db.collection("attendances").doc(a._id)
    .update({ data: { active: false, checkOutAt: nowMs(), checkOutBy: "前台" } });
  await db.collection("reservations")
    .where({ date: a.date, slot: a.slot, status: "已到场", ...(openid ? { openid } : { userId }) })
    .update({ data: { status: "已离场", checkedOutAt: nowMs() } });
  return { success: true };
}

// 挤占释放软名额（预约未付费、超时未到）
async function staffSqueeze(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const { reservationId } = payload || {};
  const r = await db.collection("reservations").doc(reservationId).get().catch(() => null);
  if (!r || !r.data) throw new Error("预约不存在");
  if (r.data.status !== "有效") throw new Error("该预约不可挤占");
  if (r.data.paid) throw new Error("已付费硬名额不可挤占");
  const now = nowMs();
  await Promise.all([
    db.collection("reservations").doc(reservationId)
      .update({ data: { status: "被挤占释放", squeezedAt: now } }),
    db.collection("sessions")
      .where({ _id: sessionId(r.data.date, r.data.slot), reservedCount: _.gt(0) })
      .update({ data: { reservedCount: _.inc(-1) } }),
    db.collection("bills")
      .where({ refId: reservationId, type: "拼场预约", status: "待付" })
      .update({ data: { status: "已取消", cancelledAt: now } }),
  ]);
  await clearUnpaidIfNone(r.data.userId);
  return { success: true };
}

// ---------- 前台：包场分配与计时 ----------
async function assignCourt(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const { bookingId, courtId } = payload || {};
  if (!bookingId || !courtId) throw new Error("缺少参数");
  const b = await db.collection("bookings").doc(bookingId).get().catch(() => null);
  if (!b || !b.data) throw new Error("包场记录不存在");
  if (b.data.status === "已结束" || b.data.status === "取消") throw new Error("该包场已结束");
  await db.collection("bookings").doc(bookingId).update({ data: { courtId } });
  return { success: true };
}

async function finishBooking(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const p = payload || {};
  const { bookingId, renew, payMethod } = p;
  const [bDoc, config] = await Promise.all([
    db.collection("bookings").doc(bookingId).get().catch(() => null),
    getConfig(),
  ]);
  if (!bDoc || !bDoc.data) throw new Error("包场记录不存在");
  const b = bDoc.data;
  if (b.status !== "进行中") throw new Error("该包场未在进行中");
  const now = nowMs();

  if (renew) {
    const pm = payMethod || "现场缴费";
    if (BOOKING_PAY_METHODS.indexOf(pm) < 0) throw new Error("无效的付款方式");
    if (pm === "团购券核销") throw new Error(GROUP_BUY_MSG);
    const period = periodOfNow(config);
    const amount = Number(config.prices.cardPrices.booking[period]) || 0;
    const cardKey = "booking_" + period;
    const paid = pm !== "现场缴费";

    const userDoc = await db.collection("users").doc(b.userId).get().catch(() => null);
    const user = userDoc && userDoc.data;
    if (!user) throw new Error("未找到用户");
    if (!user._id) user._id = b.userId;
    if (pm === "立即缴费") requireBalance(user, amount);
    else if (pm === "使用包场卡") requireCard(user, cardKey, "没有对应的包场卡");

    const oldRenewCount = b.renewCount || 0;
    const newRenewCount = oldRenewCount + 1;
    const newEndMs = (b.checkInAt || nowMs()) + 3600000 * (1 + newRenewCount);
    const nickname = b.nickname || user.nickname || ("球友" + user.code);

    let balanceDeducted = false;
    let cardDeducted = false;
    const rollbackDeduct = async () => {
      const rb = [];
      if (balanceDeducted) rb.push(db.collection("users").doc(user._id).update({ data: { balance: _.inc(amount) } }).catch(() => null));
      if (cardDeducted) rb.push(db.collection("users").doc(user._id).update({ data: { ["cards." + cardKey]: _.inc(1) } }).catch(() => null));
      await Promise.all(rb);
    };

    // 先按付款方式扣费
    if (pm === "立即缴费") {
      const ok = await deductBalance(user._id, amount);
      if (!ok) throw new Error("余额不足，请先充值");
      balanceDeducted = true;
    } else if (pm === "使用包场卡") {
      await ensureUserCardsField(user);
      const ok = await deductCard(user._id, cardKey);
      if (!ok) throw new Error("没有对应的包场卡");
      cardDeducted = true;
    }

    // CAS 更新续费次数；失败回滚已扣费
    let casOk = false;
    try {
      const cas = await db.collection("bookings")
        .where({ _id: bookingId, status: "进行中", renewCount: oldRenewCount })
        .update({ data: { renewCount: newRenewCount } });
      casOk = !!(cas && cas.stats && cas.stats.updated === 1);
    } catch (e) { casOk = false; }
    if (!casOk) {
      await rollbackDeduct();
      throw new Error("该包场状态已变化，请刷新重试");
    }

    // 再写续费账单；失败回滚 renewCount 与扣费后重抛
    let billId = null;
    try {
      const add = await db.collection("bills").add({
        data: newBillDoc({
          userId: b.userId, nickname, type: "包场续费", refId: bookingId,
          date: b.date, slot: hhmm(), period, amount, cardKey, payMethod: pm,
          status: paid ? "已付" : "待付",
          dueAt: newEndMs,
          createdAt: now,
          paidAt: paid ? now : null,
          paidBy: paid ? "前台" : "",
        }),
      });
      billId = add._id;
    } catch (e) {
      await db.collection("bookings")
        .where({ _id: bookingId, renewCount: newRenewCount })
        .update({ data: { renewCount: oldRenewCount } }).catch(() => null);
      await rollbackDeduct();
      throw e;
    }
    return { success: true, amount, paid, billId };
  }

  await db.collection("bookings").doc(bookingId).update({
    data: { status: "已结束", endedAt: now },
  });
  // 关闭该包场关联的在场记录，方便用户当天可再次包场签到
  await db.collection("attendances")
    .where({ bookingId, active: true })
    .update({ data: { active: false, checkOutAt: nowMs(), checkOutBy: "前台" } })
    .catch(() => null);
  const unpaid = await db.collection("bills")
    .where({ refId: bookingId, status: "待付" }).count();
  const n = unpaid.total || 0;
  if (n > 0 && b.userId) {
    await db.collection("users").doc(b.userId).update({ data: { hasUnpaidBill: true } }).catch(() => null);
  }
  return { success: true, unpaid: n };
}

// ---------- 前台：账单 ----------
async function makeBills(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const config = await getConfig();
  const date = (payload && payload.date) || dateStr();
  const totalFee = Number(payload && payload.totalFee);
  if (!Number.isFinite(totalFee) || totalFee <= 0) throw new Error("请输入正确的总球费");
  const slot = "晚上";
  const lockId = `bill_${date}_${slot}`;
  // 云函数硬超时 3 秒：running 锁超过 10 秒必为超时残留，可安全接管
  const LOCK_TTL = 10 * 1000;
  // 单次调用时间预算：超时前主动让出锁并返回进度，下次点击/定时触发按幂等续跑
  const DEADLINE = nowMs() + 2000;

  // 原子锁：固定 _id 抢占 billRuns 标记文档
  let lockAcquired = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await db.collection("billRuns").add({
        data: { _id: lockId, date, slot, status: "running", createdAt: nowMs() },
      });
      lockAcquired = true;
      break;
    } catch (e) {
      const lock = await db.collection("billRuns").doc(lockId).get().catch(() => null);
      const l = lock && lock.data;
      if (l && l.status === "done") {
        return { success: true, alreadyDone: true };
      }
      if (l && l.status === "running" && l.createdAt && nowMs() - l.createdAt > LOCK_TTL) {
        await db.collection("billRuns").doc(lockId).remove().catch(() => {});
        continue;
      }
      return { success: false, errMsg: "账单生成中，请稍后重试" };
    }
  }
  if (!lockAcquired) {
    return { success: false, errMsg: "账单生成中，请稍后重试" };
  }

  const donePatch = (male, female, fee) => ({
    data: {
      status: "done", doneAt: nowMs(),
      totalFee, male, female, maleFee: fee.male, femaleFee: fee.female,
    },
  });

  try {
    const att = await db.collection("attendances").where({ date, slot }).limit(1000).get();
    if (!att.data.length) {
      await db.collection("billRuns").doc(lockId).remove().catch(() => {});
      return { success: true, empty: true };
    }

    const uidMap = {};
    const genderByUser = {};
    for (const a of att.data) {
      if (a.userId) {
        uidMap[a.userId] = a;
        if (genderByUser[a.userId] === undefined) genderByUser[a.userId] = a.gender || "男";
      }
    }
    const userIds = Object.keys(uidMap);
    if (!userIds.length) {
      await db.collection("billRuns").doc(lockId).remove().catch(() => {});
      return { success: true, empty: true };
    }

    const [usersRes, billsRes] = await Promise.all([
      db.collection("users").where({ _id: _.in(userIds) }).limit(1000).get(),
      db.collection("bills").where({ date, slot: "晚上" }).limit(1000).get(),
    ]);
    const users = {};
    for (const u of usersRes.data) users[u._id] = u;
    const existingByUser = {};
    for (const b of billsRes.data) {
      if (!isBallFeeBill(b)) continue;
      if (b.userId && !existingByUser[b.userId]) existingByUser[b.userId] = b;
    }

    const evStats = computeEveningStats(att.data);
    const male = evStats.male;
    const female = evStats.female;
    const fee = ballFees(male, female, totalFee, config.prices.ballFemaleDiscount);

    const results = [];
    const todo = [];
    for (const id of userIds) {
      const u = users[id];
      const existing = existingByUser[id];
      if (existing) {
        results.push({ userId: id, nickname: u && u.nickname, ballFee: billAmount(existing), status: existing.status });
      } else {
        todo.push(id);
      }
    }

    for (let i = 0; i < todo.length; i += 20) {
      if (nowMs() > DEADLINE) {
        await db.collection("billRuns").doc(lockId).remove().catch(() => {});
        return {
          success: false, pending: true, done: results.length, total: userIds.length,
          errMsg: `已生成 ${results.length}/${userIds.length} 人的账单，请稍后重试继续`,
        };
      }
      const chunk = todo.slice(i, i + 20);
      const chunkRes = await Promise.all(chunk.map(async (id) => {
        const u = users[id];
        const isFemale = genderByUser[id] === "女";
        const amount = isFemale ? fee.female : fee.male;
        const createdAt = nowMs();
        let status = "待付";
        let deducted = false;
        if (amount <= 0) {
          deducted = true;
        } else if (u) {
          deducted = await deductBalance(id, amount);
        }
        if (deducted) {
          status = "已付";
        } else {
          await db.collection("users").doc(id)
            .update({ data: { hasUnpaidBill: true } }).catch(() => null);
        }
        await db.collection("bills").add({
          data: {
            userId: id, nickname: u && u.nickname,
            type: "球费", refId: "",
            date, slot, period: "", cardKey: "",
            amount, ballFee: amount,
            payMethod: "余额支付",
            status,
            dueAt: createdAt,
            createdAt,
            paidAt: status === "已付" ? nowMs() : null,
            paidBy: status === "已付" ? "自动扣款" : "",
            cancelledAt: null,
          },
        });
        return { userId: id, nickname: u && u.nickname, ballFee: amount, status };
      }));
      results.push(...chunkRes);
    }

    await db.collection("billRuns").doc(lockId).update(donePatch(male, female, fee));
    return { success: true, male, female, fee, results };
  } catch (e) {
    await db.collection("billRuns").doc(lockId).remove().catch(() => {});
    throw e;
  }
}

async function revokeBills(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const d = (payload && payload.date) || dateStr();
  // 旧球费账单可能没有 type 字段，查当晚全部账单后按 isBallFeeBill 过滤
  const listRes = await db.collection("bills").where({ date: d, slot: "晚上" }).limit(1000).get();
  const list = (listRes.data || []).filter(isBallFeeBill);
  if (!list.length) {
    await db.collection("billRuns").doc(`bill_${d}_晚上`).remove().catch(() => {});
    throw new Error("今晚尚未生成球费账单");
  }
  const paidCount = list.filter((b) => b.status === "已付").length;
  if (paidCount > 0) throw new Error(`已有 ${paidCount} 笔已收款，无法撤销重算`);

  // 逐条分批并发删除（兼容无 type 的旧账单）
  const chunks = chunkArray(list, 25);
  for (const chunk of chunks) {
    await Promise.all(chunk.map((b) => db.collection("bills").doc(b._id).remove().catch(() => null)));
  }
  const removed = list.length;
  await db.collection("billRuns").doc(`bill_${d}_晚上`).remove().catch(() => {});

  await clearUnpaidMany(list.map((b) => b.userId));
  return { success: true, removed };
}

async function payBill(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const { billId } = payload || {};
  const b = await db.collection("bills").doc(billId).get().catch(() => null);
  if (!b || !b.data) throw new Error("账单不存在");
  const bill = b.data;
  if (bill.status === "已付") throw new Error("账单已结清");
  if (bill.status === "已取消") throw new Error("账单已取消");
  if (bill.status !== "待付") throw new Error("账单状态异常，无法收款");
  const pm = bill.payMethod || "现场缴费";
  const now = nowMs();
  const claimed = await claimBillPaid(billId, { status: "已付", paidAt: now, paidBy: "前台", payMethod: pm });
  if (!claimed) {
    const fresh = await db.collection("bills").doc(billId).get().catch(() => null);
    if (!fresh || !fresh.data) throw new Error("账单不存在");
    if (fresh.data.status === "已付") throw new Error("账单已结清");
    if (fresh.data.status === "已取消") throw new Error("账单已取消");
    throw new Error("账单状态异常，无法收款");
  }
  await syncPaidRefs(bill, pm);
  await clearUnpaidIfNone(bill.userId);
  return { success: true };
}

// ---------- 用户端：我的账单缴费 ----------
async function payMyBill(openid, payload) {
  const p = payload || {};
  const { billId, payMethod } = p;
  const [config, user, billDoc] = await Promise.all([
    getConfig(),
    ensureUser(openid),
    billId ? db.collection("bills").doc(billId).get().catch(() => null) : Promise.resolve(null),
  ]);
  const bill = billDoc && billDoc.data;
  if (!bill || bill.userId !== user._id) throw new Error("账单不存在");
  if (bill.status === "已付") throw new Error("账单已结清");
  if (bill.status === "已取消") throw new Error("账单已取消");
  if (bill.status !== "待付") throw new Error("账单不可支付");

  const type = bill.type || "球费";
  if (type === "球费") {
    if (payMethod !== "余额支付") throw new Error("球费账单仅支持余额支付");
  } else {
    if (["余额支付", "卡券抵扣", "团购券核销"].indexOf(payMethod) < 0) throw new Error("无效支付方式");
    if (payMethod === "团购券核销") throw new Error(GROUP_BUY_MSG);
  }

  const amount = billAmount(bill);
  const now = nowMs();
  let cardKey = "";
  const claimPatch = { status: "已付", paidAt: now, paidBy: "用户线上" };
  if (payMethod === "余额支付") {
    requireBalance(user, amount, "余额不足，请先充值");
    claimPatch.payMethod = "余额支付";
  } else {
    // 卡券抵扣
    cardKey = bill.cardKey || "";
    if (!cardKey) {
      if (type === "拼场预约" || type === "拼场散客") {
        const period = bill.period || periodOfSlot(bill.slot);
        cardKey = "mixed_" + period;
      } else if (type === "包场预约" || type === "包场续费") {
        const period = bill.period || periodOfHHMM(bill.slot || hhmm(), config);
        cardKey = "booking_" + period;
      }
    }
    if (CARD_KEYS.indexOf(cardKey) < 0) throw new Error("没有对应的卡券，无法抵扣");
    requireCard(user, cardKey, "没有对应的卡券，无法抵扣");
    await ensureUserCardsField(user);
    claimPatch.payMethod = "卡券抵扣";
    claimPatch.cardKey = cardKey;
  }

  // 先扣款、后 CAS 抢占账单：抢占失败则退回扣款，避免与取消并发时双退
  const refundDeduct = async () => {
    if (payMethod === "余额支付") {
      await db.collection("users").doc(user._id)
        .update({ data: { balance: _.inc(amount) } }).catch(() => null);
    } else {
      await incCard(user._id, cardKey, 1).catch(() => null);
    }
  };
  if (payMethod === "余额支付") {
    const ok = await deductBalance(user._id, amount);
    if (!ok) throw new Error("余额不足，请先充值");
  } else {
    const ok = await deductCard(user._id, cardKey);
    if (!ok) throw new Error("没有对应的卡券，无法抵扣");
  }
  let claimed = false;
  try {
    claimed = await claimBillPaid(billId, claimPatch);
  } catch (e) {
    await refundDeduct();
    throw e;
  }
  if (!claimed) {
    await refundDeduct();
    const freshBill = await db.collection("bills").doc(billId).get().catch(() => null);
    const fb = freshBill && freshBill.data;
    if (!fb || fb.userId !== user._id) throw new Error("账单不存在");
    if (fb.status === "已付") throw new Error("账单已结清");
    if (fb.status === "已取消") throw new Error("账单已取消");
    throw new Error("账单不可支付");
  }
  await syncPaidRefs(bill, payMethod);
  await clearUnpaidIfNone(user._id);
  const fresh = await fetchFreshUser(user._id, user);
  return { success: true, user: sanitizeUser(fresh) };
}

// ---------- 台账：卡券购买 ----------
async function buyCard(openid, payload) {
  const p = payload || {};
  const { cardType } = p;
  if (CARD_KEYS.indexOf(cardType) < 0) throw new Error("无效的卡券类型");
  const count = Number(p.count);
  if (!Number.isInteger(count) || count < 1 || count > 99) throw new Error("购买数量需为 1–99 的整数");

  const [config, user] = await Promise.all([getConfig(), ensureUser(openid)]);
  const parts = cardType.split("_");
  const kind = parts[0];
  const period = parts[1];
  const unit = Number(config.prices.cardPrices[kind] && config.prices.cardPrices[kind][period]);
  if (!Number.isFinite(unit) || unit <= 0) throw new Error("无效的卡券类型");
  const total = unit * count;
  requireBalance(user, total, "余额不足，请先充值");

  await ensureUserCardsField(user);
  // 先原子扣余额，再原子加卡；加卡失败则退回余额
  const paid = await deductBalance(user._id, total);
  if (!paid) throw new Error("余额不足，请先充值");
  try {
    const up = await db.collection("users").where({ _id: user._id })
      .update({ data: { ["cards." + cardType]: _.inc(count) } });
    if (!up || !up.stats || up.stats.updated !== 1) throw new Error("加卡失败");
  } catch (e) {
    await db.collection("users").doc(user._id).update({ data: { balance: _.inc(total) } }).catch(() => null);
    throw new Error("购买失败，请重试");
  }
  const fresh = await fetchFreshUser(user._id, user);
  const out = sanitizeUser(fresh || user);
  return { success: true, balance: Number(out.balance) || 0, cards: out.cards, spent: total };
}

// ---------- 前台：充值 ----------
async function settleUnpaidBills(userId) {
  let settled = 0;
  try {
    const r = await db.collection("bills")
      .where({ userId, status: "待付" }).orderBy("createdAt", "asc").limit(1000).get();
    const list = r.data || [];
    if (!list.length) {
      await clearUnpaidIfNone(userId);
      return 0;
    }
    // 单次调用预算，避免待付账单多时超过云函数 3 秒硬超时
    const DEADLINE = nowMs() + 1800;
    // 单笔：先原子扣余额，再 CAS 抢占账单为已付；抢占失败退回余额并跳过
    const processBill = async (b) => {
      const amount = billAmount(b);
      if (amount < 0) return false;
      let deducted = false;
      try {
        if (amount > 0) {
          deducted = await deductBalance(userId, amount);
          if (!deducted) return false;
        }
        const now = nowMs();
        const claimed = await claimBillPaid(b._id, {
          status: "已付", paidAt: now, paidBy: "自动扣款", payMethod: "余额支付",
        });
        if (!claimed) {
          if (deducted) {
            await db.collection("users").doc(userId)
              .update({ data: { balance: _.inc(amount) } }).catch(() => null);
          }
          return false;
        }
        await syncPaidRefs(b, "余额支付").catch(() => null);
        return true;
      } catch (e) {
        if (deducted) {
          await db.collection("users").doc(userId)
            .update({ data: { balance: _.inc(amount) } }).catch(() => null);
        }
        return false;
      }
    };
    // 按 createdAt 升序分批（每批 5 个并发），余额 CAS 保证不透支
    for (let i = 0; i < list.length; i += 5) {
      if (nowMs() > DEADLINE) break;
      const batch = list.slice(i, i + 5);
      const results = await Promise.all(batch.map((b) => processBill(b)));
      for (const ok of results) if (ok) settled++;
    }
  } catch (e) { /* 抵扣失败不整体抛出，返回已结清数 */ }
  try { await clearUnpaidIfNone(userId); } catch (e) { /* ignore */ }
  return settled;
}

async function recharge(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const p = payload || {};
  const { userId, code, amount, cardType, cardCount } = p;
  let target = null;
  if (userId) target = await db.collection("users").doc(userId).get().then((r) => r.data).catch(() => null);
  if (!target && code) {
    const r = await db.collection("users").where({ code }).get();
    target = r.data[0] || null;
  }
  if (!target) throw new Error("未找到用户");

  const hasAmount = amount !== undefined && amount !== null && amount !== "";
  let amt = 0;
  if (hasAmount) {
    amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) throw new Error("充值金额必须为正数");
  }
  const hasCardType = cardType !== undefined && cardType !== null && cardType !== "";
  if (hasCardType && CARD_KEYS.indexOf(cardType) < 0) throw new Error("无效的卡券类型");
  let count = 1;
  if (cardCount !== undefined && cardCount !== null && cardCount !== "") {
    count = Number(cardCount);
    if (!Number.isInteger(count) || count <= 0) throw new Error("卡券数量必须为正整数");
  }
  if (!hasAmount && !hasCardType) throw new Error("请输入充值金额或选择卡券");

  const jobs = [];
  if (hasAmount) jobs.push(db.collection("users").doc(target._id).update({ data: { balance: _.inc(amt) } }));
  if (hasCardType) {
    await ensureUserCardsField(target);
    jobs.push(incCard(target._id, cardType, count));
  }
  await Promise.all(jobs);
  const settled = hasAmount ? await settleUnpaidBills(target._id) : 0;
  return { success: true, settled };
}

// ---------- 用户端：充值单 ----------
async function createRechargeOrder(openid, payload) {
  const user = await ensureUser(openid);
  const amt = Number(payload && payload.amount);
  if (!Number.isInteger(amt) || amt < 1 || amt > 9999) throw new Error("充值金额需为 1–9999 元的整数");
  const cnt = await db.collection("rechargeOrders")
    .where({ userId: user._id, status: "待确认" }).count();
  if (cnt.total >= 5) throw new Error("您有多笔待确认充值单，请先到前台确认");
  const add = await db.collection("rechargeOrders").add({
    data: {
      userId: user._id, openid,
      nickname: user.nickname || ("球友" + user.code),
      amount: amt, status: "待确认", createdAt: nowMs(),
    },
  });
  return { success: true, orderId: add._id };
}

async function cancelRechargeOrder(openid, payload) {
  const user = await ensureUser(openid);
  const { orderId } = payload || {};
  const r = await db.collection("rechargeOrders").doc(orderId).get().catch(() => null);
  const order = r && r.data;
  if (!order || order.userId !== user._id) throw new Error("充值单不存在");
  if (order.status !== "待确认") throw new Error("该充值单已处理");
  const cas = await db.collection("rechargeOrders")
    .where({ _id: orderId, status: "待确认", userId: user._id })
    .update({ data: { status: "已取消", cancelledAt: nowMs() } });
  if (!cas || !cas.stats || cas.stats.updated !== 1) {
    const fresh = await db.collection("rechargeOrders").doc(orderId).get().catch(() => null);
    if (!fresh || !fresh.data || fresh.data.userId !== user._id) throw new Error("充值单不存在");
    throw new Error("该充值单已处理");
  }
  return { success: true };
}

async function listRechargeOrders(staff) {
  requireRole(staff, ["staff", "owner"]);
  const r = await db.collection("rechargeOrders")
    .where({ status: "待确认" }).orderBy("createdAt", "desc").limit(100).get();
  return { success: true, orders: r.data, pendingCount: r.data.length };
}

async function confirmRechargeOrder(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const { orderId } = payload || {};
  const r = await db.collection("rechargeOrders").doc(orderId).get().catch(() => null);
  const order = r && r.data;
  if (!order) throw new Error("充值单不存在");
  if (order.status !== "待确认") throw new Error("该充值单已处理");
  const now = nowMs();
  // CAS 抢占订单
  const cas = await db.collection("rechargeOrders")
    .where({ _id: orderId, status: "待确认" })
    .update({ data: { status: "已到账", confirmedAt: now, confirmedBy: staff._id } });
  if (!cas || !cas.stats || cas.stats.updated !== 1) {
    const fresh = await db.collection("rechargeOrders").doc(orderId).get().catch(() => null);
    if (!fresh || !fresh.data) throw new Error("充值单不存在");
    throw new Error("该充值单已处理");
  }
  // 给用户加余额；失败则把订单恢复为待确认再抛错
  let credited = false;
  try {
    const up = await db.collection("users").doc(order.userId)
      .update({ data: { balance: _.inc(Number(order.amount) || 0) } });
    credited = !!(up && up.stats && up.stats.updated === 1);
  } catch (e) { credited = false; }
  if (!credited) {
    await db.collection("rechargeOrders").doc(orderId)
      .update({ data: { status: "待确认", confirmedAt: null, confirmedBy: "" } }).catch(() => null);
    throw new Error("未找到用户");
  }
  let settled = 0;
  try { settled = await settleUnpaidBills(order.userId); } catch (e) { settled = 0; }
  return { success: true, settled };
}

async function rejectRechargeOrder(staff, payload) {
  requireRole(staff, ["staff", "owner"]);
  const { orderId } = payload || {};
  const r = await db.collection("rechargeOrders").doc(orderId).get().catch(() => null);
  const order = r && r.data;
  if (!order) throw new Error("充值单不存在");
  if (order.status !== "待确认") throw new Error("该充值单已处理");
  const now = nowMs();
  const cas = await db.collection("rechargeOrders")
    .where({ _id: orderId, status: "待确认" })
    .update({ data: { status: "已取消", rejectedAt: now, rejectedBy: staff._id } });
  if (!cas || !cas.stats || cas.stats.updated !== 1) {
    const fresh = await db.collection("rechargeOrders").doc(orderId).get().catch(() => null);
    if (!fresh || !fresh.data) throw new Error("充值单不存在");
    throw new Error("该充值单已处理");
  }
  return { success: true };
}

// ---------- 前台看板 / 我的 / 报表 ----------
async function staffBoard(staff) {
  requireRole(staff, ["staff", "owner"]);
  const config = await getConfig();
  const date = dateStr();
  const cap = config.courtsMixed * config.capacityPerCourt;
  const [attRes, reservations, bookings, bills, courts, eveningAtt] = await Promise.all([
    Promise.all(config.slots.map((s) =>
      db.collection("attendances").where({ date, slot: s.name, active: true }).limit(1000).get())),
    db.collection("reservations").where({ date }).orderBy("createdAt", "asc").limit(1000).get(),
    db.collection("bookings").where({ date }).orderBy("createdAt", "asc").limit(1000).get(),
    db.collection("bills").where({ date }).orderBy("createdAt", "asc").limit(1000).get(),
    db.collection("courts").where({ enabled: true }).orderBy("name", "asc").get(),
    db.collection("attendances").where({ date, slot: "晚上" }).limit(1000).get(),
  ]);
  const slots = config.slots.map((s, i) => ({ name: s.name, start: s.start, end: s.end, attendance: attRes[i].data }));
  // 标记超时未到的软名额
  const now = hhmm();
  const enriched = reservations.data.map((r) => {
    const s = config.slots.find((x) => x.name === r.slot);
    const overTime = !r.paid && r.status === "有效" && r.arriveSlot && s &&
      (r.arriveSlot < now) && (toMin(r.arriveSlot) + config.graceMin < toMin(now));
    return { ...r, overTime };
  });
  return {
    date, capacity: cap, config, slots,
    reservations: enriched,
    bookings: bookings.data,
    bills: bills.data.map(normalizeBill),
    courts: courts.data,
    currentSlot: currentSlotName(config),
    eveningStats: computeEveningStats(eveningAtt.data),
  };
}

async function listUsers(owner) {
  requireRole(owner, ["owner"]);
  const r = await db.collection("users").orderBy("createdAt", "asc").limit(1000).get();
  return r.data.map((u) => ({
    _id: u._id, nickname: u.nickname, code: u.code, role: u.role,
    gender: u.gender, balance: u.balance, hasUnpaidBill: u.hasUnpaidBill,
    isSelf: u._id === owner._id,
  }));
}

async function getMyData(openid) {
  const [user, config] = await Promise.all([ensureUser(openid), getConfig()]);
  const [reservations, attendances, bookings, bills, rechargeOrders] = await Promise.all([
    db.collection("reservations").where({ openid }).orderBy("createdAt", "desc").limit(1000).get(),
    db.collection("attendances").where({ openid }).orderBy("checkInAt", "desc").limit(1000).get(),
    db.collection("bookings").where({ openid }).orderBy("createdAt", "desc").limit(1000).get(),
    db.collection("bills").where({ userId: user._id }).orderBy("createdAt", "desc").limit(1000).get(),
    db.collection("rechargeOrders").where({ userId: user._id }).orderBy("createdAt", "desc").limit(50).get()
      .catch(() => ({ data: [] })),
  ]);
  return {
    user: sanitizeUser(user),
    config,
    hasOwner: !!config.ownerOpenid,
    reservations: reservations.data,
    attendances: attendances.data,
    bookings: bookings.data,
    bills: bills.data.map(normalizeBill),
    rechargeOrders: rechargeOrders.data || [],
  };
}

async function getReport(owner) {
  requireRole(owner, ["owner"]);
  const date = dateStr();
  const [reservations, attendances, bills] = await Promise.all([
    db.collection("reservations").where({ date }).limit(1000).get(),
    db.collection("attendances").where({ date }).limit(1000).get(),
    db.collection("bills").where({ date }).limit(1000).get(),
  ]);
  const paidBillAmount = bills.data.filter((b) => b.status === "已付").reduce((s, b) => s + billAmount(b), 0);
  const unpaidBills = bills.data.filter((b) => b.status === "待付").length;
  return {
    date,
    reservationCount: reservations.data.length,
    hardCount: reservations.data.filter((r) => r.paid && ACTIVE_RES.indexOf(r.status) >= 0).length,
    softCount: reservations.data.filter((r) => !r.paid && ACTIVE_RES.indexOf(r.status) >= 0).length,
    attendanceCount: attendances.data.length,
    activeCount: attendances.data.filter((a) => a.active).length,
    paidBillAmount,
    unpaidBills,
  };
}

// ---------- 配置 / 角色 ----------
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function validateSlots(slots) {
  if (!Array.isArray(slots) || !slots.length) throw new Error("请至少配置一个场次");
  for (const s of slots) {
    if (!s.name || !s.start || !s.end) throw new Error("场次名称与起止时间不能为空");
    if (!TIME_RE.test(s.start) || !TIME_RE.test(s.end)) {
      throw new Error(`场次「${s.name}」时间格式错误，应为 HH:MM（如 09:00）`);
    }
    if (toMin(s.start) >= toMin(s.end)) throw new Error(`场次「${s.name}」结束时间必须晚于开始时间`);
  }
}

function nonNegPrice(v, fallback) {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error("价格必须为非负数");
  return n;
}
function cardPrice(v, fallback) {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error("卡券价格必须为正数");
  return n;
}

async function setConfig(owner, payload) {
  requireRole(owner, ["owner"]);
  const { config } = payload || {};
  if (!config) throw new Error("缺少配置");
  if (config.slots) validateSlots(config.slots);

  const existing = await db.collection("config").where({ type: "config" }).get();
  const prev = existing.data.length ? existing.data[0] : null;
  const prevOwner = prev ? prev.ownerOpenid : "";
  const base = mergeConfig(prev || {});
  const basePrices = base.prices;

  const inPrices = (config.prices && typeof config.prices === "object") ? config.prices : {};
  const cp = (inPrices.cardPrices && typeof inPrices.cardPrices === "object") ? inPrices.cardPrices : {};
  const cm = (cp.mixed && typeof cp.mixed === "object") ? cp.mixed : {};
  const cb = (cp.booking && typeof cp.booking === "object") ? cp.booking : {};
  const prices = {
    mixed: nonNegPrice(inPrices.mixed, basePrices.mixed),
    ballTotal: nonNegPrice(inPrices.ballTotal, basePrices.ballTotal),
    ballFemaleDiscount: nonNegPrice(inPrices.ballFemaleDiscount, basePrices.ballFemaleDiscount),
    cardPrices: {
      mixed: {
        am: cardPrice(cm.am, basePrices.cardPrices.mixed.am),
        pm: cardPrice(cm.pm, basePrices.cardPrices.mixed.pm),
        eve: cardPrice(cm.eve, basePrices.cardPrices.mixed.eve),
      },
      booking: {
        am: cardPrice(cb.am, basePrices.cardPrices.booking.am),
        pm: cardPrice(cb.pm, basePrices.cardPrices.booking.pm),
        eve: cardPrice(cb.eve, basePrices.cardPrices.booking.eve),
      },
    },
  };
  const baseCfg = { ...base };
  delete baseCfg._id;
  const patch = {
    ...baseCfg,
    ...config,
    type: "config",
    ownerOpenid: prevOwner || config.ownerOpenid || "",
    prices,
  };
  delete patch._id;
  delete patch.capacity;
  if (prev) {
    await db.collection("config").doc(prev._id).update({ data: patch });
  } else {
    await db.collection("config").add({ data: patch });
  }
  await syncCourts(patch);
  return { success: true };
}

async function setRole(owner, payload) {
  requireRole(owner, ["owner"]);
  const { userId, role } = payload || {};
  if (!userId || ["user", "staff", "owner"].indexOf(role) < 0) throw new Error("参数错误");
  if (userId === owner._id) throw new Error("不能修改自己的角色");
  await db.collection("users").doc(userId).update({ data: { role } });
  return { success: true };
}

async function updateProfile(openid, payload) {
  const user = await ensureUser(openid);
  const patch = {};
  if (payload.nickname !== undefined && payload.nickname !== null) patch.nickname = String(payload.nickname);
  if (payload.gender !== undefined && payload.gender !== null) patch.gender = payload.gender;
  if (Object.keys(patch).length) {
    await db.collection("users").doc(user._id).update({ data: patch });
  }
  return { success: true, user: sanitizeUser(await getUserByOpenid(openid)) };
}

// ---------- 定时任务 / 初始化 ----------
async function housekeeping() {
  const config = await getConfig();
  const date = dateStr();
  const cur = hhmm();
  const deadline = nowMs() + 2000;

  // ① 关闭已结束场次的在场记录 + 清理历史日期的在场记录（并行）
  const jobs = config.slots.filter((s) => cur >= s.end).map((s) =>
    db.collection("attendances")
      .where({ date, slot: s.name, active: true })
      .update({ data: { active: false, checkOutAt: nowMs(), checkOutBy: "系统" } })
      .catch(() => null));
  jobs.push(db.collection("attendances")
    .where({ active: true, date: _.lt(date) })
    .update({ data: { active: false, checkOutAt: nowMs(), checkOutBy: "系统" } })
    .catch(() => null));
  await Promise.all(jobs);

  // ② 逾期账单 → overdue 标记 + 用户欠费标记（分批并发；包场进行中的账单不逾期）
  let overdueMarked = 0;
  try {
    const pending = await db.collection("bills")
      .where({ status: "待付", overdue: _.neq(true) }).limit(1000).get();
    const now = nowMs();
    const due0 = pending.data.filter((b) => b.dueAt && now >= b.dueAt);
    const refIds = [];
    const seenRef = {};
    for (const b of due0) {
      const t = b.type || "球费";
      if ((t === "包场预约" || t === "包场续费") && b.refId && !seenRef[b.refId]) {
        seenRef[b.refId] = true;
        refIds.push(b.refId);
      }
    }
    const bookingStatus = {};
    if (refIds.length) {
      const bkList = await db.collection("bookings").where({ _id: _.in(refIds) }).limit(1000).get().catch(() => ({ data: [] }));
      for (const bk of (bkList.data || [])) bookingStatus[bk._id] = bk.status;
    }
    const due = due0.filter((b) => {
      const t = b.type || "球费";
      if ((t === "包场预约" || t === "包场续费") && b.refId && bookingStatus[b.refId] === "进行中") return false;
      return true;
    });
    const uidSet = {};
    for (let i = 0; i < due.length; i += 20) {
      if (nowMs() > deadline) break;
      const chunk = due.slice(i, i + 20);
      await Promise.all(chunk.map((b) =>
        db.collection("bills").doc(b._id).update({ data: { overdue: true } })
          .then(() => {
            overdueMarked++;
            if (b.userId) uidSet[b.userId] = true;
          })
          .catch(() => null)));
    }
    const uids = Object.keys(uidSet);
    for (const group of chunkArray(uids, 50)) {
      await db.collection("users").where({ _id: _.in(group) })
        .update({ data: { hasUnpaidBill: true } }).catch(() => null);
    }
  } catch (e) { /* 超时保护，下次继续 */ }

  // ③ 包场爽约：超时未到自动取消，账单置已取消（已付则原路退款）
  let cancelledBookings = 0;
  try {
    const bkRes = await db.collection("bookings")
      .where({ status: "预约", date: _.lte(date) }).limit(1000).get();
    const now = nowMs();
    const noShow = bkRes.data.filter((b) => {
      if (b.date < date) return true;
      if (b.date !== date) return false;
      if (!b.arriveSlot) return false;
      if (cur < b.arriveSlot) return false;
      const t = bjMs(b.date, b.arriveSlot);
      return Number.isFinite(t) && now >= t + 3600000;
    });
    const affectedUids = {};
    for (let i = 0; i < noShow.length; i += 20) {
      if (nowMs() > deadline) break;
      const chunk = noShow.slice(i, i + 20);
      await Promise.all(chunk.map(async (b) => {
        const nowTs = nowMs();
        try {
          // CAS 仅「预约」状态可取消（防止与签到并发）
          const cas = await db.collection("bookings")
            .where({ _id: b._id, status: "预约" })
            .update({ data: { status: "取消", cancelledAt: nowTs, cancelReason: "超时未到自动取消" } });
          if (!cas || !cas.stats || cas.stats.updated !== 1) return;
          const bs = await db.collection("bills")
            .where({ refId: b._id, type: "包场预约", status: _.in(["待付", "已付"]) }).limit(10).get();
          for (const bill of bs.data) {
            if (bill.status === "已付") await cancelBillWithRefund(bill);
            else {
              await db.collection("bills")
                .where({ _id: bill._id, status: "待付" })
                .update({ data: { status: "已取消", cancelledAt: nowTs } });
            }
          }
          if (b.userId) affectedUids[b.userId] = true;
          cancelledBookings++;
        } catch (e) { /* 单条失败忽略 */ }
      }));
    }
    await clearUnpaidMany(Object.keys(affectedUids));
  } catch (e) { /* 超时保护，下次继续 */ }

  return { success: true, date, cur, overdueMarked, cancelledBookings };
}

// 按配置同步场地：缺的补、超出的停用（不删除，避免影响历史记录）
async function syncCourts(config) {
  await Promise.all([
    zoneCourts("拼场").then((list) => syncZone("拼场", config.courtsMixed || 0, list)),
    zoneCourts("包场").then((list) => syncZone("包场", config.courtsBooking || 0, list)),
  ]);
  const [mixed, booking] = await Promise.all([
    db.collection("courts").where({ zone: "拼场", enabled: true }).count(),
    db.collection("courts").where({ zone: "包场", enabled: true }).count(),
  ]);
  return { mixed: mixed.total, booking: booking.total };
}

async function zoneCourts(zone) {
  const r = await db.collection("courts").where({ zone }).get();
  return r.data;
}

async function syncZone(zone, target, list) {
  const map = {};
  for (const c of list) {
    const m = c.name && c.name.match(/(\d+)号/);
    if (m) map[parseInt(m[1], 10)] = c;
  }
  const ops = [];
  for (let i = 1; i <= target; i++) {
    const c = map[i];
    if (c) {
      if (!c.enabled) {
        ops.push(db.collection("courts").doc(c._id).update({ data: { enabled: true } }));
      }
    } else {
      ops.push(db.collection("courts").add({ data: { name: zone + i + "号", zone, enabled: true } }));
    }
  }
  for (const c of list) {
    const m = c.name && c.name.match(/(\d+)号/);
    if (m && parseInt(m[1], 10) > target && c.enabled !== false) {
      ops.push(db.collection("courts").doc(c._id).update({ data: { enabled: false } }));
    }
  }
  await Promise.all(ops);
}

async function initData(openid) {
  let config = await getConfig();
  if (!config.ownerOpenid) {
    // 无 owner 时，用条件更新抢占首个 owner（并发安全）
    await ensureUser(openid);
    let won = false;
    if (config._id) {
      const cas = await db.collection("config")
        .where({ _id: config._id, type: "config", ownerOpenid: "" })
        .update({ data: { ownerOpenid: openid } });
      won = !!(cas && cas.stats && cas.stats.updated === 1);
    }
    if (won) {
      await db.collection("users").where({ openid }).update({ data: { role: "owner" } });
      const newConfig = { ...config, ownerOpenid: openid };
      const courts = await syncCourts(newConfig);
      return { success: true, config: newConfig, courts, becameOwner: true };
    }
    // 抢占失败：重读 config
    const r = await db.collection("config").where({ type: "config" }).get();
    config = r.data.length ? mergeConfig(r.data[0]) : config;
    if (!config.ownerOpenid) {
      // 极端情况（config 文档无 _id 或仍为空）再尝试一次条件更新
      const upd = await db.collection("config")
        .where({ type: "config", ownerOpenid: "" })
        .update({ data: { ownerOpenid: openid } });
      if (upd && upd.stats && upd.stats.updated === 1) {
        await db.collection("users").where({ openid }).update({ data: { role: "owner" } });
        const newConfig = { ...config, ownerOpenid: openid };
        const courts = await syncCourts(newConfig);
        return { success: true, config: newConfig, courts, becameOwner: true };
      }
      const r2 = await db.collection("config").where({ type: "config" }).get();
      config = r2.data.length ? mergeConfig(r2.data[0]) : config;
    }
  }
  if (config.ownerOpenid === openid) {
    // 本人已是 owner：走同步场地
    const me = await getUserByOpenid(openid);
    if (!me || me.role !== "owner") {
      await db.collection("users").where({ openid }).update({ data: { role: "owner" } }).catch(() => null);
    }
    const courts = await syncCourts(config);
    return { success: true, config, courts, becameOwner: false };
  }
  const me = await getUserByOpenid(openid);
  if (!me || me.role !== "owner") throw new Error("已初始化，仅商家可同步场地");
  const courts = await syncCourts(config);
  return { success: true, config, courts, becameOwner: false };
}

// ---------- 入口 ----------
exports.main = async (event, context) => {
  try {
    await ensureCollections();
  } catch (e) {
    return { success: false, errMsg: "初始化集合失败: " + ((e && e.message) || String(e)) };
  }
  // 定时触发器
  if (event && event.Type === "Timer") {
    return await housekeeping();
  }
  let wxContext = null;
  try {
    wxContext = cloud.getWXContext() || {};
  } catch (e) {
    return { success: false, errMsg: "获取上下文失败: " + ((e && e.message) || String(e)) };
  }
  const openid = wxContext.OPENID;
  const action = (event && event.action) || "";
  const payload = (event && event.payload) || {};

  try {
    switch (action) {
      case "login": {
        const [user, config] = await Promise.all([ensureUser(openid), getConfig()]);
        // 兜底自愈：config.ownerOpenid 对应的原管理员若因历史自我降级丢了 owner 角色，登录时恢复
        if (config.ownerOpenid && config.ownerOpenid === openid && user.role !== "owner") {
          await db.collection("users").doc(user._id).update({ data: { role: "owner" } }).catch(() => null);
          user.role = "owner";
        }
        return { success: true, user: sanitizeUser(user), config };
      }
      case "initData":
        return await initData(openid);
      case "getConfig":
        return { success: true, config: await getConfig() };
      case "setConfig":
        return await setConfig(await ensureUser(openid), payload);
      case "setRole":
        return await setRole(await ensureUser(openid), payload);
      case "updateProfile":
        return await updateProfile(openid, payload);
      case "listUsers":
        return { success: true, users: await listUsers(await ensureUser(openid)) };
      case "getBoard":
        return { success: true, ...(await computeBoard(openid)) };
      case "getMyData":
        return { success: true, ...(await getMyData(openid)) };
      case "reserve":
        return await reserve(openid, payload);
      case "cancelReserve":
        return await cancelReserve(openid, payload);
      case "checkin":
        return await checkin(openid, payload);
      case "checkout":
        return await checkout(openid, payload);
      case "bookCourt":
        return await bookCourt(openid, payload);
      case "cancelBooking":
        return await cancelBooking(openid, payload);
      case "listBookings":
        return { success: true, bookings: await listBookings(openid) };
      case "staffBoard":
        return { success: true, ...(await staffBoard(await ensureUser(openid))) };
      case "staffLookup":
        return await staffLookup(await ensureUser(openid), payload);
      case "staffCheckin":
        return await staffCheckin(await ensureUser(openid), payload);
      case "staffCheckout":
        return await staffCheckout(await ensureUser(openid), payload);
      case "staffSqueeze":
        return await staffSqueeze(await ensureUser(openid), payload);
      case "assignCourt":
        return await assignCourt(await ensureUser(openid), payload);
      case "finishBooking":
        return await finishBooking(await ensureUser(openid), payload);
      case "makeBills":
        return await makeBills(await ensureUser(openid), payload);
      case "revokeBills":
        return await revokeBills(await ensureUser(openid), payload);
      case "payBill":
        return await payBill(await ensureUser(openid), payload);
      case "payMyBill":
        return await payMyBill(openid, payload);
      case "recharge":
        return await recharge(await ensureUser(openid), payload);
      case "buyCard":
        return await buyCard(openid, payload);
      case "createRechargeOrder":
        return await createRechargeOrder(openid, payload);
      case "cancelRechargeOrder":
        return await cancelRechargeOrder(openid, payload);
      case "listRechargeOrders":
        return await listRechargeOrders(await ensureUser(openid));
      case "confirmRechargeOrder":
        return await confirmRechargeOrder(await ensureUser(openid), payload);
      case "rejectRechargeOrder":
        return await rejectRechargeOrder(await ensureUser(openid), payload);
      case "couponRedeem":
        throw new Error(GROUP_BUY_MSG);
      case "getReport":
        return { success: true, ...(await getReport(await ensureUser(openid))) };
      case "schedule": {
        const u = await ensureUser(openid);
        requireRole(u, ["owner"]);
        return await housekeeping();
      }
      default:
        throw new Error("未知操作: " + action);
    }
  } catch (e) {
    return { success: false, errMsg: (e && e.message) || String(e) };
  }
};
