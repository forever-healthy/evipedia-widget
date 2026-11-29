/*!
 * evipedia-widget — embeddable hover-card widget for evipedia.ai
 * (c) 2026 Forever Healthy Foundation — MIT License
 *
 * Highlights opt-in marked intervention terms on any web page and shows a
 * compact evidence-review card on hover, with a click-through to the full
 * review on evipedia.ai.
 *
 * Thin client over evipedia.ai's public endpoints — bundles no data of its own.
 * The whole card is rendered inside a Shadow DOM so the host page's CSS can't
 * touch it and its CSS can't leak out.
 *
 *   <script src="https://evipedia.ai/widget.js"></script>
 *   <script>evipedia.init()</script>
 *
 *   Consider <span data-evipedia="riboflavin">riboflavin</span> for migraine.
 */
(function (global) {
  "use strict";

  var VERSION = "1.0.14";

  var BASE_URL = "https://evipedia.ai"; // where reviews.json and reviews are served
  var ATTR = "data-evipedia";           // attribute that marks opt-in terms

  var DEFAULTS = {
    mode: "auto",                   // "auto" (scan page text) | "manual" (opt-in marks only)
    minAutoLength: 3,               // auto mode: ignore review names shorter than this
    autoLinkOnce: true,             // auto mode: link each distinct term at most once
    showDelay: 120,                 // ms hover-in before the card appears
    hideDelay: 220,                 // ms grace so the pointer can reach the card
    observe: false,                 // rescan content added after load (SPAs), see observe()
    debug: false
  };

  // Auto-mode false-positive control. Many review names collide with ordinary
  // English words; blanket-skipping common words is wrong (coffee, zinc, ginger
  // ARE the interventions and should link). Two targeted layers instead:
  //
  //   1. Acronym names (SAMe, EMS, AGE, HIT, MT-II) match CASE-SENSITIVELY — see
  //      isAcronymName() + the case gate in autoWrap(). The lowercase word
  //      ("same", "age", "hit") is left alone; only the exact acronym casing
  //      links. This self-maintains as new acronym reviews are added.
  //   2. The stop lists in Evipedia (core/aliases/stoplist-*.txt) — the residual
  //      non-acronym homographs that layer 1 can't catch because they are
  //      Title/lowercase common words (e.g. "His" for Histidine, which appears
  //      capitalized at every sentence start). /reviews.json delivers such a name
  //      in `ambiguous_names`, not in `alternate_names`, so it never arrives
  //      here. A page reports a wrongly marked word to Evipedia; there is no
  //      list in this file.

  var config = null;         // resolved options, set by init()
  var indexPromise = null;   // Promise<{ byKey, names }>, reviews.json fetched once
  var ui = null;             // lazily-created Shadow-DOM card controller
  var linkedTerms = {};      // normalized term -> true, for autoLinkOnce de-duping

  function log() {
    if (config && config.debug) {
      console.log.apply(console, ["[evipedia-widget]"].concat([].slice.call(arguments)));
    }
  }

  // ---- data layer ---------------------------------------------------------

  // Normalize any term/name to a lookup key: lowercase, spaces -> hyphens.
  function norm(s) {
    return String(s == null ? "" : s).trim().toLowerCase().replace(/\s+/g, "-");
  }

  // An "acronym" name is a single-token abbreviation written with capitals —
  // all-caps (EMS, CBD, HIT, AGE, MSG) or uppercase-heavy mixed case (SAMe,
  // MT-II, n-HA, 5-HTP). It means the intervention ONLY in that exact casing; the
  // lowercase form is an ordinary word ("same", "age", "hit"), so auto mode
  // matches these case-sensitively (see autoWrap).
  //
  // Two guards keep ordinary names OUT of this set, so they keep matching
  // case-INSENSITIVELY and link no matter how the page capitalises them:
  //   - Multi-word names are never acronyms — e.g. "Vitamin B6", "Aged Garlic
  //     Extract", "MCT Oil" — so "mct oil" in lowercase prose still matches.
  //   - The test is "more uppercase than lowercase letters", NOT "has any
  //     capital", so Title-Case words (Coffee, Zinc, Silicon) are excluded even
  //     though they start with a capital.
  function isAcronymName(name) {
    var s = String(name == null ? "" : name).trim();
    if (!s || /\s/.test(s)) return false;             // multi-word => not an acronym
    var upper = (s.match(/[A-Z]/g) || []).length;
    var lower = (s.match(/[a-z]/g) || []).length;
    return upper > 0 && upper > lower;
  }

  // Last non-empty path segment of a permalink, e.g. "/reviews/riboflavin/" -> "riboflavin".
  function permalinkTail(permalink) {
    var parts = String(permalink || "").split(/[?#]/)[0].split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : "";
  }

  // evipedia serves several pages off one review slug: the canonical page
  // (/slug, from `permalink`) plus derived pages — /slug_er (evidence review),
  // /slug_er_qa and /slug_qrs_qa (audits). Strip such a suffix from a path's
  // last segment so a derived page reduces to the review's canonical /slug.
  // Longest suffixes first so "_er_qa" isn't shortened to "_er".
  var PAGE_SUFFIX = /_(?:er_qa|qrs_qa|er|qrs)$/;
  function stripPageSuffix(pathname) {
    var p = String(pathname || "").replace(/\/+$/, "");
    var i = p.lastIndexOf("/");
    return p.slice(0, i + 1) + p.slice(i + 1).replace(PAGE_SUFFIX, "");
  }

  // Absolute URL for a review, resolving relative permalinks against baseUrl.
  function reviewUrl(permalink) {
    try {
      var u = new URL(permalink, BASE_URL + "/");
      // Only allow web links; reject javascript:/data:/etc. so a bad permalink
      // can never become a clickable script on a partner's page.
      return (u.protocol === "https:" || u.protocol === "http:") ? u.href : BASE_URL;
    } catch (e) {
      return BASE_URL;
    }
  }

  // Local dev previews (`jekyll serve` on localhost) fetch reviews.json from
  // BASE_URL (evipedia.ai) but render on 127.0.0.1, so a review's host and the
  // page's host differ even though the preview IS an evipedia instance. Treat
  // local hosts as evipedia so self-exclusion still applies on the dev server. A
  // real partner embed is never served from localhost, so its behavior is
  // unchanged (its host still won't match, so it's never wrongly self-excluded).
  function isLocalHost(hostname) {
    var h = String(hostname || "").toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" ||
           h.slice(-10) === ".localhost" || h.slice(-6) === ".local";
  }

  // True if a review's link points at the page we're already on (e.g. the widget
  // running on evipedia.ai itself) — no sense highlighting a term that just
  // links back to the current page. Compares host + path, ignoring query/hash.
  // A review's `permalink` is its canonical /slug, but the same review is also
  // shown on derived pages (/slug_er, /slug_er_qa, /slug_qrs_qa). So we match
  // the current page either exactly OR after stripping that page suffix, so the
  // review is recognized as "self" on its evidence-review and audit pages too.
  function pointsToCurrentPage(review) {
    try {
      var a = new URL(reviewUrl(review.permalink));
      var b = new URL(window.location.href);
      // Host must match (so partner embeds are never self-excluded), except on a
      // local dev preview, which serves reviews.json from evipedia.ai but renders
      // on localhost — there, fall through to the path comparison.
      if (a.host.toLowerCase() !== b.host.toLowerCase() && !isLocalHost(b.hostname)) return false;
      var ap = a.pathname.replace(/\/+$/, "");
      var bp = b.pathname.replace(/\/+$/, "");
      return ap === bp || ap === stripPageSuffix(bp);
    } catch (e) {
      return false;
    }
  }

  // The card's title: the review's topic ("Topical NMN for Hair Regrowth"), so
  // the reader sees which review the sentence comes from when several reviews
  // share one name. Falls back to the bare name.
  function cardTitle(review) {
    return String(review.canonical_topic || review.canonical_name || "");
  }

  // Build the lookup from reviews.json:
  //   byKey — normalized key -> review, indexed under every plausible key
  //           (slug/id, canonical name, alternate names, permalink tail) so a
  //           marked term matches however the partner spelled it.
  //   names — human-readable names (canonical + alternates), for auto matching.
  //
  // Keys are claimed first-wins, but in TWO passes so a term that is a review's
  // CANONICAL name (or slug/permalink) always beats the same term being merely an
  // ALTERNATE of another review — regardless of reviews.json order. Without this,
  // e.g. "PCSK9 Inhibitors" (canonical of its own review, but also an alternate
  // of the earlier "Evolocumab vs. Alirocumab" comparison review) would resolve
  // to the comparison review and mis-link (or self-exclude) instead of pointing
  // at its dedicated review.
  function buildIndex(reviews) {
    // acronymForms: normalized key -> [exact acronym spellings], so auto mode can
    // require an acronym match to use its real casing (see autoWrap).
    var data = { byKey: {}, names: [], acronymForms: {} };
    if (!Array.isArray(reviews)) {
      log("reviews.json was not an array", reviews);
      return data;
    }
    // Whether a review's topic is the general "… for Health & Longevity" one
    // (vs. a condition-specific angle like "… to Treat Cancer"). canonical_topic
    // is optional in reviews.json — absent → false, so this is a no-op until the
    // upstream field lands.
    function isGeneralTopic(review) {
      var t = String(review.canonical_topic || "").toLowerCase();
      return t.indexOf("health & longevity") !== -1 ||
             t.indexOf("health and longevity") !== -1;
    }
    var strong = {}; // keys claimed by Pass 1 — never overridden by an alternate
    function claim(k, review) {
      var key = norm(k);
      if (key && !data.byKey[key]) { data.byKey[key] = review; strong[key] = true; }
    }
    // Several reviews can share one CANONICAL name ("Fisetin" for Health &
    // Longevity and as a Senolytic Therapy). The general review takes the name
    // whatever the order in reviews.json; with no general review the first one
    // keeps it. A key held through a slug, id or permalink tail is never taken.
    var byName = {}; // keys claimed through a canonical name
    function claimName(k, review) {
      var key = norm(k);
      if (!key) return;
      var cur = data.byKey[key];
      if (!cur) { data.byKey[key] = review; strong[key] = true; byName[key] = true; }
      else if (byName[key] && isGeneralTopic(review) && !isGeneralTopic(cur))
        data.byKey[key] = review;
    }
    // When an ALTERNATE name matches two reviews, rank the candidates:
    //   1. the general health-&-longevity review over a condition-specific one
    //      (e.g. "Ascorbic Acid": "Vitamin C" over "High-Dose Vitamin C to Treat
    //      Cancer"; "Retinol": "Vitamin A" over "Topical Retinol" for skin).
    //   2. the review whose canonical name contains the term as a whole word —
    //      "Aspirin" is an alternate of both "ECA" (a combination stack) and
    //      "Low-Dose Aspirin"; the dedicated aspirin review should win.
    // Ties keep first-in-array order.
    function altScore(key, review) {
      var cn = norm(review.canonical_name);
      var named = new RegExp("(^|[^\\p{L}\\p{N}])" + escapeRegExp(key) + "($|[^\\p{L}\\p{N}])", "u").test(cn);
      return (isGeneralTopic(review) ? 2 : 0) + (named ? 1 : 0);
    }
    function claimAlt(k, review) {
      var key = norm(k);
      if (!key || strong[key]) return;                 // strong keys always win
      var cur = data.byKey[key];
      if (!cur || altScore(key, review) > altScore(key, cur))
        data.byKey[key] = review;
    }
    // Pass 1: strong keys — slug, id, canonical name, permalink tail.
    reviews.forEach(function (review) {
      [review.slug, review.id, permalinkTail(review.permalink)]
        .forEach(function (k) { claim(k, review); });
      claimName(review.canonical_name, review);
    });
    // Pass 2: alternate names — only for keys no strong key already took, with
    // the generic-preference tie-break above when two alternates collide.
    reviews.forEach(function (review) {
      (Array.isArray(review.alternate_names) ? review.alternate_names : [])
        .forEach(function (k) { claimAlt(k, review); });
    });
    // Names (for auto matching) + acronym-casing map, from canonical + alternates.
    reviews.forEach(function (review) {
      var humanNames = [review.canonical_name].concat(
        Array.isArray(review.alternate_names) ? review.alternate_names : []);
      humanNames.forEach(function (nm) {
        if (!nm) return;
        data.names.push(nm);
        if (isAcronymName(nm)) {
          var k = norm(nm);
          (data.acronymForms[k] || (data.acronymForms[k] = [])).push(String(nm).trim());
        }
      });
    });
    return data;
  }

  // The reviews come from Evipedia's compact index: per review the names, the
  // topic, the link and the one sentence the card shows (Evipedia cuts it), a
  // fifth of /reviews.json. The widget keeps the file in the page's own Cache
  // Storage and fetches at most once a day per site and visitor; the server only
  // lets the browser's HTTP cache keep it for ten minutes. Where Cache Storage is
  // missing or refused (http pages, some private modes) it fetches per page.
  // NB: diverges from the extension, which keeps its copy in chrome.storage.local.
  var REVIEWS_URL = BASE_URL + "/reviews-compact.json";
  var REVIEWS_CACHE = "evipedia-widget";
  var REVIEWS_STAMP = "x-evipedia-fetched";
  var REVIEWS_MAX_AGE = 24 * 60 * 60 * 1000;

  function fetchReviews() {
    return fetch(REVIEWS_URL).then(function (r) {
      if (!r.ok) throw new Error("reviews-compact.json HTTP " + r.status);
      return r.json();
    });
  }

  function openReviewsCache() {
    try {
      if (!global.caches || !global.caches.open) return Promise.resolve(null);
      return global.caches.open(REVIEWS_CACHE).catch(function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }

  function loadReviews() {
    return openReviewsCache().then(function (cache) {
      if (!cache) return fetchReviews();
      return cache.match(REVIEWS_URL).catch(function () { return null; }).then(function (hit) {
        var age = hit ? Date.now() - Number(hit.headers.get(REVIEWS_STAMP)) : -1;
        if (hit && age >= 0 && age < REVIEWS_MAX_AGE) {
          log("reviews from the stored copy, age", Math.round(age / 60000), "min");
          return hit.json();
        }
        // No copy, or an old one: fetch. If that fails, an old copy still serves.
        return fetchReviews().then(function (raw) {
          try {
            var h = { "content-type": "application/json" }; h[REVIEWS_STAMP] = String(Date.now());
            cache.put(REVIEWS_URL, new Response(JSON.stringify(raw), { headers: h }))
              .catch(function () {});
          } catch (e) {}
          return raw;
        }, function (err) {
          if (hit) return hit.json();
          throw err;
        });
      });
    });
  }

  function loadIndex() {
    if (!indexPromise) {
      indexPromise = loadReviews()
        .then(function (raw) {
          var data = buildIndex(raw);
          log("loaded", Object.keys(data.byKey).length, "review keys from", REVIEWS_URL);
          return data;
        })
        .catch(function (err) {
          log("failed to load reviews-compact.json:", err.message);
          return { byKey: {}, names: [] }; // fail soft — terms stay un-enhanced
        });
    }
    return indexPromise;
  }

  // ---- card UI (Shadow DOM) -----------------------------------------------

  function escapeHtml(str) {
    return String(str == null ? "" : str).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // With a card open, ms to rest on another term before switching to its card
  // (longer than showDelay, so crossing terms on the way into a card is ignored).
  var SWITCH_DELAY = 400;

  function createUI() {
    var host = document.createElement("div");
    host.setAttribute("data-evipedia-cardhost", "");
    document.body.appendChild(host);
    var root = host.attachShadow({ mode: "open" });
    root.innerHTML =
      "<style>" +
      ":host{all:initial}" +
      ".card{position:absolute;top:0;left:0;width:320px;max-width:calc(100vw - 24px);" +
        "background:#fff;color:#202122;border:1px solid #c8ccd1;border-radius:10px;" +
        "box-shadow:0 6px 24px rgba(0,0,0,.18);font:14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;" +
        "opacity:0;transform:translateY(4px);transition:opacity .13s,transform .13s;pointer-events:none;z-index:2147483647;overflow:hidden}" +
      ".card.on{opacity:1;transform:translateY(0);pointer-events:auto}" +
      ".body{padding:12px 14px 14px}" +
      ".kicker{font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:#72777d;margin:0 0 4px}" +
      ".title{font-weight:700;font-size:16px;margin:0 0 6px}" +
      ".conclusion{margin:0 0 10px;color:#202122;display:-webkit-box;-webkit-line-clamp:5;-webkit-box-orient:vertical;overflow:hidden}" +
      ".more{color:#3366cc;text-decoration:none;font-weight:600;font-size:13px}" +
      ".more:hover{text-decoration:underline}" +
      "@media (prefers-color-scheme: dark){" +
        ".card{background:#1b1b1b;color:#e6e6e6;border-color:#3a3a3a}" +
        ".kicker{color:#9aa0a6}.conclusion{color:#e6e6e6}.more{color:#7aa7ec}}" +
      "</style>" +
      '<div class="card"><div class="content"></div></div>';

    var card = root.querySelector(".card");
    var content = root.querySelector(".content");
    var hideTimer, showTimer;
    var current = null;  // the term the card is showing, for inBridge()

    function position(term) {
      var r = term.getBoundingClientRect();
      var cw = card.offsetWidth, ch = card.offsetHeight, pad = 8;
      // Prefer below the term; flip above if it would overflow the viewport.
      var top = r.bottom + window.scrollY + pad;
      if (r.bottom + ch + pad > window.innerHeight && r.top - ch - pad > 0) {
        top = r.top + window.scrollY - ch - pad;
      }
      var left = r.left + window.scrollX;
      left = Math.max(window.scrollX + 12,
             Math.min(left, window.scrollX + window.innerWidth - cw - 12));
      card.style.top = top + "px";
      card.style.left = left + "px";
    }

    function render(review) {
      content.innerHTML =
        '<div class="body">' +
          '<p class="kicker">evipedia · evidence review</p>' +
          '<p class="title">' + escapeHtml(cardTitle(review)) + "</p>" +
          '<p class="conclusion">' + escapeHtml(review.er_conclusion_short || "") + "</p>" +
          '<a class="more" href="' + escapeHtml(reviewUrl(review.permalink)) +
            '" target="_blank" rel="noopener">See the review →</a>' +
        "</div>";
    }

    // Keep the card open while the pointer is inside it, and cancel any pending
    // switch to a term the pointer crossed on its way in.
    card.addEventListener("mouseenter", function () {
      clearTimeout(hideTimer);
      clearTimeout(showTimer);
    });
    card.addEventListener("mouseleave", scheduleHide);

    // The gap between the shown term and the card (below or above it), spanning
    // the card's width. Moving from a term to its card crosses this gap — and
    // often the next line's term — so the gap counts as part of the card.
    function inBridge(x, y) {
      if (!current || !isShown()) return false;
      var a = current.getBoundingClientRect(), c = card.getBoundingClientRect();
      if (x < Math.min(c.left, a.left) || x > Math.max(c.right, a.right)) return false;
      return c.top >= a.bottom
        ? y >= a.bottom && y <= c.top
        : y >= c.bottom && y <= a.top;
    }
    document.addEventListener("mousemove", function (e) {
      if (inBridge(e.clientX, e.clientY)) {
        clearTimeout(hideTimer);
        clearTimeout(showTimer);
      }
    }, { passive: true });

    // Touch dismissal: a tap anywhere outside closes the card, while a tap inside
    // it (e.g. the "See the review" link) is preserved — stopPropagation keeps that
    // tap from reaching the document handler, and never blocks the link's default.
    card.addEventListener("click", function (e) { e.stopPropagation(); });
    document.addEventListener("click", function () { hide(); });

    function show(term, review) {
      clearTimeout(hideTimer);
      clearTimeout(showTimer);
      current = term;
      render(review);
      card.classList.add("on");
      position(term);
    }

    function hide() { card.classList.remove("on"); }
    function isShown() { return card.classList.contains("on"); }

    // Clear first: an orphaned earlier timer would otherwise still fire and close
    // the card after the pointer has reached it.
    function scheduleHide() {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hide, config.hideDelay);
    }

    // Show `term`'s card after a hover delay. With a card already open, switching
    // to another term needs a longer rest on it, so merely crossing terms on the
    // way into the card never flashes their cards.
    function queueShow(term, review, x, y) {
      clearTimeout(showTimer);
      if (isShown() && term === current) { clearTimeout(hideTimer); return; }
      if (inBridge(x, y)) return;  // on the way from the shown term into its card
      clearTimeout(hideTimer);     // keep the open card until the switch (no flicker)
      showTimer = setTimeout(function () { show(term, review); },
        isShown() ? SWITCH_DELAY : config.showDelay);
    }

    function cancelShow() { clearTimeout(showTimer); }

    return { show: show, queueShow: queueShow, cancelShow: cancelShow, scheduleHide: scheduleHide };
  }

  // ---- term binding & scanning --------------------------------------------

  function bind(term, review) {
    term.addEventListener("mouseenter", function (e) {
      ui.queueShow(term, review, e.clientX, e.clientY);
    });
    term.addEventListener("mouseleave", function () {
      ui.cancelShow();
      ui.scheduleHide();
    });
    // Touch devices have no hover — a tap opens the card immediately. stopPropagation
    // keeps the document-level dismiss handler (see createUI) from closing it again.
    term.addEventListener("click", function (e) {
      e.stopPropagation();
      ui.show(term, review);
    });
  }

  // Inject the affordance style for matched terms once (minimal & non-invasive:
  // a dotted underline + help cursor, no color change to the host's text).
  function ensureAffordanceStyles() {
    if (document.getElementById("evipedia-widget-style")) return;
    var style = document.createElement("style");
    style.id = "evipedia-widget-style";
    style.textContent =
      ".evipedia-term{text-decoration:underline;text-decoration-style:dotted;" +
      "text-decoration-thickness:1px;text-underline-offset:2px;cursor:help}";
    (document.head || document.documentElement).appendChild(style);
  }

  // Enhance an element so it becomes a hover-card term for `review`.
  function enhance(term, review) {
    term.__evipediaBound = true;
    term.classList.add("evipedia-term");
    bind(term, review);
  }

  // --- manual pass: bind author-marked [data-evipedia] elements ------------
  function manualScan(data) {
    var terms = document.querySelectorAll("[" + ATTR + "]");
    var enhanced = 0;
    Array.prototype.forEach.call(terms, function (term) {
      if (term.__evipediaBound) return;
      var review = data.byKey[norm(term.getAttribute(ATTR))];
      if (!review) { log("no review for", term.getAttribute(ATTR)); return; }
      if (pointsToCurrentPage(review)) { log("skip self-link:", review.canonical_name); return; }
      enhance(term, review);
      enhanced++;
    });
    return enhanced;
  }

  // --- auto pass: scan visible text for known review names -----------------

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // Build a regex fragment for one name that treats spaces and hyphens as
  // interchangeable separators, so "Medium-Chain Triglycerides" also matches
  // "medium chain triglycerides" on the page (and vice versa). norm() already
  // collapses both to the same key, so the byKey lookup still resolves.
  function namePattern(name) {
    return escapeRegExp(name).replace(/[\s-]+/g, "[\\s-]+");
  }

  // Elements whose text we never rewrite (interactive, code, or editable).
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1, INPUT: 1,
    A: 1, BUTTON: 1, SELECT: 1, OPTION: 1, CODE: 1, PRE: 1, KBD: 1, SAMP: 1 };

  // Build (once, cached on the data object) a single case-insensitive regex of
  // all review names, longest first so multi-word names win over their parts.
  function autoPattern(data) {
    if (data.__pattern !== undefined) return data.__pattern;
    var uniq = {};
    data.names.forEach(function (n) {
      var t = String(n == null ? "" : n).trim();
      // Drop names shorter than the floor.
      if (t.length >= config.minAutoLength) {
        uniq[t.toLowerCase()] = t;
      }
    });
    var list = Object.keys(uniq).map(function (k) { return uniq[k]; });
    list.sort(function (a, b) { return b.length - a.length; });
    // Kept alongside the regex (still longest-first) so a rejected match can be
    // retried against the shorter names nested inside it — see nameLenAt().
    data.__list = list;
    data.__lower = list.map(function (n) { return n.toLowerCase(); });
    // Word boundaries are Unicode-aware (\p{L}\p{N}), so "gegen" doesn't match
    // inside "gegenüber", and a term followed by a dash (any \p{Pd}, or U+2212
    // minus) plus a digit is part of a number range ("C10-30 Alkyl Acrylate"),
    // not the term — see endsAt(). (s?) also matches a plural — "statins",
    // "GLP-1s" — looked up by the singular.
    data.__pattern = list.length
      ? new RegExp("(^|[^\\p{L}\\p{N}])(" + list.map(namePattern).join("|") + ")(s?)(?![\\p{L}\\p{N}]|[\\p{Pd}\\u2212]\\p{N})", "giu")
      : null;
    return data.__pattern;
  }

  // Does a name ending at text[i] end on a word boundary? Mirrors the lookahead
  // in autoPattern(): no letter/digit next, and no dash + digit (number range).
  function endsAt(text, i) {
    var c = text.charAt(i);
    if (!c) return true;
    if (/[\p{L}\p{N}]/u.test(c)) return false;
    return !(/[\p{Pd}\u2212]/u.test(c) && /\p{N}/u.test(text.charAt(i + 1)));
  }

  // Plural suffix after the name at text[start, start+len): "s", "S" or "". An
  // uppercase "S" never pluralises an acronym ("AGES" is not "AGE"), so it
  // returns null there to reject the match.
  function pluralAt(text, start, len, data) {
    var c = text.charAt(start + len);
    if ((c !== "s" && c !== "S") || !endsAt(text, start + len + 1)) return "";
    if (c === "S" && data.acronymForms[norm(text.substr(start, len))]) return null;
    return c;
  }

  // Length of the longest known name SHORTER than maxLen that starts exactly at
  // `start` in `lowerText` and ends on a word boundary, optionally after a plural
  // "s" (see pluralAt) — or 0 if there is none.
  // data.__lower is longest-first, so the first hit is the longest candidate.
  function nameLenAt(lowerText, start, maxLen, data) {
    var lower = data.__lower;
    for (var i = 0; i < lower.length; i++) {
      var n = lower[i], len = n.length;
      if (len >= maxLen) continue;                       // longest-first: not there yet
      if (lowerText.substr(start, len) !== n) continue;
      if (!endsAt(lowerText, start + len) &&
          !(lowerText.charAt(start + len) === "s" && endsAt(lowerText, start + len + 1))) continue;
      return len;
    }
    return 0;
  }

  // The review an auto-matched surface form links to, or null when the match has
  // to be rejected: an acronym seen in the wrong casing, an unknown name, a link
  // back to the page we're on, or a term already linked under autoLinkOnce.
  function resolveAuto(name, data) {
    var key = norm(name);
    var forms = data.acronymForms[key];
    // Layer 1: an acronym name only counts in its exact casing, so the ordinary
    // lowercase word ("same", "age", "hit") never links to the supplement,
    // while the real acronym ("SAMe", "AGE", "HIT") does.
    if (forms && forms.indexOf(name) === -1) return null;
    var review = data.byKey[key];
    if (!review) return null;
    if (pointsToCurrentPage(review)) return null;        // don't link a page to itself
    // autoLinkOnce de-dupes on the TERM, not the review: a review referenced by
    // several names (e.g. "Evolocumab" and its brand "Repatha") highlights each
    // distinct word once, rather than only the first-seen surface form.
    if (config.autoLinkOnce && linkedTerms[key]) return null;
    return review;
  }

  // Should this text node's content be considered for auto-linking?
  // Whitespace-only nodes are eligible: they can sit inside a split term.
  function autoEligible(node) {
    if (!node.nodeValue) return false;
    for (var p = node.parentNode; p && p.nodeType === 1; p = p.parentNode) {
      if (SKIP_TAGS[p.tagName]) return false;
      if (p.isContentEditable) return false;
      if (p.classList && p.classList.contains("evipedia-term")) return false;
      if (p.hasAttribute && (p.hasAttribute(ATTR) ||
          p.hasAttribute("data-evipedia-cardhost"))) return false;
    }
    return true;
  }

  // Every term in one stretch of text, as { start, end, key, review }.
  //
  // The regex matches longest-first, so the name it finds at a given spot may be
  // one we have to reject (self-link, wrong acronym casing, already linked). A
  // rejected match must NOT swallow the text it covers, or a longer name would
  // hide a perfectly good shorter one inside it and the term would only light up
  // at some later occurrence on the page — e.g. the entry "silymarin (milk
  // thistle); Bacopa monnieri" hiding both "silymarin" and "Bacopa monnieri".
  // So on a rejection we retry with the shorter names starting at the same spot,
  // and failing that resume one character in rather than past the whole match,
  // so names nested further inside it still get their turn.
  //
  // Kept identical in the Evipedia widget (widget.js) and the browser extension
  // (src/content.js): a change here is made in both.
  function autoMatches(text, data, pattern) {
    var out = [], lowerText = null, m; // lowerText is built on first rejection only
    pattern.lastIndex = 0;
    while ((m = pattern.exec(text))) {
      var start = m.index + m[1].length; // skip the boundary char captured in m[1]
      var name = m[2];
      var review = null, plural = "";
      while (name) {
        plural = pluralAt(text, start, name.length, data);
        review = plural === null ? null : resolveAuto(name, data);
        if (review) break;
        if (lowerText === null) lowerText = text.toLowerCase();
        var len = nameLenAt(lowerText, start, name.length, data);
        name = len ? text.substr(start, len) : null;
      }
      if (!name) { pattern.lastIndex = start + 1; continue; }
      var end = start + name.length + plural.length; // include a plural "s"
      pattern.lastIndex = end; // may be shorter than the raw match
      var key = norm(name);
      out.push({ start: start, end: end, key: key, review: review });
      if (config.autoLinkOnce) linkedTerms[key] = true;
    }
    return out;
  }

  // Inline tags that don't break a line of text. Sites split words across
  // adjacent inline elements — x.com search results render the query "glp-1" as
  // <span>GLP</span><span>-</span><span>1</span> — so terms are matched over runs
  // of consecutive eligible text within one block, not per text node.
  var INLINE_TAGS = { SPAN: 1, B: 1, STRONG: 1, I: 1, EM: 1, U: 1, S: 1, MARK: 1,
    SMALL: 1, SUB: 1, SUP: 1, ABBR: 1, CITE: 1, Q: 1, DFN: 1, TIME: 1, VAR: 1,
    BDI: 1, BDO: 1, FONT: 1, INS: 1, DEL: 1, DATA: 1, WBR: 1 };

  function blockOf(node) {
    var p = node.nodeType === 1 ? node : node.parentNode;
    while (p && p.nodeType === 1 && INLINE_TAGS[p.tagName] && p !== document.body) p = p.parentNode;
    return p;
  }

  // Split root's text into runs: consecutive eligible text nodes in the same
  // block, broken by any non-inline element (br, img, a, nested block, …).
  function collectRuns(root) {
    var runs = [], cur = null, curBlock = null, node;
    function end() {
      if (cur && /\S/.test(cur.text)) runs.push(cur);
      cur = null;
    }
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
    while ((node = walker.nextNode())) {
      if (node.nodeType === 1) {
        if (!INLINE_TAGS[node.tagName]) end();
        continue;
      }
      if (!autoEligible(node)) { end(); continue; }
      var block = blockOf(node);
      if (!cur || block !== curBlock) {
        end();
        cur = { nodes: [], starts: [], text: "" };
        curBlock = block;
      }
      cur.starts.push(cur.text.length);
      cur.nodes.push(node);
      cur.text += node.nodeValue;
    }
    end();
    return runs;
  }

  // Replace the terms of one run with bound term spans. A term that spans
  // several text nodes gets one span per node, all bound to the same review, so
  // the page's own inline elements stay as they are.
  function autoWrap(run, data, pattern) {
    var matches = autoMatches(run.text, data, pattern);
    if (!matches.length) return 0;
    var segs = run.nodes.map(function () { return []; });
    matches.forEach(function (mt) {
      for (var i = 0; i < run.nodes.length; i++) {
        var st = run.starts[i], en = st + run.nodes[i].nodeValue.length;
        var a = Math.max(mt.start, st), b = Math.min(mt.end, en);
        if (a < b) segs[i].push({ a: a - st, b: b - st, m: mt });
      }
    });
    run.nodes.forEach(function (node, i) {
      if (!segs[i].length || !node.parentNode) return;
      var text = node.nodeValue, frag = document.createDocumentFragment(), last = 0;
      segs[i].forEach(function (sg) {
        if (sg.a > last) frag.appendChild(document.createTextNode(text.slice(last, sg.a)));
        var span = document.createElement("span");
        span.setAttribute(ATTR, sg.m.key);
        span.textContent = text.slice(sg.a, sg.b);
        enhance(span, sg.m.review);
        frag.appendChild(span);
        last = sg.b;
      });
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    });
    return matches.length;
  }

  // Scan `root` (default: the whole body) — an element subtree or one text node.
  function autoScan(data, root) {
    var pattern = autoPattern(data);
    root = root || document.body;
    if (!pattern || !root) return 0;
    // Widen to the enclosing block so a new/changed piece is rejoined with its
    // neighbouring inline text.
    if (root.nodeType !== 1 || INLINE_TAGS[root.tagName]) root = blockOf(root);
    if (!root) return 0;
    var added = 0;
    // collectRuns() returns before anything is rewritten — we must not mutate
    // the tree while walking it.
    collectRuns(root).forEach(function (run) { added += autoWrap(run, data, pattern); });
    return added;
  }

  // Run the enabled passes. Idempotent and safe to call again after new content
  // is added to the page (SPA / late renders).
  function scan() {
    return loadIndex().then(function (data) {
      var enhanced = manualScan(data);
      if (config.mode === "auto") enhanced += autoScan(data);
      ignoreOwnMutations();
      log("enhanced", enhanced, "term(s)");
      return enhanced;
    });
  }

  // Opt-in (`observe: true`): single-page apps render content after load and on
  // client-side navigation/infinite scroll. Watch for added or edited text and
  // scan just those subtrees, throttled so a burst of mutations costs one pass.
  //
  // Off by default because auto mode rewrites text nodes into spans, which a
  // framework (React, Vue, ...) that owns those nodes may not expect; sites
  // that embed the widget can call evipedia.scan() after their own renders.
  var OBSERVE_DELAY = 250;
  var observer = null;

  // Drop the records our own DOM rewrites just queued, so they don't trigger a
  // rescan. Safe: scanning is synchronous, so no page mutation can interleave.
  function ignoreOwnMutations() {
    if (observer) observer.takeRecords();
  }

  function observe() {
    if (observer || !window.MutationObserver || !document.body) return;
    var roots = [], timer = null;

    function flush() {
      timer = null;
      var pending = roots;
      roots = [];
      loadIndex().then(function (data) {
        var enhanced = manualScan(data);
        if (config.mode === "auto") {
          pending.forEach(function (r) { if (r.isConnected) enhanced += autoScan(data, r); });
        }
        ignoreOwnMutations();
        if (enhanced) log("observer enhanced", enhanced, "term(s)");
      });
    }

    observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var rec = records[i];
        if (rec.type === "characterData") roots.push(rec.target);
        else {
          for (var j = 0; j < rec.addedNodes.length; j++) {
            var n = rec.addedNodes[j];
            if (n.nodeType === 1 || n.nodeType === 3) roots.push(n);
          }
        }
      }
      if (!timer && roots.length) timer = setTimeout(flush, OBSERVE_DELAY);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // ---- public API ---------------------------------------------------------

  function onReady(fn) {
    if (document.readyState !== "loading") fn();
    else document.addEventListener("DOMContentLoaded", fn);
  }

  function init(options) {
    config = {};
    for (var k in DEFAULTS) config[k] = DEFAULTS[k];
    if (options) for (var o in options) config[o] = options[o];
    log("init v" + VERSION, config);
    onReady(function () {
      ensureAffordanceStyles();
      if (!ui) ui = createUI();
      scan().then(function () { if (config.observe) observe(); });
    });
  }

  global.evipedia = global.evipedia || {};
  global.evipedia.init = init;
  global.evipedia.scan = function () { return config ? scan() : Promise.resolve(0); };
  global.evipedia.version = function () { return VERSION; };
})(typeof window !== "undefined" ? window : this);
