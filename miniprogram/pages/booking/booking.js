const app = getApp();
const util = require("../../utils/util.js");

Page({
  data: {
    config: null,
    bookingFree: 0,
    dates: [],
    dateIndex: 0,
    arriveSlots: [],
    arriveSlotIndex: 0,
    payMethods: util.BOOKING_PAY_METHODS,
    payIndex: 0,
    period: "am",
    periodLabel: "上午",
    price: 0,
    payHint: "",
    me: null,
    bookings: [],
  },

  onShow() {
    this.initDates();
    this.load();
  },

  initDates() {
    const dates = [];
    for (let i = 0; i < 7; i++) {
      const d = util.addDays(i);
      dates.push({ value: d, label: i === 0 ? "今天 " + d.slice(5) : (i === 1 ? "明天 " + d.slice(5) : d) });
    }
    this.setData({ dates });
  },

  load() {
    return Promise.all([app.call("getBoard"), app.call("listBookings")]).then(([board, bk]) => {
      const c = board.config;
      // 营业时间范围：最早场次开始到最晚场次结束
      const start = c.slots[0].start;
      const end = c.slots[c.slots.length - 1].end;
      const arriveSlots = util.halfHourSlots(start, end);
      const bookings = bk.bookings || [];
      this.setData({
        config: c,
        bookingFree: board.bookingFree,
        arriveSlots,
        me: board.me,
        bookings,
      });
      this.updatePeriodState();
    }).catch((e) => {
      wx.showToast({ title: (e && e.message) || "加载失败", icon: "none" });
    });
  },

  computeHint(payMethod, periodLabel, price) {
    if (payMethod === "使用包场卡") return `将扣除 1 张${periodLabel}包场卡`;
    if (payMethod === "团购券核销") return "团购券核销功能尚在开发中";
    if (payMethod === "现场缴费") return `到场后前台收取 ¥${price}`;
    return `将从余额扣 ¥${price}（${periodLabel}时段价）`;
  },

  updatePeriodState() {
    const { config, arriveSlots, arriveSlotIndex, payMethods, payIndex } = this.data;
    if (!config || !arriveSlots.length) return;
    const arriveSlot = arriveSlots[arriveSlotIndex] || arriveSlots[0];
    const period = util.periodOfHHMM(arriveSlot, config);
    const periodLabel = util.PERIOD_LABELS[period] || "上午";
    const price = util.cardPrice(config, "booking_" + period);
    const payMethod = payMethods[payIndex] || payMethods[0];
    this.setData({
      period,
      periodLabel,
      price,
      payHint: this.computeHint(payMethod, periodLabel, price),
    });
  },

  onDateChange(e) { this.setData({ dateIndex: Number(e.detail.value) }); },
  onArriveChange(e) {
    this.setData({ arriveSlotIndex: Number(e.detail.value) });
    this.updatePeriodState();
  },
  onPayChange(e) {
    this.setData({ payIndex: Number(e.detail.value) });
    this.updatePeriodState();
  },

  submit() {
    const { dates, dateIndex, arriveSlots, arriveSlotIndex, payMethods, payIndex, periodLabel, price } = this.data;
    if (!arriveSlots.length) {
      wx.showToast({ title: "可预约时段未加载，请下拉刷新", icon: "none" });
      return;
    }
    const date = dates[dateIndex].value;
    const arriveSlot = arriveSlots[arriveSlotIndex];
    const payMethod = payMethods[payIndex];

    if (payMethod === "团购券核销") {
      wx.showModal({
        title: "提示",
        content: "团购券核销功能尚在开发中，请选择其他付款方式",
        showCancel: false,
      });
      return;
    }

    wx.showLoading({ title: "提交预约" });
    app.call("bookCourt", { date, arriveSlot, payMethod })
      .then((res) => {
        wx.hideLoading();
        const amount = res && res.amount !== undefined && res.amount !== null ? res.amount : price;
        wx.showModal({
          title: "包场预约成功",
          content: `${date} ${arriveSlot} 到场（${periodLabel}时段 ¥${amount}，${payMethod}），请到前台分配场地`,
          showCancel: false,
        });
        this.load();
      })
      .catch((e) => {
        wx.hideLoading();
        wx.showModal({ title: "预约失败", content: e.message, showCancel: false });
      });
  },

  cancel(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: "取消包场",
      content: "确定取消该包场预约？",
      success: (r) => {
        if (!r.confirm) return;
        app.call("cancelBooking", { bookingId: id })
          .then(() => { wx.showToast({ title: "已取消" }); this.load(); })
          .catch((err) => wx.showModal({ title: "取消失败", content: err.message, showCancel: false }));
      },
    });
  },

  onPullDownRefresh() {
    this.load()
      .then(() => wx.stopPullDownRefresh())
      .catch(() => wx.stopPullDownRefresh());
  },
});
