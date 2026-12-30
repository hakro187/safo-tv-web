/* SAFO TV - browser version. Vanilla JS, old-TV friendly (ES5 style).
   No host or credentials are baked in: first launch asks the user and
   stores them only in this browser's localStorage. */
(function () {
  "use strict";

  var LS_SESSION = "safo_web_session";
  var LS_FAVS = "safo_web_favorites";
  var PAGE = 60;
  // HTTPS relay used automatically when the page is HTTPS and the entered
  // host is HTTP (browsers block that mix). The entered host travels in the
  // path, so every user can use their own host/account through the relay.
  var RELAY = "https://safo-tv-proxy.safo187.workers.dev/L-pDMFxb-3l3N-Ea68qhd_zv";

  var session = null;        // {host, user, pass}
  var accountInfo = null;    // user_info from authenticate
  var catalogCache = {};     // section -> {categories:[], items:[]}
  var navStack = [];         // [{render:fn, focusKey:str}]
  var playerState = null;
  var suppressPop = false;

  /* ---------- small helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function trim(s) { return String(s == null ? "" : s).replace(/^\s+|\s+$/g, ""); }
  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.style.display = "block";
    if (toast._h) clearTimeout(toast._h);
    toast._h = setTimeout(function () { t.style.display = "none"; }, 3200);
  }
  function storageGet(key) {
    try { var v = window.localStorage.getItem(key); return v ? JSON.parse(v) : null; }
    catch (e) { return null; }
  }
  function storageSet(key, val) {
    try { window.localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }
  function storageDel(key) {
    try { window.localStorage.removeItem(key); } catch (e) {}
  }

  function normalizeHost(raw) {
    var h = trim(raw);
    if (!h) return "";
    if (!/^https?:\/\//i.test(h)) h = "http://" + h;
    h = h.replace(/\/+$/, "");
    return h;
  }

  /* ---------- Xtream API ---------- */
  // Build a request URL for a path on the entered host. On an HTTPS page
  // with an HTTP host, route through the relay: RELAY/h/<host>/<path>.
  // If the entered host already is the relay (old saved sessions), keep it.
  function hostUrl(path) {
    var host = session.host;
    var pageHttps = window.location && window.location.protocol === "https:";
    if (pageHttps && /^https?:\/\//i.test(host) && host.indexOf("safo-tv-proxy") === -1) {
      return RELAY + "/h/" + encodeURIComponent(host) + path;
    }
    return host + path;
  }

  function apiUrl(action, extra) {
    var u = "/player_api.php?username=" + encodeURIComponent(session.user) +
            "&password=" + encodeURIComponent(session.pass);
    if (action) u += "&action=" + encodeURIComponent(action);
    if (extra) {
      for (var k in extra) {
        if (extra.hasOwnProperty(k)) u += "&" + k + "=" + encodeURIComponent(extra[k]);
      }
    }
    return hostUrl(u);
  }

  // cb(data) / err(messageArabic, kind) kind: network|cors|auth|http|parse
  function api(action, extra, cb, err) {
    var xhr = new XMLHttpRequest();
    var done = false;
    xhr.open("GET", apiUrl(action, extra), true);
    xhr.timeout = 30000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || done) return;
      done = true;
      if (xhr.status === 0) {
        err("ما قدرنا نوصل للسيرفر. تأكد من الهوست والاتصال، وإذا كانت الصفحة مفتوحة بـ HTTPS والهوست HTTP فالمتصفح يمنع الاتصال، أو السيرفر ما يسمح بالاتصال من المتصفح (CORS).", "cors");
        return;
      }
      if (xhr.status === 401 || xhr.status === 403) {
        err("السيرفر رفض تسجيل الدخول. تأكد من اسم المستخدم وكلمة السر.", "auth");
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        err("السيرفر رد بخطأ (رمز " + xhr.status + "). تأكد من الهوست وحاول مرة ثانية.", "http");
        return;
      }
      var data;
      try { data = JSON.parse(xhr.responseText); }
      catch (e) {
        err("رد السيرفر ما كان بصيغة مفهومة. تأكد أن الهوست هو رابط Xtream الصحيح بدون إضافات.", "parse");
        return;
      }
      cb(data);
    };
    xhr.ontimeout = function () {
      if (done) return; done = true;
      err("السيرفر تأخر بالرد وانتهت المهلة. جرّب مرة ثانية.", "network");
    };
    xhr.onerror = function () {
      if (done) return; done = true;
      err("فشل الاتصال بالسيرفر. تأكد من الهوست والإنترنت، وإذا الصفحة HTTPS والهوست HTTP فالمتصفح يمنعه، أو السيرفر يمنع اتصال المتصفحات (CORS).", "cors");
    };
    try { xhr.send(); }
    catch (e) { if (!done) { done = true; err("فشل إرسال الطلب للسيرفر.", "network"); } }
  }

  function authenticate(cb, err) {
    api(null, null, function (data) {
      var ui = data && data.user_info;
      if (!ui || !(ui.auth === 1 || ui.auth === "1")) {
        err("بيانات الدخول غير صحيحة أو الاشتراك منتهي. تأكد من اسم المستخدم وكلمة السر.", "auth");
        return;
      }
      accountInfo = ui;
      cb(data);
    }, err);
  }

  /* ---------- favorites ---------- */
  function getFavs() {
    var f = storageGet(LS_FAVS);
    if (!f || typeof f !== "object") f = {};
    if (!f.live) f.live = [];
    if (!f.movie) f.movie = [];
    if (!f.series) f.series = [];
    return f;
  }
  function isFav(section, id) {
    var list = getFavs()[section] || [];
    for (var i = 0; i < list.length; i++) if (String(list[i].id) === String(id)) return true;
    return false;
  }
  function toggleFav(section, item) {
    var f = getFavs();
    var list = f[section];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].id) === String(item.id)) {
        list.splice(i, 1); storageSet(LS_FAVS, f); return false;
      }
    }
    list.push({ id: item.id, name: item.name, img: item.img || "", ext: item.ext || "", cat: item.cat || "" });
    storageSet(LS_FAVS, f);
    return true;
  }

  /* ---------- navigation & focus ---------- */
  function appRoot() { return $("app"); }

  function navigate(renderFn, focusKey) {
    navStack.push({ render: renderFn, focusKey: focusKey || null });
    try { history.pushState({ safo: navStack.length }, ""); } catch (e) {}
    renderFn();
    focusFirst(focusKey);
  }
  function replaceRoot(renderFn) {
    navStack = [{ render: renderFn, focusKey: null }];
    renderFn();
    focusFirst(null);
  }
  function goBack() {
    if (playerState) { closePlayer(); return true; }
    if (navStack.length > 1) {
      navStack.pop();
      var top = navStack[navStack.length - 1];
      top.render();
      focusFirst(top.focusKey);
      return true;
    }
    return false;
  }
  window.addEventListener("popstate", function () {
    if (suppressPop) { suppressPop = false; return; }
    if (playerState || navStack.length > 1) {
      goBack();
      // keep a history entry so the next browser-back also lands here
      try { history.pushState({ safo: navStack.length }, ""); } catch (e) {}
    }
  });

  function focusables() {
    var nodes = document.querySelectorAll(".focusable");
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.offsetParent !== null || n === document.activeElement) out.push(n);
    }
    return out;
  }
  function setFocus(node) {
    var prev = document.querySelectorAll(".focusable.focused");
    for (var i = 0; i < prev.length; i++) prev[i].classList.remove("focused");
    if (!node) return;
    node.classList.add("focused");
    try { node.focus({ preventScroll: true }); } catch (e) { try { node.focus(); } catch (e2) {} }
    scrollIntoViewSafe(node);
  }
  function scrollIntoViewSafe(node) {
    try {
      var r = node.getBoundingClientRect();
      var vh = window.innerHeight || document.documentElement.clientHeight;
      if (r.top < 70 || r.bottom > vh - 30) {
        window.scrollBy(0, r.top - vh / 2 + r.height / 2);
      }
    } catch (e) {}
  }
  function focusFirst(focusKey) {
    setTimeout(function () {
      var target = null;
      if (focusKey) target = document.querySelector('[data-focus-key="' + focusKey + '"]');
      if (!target) target = document.querySelector(".focusable.autofocus") || document.querySelector(".focusable");
      setFocus(target);
    }, 30);
  }
  function currentFocused() {
    return document.querySelector(".focusable.focused") || document.activeElement;
  }

  function moveFocus(dir) {
    var list = focusables();
    if (!list.length) return;
    var cur = currentFocused();
    var idx = list.indexOf(cur);
    if (idx === -1) { setFocus(list[0]); return; }
    var cr = cur.getBoundingClientRect();
    var cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
    var best = null, bestScore = Infinity;
    for (var i = 0; i < list.length; i++) {
      if (i === idx) continue;
      var r = list[i].getBoundingClientRect();
      if (!r.width && !r.height) continue;
      var x = r.left + r.width / 2, y = r.top + r.height / 2;
      var dx = x - cx, dy = y - cy;
      var primary, secondary;
      var overlapY = Math.min(cr.bottom, r.bottom) - Math.max(cr.top, r.top);
      var overlapX = Math.min(cr.right, r.right) - Math.max(cr.left, r.left);
      if (dir === "left")  { if (dx > -8) continue; primary = -dx; secondary = overlapY > Math.min(cr.height, r.height) * 0.4 ? 0 : Math.abs(dy); }
      if (dir === "right") { if (dx < 8) continue;  primary = dx;  secondary = overlapY > Math.min(cr.height, r.height) * 0.4 ? 0 : Math.abs(dy); }
      if (dir === "up")    { if (dy > -8) continue; primary = -dy; secondary = overlapX > Math.min(cr.width, r.width) * 0.4 ? 0 : Math.abs(dx); }
      if (dir === "down")  { if (dy < 8) continue;  primary = dy;  secondary = overlapX > Math.min(cr.width, r.width) * 0.4 ? 0 : Math.abs(dx); }
      var score = primary + secondary * 4;
      if (score < bestScore) { bestScore = score; best = list[i]; }
    }
    if (best) setFocus(best);
  }

  function makeFocusable(node, onActivate, focusKey) {
    node.classList.add("focusable");
    node.setAttribute("tabindex", "0");
    if (focusKey) node.setAttribute("data-focus-key", focusKey);
    node.addEventListener("click", function (e) {
      setFocus(node);
      if (onActivate) onActivate(e);
    });
    node.addEventListener("mouseenter", function () { setFocus(node); });
    return node;
  }

  document.addEventListener("keydown", function (e) {
    var key = e.key || "";
    var code = e.keyCode || e.which;
    var inField = document.activeElement &&
      (document.activeElement.tagName === "INPUT" || document.activeElement.tagName === "TEXTAREA") &&
      document.activeElement.type !== "range";

    if (playerState) { playerKey(e, key, code); return; }

    if (key === "Escape" || code === 27 || key === "Backspace" && !inField || code === 461 || code === 10009) {
      if (key === "Backspace" && inField) return;
      e.preventDefault();
      goBack();
      return;
    }
    var dir = null;
    if (key === "ArrowLeft" || code === 37) dir = "left";
    else if (key === "ArrowRight" || code === 39) dir = "right";
    else if (key === "ArrowUp" || code === 38) dir = "up";
    else if (key === "ArrowDown" || code === 40) dir = "down";
    if (dir) {
      if (inField && (dir === "left" || dir === "right")) return; // caret movement
      e.preventDefault();
      moveFocus(dir);
      return;
    }
    if (key === "Enter" || code === 13) {
      var cur = currentFocused();
      if (cur && cur.tagName !== "INPUT") { e.preventDefault(); cur.click(); }
      else if (cur && cur.getAttribute("data-enter-action") === "submit") {
        e.preventDefault();
        var b = document.querySelector('[data-focus-key="submit-btn"]');
        if (b) b.click();
      }
    }
  });

  /* ---------- shared UI pieces ---------- */
  function logoBlock(sub) {
    var wrap = el("div", "logo");
    var word = el("div", "word");
    word.appendChild(document.createTextNode("SAF"));
    var o = el("span", "o", "O");
    word.appendChild(o);
    word.appendChild(document.createTextNode(" TV"));
    wrap.appendChild(word);
    if (sub) wrap.appendChild(el("div", "sub", sub));
    return wrap;
  }
  function topBar(title) {
    var bar = el("div", "topbar");
    var back = el("button", "btn ghost", "رجوع");
    makeFocusable(back, function () { goBack(); }, "back-btn");
    bar.appendChild(back);
    bar.appendChild(el("div", "spacer"));
    bar.appendChild(el("div", "mini-logo", "SAFO TV"));
    var wrap = el("div");
    wrap.appendChild(bar);
    if (title) wrap.appendChild(el("h1", "screen-title", title));
    return wrap;
  }
  function loadingView(root, title) {
    root.innerHTML = "";
    root.appendChild(topBar(title || ""));
    var l = el("div", "loading");
    l.appendChild(el("div", "spinner"));
    l.appendChild(el("div", null, "جاري التحميل..."));
    root.appendChild(l);
  }
  function errorView(root, title, msg, retryFn) {
    root.innerHTML = "";
    root.appendChild(topBar(title || ""));
    var e = el("div", "empty", msg);
    root.appendChild(e);
    if (retryFn) {
      var wrap = el("div", "load-more");
      var b = el("button", "btn autofocus", "حاول مرة ثانية");
      makeFocusable(b, retryFn, "retry-btn");
      wrap.appendChild(b);
      root.appendChild(wrap);
      focusFirst("retry-btn");
    }
  }

  /* ---------- login ---------- */
  function renderLogin() {
    var root = appRoot();
    root.innerHTML = "";
    root.appendChild(logoBlock("نسخة المتصفح — تشتغل على التلفزيون والجوال والكمبيوتر"));
    var box = el("div", "login-box");

    box.appendChild(el("label", null, "رابط السيرفر (الهوست)"));
    var hostIn = el("input", "field autofocus");
    hostIn.type = "text"; hostIn.placeholder = "http://example.com:8080";
    hostIn.setAttribute("autocomplete", "off");
    hostIn.setAttribute("data-enter-action", "submit");
    makeFocusable(hostIn, null, "host-field");
    box.appendChild(hostIn);

    box.appendChild(el("label", null, "اسم المستخدم"));
    var userIn = el("input", "field");
    userIn.type = "text"; userIn.setAttribute("autocomplete", "off");
    userIn.setAttribute("data-enter-action", "submit");
    makeFocusable(userIn, null, "user-field");
    box.appendChild(userIn);

    box.appendChild(el("label", null, "كلمة السر"));
    var passWrap = el("div", "pass-wrap");
    var passIn = el("input", "field");
    passIn.type = "password"; passIn.setAttribute("autocomplete", "off");
    passIn.setAttribute("data-enter-action", "submit");
    makeFocusable(passIn, null, "pass-field");
    var eye = el("button", "eye", "👁");
    eye.type = "button";
    eye.title = "إظهار / إخفاء كلمة السر";
    eye.addEventListener("click", function () {
      passIn.type = passIn.type === "password" ? "text" : "password";
      setFocus(passIn);
    });
    passWrap.appendChild(passIn);
    passWrap.appendChild(eye);
    box.appendChild(passWrap);

    var errBox = el("div", "err");
    box.appendChild(errBox);

    var btn = el("button", "btn", "تسجيل الدخول");
    makeFocusable(btn, function () {
      var host = normalizeHost(hostIn.value);
      var user = trim(userIn.value);
      var pass = passIn.value;
      errBox.style.display = "none";
      if (!host || !user || !pass) {
        errBox.textContent = "عبّي الحقول الثلاثة: الهوست واسم المستخدم وكلمة السر.";
        errBox.style.display = "block";
        return;
      }
      btn.textContent = "جاري الاتصال...";
      btn.disabled = true;
      session = { host: host, user: user, pass: pass };
      authenticate(function () {
        storageSet(LS_SESSION, session);
        catalogCache = {};
        replaceRoot(renderHome);
      }, function (msg) {
        session = null;
        btn.textContent = "تسجيل الدخول";
        btn.disabled = false;
        errBox.textContent = msg;
        errBox.style.display = "block";
        setFocus(btn);
      });
    }, "submit-btn");
    box.appendChild(btn);
    box.appendChild(el("div", "hint",
      "بياناتك تتحفظ في هذا المتصفح بس، وما تنرسل إلا لسيرفرك أنت. تنقّل بالأسهم واضغط Enter."));
    root.appendChild(box);
  }

  /* ---------- home ---------- */
  function renderHome() {
    var root = appRoot();
    root.innerHTML = "";
    root.appendChild(logoBlock(""));
    var tiles = el("div", "tiles");
    var defs = [
      { ico: "📺", name: "القنوات", cls: "tile autofocus", key: "home-live",
        fn: function () { navigate(function () { renderCategories("live"); }, "cat-first"); } },
      { ico: "🎬", name: "الأفلام", cls: "tile", key: "home-movie",
        fn: function () { navigate(function () { renderCategories("movie"); }, "cat-first"); } },
      { ico: "🍿", name: "المسلسلات", cls: "tile", key: "home-series",
        fn: function () { navigate(function () { renderCategories("series"); }, "cat-first"); } },
      { ico: "🔍", name: "البحث", cls: "tile small", key: "home-search",
        fn: function () { navigate(renderSearch, "search-field"); } },
      { ico: "⭐", name: "المفضلة", cls: "tile small", key: "home-favs",
        fn: function () { navigate(renderFavorites, "fav-first"); } },
      { ico: "⚙️", name: "الإعدادات", cls: "tile small", key: "home-settings",
        fn: function () { navigate(renderSettings, "settings-first"); } }
    ];
    for (var i = 0; i < defs.length; i++) {
      (function (d) {
        var t = el("div", d.cls);
        t.appendChild(el("div", "ico", d.ico));
        t.appendChild(el("div", "name", d.name));
        makeFocusable(t, d.fn, d.key);
        tiles.appendChild(t);
      })(defs[i]);
    }
    root.appendChild(tiles);
  }

  /* ---------- catalog loading ---------- */
  var SECTIONS = {
    live:   { title: "القنوات",   catAction: "get_live_categories",   itemAction: "get_live_streams" },
    movie:  { title: "الأفلام",   catAction: "get_vod_categories",    itemAction: "get_vod_streams" },
    series: { title: "المسلسلات", catAction: "get_series_categories", itemAction: "get_series" }
  };

  function normalizeItem(section, raw) {
    if (section === "live") return {
      id: raw.stream_id, name: raw.name || "", img: raw.stream_icon || "",
      cat: String(raw.category_id == null ? "" : raw.category_id), ext: "m3u8", raw: raw
    };
    if (section === "movie") return {
      id: raw.stream_id, name: raw.name || "", img: raw.stream_icon || "",
      cat: String(raw.category_id == null ? "" : raw.category_id),
      ext: raw.container_extension || "mp4", raw: raw
    };
    return {
      id: raw.series_id, name: raw.name || "", img: raw.cover || "",
      cat: String(raw.category_id == null ? "" : raw.category_id), ext: "", raw: raw
    };
  }

  function loadCatalog(section, cb, err) {
    if (catalogCache[section]) { cb(catalogCache[section]); return; }
    var def = SECTIONS[section];
    api(def.catAction, null, function (cats) {
      api(def.itemAction, null, function (items) {
        var normCats = [];
        if (cats && cats.length) {
          for (var i = 0; i < cats.length; i++) {
            normCats.push({ id: String(cats[i].category_id), name: cats[i].category_name || "" });
          }
        }
        var normItems = [];
        if (items && items.length) {
          for (var j = 0; j < items.length; j++) normItems.push(normalizeItem(section, items[j]));
        }
        catalogCache[section] = { categories: normCats, items: normItems };
        cb(catalogCache[section]);
      }, err);
    }, err);
  }

  function renderCategories(section) {
    var root = appRoot();
    loadingView(root, SECTIONS[section].title);
    loadCatalog(section, function (cat) {
      root.innerHTML = "";
      root.appendChild(topBar(SECTIONS[section].title));
      if (!cat.categories.length && !cat.items.length) {
        root.appendChild(el("div", "empty", "ما فيه محتوى في هذا القسم على اشتراكك."));
        focusFirst("back-btn");
        return;
      }
      var counts = {};
      for (var i = 0; i < cat.items.length; i++) {
        counts[cat.items[i].cat] = (counts[cat.items[i].cat] || 0) + 1;
      }
      var list = el("div", "cat-list");
      var all = el("div", "cat-row autofocus");
      all.appendChild(el("span", null, "الكل"));
      all.appendChild(el("span", "count", cat.items.length + ""));
      makeFocusable(all, function () {
        navigate(function () { renderGrid(section, null, "الكل"); }, "grid-first");
      }, "cat-first");
      list.appendChild(all);
      cat.categories.forEach(function (c) {
        var row = el("div", "cat-row");
        row.appendChild(el("span", null, c.name));
        row.appendChild(el("span", "count", (counts[c.id] || 0) + ""));
        makeFocusable(row, function () {
          navigate(function () { renderGrid(section, c.id, c.name); }, "grid-first");
        });
        list.appendChild(row);
      });
      root.appendChild(list);
      focusFirst("cat-first");
    }, function (msg) {
      errorView(root, SECTIONS[section].title, msg, function () { renderCategories(section); });
    });
  }

  /* ---------- grids (incremental rendering) ---------- */
  function itemCard(section, item, siblings, focusKey) {
    var card = el("div", "card" + (section === "live" ? " live" : ""));
    var poster = el("div", "poster");
    if (item.img) {
      poster.style.backgroundImage = "url(\"" + String(item.img).replace(/"/g, "%22") + "\")";
    } else {
      poster.appendChild(el("div", "noimg", section === "live" ? "📺" : "🎬"));
    }
    card.appendChild(poster);
    var star = el("button", "star" + (isFav(section, item.id) ? " on" : ""), "★");
    star.type = "button";
    star.title = "المفضلة";
    makeFocusable(star, function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      var on = toggleFav(section, item);
      star.className = "star focusable focused" + (on ? " on" : "");
      toast(on ? "انضافت للمفضلة ⭐" : "انشالت من المفضلة");
    });
    card.appendChild(star);
    card.appendChild(el("div", "cname", item.name));
    makeFocusable(card, function () { openItem(section, item, siblings); }, focusKey);
    return card;
  }

  function renderGridInto(container, section, items, startAt) {
    var state = { shown: 0 };
    var grid = el("div", "grid");
    container.appendChild(grid);
    var moreWrap = el("div", "load-more");
    container.appendChild(moreWrap);

    function renderChunk() {
      var end = Math.min(items.length, state.shown + PAGE);
      for (var i = state.shown; i < end; i++) {
        grid.appendChild(itemCard(section, items[i], items,
          i === 0 ? "grid-first" : null));
      }
      state.shown = end;
      moreWrap.innerHTML = "";
      if (state.shown < items.length) {
        var b = el("button", "btn ghost",
          "عرض المزيد (" + state.shown + " من " + items.length + ")");
        makeFocusable(b, function () {
          renderChunk();
          var cards = grid.querySelectorAll(".card");
          if (cards.length) setFocus(cards[Math.max(0, state.shown - PAGE)]);
        }, "load-more-btn");
        moreWrap.appendChild(b);
      }
    }
    renderChunk();
    return state;
  }

  function renderGrid(section, catId, catName) {
    var root = appRoot();
    loadingView(root, catName);
    loadCatalog(section, function (cat) {
      var items = catId === null ? cat.items :
        cat.items.filter(function (it) { return it.cat === String(catId); });
      root.innerHTML = "";
      root.appendChild(topBar(catName));
      if (!items.length) {
        root.appendChild(el("div", "empty", "ما فيه عناصر في هذا التصنيف."));
        focusFirst("back-btn");
        return;
      }
      renderGridInto(root, section, items, 0);
      focusFirst("grid-first");
    }, function (msg) {
      errorView(root, catName, msg, function () { renderGrid(section, catId, catName); });
    });
  }

  function openItem(section, item, siblings) {
    if (section === "live") {
      openPlayer({
        kind: "live", title: item.name, item: item,
        siblings: siblings || [item],
        index: siblings ? siblings.indexOf(item) : 0
      });
    } else if (section === "movie") {
      navigate(function () { renderMovieDetails(item); }, "play-btn");
    } else {
      navigate(function () { renderSeriesDetails(item); }, "fav-btn");
    }
  }

  /* ---------- details ---------- */
  function metaRow(label, value) {
    if (!value) return null;
    var row = el("div");
    row.appendChild(el("b", null, label + ": "));
    row.appendChild(document.createTextNode(String(value)));
    return row;
  }
  function detailsShell(item, info) {
    var root = appRoot();
    root.innerHTML = "";
    root.appendChild(topBar(""));
    var wrap = el("div", "details");
    var posterBox = el("div", "dposter");
    var imgSrc = (info && (info.movie_image || info.cover_big || info.cover)) || item.img;
    if (imgSrc) {
      var img = el("img");
      img.src = imgSrc; img.alt = "";
      posterBox.appendChild(img);
    } else {
      posterBox.appendChild(el("div", "empty", "🎬"));
    }
    wrap.appendChild(posterBox);
    var infoBox = el("div", "dinfo");
    infoBox.appendChild(el("h2", null, (info && info.name) || item.name));
    var meta = el("div", "meta");
    if (info) {
      var rows = [
        metaRow("السنة", info.releaseDate || info.releasedate || info.year),
        metaRow("التقييم", info.rating),
        metaRow("النوع", info.genre),
        metaRow("المخرج", info.director),
        metaRow("الممثلين", info.cast),
        metaRow("المدة", info.duration || info.episode_run_time)
      ];
      for (var i = 0; i < rows.length; i++) if (rows[i]) meta.appendChild(rows[i]);
    }
    infoBox.appendChild(meta);
    if (info && info.plot) infoBox.appendChild(el("div", "plot", info.plot));
    wrap.appendChild(infoBox);
    root.appendChild(wrap);
    return infoBox;
  }
  function favButton(section, item) {
    var on = isFav(section, item.id);
    var b = el("button", "btn ghost", on ? "★ في المفضلة" : "☆ أضف للمفضلة");
    makeFocusable(b, function () {
      var now = toggleFav(section, item);
      b.textContent = now ? "★ في المفضلة" : "☆ أضف للمفضلة";
      toast(now ? "انضافت للمفضلة ⭐" : "انشالت من المفضلة");
    }, "fav-btn");
    return b;
  }

  function renderMovieDetails(item) {
    var root = appRoot();
    loadingView(root, item.name);
    api("get_vod_info", { vod_id: item.id }, function (data) {
      var info = (data && data.info) || {};
      var ext = (data && data.movie_data && data.movie_data.container_extension) || item.ext || "mp4";
      var infoBox = detailsShell(item, info);
      var actions = el("div", "dactions");
      var play = el("button", "btn autofocus", "▶ تشغيل");
      makeFocusable(play, function () {
        openPlayer({ kind: "movie", title: item.name, item: item, ext: ext });
      }, "play-btn");
      actions.appendChild(play);
      actions.appendChild(favButton("movie", item));
      infoBox.appendChild(actions);
      focusFirst("play-btn");
    }, function (msg) {
      // still allow playback even if info failed
      var infoBox = detailsShell(item, null);
      infoBox.appendChild(el("div", "plot", "ما قدرنا نجيب تفاصيل الفيلم: " + msg));
      var actions = el("div", "dactions");
      var play = el("button", "btn autofocus", "▶ تشغيل");
      makeFocusable(play, function () {
        openPlayer({ kind: "movie", title: item.name, item: item, ext: item.ext || "mp4" });
      }, "play-btn");
      actions.appendChild(play);
      actions.appendChild(favButton("movie", item));
      infoBox.appendChild(actions);
      focusFirst("play-btn");
    });
  }

  function renderSeriesDetails(item) {
    var root = appRoot();
    loadingView(root, item.name);
    api("get_series_info", { series_id: item.id }, function (data) {
      var info = (data && data.info) || {};
      var infoBox = detailsShell(item, info);
      var actions = el("div", "dactions");
      actions.appendChild(favButton("series", item));
      infoBox.appendChild(actions);

      var root2 = appRoot();
      var episodes = (data && data.episodes) || {};
      var seasonKeys = Object.keys(episodes).sort(function (a, b) {
        return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0);
      });
      if (!seasonKeys.length) {
        root2.appendChild(el("div", "empty", "ما فيه حلقات متاحة لهذا المسلسل."));
      }
      // flat episode list for next/previous
      var flat = [];
      seasonKeys.forEach(function (sk) {
        (episodes[sk] || []).forEach(function (ep) { flat.push(ep); });
      });
      seasonKeys.forEach(function (sk) {
        root2.appendChild(el("div", "season-title", "الموسم " + sk));
        (episodes[sk] || []).forEach(function (ep) {
          var row = el("div", "ep-row");
          row.appendChild(el("span", "play-ico", "▶"));
          var label = ep.title || ("حلقة " + (ep.episode_num || ""));
          row.appendChild(el("span", null, label));
          makeFocusable(row, function () {
            openPlayer({
              kind: "episode", title: item.name + " — " + label,
              item: { id: ep.id, name: label },
              ext: ep.container_extension || "mp4",
              episodes: flat, epIndex: flat.indexOf(ep), seriesName: item.name
            });
          });
          root2.appendChild(row);
        });
      });
      focusFirst("fav-btn");
    }, function (msg) {
      errorView(root, item.name, msg, function () { renderSeriesDetails(item); });
    });
  }

  /* ---------- search ---------- */
  function renderSearch() {
    var root = appRoot();
    root.innerHTML = "";
    root.appendChild(topBar("البحث"));
    var row = el("div", "search-row");
    var input = el("input", "field autofocus");
    input.type = "text";
    input.placeholder = "اكتب اسم قناة أو فيلم أو مسلسل...";
    input.setAttribute("data-enter-action", "submit");
    makeFocusable(input, null, "search-field");
    var btn = el("button", "btn", "ابحث");
    makeFocusable(btn, doSearch, "submit-btn");
    row.appendChild(input);
    row.appendChild(btn);
    root.appendChild(row);
    var results = el("div");
    root.appendChild(results);
    input.addEventListener("keydown", function (e) {
      if ((e.key === "Enter" || e.keyCode === 13)) { e.preventDefault(); doSearch(); }
    });

    function doSearch() {
      var q = trim(input.value).toLowerCase();
      if (!q) { toast("اكتب كلمة البحث أول"); setFocus(input); return; }
      results.innerHTML = "";
      var l = el("div", "loading");
      l.appendChild(el("div", "spinner"));
      l.appendChild(el("div", null, "جاري البحث في الكتالوج..."));
      results.appendChild(l);
      var sections = ["live", "movie", "series"];
      var loaded = {};
      var pending = sections.length;
      var failed = null;
      sections.forEach(function (s) {
        loadCatalog(s, function (cat) {
          loaded[s] = cat; pending--; if (!pending) show();
        }, function (msg) {
          failed = msg; pending--; if (!pending) show();
        });
      });
      function show() {
        results.innerHTML = "";
        var any = false;
        sections.forEach(function (s) {
          if (!loaded[s]) return;
          var hits = loaded[s].items.filter(function (it) {
            return it.name.toLowerCase().indexOf(q) !== -1;
          }).slice(0, 120);
          if (!hits.length) return;
          any = true;
          results.appendChild(el("div", "group-title", SECTIONS[s].title + " (" + hits.length + ")"));
          renderGridInto(results, s, hits, 0);
        });
        if (!any) {
          results.appendChild(el("div", "empty",
            failed ? ("تعذّر تحميل الكتالوج: " + failed)
                   : "ما لقينا نتائج لـ «" + input.value + "». جرّب كلمة ثانية."));
        }
        var firstCard = results.querySelector(".card");
        if (firstCard) setFocus(firstCard); else setFocus(input);
      }
    }
  }

  /* ---------- favorites ---------- */
  function renderFavorites() {
    var root = appRoot();
    root.innerHTML = "";
    root.appendChild(topBar("المفضلة"));
    var favs = getFavs();
    var any = false;
    var first = true;
    ["live", "movie", "series"].forEach(function (s) {
      if (!favs[s].length) return;
      any = true;
      root.appendChild(el("div", "group-title", SECTIONS[s].title));
      var items = favs[s].map(function (f) {
        return { id: f.id, name: f.name, img: f.img, ext: f.ext, cat: f.cat };
      });
      var before = root.querySelectorAll(".card").length;
      renderGridInto(root, s, items, 0);
      if (first) {
        var cards = root.querySelectorAll(".card");
        if (cards[before]) cards[before].setAttribute("data-focus-key", "fav-first");
        first = false;
      }
    });
    if (!any) {
      root.appendChild(el("div", "empty",
        "المفضلة فاضية. اضغط نجمة ★ على أي قناة أو فيلم أو مسلسل عشان يظهر هنا."));
      focusFirst("back-btn");
    } else {
      focusFirst("fav-first");
    }
  }

  /* ---------- settings ---------- */
  function renderSettings() {
    var root = appRoot();
    root.innerHTML = "";
    root.appendChild(topBar("الإعدادات"));
    var box = el("div", "settings-box");
    function srow(label, value) {
      if (!value) return;
      var r = el("div", "row");
      r.appendChild(el("b", null, label + ": "));
      var span = el("span", null, value);
      span.style.direction = "ltr";
      span.style.unicodeBidi = "embed";
      r.appendChild(span);
      box.appendChild(r);
    }
    srow("السيرفر", session ? session.host : "");
    srow("اسم المستخدم", session ? session.user : "");
    if (accountInfo) {
      srow("حالة الاشتراك", accountInfo.status);
      if (accountInfo.exp_date) {
        var d = new Date(parseInt(accountInfo.exp_date, 10) * 1000);
        if (!isNaN(d.getTime())) srow("ينتهي في", d.toLocaleDateString("ar-SA"));
      }
      srow("الاتصالات المسموحة", accountInfo.max_connections);
    }
    var logout = el("button", "btn autofocus", "تسجيل الخروج");
    makeFocusable(logout, function () {
      storageDel(LS_SESSION);
      session = null; accountInfo = null; catalogCache = {};
      replaceRoot(renderLogin);
      toast("تم تسجيل الخروج");
    }, "settings-first");
    box.appendChild(logout);
    var clearFavs = el("button", "btn ghost", "مسح المفضلة");
    makeFocusable(clearFavs, function () {
      storageDel(LS_FAVS);
      toast("انمسحت المفضلة");
    });
    box.appendChild(clearFavs);
    box.appendChild(el("div", "hint",
      "SAFO TV نسخة المتصفح 1.0 — بياناتك محفوظة في هذا المتصفح بس."));
    root.appendChild(box);
  }

  /* ---------- player ---------- */
  function streamUrl(kind, item, ext) {
    var u = encodeURIComponent(session.user);
    var p = encodeURIComponent(session.pass);
    if (kind === "live") return hostUrl("/live/" + u + "/" + p + "/" + item.id + "." + (ext || "m3u8"));
    if (kind === "movie") return hostUrl("/movie/" + u + "/" + p + "/" + item.id + "." + (ext || "mp4"));
    return hostUrl("/series/" + u + "/" + p + "/" + item.id + "." + (ext || "mp4"));
  }

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    function pad(n) { return (n < 10 ? "0" : "") + n; }
    return (h ? h + ":" + pad(m) : m) + ":" + pad(s);
  }

  function openPlayer(opts) {
    closePlayer(true);
    var wrap = el("div");
    wrap.id = "player-wrap";
    var video = el("video");
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    video.autoplay = true;
    video.muted = true; // muted autoplay is allowed; unmuted on playing
    wrap.appendChild(video);
    var msg = el("div");
    msg.id = "player-msg";
    msg.textContent = "جاري التشغيل...";
    wrap.appendChild(msg);

    var bar = el("div");
    bar.id = "player-bar";
    var title = el("div", null, opts.title);
    title.id = "player-title";
    bar.appendChild(title);
    var controls = el("div", "player-controls");

    var backBtn = el("button", "icon-btn", "↩");
    backBtn.title = "رجوع";
    makeFocusable(backBtn, function () { closePlayer(); }, "player-back");
    controls.appendChild(backBtn);

    var prevBtn = null, nextBtn = null;
    if (opts.kind === "episode" || opts.kind === "live") {
      prevBtn = el("button", "icon-btn", "⏮");
      prevBtn.title = opts.kind === "live" ? "القناة السابقة" : "الحلقة السابقة";
      makeFocusable(prevBtn, function () { stepPlayer(-1); }, "player-prev");
      controls.appendChild(prevBtn);
    }

    var playBtn = el("button", "icon-btn autofocus", "⏸");
    playBtn.title = "إيقاف / تشغيل";
    makeFocusable(playBtn, function () { togglePlay(); }, "player-play");
    controls.appendChild(playBtn);

    if (opts.kind === "episode" || opts.kind === "live") {
      nextBtn = el("button", "icon-btn", "⏭");
      nextBtn.title = opts.kind === "live" ? "القناة التالية" : "الحلقة التالية";
      makeFocusable(nextBtn, function () { stepPlayer(1); }, "player-next");
      controls.appendChild(nextBtn);
    }

    var seek = null, timeLabel = null;
    if (opts.kind !== "live") {
      seek = el("input");
      seek.type = "range"; seek.min = "0"; seek.max = "1000"; seek.value = "0";
      seek.id = "seek";
      seek.classList.add("focusable");
      seek.setAttribute("tabindex", "0");
      seek.addEventListener("click", function () { setFocus(seek); });
      seek.addEventListener("mouseenter", function () { setFocus(seek); });
      seek.addEventListener("input", function () {
        if (video.duration && isFinite(video.duration)) {
          video.currentTime = (parseInt(seek.value, 10) / 1000) * video.duration;
        }
        pokeBar();
      });
      controls.appendChild(seek);
      timeLabel = el("span", null, "0:00 / 0:00");
      timeLabel.id = "time-label";
      controls.appendChild(timeLabel);
    }

    var fsBtn = el("button", "icon-btn", "⛶");
    fsBtn.title = "ملء الشاشة";
    makeFocusable(fsBtn, function () { toggleFullscreen(); }, "player-fs");
    controls.appendChild(fsBtn);

    bar.appendChild(controls);
    wrap.appendChild(bar);
    document.body.appendChild(wrap);

    playerState = {
      opts: opts, wrap: wrap, video: video, bar: bar, msg: msg,
      titleEl: title, playBtn: playBtn, seek: seek, timeLabel: timeLabel,
      hls: null, hideTimer: null
    };

    video.addEventListener("playing", function () {
      msg.style.display = "none";
      playBtn.textContent = "⏸";
      if (video.muted) { try { video.muted = false; } catch (e) {} }
    });
    video.addEventListener("pause", function () { playBtn.textContent = "▶"; });
    video.addEventListener("waiting", function () {
      msg.textContent = "جاري التحميل...";
      msg.style.display = "block";
    });
    video.addEventListener("timeupdate", function () {
      if (seek && video.duration && isFinite(video.duration) &&
          document.activeElement !== seek) {
        seek.value = String(Math.round((video.currentTime / video.duration) * 1000));
      }
      if (timeLabel) {
        timeLabel.textContent = fmtTime(video.currentTime) + " / " + fmtTime(video.duration);
      }
    });
    video.addEventListener("error", function () {
      if (!playerState) return;
      msg.textContent = "تعذّر تشغيل هذا البث في المتصفح (رمز " +
        (video.error ? video.error.code : "?") +
        "). ممكن الصيغة أو الكودك غير مدعوم هنا. جرّب قناة ثانية أو شغّله من تطبيق الأندرويد.";
      msg.style.display = "block";
      pokeBar(true);
    }, true);
    wrap.addEventListener("mousemove", function () { pokeBar(); });
    wrap.addEventListener("click", function (e) {
      if (e.target === video) { togglePlay(); pokeBar(); }
    });

    loadStream(opts);
    pokeBar();
    setTimeout(function () { setFocus(playBtn); }, 40);
  }

  function loadStream(opts) {
    var ps = playerState;
    if (!ps) return;
    var video = ps.video;
    var url = streamUrl(opts.kind, opts.item, opts.ext);
    ps.titleEl.textContent = opts.title;
    ps.msg.textContent = "جاري التشغيل...";
    ps.msg.style.display = "block";
    if (ps.hls) { try { ps.hls.destroy(); } catch (e) {} ps.hls = null; }
    video.removeAttribute("src");
    try { video.load(); } catch (e) {}

    var isHls = /\.m3u8($|\?)/i.test(url);
    var nativeHls = video.canPlayType &&
      (video.canPlayType("application/vnd.apple.mpegurl") ||
       video.canPlayType("application/x-mpegURL"));
    if (isHls && !nativeHls && window.Hls && window.Hls.isSupported()) {
      var hls = new window.Hls({ enableWorker: false });
      ps.hls = hls;
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.ERROR, function (ev, data) {
        if (data && data.fatal && playerState === ps) {
          ps.msg.textContent = "تعذّر تشغيل البث (" + (data.type || "") + " / " +
            (data.details || "") + (data.response && data.response.code ?
            " / رمز " + data.response.code : "") + "). جرّب قناة ثانية.";
          ps.msg.style.display = "block";
          pokeBar(true);
        }
      });
    } else {
      video.src = url;
    }
    // Old TV/PS4 browsers may stall on HLS without an error: fall back to
    // the direct .ts stream once if nothing is playing after 12 seconds.
    if (opts.kind === "live" && isHls && !opts._tsTried) {
      setTimeout(function () {
        if (playerState === ps && ps.opts === opts && video.paused &&
            video.readyState < 3) {
          opts._tsTried = true;
          opts.ext = "ts";
          loadStream(opts);
        }
      }, 12000);
    }
    video.muted = true;
    var pr = video.play();
    if (pr && pr.catch) pr.catch(function () {
      // Autoplay was refused even muted: retry once the stream can play.
      if (playerState !== ps) return;
      var retry = function () {
        video.removeEventListener("canplay", retry);
        if (playerState === ps) {
          video.muted = true;
          var p2 = video.play();
          if (p2 && p2.catch) p2.catch(function () {});
        }
      };
      video.addEventListener("canplay", retry);
    });
  }

  function togglePlay() {
    if (!playerState) return;
    var v = playerState.video;
    if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); }
    else v.pause();
    pokeBar();
  }
  function toggleFullscreen() {
    var wrap = playerState && playerState.wrap;
    if (!wrap) return;
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      } else if (wrap.requestFullscreen) wrap.requestFullscreen();
      else if (wrap.webkitRequestFullscreen) wrap.webkitRequestFullscreen();
    } catch (e) {}
    pokeBar();
  }
  function pokeBar(keep) {
    if (!playerState) return;
    playerState.bar.classList.remove("hidden");
    if (playerState.hideTimer) clearTimeout(playerState.hideTimer);
    if (!keep) {
      playerState.hideTimer = setTimeout(function () {
        if (playerState && !playerState.video.paused) {
          playerState.bar.classList.add("hidden");
        }
      }, 4500);
    }
  }
  function stepPlayer(delta) {
    if (!playerState) return;
    var opts = playerState.opts;
    if (opts.kind === "live" && opts.siblings && opts.siblings.length) {
      var n = opts.siblings.length;
      opts.index = ((opts.index + delta) % n + n) % n;
      opts.item = opts.siblings[opts.index];
      opts.ext = "m3u8"; opts._tsTried = false;
      opts.title = opts.item.name;
      loadStream(opts);
      toast(opts.title);
    } else if (opts.kind === "episode" && opts.episodes && opts.episodes.length) {
      var ni = opts.epIndex + delta;
      if (ni < 0 || ni >= opts.episodes.length) {
        toast(delta > 0 ? "هذي آخر حلقة" : "هذي أول حلقة");
        return;
      }
      opts.epIndex = ni;
      var ep = opts.episodes[ni];
      opts.item = { id: ep.id, name: ep.title || "" };
      opts.ext = ep.container_extension || "mp4";
      opts.title = (opts.seriesName || "") + " — " + (ep.title || "");
      loadStream(opts);
      toast(ep.title || "");
    }
    pokeBar();
  }
  function closePlayer(silent) {
    if (!playerState) return;
    var ps = playerState;
    playerState = null;
    if (ps.hideTimer) clearTimeout(ps.hideTimer);
    if (ps.hls) { try { ps.hls.destroy(); } catch (e) {} }
    try { ps.video.pause(); ps.video.removeAttribute("src"); ps.video.load(); } catch (e) {}
    if (ps.wrap.parentNode) ps.wrap.parentNode.removeChild(ps.wrap);
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      }
    } catch (e) {}
    if (!silent) {
      var top = navStack[navStack.length - 1];
      focusFirst(top ? top.focusKey : null);
    }
  }

  function playerKey(e, key, code) {
    pokeBar();
    var seekFocused = playerState.seek && document.activeElement === playerState.seek;
    if (key === "Escape" || code === 27 || key === "Backspace" || code === 461 || code === 10009) {
      e.preventDefault(); closePlayer(); return;
    }
    if (key === " " || code === 32 || key === "MediaPlayPause" || code === 179) {
      e.preventDefault(); togglePlay(); return;
    }
    var opts = playerState.opts;
    if ((key === "ArrowUp" || code === 38 || key === "ChannelUp") && opts.kind === "live") {
      e.preventDefault(); stepPlayer(1); return;
    }
    if ((key === "ArrowDown" || code === 40 || key === "ChannelDown") && opts.kind === "live") {
      e.preventDefault(); stepPlayer(-1); return;
    }
    if (seekFocused && (key === "ArrowLeft" || key === "ArrowRight" || code === 37 || code === 39)) {
      return; // native range stepping
    }
    if (key === "ArrowLeft" || code === 37) { e.preventDefault(); moveFocus("left"); return; }
    if (key === "ArrowRight" || code === 39) { e.preventDefault(); moveFocus("right"); return; }
    if (key === "ArrowUp" || code === 38) { e.preventDefault(); moveFocus("up"); return; }
    if (key === "ArrowDown" || code === 40) { e.preventDefault(); moveFocus("down"); return; }
    if (key === "Enter" || code === 13) {
      var cur = currentFocused();
      if (cur && cur.id !== "seek") { e.preventDefault(); cur.click(); }
    }
  }

  /* ---------- boot ---------- */
  function boot() {
    var saved = storageGet(LS_SESSION);
    if (saved && saved.host && saved.user && saved.pass) {
      session = { host: normalizeHost(saved.host), user: saved.user, pass: saved.pass };
      var root = appRoot();
      root.innerHTML = "";
      root.appendChild(logoBlock(""));
      var l = el("div", "loading");
      l.appendChild(el("div", "spinner"));
      l.appendChild(el("div", null, "جاري الاتصال بسيرفرك..."));
      root.appendChild(l);
      authenticate(function () {
        replaceRoot(renderHome);
      }, function (msg) {
        // keep saved data so the user can fix it, but show login
        session = null;
        replaceRoot(renderLogin);
        toast(msg);
      });
    } else {
      replaceRoot(renderLogin);
    }
  }

  // exposed for local tests only (no credentials involved)
  window.__SAFO_TEST__ = {
    normalizeHost: normalizeHost,
    streamUrlFor: function (host, user, pass, kind, id, ext) {
      var keep = session;
      session = { host: normalizeHost(host), user: user, pass: pass };
      var u = streamUrl(kind, { id: id }, ext);
      session = keep;
      return u;
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
