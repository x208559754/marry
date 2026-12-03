// utils/config.js — 后端地址唯一配置点
// 当前：自建服务器 https://youxitie.site（Node + MySQL，照片走 ImgBB；Caddy + 腾讯云证书）。
// 需在小程序后台配置：
//   request / socket：https://youxitie.site 与 wss://youxitie.site
//   uploadFile：https://youxitie.site（图片，以及视频先传到这里再由服务器转语雀）。背景音乐仍可能直传 https://up-z2.qiniup.com
//   downloadFile：https://youxitie.site、旧视频域名 https://qn.youxitie.site，以及语雀视频 https://cdn.nlark.com（播放 cdn.nlark.com 前要在小程序后台把它加进 downloadFile 合法域名）
// 旧线上（Cloudflare Worker）：https://marry.x208559754.workers.dev
// 本地联调（mock 登录）：改用 http://127.0.0.1:8787，并运行 npm run dev
module.exports = {
  // BASE_URL: 'http://127.0.0.1:8787'
  // BASE_URL: 'https://marry.x208559754.workers.dev'
  BASE_URL: 'https://youxitie.site'
};
