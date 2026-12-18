const app = getApp();
const util = require("../../utils/util.js");

const MIXED_PAY_METHODS = ["立即缴费", "使用场次卡", "团购券核销", "现场缴费"];
const BOOKING_PAY_METHODS = ["立即缴费", "使用包场卡", "团购券核销", "现场缴费"];
const PERIOD_LABELS = { am: "上午", pm: "下午", eve: "晚上" };
const ACTIVE_RES_STATUS = ["有效", "被挤占释放", "已到场"];

const pad2 = (n) => (n < 10 ? "0" + n : "" + n);

function fmtDateTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return (
    d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
    " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes())
  );
}

function calcPreview(total, male, female, discount) {
  total = Number(total) || 0;
  discount = Number(discount) || 0;
  const n = male + female;
  if (n === 0) {
    return { count: 0, male, female, maleFee: 0, femaleFee: 0, total };
  }
  const x = Math.round((total + discount * female) / n);
  const maleFee = Math.max(0, x);
  const femaleFee = Math.max(0, maleFee - discount);
  return { count: n, male, female, maleFee, femaleFee, total };
}

function pickNum(v, def) {
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  return isFinite(n) ? n : def;
}

function buildCardTypes(config) {
  const prices = (config && config.prices) || {};
  const cp = prices.cardPrices || {};
  const mixed = cp.mixed || {};
  const booking = cp.booking || {};
  return [
    { key: "mixed_am", name: "上午场次卡", price: pickNum(mixed.am, 12) },
    { key: "mixed_pm", name: "下午场次卡", price: pickNum(mixed.pm, 14) },
    { key: "mixed_eve", name: "晚上场次卡", price: pickNum(mixed.eve, 16) },
    { key: "booking_am", name: "上午包场卡", price: pickNum(booking.am, 30) },
    { key: "booking_pm", name: "下午包场卡", price: pickNum(booking.pm, 35) },
    { key: "booking_eve", name: "晚上包场卡", price: pickNum(booking.eve, 45) },
  ];
}

