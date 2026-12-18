const app = getApp();
const util = require("../../utils/util.js");

Page({
  data: {
    date: "",
    config: null,
    slots: [],
    bookingFree: 0,
    bookingInProgress: 0,
    me: null,
    loading: true,
  },

  onShow() {
    this.load();
  },

  load() {
    this.setData({ loading: true });
    return app.call("getBoard")
      .then((res) => {
        const slots = res.slots.map((s) => ({
          ...s,
          statusText: util.slotStatusText(s.status),
        }));
        this.setData({
          date: res.date,
          config: res.config,
          slots,
          bookingFree: res.bookingFree,
          bookingInProgress: res.bookingInProgress,
          me: res.me,
          loading: false,
        });
      })
      .catch((e) => {
        this.setData({ loading: false });
        wx.showToast({ title: e.message || "加载失败", icon: "none" });
      });
  },

  onCheckin() {
    wx.showLoading({ title: "签到中" });
    app.call("checkin", {})
      .then(() => {
        wx.hideLoading();
        wx.showToast({ title: "已签到入场" });
        this.load();
      })
      .catch((e) => {
        wx.hideLoading();
        wx.showModal({ title: "无法签到", content: e.message, showCancel: false });
      });
  },

  onCheckout() {
    wx.showLoading({ title: "签退中" });
    app.call("checkout", {})
      .then(() => {
        wx.hideLoading();
        wx.showToast({ title: "已签退离场" });
        this.load();
      })
      .catch((e) => {
        wx.hideLoading();
        wx.showModal({ title: "无法签退", content: e.message, showCancel: false });
      });
  },

  goReserve() {
    wx.switchTab({ url: "/pages/reserve/reserve" });
  },
  goCode() {
    wx.navigateTo({ url: "/pages/code/code" });
  },
  onPullDownRefresh() {
    this.load()
      .then(() => wx.stopPullDownRefresh())
      .catch(() => wx.stopPullDownRefresh());
  },
});
