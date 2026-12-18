const app = getApp();

function pickNum(v, def) {
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  return isFinite(n) ? n : def;
}

const DEFAULT_SLOTS = [
  { name: "上午", start: "09:00", end: "12:00" },
  { name: "下午", start: "14:00", end: "18:00" },
  { name: "晚上", start: "19:00", end: "22:00" },
];

function buildForm(c) {
  const prices = c.prices || {};
  const cp = prices.cardPrices || {};
  const cm = cp.mixed || {};
  const cb = cp.booking || {};
  const slots = [0, 1, 2].map((i) => (c.slots && c.slots[i]) || DEFAULT_SLOTS[i]);
  return {
    courtsMixed: c.courtsMixed,
    courtsBooking: c.courtsBooking,
    capacityPerCourt: c.capacityPerCourt,
    lightEvery: c.lightEvery,
    graceMin: c.graceMin,
    mixed: prices.mixed,
    ballTotal: prices.ballTotal,
    ballFemaleDiscount: prices.ballFemaleDiscount,
    cardMixedAm: pickNum(cm.am, 12),
    cardMixedPm: pickNum(cm.pm, 14),
    cardMixedEve: pickNum(cm.eve, 16),
    cardBookingAm: pickNum(cb.am, 30),
    cardBookingPm: pickNum(cb.pm, 35),
    cardBookingEve: pickNum(cb.eve, 45),
    s1s: slots[0].start, s1e: slots[0].end,
    s2s: slots[1].start, s2e: slots[1].end,
    s3s: slots[2].start, s3e: slots[2].end,
  };
}

Page({
  data: {
    tab: 0,
    tabs: ["报表", "配置", "用户"],
    report: null,
    form: null,
    users: [],
    roleOptions: ["user", "staff", "owner"],
    roleLabels: { user: "球友", staff: "前台", owner: "商家" },
  },

  onShow() {
    this.load();
  },

  load() {
    return Promise.all([app.call("getReport"), app.call("getConfig"), app.call("listUsers")])
      .then(([report, cfg, ul]) => {
        const roleOptions = this.data.roleOptions;
        const users = ul.users.map((u) => ({
          ...u,
          isSelf: !!u.isSelf,
          roleIndex: roleOptions.indexOf(u.role),
        }));
        this.setData({ report, form: buildForm(cfg.config), users });
      })
      .catch((e) => wx.showModal({ title: "无权限", content: e.message, showCancel: false }));
  },

  switchTab(e) { this.setData({ tab: Number(e.currentTarget.dataset.tab) }); },

  onInput(e) {
    const field = e.currentTarget.dataset.field;
    this.setData({ [`form.${field}`]: e.detail.value });
  },

  saveConfig() {
    const f = this.data.form;
    const config = {
      courtsMixed: Number(f.courtsMixed) || 0,
      courtsBooking: Number(f.courtsBooking) || 0,
      capacityPerCourt: Number(f.capacityPerCourt) || 8,
      lightEvery: Number(f.lightEvery) || 4,
      graceMin: Number(f.graceMin) || 15,
      prices: {
        mixed: Number(f.mixed) || 0,
        ballTotal: Number(f.ballTotal) || 0,
        ballFemaleDiscount: Number(f.ballFemaleDiscount) || 0,
        cardPrices: {
          mixed: {
            am: Number(f.cardMixedAm) || 0,
            pm: Number(f.cardMixedPm) || 0,
            eve: Number(f.cardMixedEve) || 0,
          },
          booking: {
            am: Number(f.cardBookingAm) || 0,
            pm: Number(f.cardBookingPm) || 0,
            eve: Number(f.cardBookingEve) || 0,
          },
        },
      },
      slots: [
        { name: "上午", start: f.s1s, end: f.s1e },
        { name: "下午", start: f.s2s, end: f.s2e },
        { name: "晚上", start: f.s3s, end: f.s3e },
      ],
    };
    wx.showLoading({ title: "保存" });
    app.call("setConfig", { config })
      .then(() => { wx.hideLoading(); wx.showToast({ title: "已保存" }); this.load(); })
      .catch((e) => { wx.hideLoading(); wx.showModal({ title: "保存失败", content: e.message, showCancel: false }); });
  },

  syncCourts() {
    wx.showModal({
      title: "同步场地数据",
      content: "将按当前场地数同步场地配置，是否继续？",
      success: (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: "同步中" });
        app.call("initData")
          .then(() => {
            wx.hideLoading();
            wx.showToast({ title: "场地已同步" });
            this.load();
          })
          .catch((err) => {
            wx.hideLoading();
            wx.showModal({ title: "提示", content: err.message, showCancel: false });
          });
      },
    });
  },

  onRoleChange(e) {
    const userId = e.currentTarget.dataset.id;
    const target = this.data.users.find((u) => u._id === userId);
    if (target && target.isSelf) return;
    const role = this.data.roleOptions[Number(e.detail.value)];
    app.call("setRole", { userId, role })
      .then(() => { wx.showToast({ title: "已更新角色" }); this.load(); })
      .catch((err) => wx.showToast({ title: err.message, icon: "none" }));
  },

  onPullDownRefresh() {
    this.load()
      .then(() => wx.stopPullDownRefresh())
      .catch(() => wx.stopPullDownRefresh());
  },
});
