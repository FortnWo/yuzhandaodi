// app.js
const { cloudEnv } = require("./env.js");

App({
  globalData: {
    // 云开发环境 ID 配置在 env.js（本地文件，不入库）
    env: cloudEnv,
    user: null,
    config: null,
  },

  onLaunch() {
    if (!wx.cloud) {
      console.error("请使用 2.2.3 或以上的基础库以使用云能力");
    } else {
      wx.cloud.init({
        env: this.globalData.env,
        traceUser: true,
      });
    }
    this.login();
  },

  // 登录：获取/建立用户档案，缓存角色与配置
  login() {
    return this.call("login").then((res) => {
      this.globalData.user = res.user;
      this.globalData.config = res.config;
      return res;
    });
  },

  // 云函数统一调用封装
  call(action, payload) {
    return wx.cloud
      .callFunction({ name: "main", data: { action, payload } })
      .then((res) => {
        const r = res.result;
        if (r && r.success === false) {
          throw new Error(r.errMsg || "请求失败");
        }
        return r;
      });
  },
});
