const app = getApp();
const util = require("../../utils/util.js");

const BILL_ACTION_MAP = {
  "余额支付": "余额支付",
  "场次卡抵扣": "卡券抵扣",
  "包场卡抵扣": "卡券抵扣",
  "卡券抵扣": "卡券抵扣",
  "团购券核销": "团购券核销",
};

function billTypeOf(b) {
  return b.type || "球费";
}

function billTimeLabel(b) {
  const type = billTypeOf(b);
  const date = b.date || "";
  const slot = b.slot || "";
  if (type === "拼场预约" || type === "拼场散客") return `${date} ${slot}场`.trim();
  if (type === "包场预约") return `${date} ${slot} 包场`.trim();
  if (type === "包场续费") return `${date} 包场续费`.trim();
  return "球费";
}

function payOptionsOf(type) {
  if (type === "球费") return ["余额支付"];
  if (type === "包场预约" || type === "包场续费") return ["余额支付", "包场卡抵扣", "团购券核销"];
  return ["余额支付", "场次卡抵扣", "团购券核销"];
}

function buildBill(b) {
  const type = billTypeOf(b);
  const amount = b.amount !== undefined && b.amount !== null ? b.amount : (b.ballFee !== undefined && b.ballFee !== null ? b.ballFee : 0);
  return {
    ...b,
    type,
    typeLabel: type,
    amount,
    timeLabel: billTimeLabel(b),
    statusTag: b.status === "已付" ? "tag-green" : (b.status === "待付" ? "tag-orange" : "tag-gray"),
    payMethods: payOptionsOf(type),
  };
}

Page({
  data: {
    user: null,
    reservations: [],
    bills: [],
    hasOwner: true,
    cardsList: [],
    cardsTotal: 0,
    genderOptions: ["男", "女"],
  },

  onShow() {
    this.load();
  },

  load() {
    return app.call("getMyData").then((res) => {
      const user = res.user || {};
      const cards = user.cards || {};
      const cardsList = util.CARD_DEFS.map((def) => ({
        key: def.key,
        name: def.name,
        short: def.short,
        count: Number(cards[def.key]) || 0,
      }));
      const cardsTotal = cardsList.reduce((sum, c) => sum + c.count, 0);
      const reservations = (res.reservations || []).map((r) => ({ ...r, timeLabel: r.date + " " + r.slot + "场" }));
      const bills = (res.bills || []).map(buildBill);
      const avatarText = user.nickname ? user.nickname.slice(0, 1) : "球";
      this.setData({
        user,
        reservations,
        bills,
        hasOwner: res.hasOwner !== false,
        cardsList,
        cardsTotal,
        avatarText,
      });
    }).catch((e) => {
      wx.showToast({ title: (e && e.message) || "加载失败", icon: "none" });
    });
  },

  onNickInput(e) {
    this.setData({ "user.nickname": e.detail.value });
  },
  saveNick() {
    if (!this.data.user) return;
    app.call("updateProfile", { nickname: this.data.user.nickname })
      .then((res) => this.setData({ user: res.user }))
      .then(() => wx.showToast({ title: "已保存" }))
      .catch((e) => wx.showToast({ title: e.message, icon: "none" }));
  },
  onGenderChange(e) {
    const gender = this.data.genderOptions[Number(e.detail.value)];
    if (!gender) return;
    app.call("updateProfile", { gender })
      .then((res) => this.setData({ user: res.user }))
      .then(() => wx.showToast({ title: "已更新性别" }))
      .catch((e) => wx.showToast({ title: e.message, icon: "none" }));
  },

  cancelReserve(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: "取消预约",
      content: "确定取消该拼场预约？",
      success: (r) => {
        if (!r.confirm) return;
        app.call("cancelReserve", { reservationId: id })
          .then(() => { wx.showToast({ title: "已取消" }); this.load(); })
          .catch((err) => wx.showToast({ title: err.message, icon: "none" }));
      },
    });
  },

  payBill(e) {
    const id = e.currentTarget.dataset.id;
    const bill = this.data.bills.find((b) => b._id === id);
    if (!bill) return;
    const itemList = bill.payMethods;
    wx.showActionSheet({
      itemList,
      success: (r) => {
        const label = itemList[r.tapIndex];
        const payMethod = BILL_ACTION_MAP[label];
        if (!payMethod) return;
        if (label === "团购券核销") {
          wx.showToast({ title: "团购券核销功能尚在开发中", icon: "none" });
          return;
        }
        app.call("payMyBill", { billId: id, payMethod })
          .then(() => {
            wx.showToast({ title: "已缴纳" });
            this.load();
          })
          .catch((err) => {
            wx.showModal({ title: "缴纳失败", content: err.message, showCancel: false });
          });
      },
    });
  },

  goCode() { wx.navigateTo({ url: "/pages/code/code" }); },
  goCards() { wx.navigateTo({ url: "/pages/cards/cards" }); },
  goWallet() { wx.navigateTo({ url: "/pages/wallet/wallet" }); },
  goCoupon() { wx.navigateTo({ url: "/pages/coupon/coupon" }); },
  goStaff() { wx.navigateTo({ url: "/pages/staff/staff" }); },
  goOwner() { wx.navigateTo({ url: "/pages/owner/owner" }); },

  initData() {
    wx.showLoading({ title: "初始化" });
    app.call("initData")
      .then(() => {
        wx.hideLoading();
        wx.showModal({ title: "已初始化", content: "已生成默认配置与场地；若尚无管理员，你已成为管理员。", showCancel: false });
        this.load();
      })
      .catch((e) => { wx.hideLoading(); wx.showToast({ title: e.message, icon: "none" }); });
  },

  onPullDownRefresh() {
    this.load()
      .then(() => wx.stopPullDownRefresh())
      .catch(() => wx.stopPullDownRefresh());
  },
});
