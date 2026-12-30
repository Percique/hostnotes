// Runs before first paint to prevent a theme flash.
(function () {
  var t = localStorage.getItem('shn-theme');
  if (t === 'light' || t === 'warm' || t === 'dark') document.documentElement.dataset.theme = t;
})();
