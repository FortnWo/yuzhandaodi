const app = getApp();
const util = require("../../utils/util.js");

const PRESET_AMOUNTS = [50, 100, 200, 500];

function statusTagOf(status) {
  if (status === "已到账") return "tag-green";
  if (status === "待确认") return "tag-orange";
  return "tag-gray";
}

Page({
  data: {
    balance: 0,
    presetAmounts: PRESET_AMOUNTS,
    presetIndex: -1,
    customAmount: "",
    amountNum: 0,
    orders: [],
    submitting: false,
  },

  onShow() {
    this.load();
  },

  load() {
    return app.call("getMyData").then((res) => {
      const user = res.user || {};
      const orders = (res.rechargeOrders || []).map((o) => ({
        ...o,
        timeLabel: util.fmtDateTime(o.createdAt),
        statusTag: statusTagOf(o.status),
      }));
      this.setData({
        balance: Number(user.balance) || 0,
        orders,
      });
    }).catch((e) => {
      wx.showToast({ title: (e && e.message) || "加载失败", icon: "none" });
    });
  },

  selectPreset(e) {
    const i = Number(e.currentTarget.dataset.index);
    const val = PRESET_AMOUNTS[i];
    this.setData({
      presetIndex: i,
      customAmount: "",
      amountNum: val,
    });
  },

  onCustomInput(e) {
    const v = e.detail.value;
    this.setData({
      customAmount: v,
      presetIndex: -1,
      amountNum: /^\d+$/.test(v) ? Number(v) : 0,
    });
  },

  submit() {
    if (this.data.submitting) return;
    let amount;
    if (this.data.presetIndex >= 0) {
      amount = PRESET_AMOUNTS[this.data.presetIndex];
    } else {
      const raw = String(this.data.customAmount || "").trim();
      if (!/^\d+$/.test(raw)) {
        wx.showToast({ title: "请输入 1–9999 的整数金额", icon: "none" });
        return;
      }
      amount = Number(raw);
    }
    if (!Number.isInteger(amount) || amount < 1 || amount > 9999) {
      wx.showToast({ title: "请输入 1–9999 的整数金额", icon: "none" });
      return;
    }
    this.setData({ submitting: true });
    wx.showLoading({ title: "提交中" });
    app.call("createRechargeOrder", { amount })
      .then(() => {
        wx.hideLoading();
        this.setData({ submitting: false, presetIndex: -1, customAmount: "", amountNum: 0 });
        wx.showToast({ title: "已提交，请到前台付款确认", icon: "none" });
        this.load();
      })
      .catch((e) => {
        wx.hideLoading();
        this.setData({ submitting: false });
        wx.showModal({ title: "提交失败", content: e.message, showCancel: false });
      });
  },

  cancelOrder(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: "取消申请",
      content: "确定取消该充值申请？",
      success: (r) => {
        if (!r.confirm) return;
        app.call("cancelRechargeOrder", { orderId: id })
          .then(() => {
            wx.showToast({ title: "已取消" });
            this.load();
          })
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
