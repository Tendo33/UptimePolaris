// React Router adds its own basename; prefix only URLs passed to the browser directly.
// React Router 自行处理 basename，只给直接交给浏览器的地址加前缀。
export const basePath = typeof document === 'undefined' ? '' : document.documentElement.dataset?.polarisBase ?? '';

export function appPath(path: string): string {
  return path.startsWith('/') ? basePath + path : path;
}

export function routePath(pathname: string): string {
  return pathname.startsWith(basePath + '/') ? pathname.slice(basePath.length) : pathname;
}
