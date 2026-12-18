const app = getApp();
const util = require("../../utils/util.js");

Page({
  data: {
    balance: 0,
    cardsList: [],
    selectedKey: util.CARD_DEFS[0].key,
    selectedName: util.CARD_DEFS[0].short,
    selectedPrice: 0,
    count: 1,
    countRaw: "1",
    totalPrice: 0,
    buying: false,
  },

  onShow() {
    this.load();
  },

  load() {
    return app.call("getMyData").then((res) => {
      const user = res.user || {};
      const config = res.config || (app.globalData && app.globalData.config) || null;
      const userCards = user.cards || {};
      const cardsList = util.CARD_DEFS.map((def) => {
        const price = util.cardPrice(config, def.key);
        return {
          key: def.key,
          kind: def.kind,
          period: def.period,
          name: def.name,
          short: def.short,
          count: Number(userCards[def.key]) || 0,
          price,
          priceLabel: "¥" + price,
        };
      });
      this.setData({
        balance: Number(user.balance) || 0,
        cardsList,
      });
      this.updateSelected();
    }).catch((e) => {
      wx.showToast({ title: (e && e.message) || "加载失败", icon: "none" });
    });
  },

  updateSelected() {
    const { cardsList, selectedKey, countRaw } = this.data;
    const selected = cardsList.find((c) => c.key === selectedKey) || cardsList[0];
    if (!selected) return;
    const raw = String(countRaw === undefined || countRaw === null ? "1" : countRaw);
    const valid = /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 99;
    const count = valid ? Number(raw) : 0;
    const totalPrice = valid ? count * selected.price : 0;
    this.setData({
      selectedKey: selected.key,
      selectedName: selected.short,
      selectedPrice: selected.price,
      totalPrice,
    });
  },

  selectCard(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ selectedKey: key });
    this.updateSelected();
  },

  onCountInput(e) {
    this.setData({ countRaw: e.detail.value });
    this.updateSelected();
  },

  decCount() {
    const cur = parseInt(this.data.countRaw, 10);
    const n = !isNaN(cur) && cur > 1 ? cur - 1 : 1;
    this.setData({ countRaw: String(n) });
    this.updateSelected();
  },

  incCount() {
    const cur = parseInt(this.data.countRaw, 10);
    const n = !isNaN(cur) && cur < 99 ? cur + 1 : (!isNaN(cur) && cur >= 99 ? 99 : 1);
    this.setData({ countRaw: String(n) });
    this.updateSelected();
  },

  buy() {
    if (this.data.buying) return;
    const raw = String(this.data.countRaw || "").trim();
    if (!/^\d+$/.test(raw)) {
      wx.showToast({ title: "购买数量需为 1–99 的整数", icon: "none" });
      return;
    }
    const count = Number(raw);
    if (count < 1 || count > 99) {
      wx.showToast({ title: "购买数量需为 1–99 的整数", icon: "none" });
      return;
    }
    const { selectedKey, selectedName, selectedPrice, balance } = this.data;
    const total = selectedPrice * count;
    wx.showModal({
      title: "确认购买",
      content: `${selectedName} ×${count}，合计 ¥${total}（当前余额 ¥${balance}）`,
      success: (r) => {
        if (!r.confirm) return;
        this.setData({ buying: true });
        wx.showLoading({ title: "购买中" });
        app.call("buyCard", { cardType: selectedKey, count })
          .then((res) => {
            wx.hideLoading();
            this.setData({ buying: false });
            const spent = res && res.spent !== undefined && res.spent !== null ? res.spent : total;
            wx.showToast({ title: `购买成功，已扣款 ¥${spent}`, icon: "none" });
            this.load();
          })
          .catch((err) => {
            wx.hideLoading();
            this.setData({ buying: false });
            if (err && err.message && err.message.indexOf("余额不足") >= 0) {
              wx.showModal({
                title: "余额不足",
                content: "余额不足，请先充值",
                confirmText: "去充值",
                success: (m) => {
                  if (m.confirm) wx.navigateTo({ url: "/pages/wallet/wallet" });
                },
              });
            } else {
              wx.showModal({ title: "购买失败", content: (err && err.message) || "请稍后重试", showCancel: false });
            }
          });
      },
    });
  },

  goWallet() {
    wx.navigateTo({ url: "/pages/wallet/wallet" });
  },

  onPullDownRefresh() {
    this.load()
      .then(() => wx.stopPullDownRefresh())
      .catch(() => wx.stopPullDownRefresh());
  },
});
