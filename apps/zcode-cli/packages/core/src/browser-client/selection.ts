// 实现已下沉到 @zcode/contracts/browser-control，供 Native（core）与 Antigravity（adapters，
// 不依赖 core）共享同一套路由与同域 tab 复用规则；此处保持 core 原 import 路径与导出签名不变。
// BrowserInfo 在 facade.ts 中即 BrowserBackendDescriptor，二者结构完全一致。
export {
  defaultBrowserPreference,
  isPreferredBrowser,
  selectBrowserForUrl,
  selectDefaultBrowser,
  selectTabForUrl,
  type BrowserTabsByBrowserId,
} from "@zcode/contracts/browser-control";
