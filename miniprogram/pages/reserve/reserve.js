const app = getApp();
const util = require("../../utils/util.js");

Page({
  data: {
    config: null,
    capacity: 0,
    dates: [],
    dateIndex: 0,
    slotIndex: 0,
    payIndex: 0,
    payMethods: util.PAY_METHODS,
    arriveSlots: [],
    arriveSlotIndex: 0,
    needArriveSlot: false,
    priceMixed: 0,
    payHint: "",
  },

  onShow() {
    this.initDates();
    this.loadConfig();
  },

  initDates() {
    const dates = [];
    for (let i = 0; i < 7; i++) {
      const d = util.addDays(i);
      dates.push({ value: d, label: i === 0 ? "今天 " + d.slice(5) : (i === 1 ? "明天 " + d.slice(5) : d) });
    }
    this.setData({ dates });
  },

  loadConfig() {
    app.call("getConfig").then((res) => {
      const c = res.config;
      const slot = c.slots[this.data.slotIndex];
      const arr = slot ? util.halfHourSlots(slot.start, slot.end) : [];
      this.setData({
        config: c,
        capacity: c.courtsMixed * c.capacityPerCourt,
        priceMixed: c.prices.mixed,
        arriveSlots: arr,
        arriveSlotIndex: 0,
      });
      this.updatePayState();
    }).catch((e) => {
      wx.showToast({ title: (e && e.message) || "加载失败", icon: "none" });
    });
  },

  computeHint(payMethod, slotName) {
    const price = this.data.priceMixed;
    if (payMethod === "使用场次卡") {
      return `将扣除 1 张${slotName}场次卡，预约成功即锁定硬名额。`;
    }
    if (payMethod === "团购券核销") {
      return "团购券核销功能尚在开发中。";
    }
    if (payMethod === "现场缴费") {
      return "软名额，可被现场未预约人员挤占；到场补签缴费后升级为硬名额。";
    }
    return `将从余额扣 ¥${price}，预约成功即锁定硬名额。`;
  },

  updatePayState() {
    const { payIndex, payMethods, config, slotIndex } = this.data;
    const payMethod = payMethods[payIndex] || payMethods[0];
    const slot = config && config.slots ? config.slots[slotIndex] : null;
    const slotName = slot ? slot.name : "";
    this.setData({
      needArriveSlot: payMethod === "现场缴费",
      payHint: this.computeHint(payMethod, slotName),
    });
  },

  onDateChange(e) {
    this.setData({ dateIndex: Number(e.detail.value) });
  },
  onSlotChange(e) {
    const i = Number(e.detail.value);
    const slot = this.data.config && this.data.config.slots ? this.data.config.slots[i] : null;
    const arr = slot ? util.halfHourSlots(slot.start, slot.end) : [];
    this.setData({ slotIndex: i, arriveSlots: arr, arriveSlotIndex: 0 });
    this.updatePayState();
  },
  onPayChange(e) {
    const i = Number(e.detail.value);
    this.setData({ payIndex: i });
    this.updatePayState();
  },
  onArriveChange(e) {
    this.setData({ arriveSlotIndex: Number(e.detail.value) });
  },

  submit() {
    const { dates, dateIndex, config, slotIndex, payIndex, payMethods, arriveSlots, arriveSlotIndex, needArriveSlot } = this.data;
    if (!config) return;
    const date = dates[dateIndex].value;
    const slot = config.slots[slotIndex].name;
    const payMethod = payMethods[payIndex];
    const arriveSlot = needArriveSlot ? arriveSlots[arriveSlotIndex] : null;

    if (payMethod === "团购券核销") {
      wx.showModal({
        title: "提示",
        content: "团购券核销功能尚在开发中，请选择其他付款方式",
        showCancel: false,
      });
      return;
    }

    if (needArriveSlot && !arriveSlot) {
      wx.showToast({ title: "现场缴费需选择预计到场时段", icon: "none" });
      return;
    }

    wx.showLoading({ title: "提交预约" });
    app.call("reserve", { date, slot, payMethod, arriveSlot })
      .then(() => {
        wx.hideLoading();
        wx.showModal({
          title: "预约成功",
          content: `${date} ${slot}场 已预约（${payMethod}）`,
          showCancel: false,
          success: () => wx.switchTab({ url: "/pages/me/me" }),
        });
      })
      .catch((e) => {
        wx.hideLoading();
        wx.showModal({ title: "预约失败", content: e.message, showCancel: false });
      });
  },
});