Page({
  data: {
    tab: 0,
    tabs: ["签到台", "包场", "账单", "充值"],
    date: "",
    capacity: 0,
    config: null,
    currentSlot: "",
    slots: [],
    hasAttendance: false,
    reservations: [],
    viewBookings: [],
    nowTs: 0,
    feeBills: [],
    hasFeeBills: false,
    courts: [],
    bookingCourts: [],
    // 签到台
    searchKey: "",
    lookupResults: [],
    selectedIndex: -1,
    selectedUser: null,
    bookingMode: false,
    selectedBooking: null,
    slotNames: [],
    slotIndex: 0,
    payOptions: MIXED_PAY_METHODS,
    payIndex: 3,
    showPayPicker: false,
    genderOptions: ["男", "女"],
    genderIndex: 0,
    // 账单
    totalFee: "",
    feeDiscount: 3,
    tonightMale: 0,
    tonightFemale: 0,
    tonightAttendanceCount: 0,
    feePreview: { count: 0, male: 0, female: 0, maleFee: 0, femaleFee: 0, total: 0 },
    // 充值
    rechargeKey: "",
    amount: "",
    saleKey: "",
    saleCount: "1",
    cardTypes: [],
    cardTypeLabels: [],
    cardTypeIndex: 0,
    rechargeOrders: [],
    pendingCount: 0,
  },

  onShow() {
    this.startTimer();
    this.load();
  },

  onHide() {
    this.stopTimer();
  },

  onUnload() {
    this.stopTimer();
  },

  startTimer() {
    this.stopTimer();
    this._timer = setInterval(() => {
      this.tick();
    }, 1000);
  },

  stopTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  },

  load() {
    return Promise.all([app.call("staffBoard"), app.call("listRechargeOrders")])
      .then(([res, orderRes]) => {
        const config = res.config || {};
        const prices = config.prices || {};
        const bookingCourts = (res.courts || []).filter((c) => c.zone === "包场");

        const slots = (res.slots || []).map((s) => ({
          ...s,
          attendance: (s.attendance || []).map((a) => ({
            ...a,
            timeLabel: util.fmtTime(a.checkInAt),
            genderLabel: a.gender || "男",
            paidLabel: a.paid ? "已缴" : "未缴",
          })),
        }));
        const hasAttendance = slots.some((s) => s.attendance && s.attendance.length > 0);

        const reservations = (res.reservations || []).map((r) => ({
          ...r,
          arriveLabel: r.arriveSlot || "—",
          payMethodLabel: r.payMethod || "—",
        }));

        // 场地选择保留已选 index
        const prevIdx = {};
        (this._rawBookings || []).forEach((b) => {
          prevIdx[b._id] = b.courtIdx;
        });
        const allBills = res.bills || [];
        const rawBookings = (res.bookings || []).map((b) => {
          let idx = prevIdx[b._id];
          if (idx === undefined) {
            idx = bookingCourts.findIndex((c) => c.name === b.courtId);
            if (idx < 0) idx = 0;
          }
          if (idx >= bookingCourts.length) idx = 0;
          const pendingBillIds = allBills
            .filter((bill) => bill.refId === b._id && bill.status === "待付")
            .map((bill) => bill._id);
          return { ...b, courtIdx: idx, pendingBillIds };
        });
        this._rawBookings = rawBookings;

        const feeBills = allBills
          .filter((b) => b.type === "球费")
          .map((b) => {
            const amt = b.amount != null ? b.amount : b.ballFee;
            return { ...b, amountLabel: "¥" + (amt != null ? amt : 0) };
          });

        let slotNames = (config.slots || []).map((s) => s.name);
        if (!slotNames.length) slotNames = ["上午", "下午", "晚上"];

        const discount = prices.ballFemaleDiscount != null ? Number(prices.ballFemaleDiscount) : 3;
        // 与后端 makeBills 同口径：当天晚上场全部到场记录（去重 userId，按签到性别计）
        let male = 0;
        let female = 0;
        if (res.eveningStats) {
          male = Number(res.eveningStats.male) || 0;
          female = Number(res.eveningStats.female) || 0;
        } else {
          const nightSlot = slots.find((s) => s.name === "晚上");
          if (nightSlot) {
            (nightSlot.attendance || []).forEach((a) => {
              if (a.gender === "女") female++;
              else male++;
            });
          }
        }

        const ballTotalDefault = prices.ballTotal != null ? Number(prices.ballTotal) : 20;
        let totalFee = this.data.totalFee;
        if (!this._totalFeeTouched || totalFee === "" || totalFee === undefined || totalFee === null) {
          totalFee = String(ballTotalDefault);
        }
        const feePreview = calcPreview(Number(totalFee), male, female, discount);

        const cardTypes = buildCardTypes(config);
        const cardTypeLabels = cardTypes.map((c) => `${c.name} ¥${c.price}`);
        let cardTypeIndex = this.data.cardTypeIndex;
        if (!(cardTypeIndex >= 0 && cardTypeIndex < cardTypes.length)) cardTypeIndex = 0;

        const orders = ((orderRes && orderRes.orders) || []).map((o) => ({
          ...o,
          displayName: o.nickname || "球友" + String(o.userId || "").slice(-4),
          amountLabel: "¥" + (o.amount != null ? o.amount : 0),
          timeLabel: fmtDateTime(o.createdAt),
        }));

        const currentSlot = res.currentSlot || slotNames[0] || "";

        this.setData({
          date: res.date || "",
          capacity: res.capacity || 0,
          config,
          currentSlot,
          slotNames,
          slots,
          hasAttendance,
          reservations,
          feeBills,
          hasFeeBills: feeBills.length > 0,
          courts: res.courts || [],
          bookingCourts,
          tonightMale: male,
          tonightFemale: female,
          tonightAttendanceCount: male + female,
          feeDiscount: discount,
          totalFee,
          feePreview,
          cardTypes,
          cardTypeLabels,
          cardTypeIndex,
          rechargeOrders: orders,
          pendingCount: orderRes && orderRes.pendingCount != null ? orderRes.pendingCount : orders.length,
        });

        if (this._selectedUser) this.refreshSelectedState();
        this.tick();
      })
      .catch((e) => {
        wx.showModal({ title: "无权限或加载失败", content: e.message, showCancel: false });
      });
  },

  switchTab(e) {
    const tab = Number(e.currentTarget.dataset.tab);
    this.setData({ tab });
    if (tab === 1) this.tick();
  },

  // ---------- 包场倒计时 ----------
  tick() {
    if (this.data.tab !== 1 || !this._rawBookings) return;
    const raw = this._rawBookings || [];
    const now = Date.now();
    const viewBookings = raw.map((b) => {
      const view = { ...b };
      let countdownText = "";
      let countdownClass = "";
      let overtime = false;
      let canAssign = false;
      let needAssignTag = false;
      let canRenew = false;
      let canFinish = false;
      let waitingTip = "";

      if (b.status === "进行中") {
        canRenew = true;
        canFinish = true;
        if (!b.courtId) {
          canAssign = true;
          needAssignTag = true;
        }
        if (b.checkInAt) {
          const endsAt = b.checkInAt + 60 * 60 * 1000 * (1 + (b.renewCount || 0));
          const remain = endsAt - now;
          overtime = remain < 0;
          const abs = Math.abs(remain);
          const totalSec = Math.floor(abs / 1000);
          const mm = Math.floor(totalSec / 60);
          const ss = totalSec % 60;
          countdownText = (overtime ? "已超时 " : "剩余 ") + pad2(mm) + ":" + pad2(ss);
          countdownClass = overtime ? "cd-overtime" : "cd-running";
        }
      } else if (b.status === "预约") {
        canAssign = true;
        countdownText = "等待签到";
        countdownClass = "cd-waiting";
        waitingTip = "用户签到后开始计时";
      }

      view.countdownText = countdownText;
      view.countdownClass = countdownClass;
      view.overtime = overtime;
      view.canAssign = canAssign;
      view.needAssignTag = needAssignTag;
      view.canRenew = canRenew;
      view.canFinish = canFinish;
      view.waitingTip = waitingTip;
      view.courtLabel = b.courtId || "待分配";
      view.statusClass = b.status === "进行中" ? "tag-green" : (b.status === "预约" ? "tag-orange" : "tag-gray");
      view.paidText = b.paid ? "已缴费" : "待缴费";
      view.payMethodLabel = b.payMethod || "";
      view.amountLabel = "¥" + (b.amount != null ? b.amount : 0);
      view.periodLabel = PERIOD_LABELS[b.period] || "";
      const pendingBillIds = b.pendingBillIds || [];
      view.pendingBillCount = pendingBillIds.length;
      view.pendingBillId = pendingBillIds[0] || "";
      return view;
    });
    this.setData({ viewBookings });
  },

  // ---------- 签到台：查询与选中 ----------
  onSearchInput(e) {
    this.setData({ searchKey: e.detail.value });
  },

  onSlotChange(e) {
    this.setData({ slotIndex: Number(e.detail.value) });
    this.refreshSelectedState();
  },

  onPayChange(e) {
    this.setData({ payIndex: Number(e.detail.value) });
  },

  onGenderChange(e) {
    this.setData({ genderIndex: Number(e.detail.value) });
  },

  enrichUser(u) {
    const todayReservations = (u.todayReservations || []).map((r) => ({
      ...r,
      arriveLabel: r.arriveSlot || "—",
      payMethodLabel: r.payMethod || "—",
      paidLabel: r.paid ? "已缴费" : "待缴费",
    }));
    const todayBookings = (u.todayBookings || []).map((b) => ({
      ...b,
      paidLabel: b.paid ? "已缴费" : "待缴费",
      periodLabel: PERIOD_LABELS[b.period] || "",
      payMethodLabel: b.payMethod || "—",
      amountLabel: "¥" + (b.amount != null ? b.amount : 0),
      courtLabel: b.courtId || "待分配",
    }));

    let summary = "今日无预约";
    const activeBooking = todayBookings.find((b) => b.status === "预约" || b.status === "进行中");
    if (activeBooking) {
      summary = "包场 " + (activeBooking.arriveSlot || "") + " " + (activeBooking.paid ? "已缴费" : "待缴费");
    } else {
      const rs = todayReservations.filter((r) => ACTIVE_RES_STATUS.indexOf(r.status) >= 0);
      if (rs.length) {
        const r = rs[rs.length - 1];
        summary = (r.slot || "") + "场 " + (r.paid ? "已缴费" : "待缴费");
      } else if (todayReservations.length) {
        const r = todayReservations[todayReservations.length - 1];
        summary = (r.slot || "") + "场 " + r.status;
      }
    }

    return {
      ...u,
      displayName: u.nickname || "未命名",
      hasUnpaidText: u.hasUnpaidBill ? "有欠费" : "无欠费",
      todayReservations,
      todayBookings,
      summary,
      activeAttendance: u.activeAttendance || null,
    };
  },

  doLookup() {
    const key = (this.data.searchKey || "").trim();
    if (!key) {
      wx.showToast({ title: "请输入会员码或姓名", icon: "none" });
      return;
    }
    wx.showLoading({ title: "查询中" });
    app.call("staffLookup", { key })
      .then((res) => {
        wx.hideLoading();
        const users = (res.users || []).map((u) => this.enrichUser(u));
        if (!users.length) {
          this._selectedUser = null;
          this.setData({
            lookupResults: [],
            selectedIndex: -1,
            selectedUser: null,
            bookingMode: false,
            selectedBooking: null,
            showPayPicker: false,
          });
          wx.showModal({
            title: "未找到用户",
            content: "未找到该用户，请让用户微信登录后使用会员码签到",
            showCancel: false,
          });
          return;
        }
        if (users.length === 1) {
          this.setData({ lookupResults: [], selectedIndex: -1 });
          this.applySelectedUser(users[0], -1);
        } else {
          this._selectedUser = null;
          this.setData({
            lookupResults: users,
            selectedIndex: -1,
            selectedUser: null,
            bookingMode: false,
            selectedBooking: null,
            showPayPicker: false,
          });
        }
      })
      .catch((e) => {
        wx.hideLoading();
        wx.showModal({ title: "查询失败", content: e.message, showCancel: false });
      });
  },

  selectCandidate(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const u = this.data.lookupResults[idx];
    if (!u) return;
    this.applySelectedUser(u, idx);
  },

  applySelectedUser(u, keepIndex) {
    this._selectedUser = u;
    const todayBookings = u.todayBookings || [];
    const booking = todayBookings.find((b) => b.status === "预约" || b.status === "进行中") || null;
    const bookingMode = !!booking;
    const slotNames = this.data.slotNames || [];
    let slotIndex = 0;

    if (bookingMode) {
      const cur = this.data.currentSlot || slotNames[0] || "";
      slotIndex = Math.max(0, slotNames.indexOf(cur));
    } else {
      const rs = (u.todayReservations || []).filter((r) => ACTIVE_RES_STATUS.indexOf(r.status) >= 0);
      let chosenSlot = "";
      for (let i = rs.length - 1; i >= 0; i--) {
        if (slotNames.indexOf(rs[i].slot) >= 0) {
          chosenSlot = rs[i].slot;
          break;
        }
      }
      if (!chosenSlot) chosenSlot = this.data.currentSlot || slotNames[0] || "";
      slotIndex = Math.max(0, slotNames.indexOf(chosenSlot));
    }

    const genderIndex = u.gender === "女" ? 1 : 0;

    this.setData({
      selectedUser: u,
      selectedIndex: keepIndex != null ? keepIndex : -1,
      bookingMode,
      selectedBooking: booking,
      slotIndex,
      genderIndex,
      payIndex: 3,
    });
    this.refreshSelectedState();
  },

  refreshSelectedState() {
    const u = this._selectedUser;
    if (!u) {
      this.setData({ showPayPicker: false });
      return;
    }
    if (this.data.bookingMode) {
      const booking = this.data.selectedBooking;
      const paid = !!(booking && booking.paid === true);
      const payOptions = BOOKING_PAY_METHODS;
      let payIndex = this.data.payIndex;
      if (!(payIndex >= 0 && payIndex < payOptions.length)) payIndex = 3;
      this.setData({ payOptions, payIndex, showPayPicker: !paid });
    } else {
      const slotNames = this.data.slotNames || [];
      const slotName = slotNames[this.data.slotIndex];
      const rs = u.todayReservations || [];
      const paidRes = rs.some(
        (r) => r.slot === slotName && r.paid === true && (r.status === "有效" || r.status === "已到场")
      );
      const payOptions = MIXED_PAY_METHODS;
      let payIndex = this.data.payIndex;
      if (!(payIndex >= 0 && payIndex < payOptions.length)) payIndex = 3;
      this.setData({ payOptions, payIndex, showPayPicker: !paidRes });
    }
  },

  clearSelection() {
    this._selectedUser = null;
    this.setData({
      searchKey: "",
      lookupResults: [],
      selectedIndex: -1,
      selectedUser: null,
      bookingMode: false,
      selectedBooking: null,
      showPayPicker: false,
    });
  },

  staffCheckin() {
    const u = this._selectedUser;
    if (!u) {
      wx.showToast({ title: "请先查询并选择用户", icon: "none" });
      return;
    }
    if (u.activeAttendance) {
      wx.showToast({ title: "该用户已签到在场", icon: "none" });
      return;
    }
    const {
      bookingMode,
      slotNames,
      slotIndex,
      genderOptions,
      genderIndex,
      payOptions,
      payIndex,
      showPayPicker,
    } = this.data;
    if (!bookingMode && !slotNames[slotIndex]) {
      wx.showToast({ title: "请选择场次", icon: "none" });
      return;
    }
    let payMethod;
    if (showPayPicker) {
      payMethod = payOptions[payIndex];
      if (payMethod === "团购券核销") {
        wx.showModal({
          title: "提示",
          content: "团购券核销功能尚在开发中，请选择其他付款方式",
          showCancel: false,
        });
        return;
      }
    }
    const payload = { userId: u._id, gender: genderOptions[genderIndex] };
    if (!bookingMode) payload.slot = slotNames[slotIndex];
    if (showPayPicker) payload.payMethod = payMethod;

    wx.showLoading({ title: "签到中" });
    app.call("staffCheckin", payload)
      .then(() => {
        wx.hideLoading();
        wx.showToast({ title: "已签到" });
        this.clearSelection();
        this.load();
      })
      .catch((e) => {
        wx.hideLoading();
        wx.showModal({ title: "签到失败", content: e.message, showCancel: false });
      });
  },

  staffCheckout(e) {
    const userId = e.currentTarget.dataset.id;
    app.call("staffCheckout", { userId })
      .then(() => {
        wx.showToast({ title: "已签退" });
        this.load();
      })
      .catch((err) => wx.showModal({ title: "签退失败", content: err.message, showCancel: false }));
  },

  squeeze(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: "挤占释放",
      content: "将该未付费预约释放，让现场未预约人员进场？",
      success: (r) => {
        if (!r.confirm) return;
        app.call("staffSqueeze", { reservationId: id })
          .then(() => {
            wx.showToast({ title: "已释放" });
            this.load();
          })
          .catch((err) => wx.showModal({ title: "操作失败", content: err.message, showCancel: false }));
      },
    });
  },

  markPaid(e) {
    const billId = e.currentTarget.dataset.id;
    if (!billId) return;
    wx.showModal({
      title: "确认收款",
      content: "确认已收到该用户的费用？",
      success: (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: "处理中" });
        app.call("payBill", { billId })
          .then(() => {
            wx.hideLoading();
            wx.showToast({ title: "已收款" });
            this.load();
          })
          .catch((err) => {
            wx.hideLoading();
            wx.showModal({ title: "收款失败", content: err.message, showCancel: false });
          });
      },
    });
  },

  tapCoupon() {
    wx.showToast({ title: "团购券核销功能尚在开发中", icon: "none" });
  },

  // ---------- 包场 ----------
  onCourtChange(e) {
    const id = e.currentTarget.dataset.id;
    const idx = Number(e.detail.value);
    if (!this._rawBookings) return;
    this._rawBookings = this._rawBookings.map((b) => (b._id === id ? { ...b, courtIdx: idx } : b));
    this.tick();
  },

  assignCourt(e) {
    const id = e.currentTarget.dataset.id;
    const b = (this._rawBookings || []).find((x) => x._id === id);
    if (!b) return;
    const court = this.data.bookingCourts[b.courtIdx];
    if (!court) {
      wx.showToast({ title: "请选择场地", icon: "none" });
      return;
    }
    wx.showLoading({ title: "分配中" });
    app.call("assignCourt", { bookingId: id, courtId: court.name })
      .then(() => {
        wx.hideLoading();
        wx.showToast({ title: "已分配场地" });
        this.load();
      })
      .catch((err) => {
        wx.hideLoading();
        wx.showModal({ title: "分配失败", content: err.message, showCancel: false });
      });
  },

  renewBooking(e) {
    const id = e.currentTarget.dataset.id;
    wx.showActionSheet({
      itemList: ["现场缴费", "余额支付", "使用包场卡"],
      success: (res) => {
        const payMethod = ["现场缴费", "立即缴费", "使用包场卡"][res.tapIndex];
        if (!payMethod) return;
        wx.showLoading({ title: "续费中" });
        app.call("finishBooking", { bookingId: id, renew: true, payMethod })
          .then((r) => {
            wx.hideLoading();
            const paidText = r && r.paid ? "已收款" : "待收款";
            wx.showToast({ title: `已续费1小时（${paidText}）`, icon: "none" });
            this.load();
          })
          .catch((err) => {
            wx.hideLoading();
            wx.showModal({ title: "续费失败", content: err.message, showCancel: false });
          });
      },
      fail: () => {},
    });
  },

  finishBooking(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: "结束包场",
      content: "确认结束该包场计时？",
      success: (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: "处理中" });
        app.call("finishBooking", { bookingId: id, renew: false })
          .then((res) => {
            wx.hideLoading();
            if (res && res.unpaid > 0) {
              wx.showToast({ title: `已结束，该用户仍有 ${res.unpaid} 笔未结清费用`, icon: "none" });
            } else {
              wx.showToast({ title: "已结束" });
            }
            this.load();
          })
          .catch((err) => {
            wx.hideLoading();
            wx.showModal({ title: "结束失败", content: err.message, showCancel: false });
          });
      },
    });
  },

  // ---------- 账单 ----------
  onTotalFeeInput(e) {
    this._totalFeeTouched = true;
    const totalFee = e.detail.value;
    const feePreview = calcPreview(
      Number(totalFee),
      this.data.tonightMale,
      this.data.tonightFemale,
      this.data.feeDiscount
    );
    this.setData({ totalFee, feePreview });
  },

  makeBills() {
    const totalFee = Number(this.data.totalFee);
    if (!(totalFee > 0)) {
      wx.showToast({ title: "请输入大于0的总球费", icon: "none" });
      return;
    }
    const p = this.data.feePreview;
    const content = `总球费 ¥${totalFee}，到场 ${p.count} 人（男 ${p.male} · 女 ${p.female}），预计每人：男 ¥${p.maleFee} / 女 ¥${p.femaleFee}。确认生成账单？`;
    wx.showModal({
      title: "确认生成账单",
      content,
      success: (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: "生成账单" });
        app.call("makeBills", { totalFee })
          .then((res) => {
            wx.hideLoading();
            const title = res && res.empty ? "今晚无到场记录" : (res && res.alreadyDone ? "今晚账单已生成" : "账单已生成");
            wx.showToast({ title, icon: "none" });
            this.load();
          })
          .catch((e) => {
            wx.hideLoading();
            wx.showModal({ title: "提示", content: e.message, showCancel: false });
          });
      },
    });
  },

  revokeBills() {
    wx.showModal({
      title: "撤销并重算",
      content: "将撤销今晚全部未收款的球费账单，撤销后可重新输入金额生成，是否继续？",
      success: (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: "撤销中" });
        app.call("revokeBills", {})
          .then((res) => {
            wx.hideLoading();
            const removed = res && res.removed != null ? res.removed : 0;
            wx.showToast({ title: `已撤销 ${removed} 笔账单，请重新生成`, icon: "none" });
            this.load();
          })
          .catch((e) => {
            wx.hideLoading();
            wx.showModal({ title: "提示", content: e.message, showCancel: false });
          });
      },
    });
  },

  // ---------- 充值 ----------
  onRechargeKey(e) {
    this.setData({ rechargeKey: e.detail.value });
  },

  onAmount(e) {
    this.setData({ amount: e.detail.value });
  },

  recharge() {
    const code = (this.data.rechargeKey || "").trim();
    const amt = Number(this.data.amount);
    if (!code) {
      wx.showToast({ title: "请输入会员码", icon: "none" });
      return;
    }
    if (!(amt > 0)) {
      wx.showToast({ title: "充值金额必须为正数", icon: "none" });
      return;
    }
    wx.showLoading({ title: "充值中" });
    app.call("recharge", { code, amount: amt })
      .then((res) => {
        wx.hideLoading();
        const title = res && res.settled > 0 ? `充值成功，已抵扣${res.settled}笔欠费` : "充值成功";
        wx.showToast({ title, icon: "none" });
        this.setData({ amount: "" });
        this.load();
      })
      .catch((err) => {
        wx.hideLoading();
        wx.showModal({ title: "充值失败", content: err.message, showCancel: false });
      });
  },

  onSaleKey(e) {
    this.setData({ saleKey: e.detail.value });
  },

  onSaleCount(e) {
    this.setData({ saleCount: e.detail.value });
  },

  onCardTypeChange(e) {
    this.setData({ cardTypeIndex: Number(e.detail.value) });
  },

  sellCard() {
    const code = (this.data.saleKey || "").trim();
    const count = Number(this.data.saleCount);
    if (!code) {
      wx.showToast({ title: "请输入会员码", icon: "none" });
      return;
    }
    if (!Number.isInteger(count) || count <= 0) {
      wx.showToast({ title: "数量必须为正整数", icon: "none" });
      return;
    }
    const ct = this.data.cardTypes[this.data.cardTypeIndex];
    if (!ct) {
      wx.showToast({ title: "请选择卡种", icon: "none" });
      return;
    }
    wx.showLoading({ title: "售卡中" });
    app.call("recharge", { code, cardType: ct.key, cardCount: count })
      .then(() => {
        wx.hideLoading();
        wx.showToast({ title: `售卡成功：${ct.name} ×${count}`, icon: "none" });
        this.setData({ saleCount: "" });
        this.load();
      })
      .catch((err) => {
        wx.hideLoading();
        wx.showModal({ title: "售卡失败", content: err.message, showCancel: false });
      });
  },

  confirmOrder(e) {
    const id = e.currentTarget.dataset.id;
    const order = this.data.rechargeOrders.find((o) => o._id === id);
    const content = `确认已收到 ${order ? order.displayName : "该用户"} 的充值款 ${order ? order.amountLabel : ""}？`;
    wx.showModal({
      title: "确认到账",
      content,
      success: (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: "处理中" });
        app.call("confirmRechargeOrder", { orderId: id })
          .then((res) => {
            wx.hideLoading();
            const title = res && res.settled > 0 ? `已到账，抵扣${res.settled}笔欠费` : "已到账";
            wx.showToast({ title, icon: "none" });
            this.load();
          })
          .catch((err) => {
            wx.hideLoading();
            wx.showModal({ title: "提示", content: err.message, showCancel: false });
          });
      },
    });
  },

  rejectOrder(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: "驳回充值单",
      content: "确认驳回该充值单？",
      success: (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: "处理中" });
        app.call("rejectRechargeOrder", { orderId: id })
          .then(() => {
            wx.hideLoading();
            wx.showToast({ title: "已驳回" });
            this.load();
          })
          .catch((err) => {
            wx.hideLoading();
            wx.showModal({ title: "提示", content: err.message, showCancel: false });
          });
      },
    });
  },

  onPullDownRefresh() {
    this.load()
      .then(() => wx.stopPullDownRefresh())
      .catch(() => wx.stopPullDownRefresh());
  },
});
