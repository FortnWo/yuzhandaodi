const app = getApp();

Page({
  data: {
    code: "",
  },

  onShow() {
    app.call("getMyData").then((res) => this.setData({ code: res.user.code }));
  },

  checkin() {
    wx.showLoading({ title: "签到中" });
    app.call("checkin", {})
      .then(() => { wx.hideLoading(); wx.showToast({ title: "已签到入场" }); })
      .catch((e) => { wx.hideLoading(); wx.showModal({ title: "无法签到", content: e.message, showCancel: false }); });
  },

  checkout() {
    wx.showLoading({ title: "签退中" });
    app.call("checkout", {})
      .then(() => { wx.hideLoading(); wx.showToast({ title: "已签退离场" }); })
      .catch((e) => { wx.hideLoading(); wx.showModal({ title: "无法签退", content: e.message, showCancel: false }); });
  },

  scan() {
    wx.scanCode({
      success: (res) => {
        const r = res.result || "";
        if (r.indexOf("YZDD:IN") === 0) this.checkin();
        else if (r.indexOf("YZDD:OUT") === 0) this.checkout();
        else wx.showToast({ title: "未识别的码", icon: "none" });
      },
      fail: () => {},
    });
  },
});
