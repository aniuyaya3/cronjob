/* 主题初始化：放在 <head> 里同步加载，避免深色/浅色闪一下 */
(function () {
  try {
    var saved = localStorage.getItem('aas-theme');
    var t = saved || (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    document.documentElement.dataset.theme = t;
  } catch (e) {
    /* ignore */
  }
})();
